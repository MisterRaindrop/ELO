import { Agent } from "node:https";
import { isIP } from "node:net";
import WebSocket, { type RawData } from "ws";
import type { MobileRelaySettings, RelayConnectionTest, RelayState } from "../../../shared/mobile-settings";
import { isFingerprint } from "../mobile-persistence";
import { validServerId } from "./identity";
import { respondRelayNoise, type RelayKind } from "./noise-nk";
import { createRelayWebSocket, PinnedTLSAgent, type RelayWebSocketOptions } from "./pinned-tls-agent";
import { StreamMuxSession } from "./stream-mux";

export interface RelayConnectionConfig { url: string; serverId: string; serverSecret: string; fingerprint?: string }
export interface RelayAllowlist {
  devices: Array<{ deviceId: string; tokenHash: string; expiresAt: string }>;
  pairing?: { hash: string; expiresAt: string };
}
export interface RelaySessionMetadata { connectionId: string; deviceId?: string; kind: RelayKind }

export function validateRelaySettings(input: unknown): MobileRelaySettings & { serverSecret?: string } {
  if (!input || typeof input !== "object") throw new Error("自建中继设置无效");
  const { enabled, url, serverId: rawServerId, fingerprint: rawFingerprint, serverSecret: rawServerSecret } = input as Record<string, unknown>;
  const serverId = typeof rawServerId === "string" ? rawServerId.trim() : rawServerId;
  const fingerprint = typeof rawFingerprint === "string" ? rawFingerprint.trim().toLowerCase() : rawFingerprint;
  const serverSecret = typeof rawServerSecret === "string" ? rawServerSecret.trim() : rawServerSecret;
  if (typeof enabled !== "boolean" || typeof url !== "string" || url.length > 2048
      || (serverId !== undefined && serverId !== "" && !validServerId(serverId))
      || (fingerprint !== undefined && fingerprint !== "" && !isFingerprint(fingerprint))
      || (serverSecret !== undefined && serverSecret !== "" &&
          (typeof serverSecret !== "string" || !/^[!-~]{1,512}$/.test(serverSecret)))) {
    throw new Error("请检查中继 URL、Server ID、TLS 指纹和 Server Secret");
  }
  const address = url.trim();
  if (enabled || address) {
    let endpoint: URL;
    try { endpoint = new URL(address); } catch { throw new Error("请输入有效的 wss:// 中继地址"); }
    if (!/^wss:\/\/[^/?#]+/i.test(address) || /^wss:\/\/[^/?#]*@/i.test(address) || endpoint.protocol !== "wss:" || !endpoint.hostname || endpoint.username || endpoint.password
        || endpoint.href.includes("?") || endpoint.href.includes("#") || endpoint.port === "0") {
      throw new Error("中继地址必须使用 wss://，且不能包含凭据、查询参数或片段");
    }
    if (isIP(endpoint.hostname.replace(/^\[|\]$/g, "")) && !fingerprint) throw new Error("IP 中继必须填写 TLS 证书 SHA-256 指纹");
    return { enabled, url: endpoint.href, ...(serverId ? { serverId } : {}), ...(fingerprint ? { fingerprint } : {}),
      ...(serverSecret ? { serverSecret } : {}) };
  }
  return { enabled, url: address, ...(serverId ? { serverId } : {}), ...(fingerprint ? { fingerprint } : {}),
    ...(serverSecret ? { serverSecret } : {}) };
}

function agentFor(fingerprint?: string): Agent {
  return fingerprint ? new PinnedTLSAgent(fingerprint) : new Agent({ minVersion: "TLSv1.3", ALPNProtocols: ["http/1.1"], maxCachedSessions: 0 });
}
function dial(
  config: RelayConnectionConfig, agent: Agent, params?: Record<string, string>, options?: RelayWebSocketOptions,
): WebSocket {
  const endpoint = new URL(config.url);
  endpoint.search = new URLSearchParams({ v: "1", role: "server", serverId: config.serverId, ...params }).toString();
  return createRelayWebSocket(endpoint, agent, { Authorization: `Bearer ${config.serverSecret}` }, options);
}
function parseControl(raw: RawData, binary: boolean): Record<string, unknown> {
  if (binary || !Buffer.isBuffer(raw)) throw new Error("中继控制消息格式无效");
  const event = JSON.parse(raw.toString());
  if (!event || typeof event !== "object" || Array.isArray(event)) throw new Error("中继控制消息格式无效");
  return event;
}
const validGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const validKind = (value: unknown): value is RelayKind => value === "interactive" || value === "bulk" || value === "video";
const send = (socket: WebSocket, data: string | Buffer) => new Promise<void>((resolve, reject) => {
  socket.send(data, (error) => error ? reject(error) : resolve());
});
function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message === "Relay TLS fingerprint mismatch") return "中继 TLS 证书指纹不匹配";
  if (message === "Unexpected server response: 401") return "中继拒绝了 Server Secret";
  if (message === "Unexpected server response: 404") return "中继找不到此 Server ID 或 WebSocket 路径";
  return "无法连接中继，请检查地址、证书和服务状态";
}
const RETRYABLE_DATA_ERRORS = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNABORTED",
  "http-429",
  "http-502",
  "http-503",
  "http-504",
  "tls-handshake-timeout",
  "tls-closed-during-handshake",
  "dial-connect-timeout",
]);

function describeRelayError(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  const code = (error as NodeJS.ErrnoException).code;
  const httpStatus = /^Unexpected server response: (\d{3})$/.exec(error.message)?.[1];
  if (httpStatus) return `http-${httpStatus}`;
  if (error.message === "Relay TLS fingerprint mismatch") return "tls-fingerprint-mismatch";
  if (error.message === "Relay TLS handshake timed out") return "tls-handshake-timeout";
  if (error.message === "Relay TLS closed during handshake") return "tls-closed-during-handshake";
  if (error.message === "Relay data dial connect timed out") return "dial-connect-timeout";
  if (error.message === "Expected binary relay message") return "non-binary-frame";
  if (typeof code === "string" && /^[A-Z0-9_]{2,32}$/.test(code)) return code;
  return error.name || "Error";
}
function isRetryableDataError(error: unknown): boolean {
  return RETRYABLE_DATA_ERRORS.has(describeRelayError(error));
}
const shortConnectionId = (connectionId: string): string => connectionId.slice(0, 8);

export async function testRelayConnection(config: RelayConnectionConfig): Promise<RelayConnectionTest> {
  const started = performance.now();
  let agent: Agent | undefined;
  let socket: WebSocket | undefined;
  try {
    const validated = validateRelaySettings({ ...config, enabled: true });
    if (!validated.serverId || !validated.serverSecret) return { ok: false, error: "请填写 Server ID 和 Server Secret" };
    agent = agentFor(validated.fingerprint);
    const ws = socket = dial({ ...validated, serverId: validated.serverId, serverSecret: validated.serverSecret }, agent, { role: "probe" });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout")), 10_000).unref();
      ws.once("close", () => { clearTimeout(timer); reject(new Error("closed")); });
      ws.on("error", (error) => { clearTimeout(timer); reject(error); });
      ws.once("message", (raw, binary) => {
        clearTimeout(timer);
        try {
          const event = parseControl(raw, binary);
          if (event.type !== "hello_ack" || !validGeneration(event.controlGen)) throw new Error("invalid hello");
          resolve();
        } catch (error) { reject(error); }
      });
    });
    return { ok: true, latencyMs: Math.round(performance.now() - started) };
  } catch (error) {
    return { ok: false, error: safeError(error) };
  } finally {
    if (socket?.readyState === WebSocket.OPEN) {
      const open = socket;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { open.terminate(); resolve(); }, 500).unref();
        open.once("close", () => { clearTimeout(timer); resolve(); });
        open.close();
      });
    } else if (socket?.readyState === WebSocket.CONNECTING) socket.terminate();
    agent?.destroy();
  }
}

interface Control {
  socket: WebSocket;
  gen?: number;
  revision: number;
  tail: Promise<void>;
  lastPong: number;
  heartbeat?: NodeJS.Timeout;
  ping?: NodeJS.Timeout;
  wakeProbe?: NodeJS.Timeout;
  helloTimer?: NodeJS.Timeout;
  ack?: { revision: number; finish(error?: Error): void };
}
const MAX_DATA_CONNECTIONS = 32;
const DATA_HANDSHAKE_TIMEOUT_MS = 8_000;
const DATA_FIRST_DIAL_TIMEOUT_MS = 3_500;
const DATA_RETRY_DELAY_MS = 250;
const DATA_RETRY_CUTOFF_MS = 6_000;

interface DataEntry {
  gen: number;
  socket: WebSocket;
  abortController?: AbortController;
  metadata: RelaySessionMetadata;
  startedAt: number;
  attempt: number;
  deadline: NodeJS.Timeout;
  connectTimer?: NodeJS.Timeout;
  retryTimer?: NodeJS.Timeout;
  closed: boolean;
  session?: StreamMuxSession;
}

export class RelayTransport {
  private readonly agent: Agent;
  private control?: Control;
  private data = new Map<string, DataEntry>();
  private retry?: NodeJS.Timeout;
  private backoff = 500;
  private stopped = true;
  state: RelayState = "off";
  error?: string;

  constructor(private readonly config: RelayConnectionConfig, private readonly privateKey: Buffer,
    private readonly allowlist: () => RelayAllowlist,
    private readonly attach: (session: StreamMuxSession, metadata: RelaySessionMetadata) => void) {
    this.agent = agentFor(config.fingerprint);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  wake(retryNow = true): void {
    if (this.stopped) return;
    const control = this.control;
    if (control) {
      // Handshakes have their own timeout. A wake/network notification alone
      // says nothing about the health of an established data session.
      if (this.state !== "connected" || control.gen === undefined || control.wakeProbe) return;
      const failed = () => {
        if (this.control !== control || control.wakeProbe !== probe) return;
        this.dropControl(control);
        this.reconnect("中继心跳失败");
      };
      const probe = setTimeout(failed, 5_000).unref();
      control.wakeProbe = probe;
      if (control.socket.readyState !== WebSocket.OPEN) return failed();
      control.socket.ping((error?: Error) => { if (error) failed(); });
      return;
    }
    // Repeated notifications must not bypass the jittered retry timer.
    if (!retryNow && this.retry) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    this.backoff = 500;
    this.error = undefined;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    if (this.control) this.dropControl(this.control);
    this.agent.destroy();
    this.state = "off";
  }

  syncAllowlist(requireConnection = false): Promise<void> {
    const control = this.control;
    if (control?.gen === undefined) {
      return requireConnection ? Promise.reject(new Error("中继尚未连接")) : Promise.resolve();
    }
    const update = control.tail.then(() => this.sendAllowlist(control));
    control.tail = update;
    return update.catch((error: Error) => {
      if (this.control === control) {
        this.dropControl(control);
        this.reconnect("中继白名单同步失败");
      }
      throw error;
    });
  }

  disconnectDevice(deviceId: string): void {
    for (const entry of this.data.values()) {
      if (!entry.metadata.deviceId || entry.metadata.deviceId === deviceId) this.closeData(entry, true);
    }
  }

  disconnectAll(revoked = false): void {
    for (const entry of this.data.values()) this.closeData(entry, revoked);
  }

  private connect(): void {
    this.state = this.error ? "reconnecting" : "connecting";
    const socket = dial(this.config, this.agent);
    const control = this.control = { socket, revision: 0, tail: Promise.resolve(), lastPong: Date.now() } as Control;
    const fail = (message: string, detail?: string) => {
      if (this.control !== control) return;
      console.warn("[relay] control connection failed", {
        gen: control.gen ?? null,
        reason: detail ?? message,
      });
      this.dropControl(control);
      this.reconnect(message);
    };
    control.helloTimer = setTimeout(() => fail("中继握手超时", "hello-timeout"), 10_000).unref();
    socket.on("pong", () => {
      clearTimeout(control.wakeProbe);
      control.wakeProbe = undefined;
      control.lastPong = Date.now();
    });
    socket.on("error", (error) => fail(safeError(error), describeRelayError(error)));
    socket.once("close", (code) => fail("中继连接已断开", typeof code === "number" ? `close-${code}` : "closed"));
    socket.on("message", (raw, binary) => {
      if (this.control !== control) return;
      try {
        const event = parseControl(raw, binary);
        if (event.type === "hello_ack" && control.gen === undefined && validGeneration(event.controlGen)) {
          clearTimeout(control.helloTimer);
          control.gen = event.controlGen;
          control.lastPong = Date.now();
          control.heartbeat = setInterval(() => {
            if (!control.wakeProbe && Date.now() - control.lastPong >= 35_000) fail("中继心跳超时");
          }, 1_000).unref();
          control.ping = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) socket.ping((error?: Error) => { if (error) fail("中继心跳失败"); });
          }, 15_000).unref();
          void this.syncAllowlist().then(() => {
            if (this.control !== control) return;
            this.state = "connected";
            this.error = undefined;
            this.backoff = 500;
          }).catch(() => {});
        } else if (event.type === "allowlist_ack" && event.controlGen === control.gen && control.gen !== undefined) {
          const ack = control.ack;
          if (ack && event.revision === ack.revision) ack.finish();
        } else if (event.type === "connected" && event.controlGen === control.gen && control.gen !== undefined
            && typeof event.connectionId === "string" && /^[a-f0-9]{32}$/.test(event.connectionId) && validKind(event.kind)
            && validServerId(event.deviceId)) {
          this.openData(control.gen, { connectionId: event.connectionId, kind: event.kind, deviceId: event.deviceId });
        }
      } catch { fail("中继控制消息无效"); }
    });
  }

  private sendAllowlist(control: Control): Promise<void> {
    if (this.control !== control || control.socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("中继连接已断开"));
    const revision = ++control.revision;
    const message = JSON.stringify({ type: "allowlist_set", controlGen: control.gen, revision, ...this.allowlist() });
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        if (control.ack?.revision === revision) control.ack = undefined;
        if (error) reject(error); else resolve();
      };
      const timer = setTimeout(() => finish(new Error("中继白名单确认超时")), 5_000).unref();
      control.ack = { revision, finish };
      void send(control.socket, message).catch(finish);
    });
  }

  private dropControl(control: Control): void {
    this.control = undefined;
    clearTimeout(control.helloTimer);
    clearTimeout(control.wakeProbe);
    clearInterval(control.heartbeat);
    clearInterval(control.ping);
    control.ack?.finish(new Error("中继连接已断开"));
    control.socket.terminate();
    this.disconnectAll();
  }

  private reconnect(message: string): void {
    if (this.stopped) return;
    this.state = "reconnecting";
    this.error = message;
    this.retry = setTimeout(() => {
      this.retry = undefined;
      if (!this.stopped && !this.control) this.connect();
    }, this.backoff * (1 + Math.random() * 0.2)).unref();
    this.backoff = Math.min(this.backoff * 2, 15_000);
  }

  private openData(gen: number, metadata: RelaySessionMetadata): void {
    if (this.data.has(metadata.connectionId)) return;
    if (this.data.size >= MAX_DATA_CONNECTIONS) {
      console.warn("[relay] data connection cap reached", {
        conn: shortConnectionId(metadata.connectionId),
        kind: metadata.kind,
        gen,
        active: this.data.size,
      });
      return;
    }
    const startedAt = performance.now();
    const abortController = new AbortController();
    const entry: DataEntry = {
      gen,
      abortController,
      socket: dial(this.config, this.agent, { connectionId: metadata.connectionId, controlGen: String(gen) }, {
        handshakeTimeout: DATA_FIRST_DIAL_TIMEOUT_MS,
        signal: abortController.signal,
      }),
      metadata,
      startedAt,
      attempt: 1,
      closed: false,
      deadline: setTimeout(() => {
        console.warn("[relay] data handshake timed out", {
          conn: shortConnectionId(metadata.connectionId),
          kind: metadata.kind,
          gen,
          attempt: entry.attempt,
          elapsedMs: Math.round(performance.now() - entry.startedAt),
        });
        this.closeData(entry);
      }, DATA_HANDSHAKE_TIMEOUT_MS).unref(),
    };
    this.data.set(metadata.connectionId, entry);
    this.attachDataSocket(entry, entry.socket, 1);
  }

  private dialDataRetry(entry: DataEntry): void {
    if (entry.closed || this.stopped || this.control?.gen !== entry.gen
        || (performance.now() - entry.startedAt) >= DATA_RETRY_CUTOFF_MS) {
      this.cleanupData(entry);
      return;
    }
    entry.attempt = 2;
    const abortController = new AbortController();
    entry.abortController = abortController;
    const remainingMs = Math.max(500, Math.ceil(DATA_HANDSHAKE_TIMEOUT_MS - (performance.now() - entry.startedAt)));
    const socket = dial(this.config, this.agent, {
      connectionId: entry.metadata.connectionId,
      controlGen: String(entry.gen),
    }, { handshakeTimeout: remainingMs, signal: abortController.signal });
    entry.socket = socket;
    this.attachDataSocket(entry, socket, 2);
  }

  private attachDataSocket(entry: DataEntry, socket: WebSocket, attempt: number): void {
    let opened = false;
    let connectTimedOut = false;
    let dialError: unknown;
    socket.once("open", () => {
      if (entry.socket !== socket) return;
      opened = true;
      entry.abortController = undefined;
      clearTimeout(entry.connectTimer);
      entry.connectTimer = undefined;
    });
    if (attempt === 1 && socket.readyState === WebSocket.CONNECTING) {
      entry.connectTimer = setTimeout(() => {
        entry.connectTimer = undefined;
        if (entry.closed || entry.socket !== socket || opened || entry.session) return;
        connectTimedOut = true;
        dialError = new Error("Relay data dial connect timed out");
        console.warn("[relay] data dial connect timed out", {
          conn: shortConnectionId(entry.metadata.connectionId),
          kind: entry.metadata.kind,
          gen: entry.gen,
          attempt,
          elapsedMs: Math.round(performance.now() - entry.startedAt),
        });
        entry.abortController?.abort();
        entry.abortController = undefined;
        socket.terminate();
      }, DATA_FIRST_DIAL_TIMEOUT_MS).unref();
    }
    socket.once("close", (code) => {
      if (entry.socket !== socket) return;
      clearTimeout(entry.connectTimer);
      entry.connectTimer = undefined;
      if (!entry.closed && !opened && !entry.session && dialError !== undefined && attempt === 1
          && isRetryableDataError(dialError) && !this.stopped && this.control?.gen === entry.gen
          && (performance.now() - entry.startedAt) < DATA_RETRY_CUTOFF_MS) {
        entry.retryTimer = setTimeout(() => {
          entry.retryTimer = undefined;
          this.dialDataRetry(entry);
        }, DATA_RETRY_DELAY_MS).unref();
        return;
      }
      if (!entry.session && dialError === undefined && !entry.closed) {
        console.warn("[relay] data socket closed before handshake", {
          conn: shortConnectionId(entry.metadata.connectionId),
          kind: entry.metadata.kind,
          gen: entry.gen,
          attempt,
          code: typeof code === "number" ? code : null,
          elapsedMs: Math.round(performance.now() - entry.startedAt),
        });
      }
      this.cleanupData(entry);
    });
    socket.on("error", (error) => {
      if (entry.closed || entry.socket !== socket) return;
      clearTimeout(entry.connectTimer);
      entry.connectTimer = undefined;
      if (connectTimedOut) return;
      dialError = error;
      console.warn("[relay] data dial failed", {
        conn: shortConnectionId(entry.metadata.connectionId),
        kind: entry.metadata.kind,
        gen: entry.gen,
        attempt,
        reason: describeRelayError(error),
        elapsedMs: Math.round(performance.now() - entry.startedAt),
      });
      if (entry.session) this.closeData(entry);
      else socket.terminate();
    });
    socket.on("message", (raw, binary) => {
      if (entry.closed || entry.socket !== socket || socket.readyState !== WebSocket.OPEN) return;
      try {
        if (!binary || !Buffer.isBuffer(raw)) throw new Error("Expected binary relay message");
        if (entry.session) { entry.session.receive(raw); return; }
        const handshake = respondRelayNoise(this.privateKey, this.config.serverId, entry.metadata.kind, raw);
        clearTimeout(entry.deadline);
        clearTimeout(entry.connectTimer);
        entry.connectTimer = undefined;
        entry.abortController = undefined;
        entry.session = new StreamMuxSession("responder", handshake.transport, {
          send: (data) => send(socket, data),
          close: () => {
            if (socket.readyState !== WebSocket.CLOSING && socket.readyState !== WebSocket.CLOSED) socket.terminate();
          },
        });
        this.attach(entry.session, entry.metadata);
        void send(socket, handshake.message).catch((error) => {
          console.warn("[relay] data handshake reply send failed", {
            conn: shortConnectionId(entry.metadata.connectionId),
            kind: entry.metadata.kind,
            gen: entry.gen,
            attempt,
            reason: describeRelayError(error),
          });
          this.closeData(entry);
        });
      } catch (error) {
        console.warn("[relay] data handshake failed", {
          conn: shortConnectionId(entry.metadata.connectionId),
          kind: entry.metadata.kind,
          gen: entry.gen,
          attempt,
          reason: describeRelayError(error),
          elapsedMs: Math.round(performance.now() - entry.startedAt),
        });
        this.closeData(entry);
      }
    });
  }

  private cleanupData(entry: DataEntry): void {
    clearTimeout(entry.deadline);
    clearTimeout(entry.connectTimer);
    entry.connectTimer = undefined;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    entry.abortController?.abort();
    entry.abortController = undefined;
    if (this.data.get(entry.metadata.connectionId) === entry) this.data.delete(entry.metadata.connectionId);
    const session = entry.session;
    entry.session = undefined;
    session?.close();
  }

  private closeData(entry: DataEntry, revoked = false): void {
    entry.closed = true;
    clearTimeout(entry.deadline);
    clearTimeout(entry.connectTimer);
    entry.connectTimer = undefined;
    clearTimeout(entry.retryTimer);
    entry.retryTimer = undefined;
    entry.abortController?.abort();
    entry.abortController = undefined;
    if (this.data.get(entry.metadata.connectionId) === entry) this.data.delete(entry.metadata.connectionId);
    const session = entry.session;
    entry.session = undefined;
    if (revoked && entry.socket.readyState === WebSocket.OPEN) {
      // Send 4401 before closing StreamMuxSession so its transport close callback
      // observes readyState === CLOSING and does not terminate() over the close frame.
      entry.socket.close(4401);
      session?.close();
    } else {
      session?.close();
      entry.socket.terminate();
    }
  }
}
