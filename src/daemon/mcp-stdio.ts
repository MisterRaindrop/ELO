import { mkdirSync, readdirSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, isAbsolute, join } from "node:path";
import type { Duplex, Readable, Writable } from "node:stream";
import {
  isMcpBridgeServerFrame,
  MCP_BRIDGE_MAX_FRAME_BYTES,
  MCP_BRIDGE_PROTOCOL_VERSION as v,
  MCP_BRIDGE_REQUEST_TIMEOUT_MS,
  negotiateMcpProtocolVersion,
  type McpBridgeClientFrame,
  type McpBridgeErrorCode,
  type McpProxyDescriptor,
} from "../shared/mcp/mcp-bridge-protocol";
import { readPrivateFile, writePrivateFile } from "./agent/private-files";
import { createIncrementalNdjsonFramer, createNdjsonParser, encodeNdjson } from "./shared/ndjson-framer";

type McpMode = "local" | "remote";

type McpStdioArgs = {
  socketPath?: string;
  proxyDir?: string;
  profile: string;
  cachePath?: string;
  mode: McpMode;
};

export interface McpStdioSessionOptions extends McpStdioArgs {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  connect?: (socketPath: string) => Duplex;
  requestTimeoutMs?: number;
}

type JsonRpcId = string | number | null;
type JsonRpcError = { code: number; message: string; data?: unknown };
type PendingRequest = {
  bridgeId: string;
  id: JsonRpcId;
  method: string;
  snapshotRevision: number;
  timer: NodeJS.Timeout;
};

const RECONNECT_MIN_MS = 500;
const RECONNECT_MAX_MS = 5_000;
const OFFLINE_MESSAGE = "ELO is closed or disconnected. Open ELO and try again. You can keep your current agent running.";
const REMOTE_OFFLINE_MESSAGE = "The ELO knowledge base is disconnected. Make sure ELO is open on your Mac and connected to this host, then try again. You can keep your current agent running.";
const TIMEOUT_MESSAGE = "The ELO tool call timed out. Try again in a moment.";
const DESCRIPTOR_MAX_BYTES = 64 * 1024;
const FRAME_OPTIONS = { maxLineBytes: MCP_BRIDGE_MAX_FRAME_BYTES };

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function proxyCandidates(proxyDir: string, profile: string): string[] {
  let entries;
  try {
    entries = readdirSync(proxyDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const descriptors: McpProxyDescriptor[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const raw = readPrivateFile(join(proxyDir, entry.name), DESCRIPTOR_MAX_BYTES);
    if (!raw) continue;
    try {
      const descriptor = record(JSON.parse(raw));
      if (descriptor?.version !== v || descriptor.profile !== profile ||
          typeof descriptor.pid !== "number" || !Number.isSafeInteger(descriptor.pid) || descriptor.pid <= 0 ||
          typeof descriptor.launchNonce !== "string" || !descriptor.launchNonce ||
          typeof descriptor.socketPath !== "string" || !isAbsolute(descriptor.socketPath) || descriptor.socketPath.includes("\0") ||
          typeof descriptor.registeredAtMs !== "number" || !Number.isSafeInteger(descriptor.registeredAtMs) || descriptor.registeredAtMs < 0 ||
          typeof descriptor.macLabel !== "string" ||
          (descriptor.engine !== undefined && descriptor.engine !== "node" && descriptor.engine !== "rust")) continue;
      descriptors.push(descriptor as unknown as McpProxyDescriptor);
    } catch {
      // A stale or malformed descriptor must not prevent probing the others.
    }
  }
  descriptors.sort((left, right) => right.registeredAtMs - left.registeredAtMs);
  return [...new Set(descriptors.map(({ socketPath }) => socketPath))];
}

export function parseMcpStdioArgs(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): McpStdioArgs {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (!["--socket", "--proxy-dir", "--profile", "--cache", "--mode"].includes(flag)) throw new Error(`Unknown MCP stdio option ${flag}`);
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    values.set(flag, value);
  }
  const proxyDir = values.get("--proxy-dir") ?? (values.has("--socket") ? undefined : env.MOSHI_MCP_PROXY_DIR);
  const socketPath = values.get("--socket") ?? env.MOSHI_MCP_SOCKET;
  if (!socketPath && !proxyDir) throw new Error("MCP stdio requires --socket, --proxy-dir or MOSHI_MCP_SOCKET");
  const mode = values.get("--mode") ?? env.MOSHI_MCP_MODE ?? (proxyDir ? "remote" : "local");
  if (mode !== "local" && mode !== "remote") throw new Error("MCP stdio mode must be local or remote");
  return {
    ...(socketPath ? { socketPath } : {}),
    ...(proxyDir ? { proxyDir } : {}),
    profile: values.get("--profile") ?? env.MOSHI_MCP_PROFILE ?? "default",
    cachePath: values.get("--cache") ?? env.MOSHI_MCP_CACHE,
    mode,
  };
}

export function createMcpStdioSession(options: McpStdioSessionOptions): { closed: Promise<void>; stop: () => void } {
  const { stdin, stdout, stderr, socketPath, proxyDir, profile, mode } = options;
  const cachePath = options.cachePath ?? (proxyDir ? join(dirname(proxyDir), "mcp-tools-cache.json") : undefined);
  const offlineMessage = mode === "remote" ? REMOTE_OFFLINE_MESSAGE : OFFLINE_MESSAGE;
  const pending = new Map<string, PendingRequest>();
  const bridgeIds = new Map<JsonRpcId, string>();
  let initialized = false;
  let stopped = false;
  let upstream: Duplex | undefined;
  let online = false;
  let reconnectTimer: NodeJS.Timeout | undefined;
  let handshakeTimer: NodeJS.Timeout | undefined;
  let nextDelay = RECONNECT_MIN_MS;
  let sequence = 0;
  let snapshotRevision = 0;
  let lastTools: string | undefined;
  let finishClose!: () => void;
  const closed = new Promise<void>((resolve) => { finishClose = resolve; });

  function diagnostic(message: string): void {
    if (!stderr.destroyed) stderr.write(`[moshi-mcp-stdio] ${message}\n`);
  }

  function output(message: object): void {
    if (!stopped && !stdout.destroyed) stdout.write(`${JSON.stringify(message)}\n`);
  }

  function result(id: JsonRpcId, value: unknown): void {
    output({ jsonrpc: "2.0", id, result: value });
  }

  function error(id: JsonRpcId, detail: JsonRpcError): void {
    output({ jsonrpc: "2.0", id, error: detail });
  }

  function cachedTools(): unknown[] {
    if (!cachePath) return [];
    const raw = readPrivateFile(cachePath, MCP_BRIDGE_MAX_FRAME_BYTES);
    if (!raw) return [];
    try {
      const cache = record(JSON.parse(raw));
      if (cache?.profile === profile && cache.mode === mode && Array.isArray(cache.tools)) return cache.tools;
    } catch {
      diagnostic("Could not read the cached MCP tools");
    }
    return [];
  }

  function saveTools(tools: unknown[]): boolean {
    const fingerprint = JSON.stringify(tools);
    const changed = lastTools !== fingerprint;
    lastTools = fingerprint;
    if (cachePath) {
      try {
        const cache = JSON.stringify({ profile, mode, tools });
        if (Buffer.byteLength(cache) > MCP_BRIDGE_MAX_FRAME_BYTES) throw new Error("tool cache exceeds the frame limit");
        mkdirSync(dirname(cachePath), { recursive: true, mode: 0o700 });
        writePrivateFile(cachePath, cache);
      } catch (cause) {
        diagnostic(`Could not save the cached MCP tools: ${String(cause)}`);
      }
    }
    return changed;
  }

  function failRequest(id: JsonRpcId, method: string, code: McpBridgeErrorCode, message: string): void {
    if (method === "tools/list") {
      result(id, { tools: cachedTools() });
      return;
    }
    const friendlyMessage = code === "upstream_offline" ? offlineMessage
      : code === "timeout" ? TIMEOUT_MESSAGE
        : code === "unauthorized" ? "ELO has not authorized this tool, or access has been disabled." : undefined;
    if (method === "tools/call" && friendlyMessage) {
      result(id, { isError: true, content: [{ type: "text", text: friendlyMessage }] });
      return;
    }
    error(id, { code: code === "upstream_offline" ? -32001 : code === "timeout" ? -32002 : -32603, message: friendlyMessage ?? message });
  }

  function takeRequest(bridgeId: string): PendingRequest | undefined {
    const request = pending.get(bridgeId);
    if (request) {
      pending.delete(bridgeId);
      bridgeIds.delete(request.id);
      clearTimeout(request.timer);
    }
    return request;
  }

  function send(socket: Duplex, frame: McpBridgeClientFrame): void {
    socket.write(encodeNdjson(frame, MCP_BRIDGE_MAX_FRAME_BYTES));
  }

  function cancel(bridgeId: string): PendingRequest | undefined {
    const request = takeRequest(bridgeId);
    if (request && upstream && online && !upstream.destroyed) send(upstream, { v, kind: "cancel", id: bridgeId });
    return request;
  }

  function handleStdin(value: unknown): void {
    const request = record(value);
    if (request?.jsonrpc !== "2.0" || typeof request.method !== "string" || ("id" in request && !isJsonRpcId(request.id))) {
      error(null, { code: -32600, message: "Invalid JSON-RPC request" });
      return;
    }
    const { id, method } = request;
    if (id === undefined) {
      if (method === "notifications/cancelled") {
        const requestId = record(request.params)?.requestId;
        const bridgeId = isJsonRpcId(requestId) ? bridgeIds.get(requestId) : undefined;
        if (bridgeId) cancel(bridgeId);
      }
      return;
    }
    if (!isJsonRpcId(id) || bridgeIds.has(id)) return;

    if (method === "initialize") {
      initialized = true;
      result(id, {
        protocolVersion: negotiateMcpProtocolVersion(record(request.params)?.protocolVersion),
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: "moshi", version: "1.0.0" },
      });
      return;
    }
    if (method === "ping") {
      result(id, {});
      return;
    }
    if (!upstream || !online || upstream.destroyed) {
      failRequest(id, method, "upstream_offline", offlineMessage);
      return;
    }

    const bridgeId = String(++sequence);
    let frame: string;
    try {
      frame = encodeNdjson({ v, kind: "rpc", id: bridgeId, payload: request }, MCP_BRIDGE_MAX_FRAME_BYTES);
    } catch {
      failRequest(id, method, "payload_too_large", "MCP request exceeds the bridge frame limit");
      return;
    }
    const timer = setTimeout(() => {
      if (cancel(bridgeId)) failRequest(id, method, "timeout", TIMEOUT_MESSAGE);
    }, options.requestTimeoutMs ?? MCP_BRIDGE_REQUEST_TIMEOUT_MS);
    pending.set(bridgeId, { bridgeId, id, method, timer, snapshotRevision });
    bridgeIds.set(id, bridgeId);
    upstream.write(frame);
  }

  function handleResult(request: PendingRequest, payload: unknown): void {
    const { id, method } = request;
    const response = record(payload);
    if (response?.jsonrpc === "2.0" && response.id === id) {
      if ("result" in response && !("error" in response)) {
        if (method !== "tools/list") {
          result(id, response.result);
          return;
        }
        const tools = record(response.result)?.tools;
        if (Array.isArray(tools)) {
          if (request.snapshotRevision === snapshotRevision) saveTools(tools);
          result(id, response.result);
          return;
        }
      }
      const detail = record(response.error);
      if (method !== "tools/list" && !("result" in response) && typeof detail?.code === "number" &&
          Number.isInteger(detail.code) && typeof detail.message === "string") {
        error(id, { code: detail.code, message: detail.message, data: detail.data });
        return;
      }
    }
    failRequest(id, method, "internal_error", "Invalid response from ELO");
  }

  function scheduleReconnect(): void {
    if (stopped) return;
    reconnectTimer = setTimeout(connect, nextDelay);
    nextDelay = Math.min(nextDelay * 2, RECONNECT_MAX_MS);
  }

  function connect(): void {
    reconnectTimer = undefined;
    if (stopped) return;
    const paths = proxyDir ? proxyCandidates(proxyDir, profile) : [];
    if (socketPath && !paths.includes(socketPath)) paths.push(socketPath);
    tryCandidate(paths, 0);
  }

  function tryCandidate(paths: readonly string[], index: number): void {
    if (stopped) return;
    const path = paths[index];
    if (path === undefined) {
      scheduleReconnect();
      return;
    }
    let socket: Duplex;
    try {
      socket = options.connect ? options.connect(path) : createConnection({ path });
    } catch (cause) {
      diagnostic(`Could not connect to Moshi Hub: ${String(cause)}`);
      queueMicrotask(() => tryCandidate(paths, index + 1));
      return;
    }
    upstream = socket;
    handshakeTimer = setTimeout(() => socket.destroy(), RECONNECT_MAX_MS);
    const parser = createNdjsonParser((value) => {
      if (stopped || socket.destroyed) return;
      if (!isMcpBridgeServerFrame(value) || (value.kind === "ready" && value.profile !== profile)) {
        diagnostic("Invalid upstream MCP bridge frame or profile");
        socket.destroy();
        return;
      }
      if (value.kind === "ready" || value.kind === "tools_changed") {
        const recovered = value.kind === "ready" && !online;
        if (value.kind === "ready") {
          clearTimeout(handshakeTimer);
          online = true;
          nextDelay = RECONNECT_MIN_MS;
        } else if (!online) {
          return;
        }
        snapshotRevision++;
        const changed = Array.isArray(value.tools) ? saveTools(value.tools) : value.kind === "tools_changed";
        if (initialized && (recovered || changed)) output({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
        return;
      }
      const request = takeRequest(value.id);
      if (!request) return;
      if (value.kind === "rpc_result") handleResult(request, value.payload);
      else failRequest(request.id, request.method, value.code, value.message);
    }, () => {
      diagnostic("Invalid upstream MCP bridge NDJSON");
      socket.destroy();
    }, FRAME_OPTIONS);
    socket.setEncoding("utf8").on("data", parser.feed);
    socket.once("connect", () => {
      try {
        send(socket, { v, kind: "subscribe", profile });
      } catch (cause) {
        diagnostic(`Could not subscribe to Moshi Hub: ${String(cause)}`);
        socket.destroy();
      }
    });
    socket.on("error", () => socket.destroy());
    socket.once("close", () => {
      clearTimeout(handshakeTimer);
      upstream = undefined;
      const wasOnline = online;
      online = false;
      for (const { bridgeId, id, method } of pending.values()) {
        takeRequest(bridgeId);
        failRequest(id, method, "upstream_offline", offlineMessage);
      }
      if (wasOnline) scheduleReconnect();
      else tryCandidate(paths, index + 1);
    });
  }

  const input = createIncrementalNdjsonFramer(handleStdin, (rejected) => {
    if (rejected.kind === "invalid-json") error(null, { code: -32700, message: "Parse error" });
    else error(null, { code: -32600, message: "MCP request exceeds the frame limit" });
  }, FRAME_OPTIONS);
  const onInputError = (cause: Error): void => diagnostic(cause.message);

  function stop(): void {
    if (stopped) return;
    stopped = true;
    clearTimeout(reconnectTimer);
    clearTimeout(handshakeTimer);
    stdin.off("data", input.feed).off("end", stop).off("close", stop).off("error", onInputError);
    input.reset();
    for (const bridgeId of pending.keys()) takeRequest(bridgeId);
    upstream?.destroy();
    finishClose();
  }

  if (stdin.readableEnded || stdin.destroyed) {
    stop();
  } else {
    stdin.setEncoding("utf8").on("data", input.feed).once("end", stop).once("close", stop).on("error", onInputError);
    connect();
  }
  return { closed, stop };
}

export async function runMcpStdio(argv: readonly string[]): Promise<void> {
  const { stdin, stdout, stderr } = process;
  stdout.on("error", (error) => stderr.write(`[moshi-mcp-stdio] ${error.message}\n`));
  const session = createMcpStdioSession({ ...parseMcpStdioArgs(argv), stdin, stdout, stderr });
  await session.closed;
}
