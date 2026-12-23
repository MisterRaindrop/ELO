import { once } from "node:events";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, resolve } from "node:path";
import {
  getDaemonSocketBindPath,
  publishDaemonEndpoint,
  readDaemonEndpointOwnershipState,
  type DaemonSocketIdentity,
} from "../../daemon/endpoint/daemon-endpoint-ownership";
import { probeSocketConnect } from "../../daemon/endpoint/daemon-endpoint-probe";
import {
  ensureDaemonSocketDir,
  ensureOwnedPrivateDir,
  isDaemonNamedPipe,
  resolveDaemonSocketPath,
} from "../../daemon/endpoint/daemon-socket-endpoint-path";
import { createNdjsonParser, encodeNdjson, NdjsonLineTooLongError } from "../../daemon/shared/ndjson-framer";
import {
  isMcpBridgeClientFrame,
  MCP_BRIDGE_MAX_FRAME_BYTES,
  MCP_BRIDGE_PROTOCOL_VERSION as v,
  type McpBridgeServerFrame,
} from "../../shared/mcp/mcp-bridge-protocol";

export interface LocalMcpSocketOptions {
  runtimeDir: string;
  profile: string;
  macLabel?: string;
  listTools: () => readonly unknown[] | Promise<readonly unknown[]>;
  handleJsonRpc: (payload: unknown, signal: AbortSignal) => unknown;
  verifyPeerUid?: (socket: Socket) => boolean;
}

export interface LocalMcpSocketStatus {
  ready: boolean;
  socketPath: string | null;
  error?: string;
}

type PeerCredentials = { uid: number };
type PeerSocket = Socket & {
  getPeerCredentials?: () => PeerCredentials | undefined;
  _handle?: { fd?: number; getPeerCredentials?: () => PeerCredentials | undefined };
};

function peerUidMatches(socket: PeerSocket, uid: number): boolean {
  // Stock Node exposes no portable getpeereid/SO_PEERCRED binding. Use credentials if the
  // runtime exposes them, and otherwise rely on the owned directory and socket modes.
  const handle = socket._handle;
  const peer = socket.getPeerCredentials?.() ??
    (handle?.fd !== undefined && handle.fd >= 0 ? handle.getPeerCredentials?.() : undefined);
  return peer === undefined || peer.uid === uid;
}

type ToolFrame = Extract<McpBridgeServerFrame, { kind: "ready" | "tools_changed" }>;

export class LocalMcpSocket {
  private server: Server | null = null;
  private identity: DaemonSocketIdentity | null = null;
  private socketPath: string | null = null;
  private error: string | undefined;
  private lifecycle = Promise.resolve();
  private readonly connections = new Map<Socket, Map<string, AbortController>>();
  private readonly subscribers = new Map<Socket, Promise<void>>();

  constructor(private readonly options: LocalMcpSocketOptions) {}

  status(): LocalMcpSocketStatus {
    return { ready: this.identity !== null, socketPath: this.socketPath, ...(this.error ? { error: this.error } : {}) };
  }

  start(): Promise<void> {
    this.lifecycle = this.lifecycle.then(async () => {
      if (this.server) return;
      this.error = undefined;
      try {
        await this.listen();
      } catch (error) {
        this.error = error instanceof Error ? error.message : String(error);
        await this.close();
      }
    });
    return this.lifecycle;
  }

  stop(): Promise<void> {
    this.lifecycle = this.lifecycle.then(() => this.close());
    return this.lifecycle;
  }

  async notifyToolsChanged(): Promise<void> {
    if (!this.subscribers.size) return;
    const snapshot = this.toolSnapshot();
    await Promise.all([...this.subscribers].map(([socket]) => this.queueToolFrame(socket, { v, kind: "tools_changed" }, snapshot)));
  }

  private async listen(): Promise<void> {
    const socketPath = resolveDaemonSocketPath(resolve(this.options.runtimeDir), "mcp-local.sock");
    this.socketPath = socketPath;
    const uid = process.getuid?.();
    if (uid === undefined || isDaemonNamedPipe(socketPath)) throw new Error("Local MCP requires a Unix socket");
    ensureDaemonSocketDir(socketPath, uid);
    ensureOwnedPrivateDir(dirname(socketPath), uid);

    // Publish the 0600 socket only after it listens. The daemon's endpoint publisher probes
    // an incumbent before replacing it, and libuv only owns the temporary bind name.
    const bindPath = getDaemonSocketBindPath(socketPath);
    const server = createServer((socket) => this.accept(socket, uid));
    this.server = server;
    const listening = once(server, "listening");
    server.on("error", (error) => {
      if (this.identity) {
        this.error = error.message;
        void this.stop();
      }
    });
    server.listen(bindPath);
    await listening;
    chmodSync(bindPath, 0o600);

    const published = await publishDaemonEndpoint(bindPath, socketPath, async (path) => {
      const entry = lstatSync(path, { throwIfNoEntry: false });
      if (!entry) return "missing";
      if (!entry.isSocket() || entry.uid !== uid) return "unknown";
      return probeSocketConnect(path);
    });
    if (published.status !== "published" || !published.identity) {
      throw new Error(published.status === "occupied"
        ? `Local MCP socket is already in use: ${socketPath}`
        : `Could not safely publish local MCP socket: ${socketPath}`);
    }
    this.identity = published.identity;
  }

  private async close(): Promise<void> {
    const server = this.server;
    const identity = this.identity;
    this.server = null;
    this.identity = null;
    if (this.socketPath && identity && readDaemonEndpointOwnershipState(this.socketPath, identity) === "owned") {
      try {
        // Remove our name while the listener is still live to other publishers' probes.
        unlinkSync(this.socketPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.error ??= String(error);
      }
    }
    for (const socket of this.connections.keys()) {
      this.disconnect(socket);
      socket.destroy();
    }
    if (server) await new Promise<void>((done) => server.close(() => done()));
  }

  private disconnect(socket: Socket): void {
    const inflight = this.connections.get(socket);
    this.connections.delete(socket);
    this.subscribers.delete(socket);
    if (!inflight) return;
    for (const controller of inflight.values()) controller.abort();
    inflight.clear();
  }

  private accept(socket: Socket, uid: number): void {
    socket.on("error", () => socket.destroy());
    try {
      if (!this.identity || !peerUidMatches(socket, uid) || this.options.verifyPeerUid?.(socket) === false) {
        socket.destroy();
        return;
      }
    } catch {
      socket.destroy();
      return;
    }

    const inflight = new Map<string, AbortController>();
    this.connections.set(socket, inflight);
    socket.once("close", () => this.disconnect(socket));
    const parser = createNdjsonParser((frame) => {
      if (socket.destroyed) return;
      if (!isMcpBridgeClientFrame(frame)) {
        socket.destroy();
        return;
      }
      if (frame.kind === "subscribe") {
        if (frame.profile !== undefined && frame.profile !== this.options.profile) {
          socket.destroy();
          return;
        }
        void this.queueToolFrame(socket, { v, kind: "ready", profile: this.options.profile, macLabel: this.options.macLabel }, this.toolSnapshot());
      } else if (frame.kind === "cancel") {
        const controller = inflight.get(frame.id);
        if (!controller) return;
        inflight.delete(frame.id);
        controller.abort();
        this.send(socket, { v, kind: "rpc_error", id: frame.id, code: "cancelled", message: "MCP request cancelled" });
      } else if (inflight.has(frame.id)) {
        this.send(socket, { v, kind: "rpc_error", id: frame.id, code: "bad_request", message: "Duplicate MCP bridge request ID" });
      } else {
        const controller = new AbortController();
        inflight.set(frame.id, controller);
        void this.handleRpc(socket, frame.id, frame.payload, inflight, controller);
      }
    }, () => socket.destroy(), { maxLineBytes: MCP_BRIDGE_MAX_FRAME_BYTES });
    socket.setEncoding("utf8").on("data", parser.feed);
  }

  private async toolSnapshot(): Promise<unknown[] | undefined> {
    try {
      return [...await this.options.listTools()];
    } catch {
      return undefined;
    }
  }

  private queueToolFrame(socket: Socket, frame: ToolFrame, snapshot: Promise<unknown[] | undefined>): Promise<void> {
    const sent = (this.subscribers.get(socket) ?? Promise.resolve()).then(async () => {
      const tools = await snapshot;
      this.send(socket, { ...frame, tools });
    });
    this.subscribers.set(socket, sent);
    return sent;
  }

  private async handleRpc(socket: Socket, id: string, request: unknown, inflight: Map<string, AbortController>, controller: AbortController): Promise<void> {
    let response: McpBridgeServerFrame;
    try {
      const payload = await this.options.handleJsonRpc(request, controller.signal);
      response = { v, kind: "rpc_result", id, payload: payload ?? null };
    } catch (error) {
      response = { v, kind: "rpc_error", id, code: "internal_error", message: error instanceof Error ? error.message : String(error) };
    }
    if (inflight.get(id) !== controller) return;
    inflight.delete(id);
    this.send(socket, response);
  }

  private send(socket: Socket, frame: McpBridgeServerFrame): void {
    if (socket.destroyed) return;
    try {
      socket.write(encodeNdjson(frame, MCP_BRIDGE_MAX_FRAME_BYTES));
    } catch (error) {
      if (frame.kind === "ready" || frame.kind === "tools_changed") {
        socket.write(encodeNdjson({ ...frame, tools: undefined }, MCP_BRIDGE_MAX_FRAME_BYTES));
      } else {
        const tooLarge = error instanceof NdjsonLineTooLongError;
        socket.write(encodeNdjson({ v, kind: "rpc_error", id: frame.id, code: tooLarge ? "payload_too_large" : "internal_error",
          message: tooLarge ? "MCP response exceeds the bridge frame limit" : "Cannot encode MCP response" }, MCP_BRIDGE_MAX_FRAME_BYTES));
      }
    }
  }
}
