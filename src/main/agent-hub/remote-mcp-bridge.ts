import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { PROTOCOL_VERSION, type HelloMessage, type HelloResponse } from "../../daemon/protocol/daemon-protocol";
import { createNdjsonParser, encodeNdjson, NdjsonLineTooLongError } from "../../daemon/shared/ndjson-framer";
import type { HostRecord } from "../../shared/contracts";
import {
  MCP_BRIDGE_MAX_FRAME_BYTES,
  MCP_REVERSE_CAPABILITY,
  MCP_REVERSE_MAX_CONCURRENT,
  type McpBridgeErrorCode,
  type McpReverseDaemonFrame,
  type McpReverseMacFrame,
} from "../../shared/mcp/mcp-bridge-protocol";
import type { RemoteRelayState } from "../../shared/settings/agent-hub-channels";
import type { McpCaller, MoshiMcpServer } from "../mcp/MoshiMcpServer";
import type { RemoteRelayEndpoint } from "../remote-daemon/remote-daemon-hosts";
import type { RemoteShareRecord, RemoteShareStore } from "./remote-share-store";

export interface RemoteMcpBridgeState {
  relayState: RemoteRelayState;
  relayError?: string;
  engine?: RemoteRelayEndpoint["engine"];
  proxySocketPath?: string;
  descriptorPath?: string;
}

export interface RemoteMcpConnectOptions {
  macLabel: string;
  profile: string;
  /** Re-establish the SSH forward when the daemon or its token changed. */
  reconnectEndpoint?: () => Promise<RemoteRelayEndpoint>;
}

export interface RemoteMcpBridgeOptions {
  store: RemoteShareStore;
  mcpServer: Pick<MoshiMcpServer, "handleJsonRpc" | "listToolsForCaller">
    & Partial<Pick<MoshiMcpServer, "remoteKbToolScopes">>;
  onChange?: (hostId: string) => void;
  handshakeTimeoutMs?: number;
  retryInitialMs?: number;
  retryMaxMs?: number;
}

type Connection = {
  socket: Socket;
  phase: "hello" | "registering" | "online";
  inflight: Map<string, AbortController>;
  registeredEpoch?: number;
  ready: () => void;
};

type Entry = {
  host: HostRecord;
  endpoint: RemoteRelayEndpoint;
  options: RemoteMcpConnectOptions;
  grant: RemoteShareRecord;
  state: RemoteMcpBridgeState;
  connection?: Connection;
  retry?: ReturnType<typeof setTimeout>;
  retries: number;
  toolsRevision: number;
  unsubscribe: () => void;
};

const UNAUTHORIZED_MESSAGE = "远程知识库共享已关闭或已撤销";
const WRITE_TOOLS: ReadonlySet<string> = new Set(["kb_propose_entry", "kb_save_document"]);
const NO_WRITE_TOOLS: ReadonlySet<string> = new Set();

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function requestIdValid(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 128;
}

export class RemoteMcpBridge {
  private readonly entries = new Map<string, Entry>();
  private readonly clientId = randomUUID();

  constructor(private readonly options: RemoteMcpBridgeOptions) {}

  async connect(host: HostRecord, endpoint: RemoteRelayEndpoint, options: RemoteMcpConnectOptions): Promise<RemoteMcpBridgeState> {
    this.disconnect(host.id);
    const grant = this.options.store.getActiveGrant(host);
    if (!grant) return this.state(host.id);
    const entry: Entry = {
      host: { ...host }, endpoint: { ...endpoint }, options: { ...options }, grant,
      state: { relayState: "connecting", engine: endpoint.engine },
      retries: 0, toolsRevision: 0,
      unsubscribe: this.options.store.onChange((hostId, change) => {
        if (hostId === host.id) this.onGrantChanged(entry, change);
      }),
    };
    this.entries.set(host.id, entry);
    await this.open(entry);
    return { ...entry.state };
  }

  state(hostId: string): RemoteMcpBridgeState {
    return { ...(this.entries.get(hostId)?.state ?? { relayState: "disabled" }) };
  }

  disconnect(hostId: string, { sendUnregister = true }: { sendUnregister?: boolean } = {}): void {
    const entry = this.entries.get(hostId);
    if (!entry) return;
    this.entries.delete(hostId);
    entry.unsubscribe();
    clearTimeout(entry.retry);
    entry.state = { relayState: "disabled" };
    const connection = entry.connection;
    entry.connection = undefined;
    if (connection) {
      this.abortInflight(connection);
      connection.ready();
      const { socket } = connection;
      if (sendUnregister && connection.phase !== "hello" && !socket.destroyed) {
        const frame: McpReverseMacFrame = { type: "mcp.unregister" };
        socket.end(encodeNdjson(frame, MCP_BRIDGE_MAX_FRAME_BYTES));
        const stop = setTimeout(() => socket.destroy(), 500).unref();
        socket.once("close", () => clearTimeout(stop));
      } else {
        socket.destroy();
      }
    }
    this.options.onChange?.(hostId);
  }

  closeAll(): void {
    for (const hostId of this.entries.keys()) this.disconnect(hostId);
  }

  async refreshTools(hostId?: string): Promise<void> {
    const entries = hostId === undefined ? this.entries.values() : [this.entries.get(hostId)];
    await Promise.all(Array.from(entries, async (entry) => {
      const connection = entry?.connection;
      if (!entry || connection?.phase !== "online" || !this.grantValid(entry)) return;
      const grant = entry.grant;
      const revision = ++entry.toolsRevision;
      try {
        const toolsCache = await this.options.mcpServer.listToolsForCaller(this.caller(entry, grant));
        if (entry.connection === connection && entry.grant === grant && this.grantValid(entry) && revision === entry.toolsRevision) {
          this.sendTools(connection.socket, { type: "mcp.update_tools", toolsCache });
        }
      } catch {
        // Keep the last published tool list if the registry is temporarily unavailable.
      }
    }));
  }

  private onGrantChanged(entry: Entry, change: "grant" | "policy"): void {
    const grant = this.options.store.getActiveGrant(entry.host);
    const connection = entry.connection;
    if (connection) {
      const ids = [...connection.inflight.keys()];
      this.abortInflight(connection);
      for (const id of ids) this.respondError(connection.socket, id, "unauthorized", UNAUTHORIZED_MESSAGE);
    }
    if (change === "grant" || !grant) {
      this.disconnect(entry.host.id);
      return;
    }
    entry.grant = grant;
    void this.refreshTools(entry.host.id);
  }

  private open(entry: Entry): Promise<void> {
    this.setState(entry, "connecting");
    if (!this.current(entry)) return Promise.resolve();
    let token: string;
    try {
      token = readFileSync(entry.endpoint.tokenPath, "utf8").trim();
      if (!token) throw new Error("远程后台进程 token 为空");
    } catch (error) {
      this.retry(entry, errorMessage(error));
      return Promise.resolve();
    }

    return new Promise((resolve) => {
      const socket = createConnection(entry.endpoint.socketPath);
      let failure = "远程知识库连接已断开";
      const timeout = setTimeout(() => socket.destroy(new Error("远程知识库中继握手超时")),
        this.options.handshakeTimeoutMs ?? 10_000).unref();
      const connection: Connection = {
        socket, phase: "hello", inflight: new Map(),
        ready: () => { clearTimeout(timeout); resolve(); },
      };
      entry.connection = connection;
      socket.on("error", (error) => { failure = error.message; });
      socket.once("close", () => {
        connection.ready();
        this.abortInflight(connection);
        if (entry.connection !== connection) return;
        entry.connection = undefined;
        if (entry.state.relayState !== "upgrade_required") this.retry(entry, failure);
      });
      socket.once("connect", () => {
        const hello: HelloMessage = {
          type: "hello", version: PROTOCOL_VERSION, token, clientId: this.clientId, role: "mcp",
          connectionGeneration: randomUUID(), capabilities: [MCP_REVERSE_CAPABILITY],
        };
        socket.write(encodeNdjson(hello, MCP_BRIDGE_MAX_FRAME_BYTES));
      });
      const parser = createNdjsonParser((frame) => {
        if (entry.connection !== connection || socket.destroyed) return;
        void this.receive(entry, connection, frame).catch((error: unknown) => socket.destroy(new Error(errorMessage(error))));
      }, (error) => socket.destroy(error), { maxLineBytes: MCP_BRIDGE_MAX_FRAME_BYTES });
      socket.setEncoding("utf8").on("data", parser.feed);
    });
  }

  private async receive(entry: Entry, connection: Connection, value: unknown): Promise<void> {
    const { socket } = connection;
    if (connection.phase === "hello") {
      const hello = value as HelloResponse | null;
      if (hello?.type !== "hello") throw new Error("远程后台进程返回了无效的握手");
      if (hello.ok === false && hello.error !== "Invalid role") throw new Error(hello.error);
      if (!hello.ok || ![hello.capabilities, hello.daemon?.capabilities].some((caps) =>
        Array.isArray(caps) && caps.includes(MCP_REVERSE_CAPABILITY))) {
        this.setState(entry, "upgrade_required", "远程后台进程需要升级以支持知识库共享");
        socket.destroy();
        return;
      }
      connection.phase = "registering";
      // A policy change during the snapshot must not publish tools from the old grant.
      while (entry.connection === connection && !socket.destroyed && this.grantValid(entry)) {
        const grant = entry.grant;
        const toolsCache = await this.options.mcpServer.listToolsForCaller(this.caller(entry, grant));
        if (entry.grant !== grant) continue;
        if (entry.connection === connection && !socket.destroyed && this.grantValid(entry)) {
          connection.registeredEpoch = grant.grantEpoch;
          this.sendTools(socket, { type: "mcp.register", macLabel: entry.options.macLabel, profile: entry.options.profile, toolsCache });
        }
        return;
      }
      return;
    }

    const frame = value as McpReverseDaemonFrame | null;
    if (connection.phase === "registering" && connection.registeredEpoch !== undefined && frame?.type === "mcp.registered"
      && typeof frame.proxySocketPath === "string" && typeof frame.descriptorPath === "string" && typeof frame.active === "boolean") {
      connection.phase = "online";
      entry.retries = 0;
      this.setState(entry, "connected", undefined, frame);
      connection.ready();
      if (connection.registeredEpoch !== entry.grant.grantEpoch) void this.refreshTools(entry.host.id);
      return;
    }
    if (connection.phase === "online" && frame?.type === "mcp.cancel" && requestIdValid(frame.requestId)) {
      const controller = connection.inflight.get(frame.requestId);
      connection.inflight.delete(frame.requestId);
      controller?.abort();
      return;
    }
    if (connection.phase === "online" && frame?.type === "mcp.request" && requestIdValid(frame.requestId) && "payload" in frame) {
      await this.handleRequest(entry, connection, frame);
      return;
    }
    throw new Error("远程后台进程返回了无效的 MCP 帧");
  }

  private async handleRequest(entry: Entry, connection: Connection, { requestId, payload }: Extract<McpReverseDaemonFrame, { type: "mcp.request" }>): Promise<void> {
    const { socket, inflight } = connection;
    const grant = this.options.store.getActiveGrant(entry.host);
    if (!grant || grant.grantEpoch !== entry.grant.grantEpoch) {
      this.respondError(socket, requestId, "unauthorized", UNAUTHORIZED_MESSAGE);
      return;
    }
    if (inflight.has(requestId)) throw new Error("远程后台进程重复使用在途 MCP 请求 ID");
    if (inflight.size >= MCP_REVERSE_MAX_CONCURRENT) {
      this.respondError(socket, requestId, "bad_request", "远程知识库有过多在途请求");
      return;
    }

    const controller = new AbortController();
    inflight.set(requestId, controller);
    let result: McpReverseMacFrame;
    const caller = this.caller(entry, grant, controller.signal);
    try {
      const response = await this.options.mcpServer.handleJsonRpc(payload, caller, controller.signal);
      result = { type: "mcp.response", requestId, payload: response ?? null };
    } catch {
      result = { type: "mcp.response", requestId, error: { code: "internal_error", message: "远程知识库处理请求失败" } };
    }
    if (inflight.get(requestId) !== controller) return;
    inflight.delete(requestId);
    if (!caller.isAuthorized?.()) {
      this.respondError(socket, requestId, "unauthorized", UNAUTHORIZED_MESSAGE);
      return;
    }
    try {
      this.send(socket, result);
    } catch (error) {
      if (error instanceof NdjsonLineTooLongError) {
        this.respondError(socket, requestId, "payload_too_large", "远程知识库响应超过帧大小限制");
      } else {
        this.respondError(socket, requestId, "internal_error", "远程知识库响应无法编码");
      }
    }
  }

  private caller(entry: Entry, grant: RemoteShareRecord, signal?: AbortSignal): McpCaller {
    const allowedWriteTools = grant.policy.allowWrite ? WRITE_TOOLS : NO_WRITE_TOOLS;
    const scopes = this.options.mcpServer.remoteKbToolScopes?.(allowedWriteTools);
    return {
      label: `远程 Agent (${entry.host.displayName})`,
      scope: "kb-remote",
      ...(scopes ? { scopes } : {}),
      hostId: entry.host.id,
      allowCrossHostRaw: grant.policy.allowCrossHostRaw,
      ...(grant.minRawAt !== undefined ? { minRawAt: grant.minRawAt } : {}),
      allowedWriteTools,
      macLabel: entry.options.macLabel,
      isAuthorized: () => !signal?.aborted && this.current(entry)
        && this.options.store.isGrantValid(grant.hostId, grant.targetKey, grant.grantEpoch),
    };
  }

  private current(entry: Entry): boolean {
    return this.entries.get(entry.host.id) === entry;
  }

  private grantValid(entry: Entry): boolean {
    const { hostId, targetKey, grantEpoch } = entry.grant;
    return this.options.store.isGrantValid(hostId, targetKey, grantEpoch);
  }

  private retry(entry: Entry, error: string): void {
    if (!this.current(entry)) return;
    if (!this.grantValid(entry)) {
      this.disconnect(entry.host.id);
      return;
    }
    const delay = Math.min((this.options.retryInitialMs ?? 500) * 2 ** entry.retries++, this.options.retryMaxMs ?? 30_000);
    entry.retry = setTimeout(async () => {
      entry.retry = undefined;
      if (!this.current(entry) || !this.grantValid(entry)) return;
      try {
        const endpoint = await entry.options.reconnectEndpoint?.();
        if (!this.current(entry) || !this.grantValid(entry)) return;
        if (endpoint) entry.endpoint = endpoint;
        await this.open(entry);
      } catch (failure) {
        this.retry(entry, errorMessage(failure));
      }
    }, delay).unref();
    this.setState(entry, "error", error);
  }

  private setState(entry: Entry, relayState: RemoteRelayState, relayError?: string, paths?: Pick<RemoteMcpBridgeState, "proxySocketPath" | "descriptorPath">): void {
    entry.state = {
      relayState, engine: entry.endpoint.engine, ...(relayError !== undefined ? { relayError } : {}),
      ...(paths ? { proxySocketPath: paths.proxySocketPath, descriptorPath: paths.descriptorPath } : {}),
    };
    this.options.onChange?.(entry.host.id);
  }

  private abortInflight(connection: Connection): void {
    const controllers = [...connection.inflight.values()];
    connection.inflight.clear();
    for (const controller of controllers) controller.abort();
  }

  private respondError(socket: Socket, requestId: string, code: McpBridgeErrorCode, message: string): void {
    this.send(socket, { type: "mcp.response", requestId, error: { code, message } });
  }

  private sendTools(socket: Socket, frame: Extract<McpReverseMacFrame, { type: "mcp.register" | "mcp.update_tools" }>): void {
    try {
      this.send(socket, frame);
    } catch (error) {
      if (!(error instanceof NdjsonLineTooLongError)) throw error;
      this.send(socket, { ...frame, toolsCache: [] });
    }
  }

  private send(socket: Socket, frame: McpReverseMacFrame): void {
    if (socket.destroyed) return;
    if (socket.writableLength > MCP_BRIDGE_MAX_FRAME_BYTES * MCP_REVERSE_MAX_CONCURRENT) {
      socket.destroy(new Error("远程知识库连接的发送队列已满"));
      return;
    }
    socket.write(encodeNdjson(frame, MCP_BRIDGE_MAX_FRAME_BYTES));
  }
}
