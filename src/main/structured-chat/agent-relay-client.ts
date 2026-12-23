/**
 * Dedicated Node client for Moshi's isolated Structured Agent Relay (RFC 0005).
 *
 * Connects exclusively to the dedicated `agent-relay` Unix socket using its independent
 * `0o600` token (never the PTY `MOSHI_DAEMON` / `MOSHI_DAEMON_TOKEN_FILE` credentials).
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

const RELAY_PROTOCOL_VERSION = 1;
const CHUNK_SIZE_BYTES = 512 * 1024;
const UNIX_SOCKET_PATH_LIMIT = 100;

export interface AgentRelayEndpoint {
  socketPath: string;
  tokenPath: string;
}

export interface AgentRelaySummary {
  relayId: string;
  chatId: string;
  operationId: string;
  pid: number;
  startedAtMs: number;
  live: boolean;
  stdoutEnded: boolean;
  attached: boolean;
  ownershipGen: number;
  nextSeq: number;
  ackedSeq: number;
  unackedBytes: number;
  pendingCount: number;
  exitCode: number | null;
  exitSignal: string | null;
  handshakeMeta: Record<string, unknown>;
}

export interface AgentRelaySpawnInput {
  chatId: string;
  operationId: string;
  command: string;
  args: readonly string[];
  cwd: string;
  env?: Record<string, string>;
  idleStopSeconds?: number;
  handshakeMeta?: Record<string, unknown>;
}

export interface AgentRelaySpawnResult {
  relayId: string;
  pid: number;
  alreadyRunning: boolean;
}

export interface AgentRelayAttachResult {
  relayId: string;
  attachmentId: string;
  ownershipGen: number;
  live: boolean;
  stdoutEnded: boolean;
  replayEndSeq: number;
  ackedSeq: number;
  truncated: boolean;
  exitCode: number | null;
  exitSignal: string | null;
  handshakeMeta: Record<string, unknown>;
  pendingRequests: string[];
}

export interface AgentRelayFrame {
  relayId: string;
  seq: number;
  line: string;
}

export interface AgentRelayExit {
  relayId: string;
  code: number | null;
  signal: string | null;
}

export class AgentRelayRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AgentRelayRpcError";
  }
}

function shaPrefix(input: string, len: number): string {
  return createHash("sha256").update(input).digest("hex").slice(0, len);
}

/**
 * Computes the exact isolated `agent-relay` socket & token paths matching Rust `Paths::new`.
 */
export function resolveAgentRelayEndpoint(runtimeDir: string, daemonVersion: string): AgentRelayEndpoint {
  const safeVersion = daemonVersion.replace(/[^A-Za-z0-9.+_-]/gu, "_");
  const baseName = `moshi-v1-${safeVersion}`;
  const relayDir = path.resolve(runtimeDir, "agent-relay");
  const sockName = `${baseName}-relay.sock`;
  const preferred = path.join(relayDir, sockName);
  let socketPath = preferred;
  if (Buffer.byteLength(preferred) > UNIX_SOCKET_PATH_LIMIT) {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const shortDir = path.join(tmpdir(), `moshi-d-${uid}`, shaPrefix(relayDir, 12));
    const relocated = path.join(shortDir, sockName);
    socketPath = Buffer.byteLength(relocated) <= UNIX_SOCKET_PATH_LIMIT
      ? relocated
      : path.join(shortDir, `s-${shaPrefix(sockName, 16)}.sock`);
  }
  return {
    socketPath,
    tokenPath: path.join(relayDir, `${baseName}.token`),
  };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class AgentRelayClient {
  private socket?: net.Socket;
  private connecting?: Promise<void>;
  private buffer = "";
  private nextId = 0;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly frameListeners = new Map<string, Set<(frame: AgentRelayFrame) => void>>();
  private readonly exitListeners = new Map<string, Set<(exit: AgentRelayExit) => void>>();
  private closed = false;

  constructor(private readonly resolveEndpoint: () => Promise<AgentRelayEndpoint | undefined> | AgentRelayEndpoint | undefined) {}

  get connected(): boolean {
    return Boolean(this.socket && !this.socket.destroyed && !this.closed);
  }

  onFrame(relayId: string, listener: (frame: AgentRelayFrame) => void): () => void {
    const set = this.frameListeners.get(relayId) ?? new Set();
    set.add(listener);
    this.frameListeners.set(relayId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.frameListeners.delete(relayId);
    };
  }

  onExit(relayId: string, listener: (exit: AgentRelayExit) => void): () => void {
    const set = this.exitListeners.get(relayId) ?? new Set();
    set.add(listener);
    this.exitListeners.set(relayId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.exitListeners.delete(relayId);
    };
  }

  async connect(timeoutMs = 5_000): Promise<void> {
    if (this.connected) return;
    if (this.connecting) return this.connecting;
    const run = (async () => {
      const endpoint = await this.resolveEndpoint();
      if (!endpoint) throw new AgentRelayRpcError("UNAVAILABLE", "Agent relay endpoint is not configured");
      const token = (await readFile(endpoint.tokenPath, "utf8")).trim();
      if (!token) throw new AgentRelayRpcError("UNAVAILABLE", "Agent relay token is empty");

      const socket = net.createConnection({ path: endpoint.socketPath });
      socket.setEncoding("utf8");

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          socket.off("error", onError);
          socket.off("data", onHandshakeData);
          if (err) {
            socket.destroy();
            reject(err);
          } else {
            resolve();
          }
        };
        const timer = setTimeout(() => finish(new AgentRelayRpcError("TIMEOUT", "Agent relay handshake timed out")), timeoutMs);
        let handshakeBuf = "";
        const onError = (error: Error): void => finish(error);
        const onHandshakeData = (chunk: string): void => {
          handshakeBuf += chunk;
          const nl = handshakeBuf.indexOf("\n");
          if (nl === -1) return;
          const line = handshakeBuf.slice(0, nl).trim();
          const rest = handshakeBuf.slice(nl + 1);
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.type === "relay.hello_ok") {
              this.closed = false;
              this.socket = socket;
              this.buffer = rest;
              this.attachSocketListeners(socket);
              if (this.buffer) this.drainBuffer();
              finish();
              return;
            }
            finish(new AgentRelayRpcError(
              typeof msg.code === "string" ? msg.code : "PERMISSION_DENIED",
              typeof msg.message === "string" ? msg.message : "Agent relay rejected hello",
            ));
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
          }
        };
        socket.on("error", onError);
        socket.on("data", onHandshakeData);
        socket.once("connect", () => {
          const hello = JSON.stringify({ type: "relay.hello", version: RELAY_PROTOCOL_VERSION, token });
          socket.write(`${hello}\n`);
        });
      });
    })();
    this.connecting = run;
    try {
      await run;
    } finally {
      if (this.connecting === run) this.connecting = undefined;
    }
  }

  close(): void {
    this.closed = true;
    const sock = this.socket;
    this.socket = undefined;
    this.failAllPending(new AgentRelayRpcError("DISCONNECTED", "Agent relay client closed"));
    sock?.destroy();
  }

  async list(timeoutMs = 5_000): Promise<AgentRelaySummary[]> {
    const res = await this.rpc<{ relays: AgentRelaySummary[] }>("relay.list", {}, timeoutMs);
    return Array.isArray(res?.relays) ? res.relays : [];
  }

  async spawn(input: AgentRelaySpawnInput, timeoutMs = 15_000): Promise<AgentRelaySpawnResult> {
    return this.rpc<AgentRelaySpawnResult>("relay.spawn", input, timeoutMs);
  }

  async attach(relayId: string, fromSeq = 0, timeoutMs = 15_000): Promise<AgentRelayAttachResult> {
    return this.rpc<AgentRelayAttachResult>("relay.attach", { relayId, fromSeq }, timeoutMs);
  }

  async detach(relayId: string, attachmentId: string, timeoutMs = 5_000): Promise<void> {
    await this.rpc("relay.detach", { relayId, attachmentId }, timeoutMs);
  }

  async writeLine(relayId: string, attachmentId: string, payload: string, timeoutMs = 30_000): Promise<void> {
    const streamId = randomBytes(8).toString("hex");
    if (payload.length <= CHUNK_SIZE_BYTES) {
      await this.rpc("relay.write_chunk", {
        relayId,
        attachmentId,
        streamId,
        chunkIndex: 0,
        data: payload,
        eof: true,
      }, timeoutMs);
      return;
    }
    let chunkIndex = 0;
    for (let offset = 0; offset < payload.length; offset += CHUNK_SIZE_BYTES) {
      const end = Math.min(offset + CHUNK_SIZE_BYTES, payload.length);
      await this.rpc("relay.write_chunk", {
        relayId,
        attachmentId,
        streamId,
        chunkIndex,
        data: payload.slice(offset, end),
        eof: end >= payload.length,
      }, timeoutMs);
      chunkIndex += 1;
    }
  }

  async ack(relayId: string, attachmentId: string, seq: number, timeoutMs = 5_000): Promise<number> {
    const res = await this.rpc<{ ackedSeq: number }>("relay.ack", { relayId, attachmentId, seq }, timeoutMs);
    return res.ackedSeq;
  }

  async setMeta(relayId: string, attachmentId: string, handshakeMeta: Record<string, unknown>, timeoutMs = 5_000): Promise<void> {
    await this.rpc("relay.set_meta", { relayId, attachmentId, handshakeMeta }, timeoutMs);
  }

  async stop(relayId: string, graceMs = 2_000, timeoutMs = 5_000): Promise<void> {
    await this.rpc("relay.stop", { relayId, graceMs }, timeoutMs);
  }

  private async rpc<T = unknown>(method: string, params: unknown, timeoutMs: number): Promise<T> {
    await this.connect(Math.min(timeoutMs, 5_000));
    const socket = this.socket;
    if (!socket || socket.destroyed) {
      throw new AgentRelayRpcError("DISCONNECTED", "Agent relay socket is not connected");
    }
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgentRelayRpcError("TIMEOUT", `Agent relay ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  private attachSocketListeners(socket: net.Socket): void {
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      this.drainBuffer();
    });
    socket.on("close", () => {
      if (this.socket === socket) this.socket = undefined;
      this.failAllPending(new AgentRelayRpcError("DISCONNECTED", "Agent relay connection closed"));
    });
    socket.on("error", () => {
      if (this.socket === socket) this.socket = undefined;
      this.failAllPending(new AgentRelayRpcError("DISCONNECTED", "Agent relay connection errored"));
    });
  }

  private drainBuffer(): void {
    while (true) {
      const nl = this.buffer.indexOf("\n");
      if (nl === -1) break;
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (msg.type === "relay.response" && typeof msg.id === "number") {
        const waiter = this.pending.get(msg.id);
        if (!waiter) continue;
        this.pending.delete(msg.id);
        if (msg.ok === true) {
          waiter.resolve(msg.result);
        } else {
          const err = (msg.error && typeof msg.error === "object" ? msg.error : {}) as Record<string, unknown>;
          waiter.reject(new AgentRelayRpcError(
            typeof err.code === "string" ? err.code : "ERROR",
            typeof err.message === "string" ? err.message : "Agent relay RPC failed",
            err,
          ));
        }
        continue;
      }
      if (msg.type === "relay.frame" && typeof msg.relayId === "string" && typeof msg.seq === "number" && typeof msg.line === "string") {
        const listeners = this.frameListeners.get(msg.relayId);
        if (listeners) {
          const frame: AgentRelayFrame = { relayId: msg.relayId, seq: msg.seq, line: msg.line };
          for (const listener of [...listeners]) listener(frame);
        }
        continue;
      }
      if (msg.type === "relay.exit" && typeof msg.relayId === "string") {
        const listeners = this.exitListeners.get(msg.relayId);
        if (listeners) {
          const exit: AgentRelayExit = {
            relayId: msg.relayId,
            code: typeof msg.code === "number" ? msg.code : null,
            signal: typeof msg.signal === "string" ? msg.signal : null,
          };
          for (const listener of [...listeners]) listener(exit);
        }
      }
    }
  }

  private failAllPending(error: Error): void {
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }
}
