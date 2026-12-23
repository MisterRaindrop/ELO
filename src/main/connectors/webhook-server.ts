// This HTTP listener binds loopback by default. Opting into LAN exposes it on every IPv4
// interface and requires authentication in headers. Use a trusted network or an HTTPS tunnel.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { networkInterfaces } from "node:os";
import {
  WEBHOOK_HOOK_ID_PATTERN,
  WEBHOOK_LIMITS,
  WEBHOOK_PATH_PREFIX,
  type WebhookServerSettings,
  type WebhookServerStatus,
} from "../../shared/bot-connectors";

export interface WebhookRequest {
  hookId: string;
  /** From `Authorization: Bearer`, `X-Moshi-Webhook-Secret`, `X-Gitlab-Token` or a legacy loopback path. */
  secret: string | null;
  /** Provider hooks reject any path credential, even when a valid provider header is also sent. */
  hasPathSecret?: boolean;
  /** Lower-case names, as received (the receiver scrubs them before keeping any). */
  headers: Record<string, string>;
  contentType: string | null;
  body: Buffer;
}

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
  retryAfter?: number;
}

export interface WebhookReceiver {
  receive(request: WebhookRequest): Promise<WebhookResponse> | WebhookResponse;
}

export interface WebhookServerOptions {
  now?: () => number;
  /** This Mac's IPv4 addresses on its networks, for the LAN addresses the page lists. */
  lanAddresses?: () => string[];
  log?: (message: string, error?: unknown) => void;
}

function defaultLanAddresses(): string[] {
  return Object.values(networkInterfaces()).flatMap((entries) => (entries ?? [])
    .filter((entry) => entry.family === "IPv4" && !entry.internal)
    .map((entry) => entry.address));
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(", ") : value;
}

/** The secret a caller sent, wherever it put it. */
export function requestSecret(headers: Record<string, string>, pathSecret: string | undefined): string | null {
  const bearer = /^Bearer\s+(\S+)\s*$/iu.exec(headers.authorization ?? "")?.[1];
  const value = bearer ?? headers["x-moshi-webhook-secret"] ?? headers["x-gitlab-token"] ?? pathSecret;
  return value && value.length <= 200 ? value.trim() : null;
}

export class WebhookServer {
  private server?: Server;
  private settings?: WebhookServerSettings;
  private boundPort: number | null = null;
  private error: string | null = null;
  private rejected: Array<{ at: number; peer: string }> = [];
  private readonly pending = new Map<string, number>();
  private pendingTotal = 0;
  /** Starts and stops run one at a time, in the order asked, so the last one asked is what holds. */
  private changes: Promise<unknown> = Promise.resolve();

  constructor(private readonly receiver: WebhookReceiver, private readonly options: WebhookServerOptions = {}) {}

  status(): WebhookServerStatus {
    const settings = this.settings ?? { enabled: false, lan: false, port: 0 };
    const listening = Boolean(this.server?.listening);
    const port = this.boundPort ?? settings.port;
    const hosts = listening ? ["127.0.0.1", ...(settings.lan ? (this.options.lanAddresses ?? defaultLanAddresses)() : [])] : [];
    return { settings, listening, addresses: hosts.map((host) => `http://${host}:${port}`), error: this.error };
  }

  /** Starts, moves or stops the listener to match `settings`, after any change already asked for. */
  apply(settings: WebhookServerSettings): Promise<WebhookServerStatus> {
    return this.serialize(() => this.applyNow(settings));
  }

  stop(): Promise<void> {
    return this.serialize(() => this.stopNow());
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.changes.then(work, work);
    this.changes = next.catch(() => undefined);
    return next;
  }

  private async applyNow(settings: WebhookServerSettings): Promise<WebhookServerStatus> {
    const same = this.settings && this.server?.listening && this.settings.enabled === settings.enabled && this.settings.lan === settings.lan && this.settings.port === settings.port;
    this.settings = { ...settings };
    if (same) return this.status();
    await this.close();
    this.error = null;
    if (!settings.enabled) return this.status();
    const { lan } = settings;
    const server = createServer((request, response) => { void this.handle(request, response, lan); });
    // Slow callers can't hold a connection open.
    server.requestTimeout = 15_000;
    server.headersTimeout = 10_000;
    server.keepAliveTimeout = 5_000;
    server.maxHeadersCount = WEBHOOK_LIMITS.maxHeaders;
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen({ port: settings.port, host: lan ? "0.0.0.0" : "127.0.0.1" }, () => {
          server.off("error", reject);
          resolve();
        });
      });
      server.on("error", (error) => this.options.log?.("Webhook 监听出错", error));
      this.server = server;
      const address = server.address();
      this.boundPort = address && typeof address === "object" ? address.port : settings.port;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      this.error = code === "EADDRINUSE" ? `端口 ${settings.port} 已被占用，换一个端口再试。`
        : code === "EACCES" ? `没有权限监听端口 ${settings.port}。`
          : `Webhook 监听没有启动：${error instanceof Error ? error.message : String(error)}`;
      server.close();
    }
    return this.status();
  }

  private async stopNow(): Promise<void> {
    await this.close();
    if (this.settings) this.settings = { ...this.settings, enabled: false };
  }

  private async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundPort = null;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
  }

  private admitRejection(peer: string, loopback: boolean): boolean {
    const now = this.options.now?.() ?? Date.now();
    this.rejected = this.rejected.filter((request) => now - request.at < 60_000);
    const perPeer = loopback ? WEBHOOK_LIMITS.rejectedLoopbackPerMinute : WEBHOOK_LIMITS.rejectedPerPeerPerMinute;
    if (this.rejected.length >= WEBHOOK_LIMITS.rejectedPerMinute ||
        this.rejected.filter((request) => request.peer === peer).length >= perPeer) return false;
    this.rejected.push({ at: now, peer });
    return true;
  }

  private reserveVerification(peer: string, loopback: boolean): (() => void) | undefined {
    const count = this.pending.get(peer) ?? 0;
    const perPeer = loopback ? WEBHOOK_LIMITS.pendingVerificationLoopback : WEBHOOK_LIMITS.pendingVerificationPerPeer;
    if (this.pendingTotal >= WEBHOOK_LIMITS.pendingVerification || count >= perPeer) return;
    this.pending.set(peer, count + 1);
    this.pendingTotal += 1;
    return () => {
      const count = this.pending.get(peer)!;
      if (count === 1) this.pending.delete(peer);
      else this.pending.set(peer, count - 1);
      this.pendingTotal -= 1;
    };
  }

  private async handle(request: IncomingMessage, response: ServerResponse, lan: boolean): Promise<void> {
    // A proxy can put all providers behind this one peer. Forwarded addresses are caller input.
    const address = request.socket?.remoteAddress ?? "unknown";
    const loopback = address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
    const peer = loopback ? "loopback" : address;
    const reply = (status: number, body: Record<string, unknown>, extra: Record<string, string> = {}): void => {
      if (response.headersSent) return;
      const text = JSON.stringify(body);
      response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "content-length": Buffer.byteLength(text), ...extra });
      response.end(text);
    };
    const limited = (seconds: number): void => reply(429, { error: "too_many_requests" }, { "retry-after": String(seconds), connection: "close" });
    const rejectIngress = (status: number, body: Record<string, unknown>, extra?: Record<string, string>): void => {
      if (this.admitRejection(peer, loopback)) reply(status, body, extra);
      else limited(60);
    };
    let releaseVerification: (() => void) | undefined;
    try {
      const path = (request.url ?? "").split("?")[0] ?? "";
      const parts = path.startsWith(WEBHOOK_PATH_PREFIX) ? path.slice(WEBHOOK_PATH_PREFIX.length).split("/") : [];
      const hookId = parts[0] ?? "";
      if (!WEBHOOK_HOOK_ID_PATTERN.test(hookId) || parts.length > 2) return rejectIngress(404, { error: "not_found" });
      if (request.method !== "POST") return rejectIngress(405, { error: "method_not_allowed" }, { allow: "POST" });
      // Credential-bearing URLs can be retained by proxies or request logs.
      if (lan && parts.length === 2) return rejectIngress(401, { error: "path_credentials_disabled" }, { connection: "close" });
      const declared = Number(request.headers["content-length"] ?? 0);
      if (Number.isFinite(declared) && declared > WEBHOOK_LIMITS.maxBodyBytes) {
        return rejectIngress(413, { error: "payload_too_large", limitBytes: WEBHOOK_LIMITS.maxBodyBytes }, { connection: "close" });
      }
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(request.headers)) {
        const text = headerText(value);
        if (text !== undefined) headers[name.toLowerCase()] = text;
      }
      const pathSecret = parts[1] ? safeDecode(parts[1]) : undefined;
      const secret = requestSecret(headers, pathSecret);
      if (!secret && !/^sha256=[a-fA-F0-9]{64}$/u.test(headers["x-hub-signature-256"] ?? "")) {
        return rejectIngress(401, { error: "unauthorized" }, { connection: "close" });
      }
      releaseVerification = this.reserveVerification(peer, loopback);
      if (!releaseVerification) return limited(1);
      const body = await readBody(request, WEBHOOK_LIMITS.maxBodyBytes);
      if (!body) {
        rejectIngress(413, { error: "payload_too_large", limitBytes: WEBHOOK_LIMITS.maxBodyBytes }, { connection: "close" });
        request.destroy();
        return;
      }
      const result = await this.receiver.receive({
        hookId,
        hasPathSecret: parts.length === 2,
        secret,
        headers,
        contentType: headers["content-type"] ?? null,
        body,
      });
      if (result.status === 401) return rejectIngress(result.status, result.body);
      reply(result.status, result.body, result.retryAfter === undefined ? {} : { "retry-after": String(result.retryAfter) });
    } catch {
      // Receiver and Keychain errors can contain caller material or credentials.
      this.options.log?.("Webhook 调用处理失败 / Webhook request failed");
      reply(500, { error: "internal_error" });
    } finally {
      releaseVerification?.();
    }
  }
}

function safeDecode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

/** The body, or null once it passes `limit` bytes. */
function readBody(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    request.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    request.on("error", (error) => { if (!done) { done = true; reject(error); } });
  });
}
