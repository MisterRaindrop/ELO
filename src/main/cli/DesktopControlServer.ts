import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { dirname, join, resolve } from "node:path";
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

export class DesktopControlHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "DesktopControlHttpError";
  }
}

export type DesktopInboxAction = "read" | "unread" | "settle" | "unsettle" | "archive";

export interface DesktopControlHandlers {
  worktree: {
    list(input: { hostId?: string; repoPath?: string }): Promise<unknown>;
    create(input: {
      hostId?: string;
      repoPath: string;
      branchName: string;
      baseRef?: string;
      targetPath?: string;
    }): Promise<unknown>;
    remove(input: { hostId?: string; repoPath: string; worktreePath: string; force?: boolean }): Promise<unknown>;
  };
  session: {
    list(input: { hostId?: string }): Promise<unknown>;
    start(input: {
      hostId?: string;
      cwd: string;
      agent?: string;
      name?: string;
      model?: string;
      prompt?: string;
      checkout?: "direct" | "worktree";
      branchName?: string;
      taskName?: string;
    }): Promise<unknown>;
    stop(input: { sessionId: string }): Promise<unknown>;
    delete(input: { sessionId: string }): Promise<unknown>;
  };
  terminal: {
    list(input: { hostId?: string }): Promise<unknown>;
    read(input: { sessionId: string; lines?: number }): Promise<unknown>;
    send(input: { sessionId: string; text: string; submit?: boolean }): Promise<unknown>;
  };
  browser: {
    list(): Promise<unknown>;
    open(input: { url: string; id?: string }): Promise<unknown>;
    inspect?(input: { id?: string }): Promise<unknown>;
    screenshot(input: { id?: string }): Promise<unknown>;
    diagnostics(input: { id?: string }): Promise<unknown>;
  };
  inbox: {
    list(input: { bucket?: string; unreadOnly?: boolean }): Promise<unknown>;
    action(input: {
      action: DesktopInboxAction;
      threadKey?: string;
      eventId?: string;
      hostId?: string;
      all?: boolean;
    }): Promise<unknown>;
  };
  chat: {
    list(input: { daily?: boolean }): Promise<unknown>;
    read(input: { chatId: string; daily?: boolean; limit?: number }): Promise<unknown>;
    send(input: { chatId?: string; message: string; daily?: boolean; model?: string }): Promise<unknown>;
    stop(input: { chatId: string; daily?: boolean }): Promise<unknown>;
  };
}

export interface DesktopControlDiscoveryRecord {
  pid: number;
  version: string;
  profile: string;
  socketPath?: string;
  url?: string;
  token: string;
}

export interface DesktopControlServerOptions {
  dataDirectory: string;
  profile: string;
  version: string;
  handlers: DesktopControlHandlers;
  platform?: NodeJS.Platform;
  verifyPeerUid?: (socket: Socket) => boolean;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/iu;
const VALID_INBOX_ACTIONS = new Set<DesktopInboxAction>(["read", "unread", "settle", "unsettle", "archive"]);

type PeerCredentials = { uid: number };
type PeerSocket = Socket & {
  getPeerCredentials?: () => PeerCredentials | undefined;
  _handle?: { fd?: number; getPeerCredentials?: () => PeerCredentials | undefined };
};

function peerUidMatches(socket: PeerSocket, uid: number): boolean {
  const handle = socket._handle;
  const peer =
    socket.getPeerCredentials?.() ??
    (handle?.fd !== undefined && handle.fd >= 0 ? handle.getPeerCredentials?.() : undefined);
  return peer === undefined || peer.uid === uid;
}

/**
 * Ensures executable `0755` local CLI launchers (`elo` and `moshi`) exist in `<dataDirectory>/bin/`.
 */
export function ensureLocalCliLaunchers(
  dataDirectory: string,
  cliPath: string,
  execPath: string = process.execPath,
): { eloPath: string; moshiPath: string } {
  const binDir = join(dataDirectory, "bin");
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const quote = (value: string): string => `'${value.replace(/'/gu, "'\\''")}'`;
  const isElectron = Boolean((process.versions as Record<string, string | undefined>).electron);
  const runnerLine = isElectron
    ? `ELECTRON_RUN_AS_NODE=1 exec ${quote(execPath)} ${quote(cliPath)} "$@"`
    : `exec ${quote(execPath)} ${quote(cliPath)} "$@"`;
  const body = `#!/bin/sh\nset -eu\n${runnerLine}\n`;

  const eloPath = join(binDir, "elo");
  const moshiPath = join(binDir, "moshi");
  for (const target of [eloPath, moshiPath]) {
    writeFileSync(target, body, { mode: 0o755 });
    if (process.platform !== "win32") {
      chmodSync(target, 0o755);
    }
  }
  return { eloPath, moshiPath };
}

/**
 * App-wide local Desktop Control Server for the `elo` headless CLI.
 *
 * Security posture (matching `LocalMcpSocket` + `ControlServer`):
 * - POSIX (macOS/Linux): HTTP/1.1 over a `0600` Unix domain socket inside a `0700` owned directory,
 *   published atomically via `publishDaemonEndpoint`, plus constant-time 32-byte Bearer token check.
 * - Windows (`win32`): HTTP/1.1 over `127.0.0.1:0` with loopback Host check + constant-time Bearer token.
 * - Rejects any request carrying an `Origin` header (anti-CSRF / anti-DNS-rebinding).
 * - Writes `0600` discovery metadata to `<dataDirectory>/cli-control.json` and removes it cleanly on stop.
 */
export class DesktopControlServer {
  readonly discoveryPath: string;
  private readonly platform: NodeJS.Platform;
  private server: Server | null = null;
  private identity: DaemonSocketIdentity | null = null;
  private socketPath: string | null = null;
  private url: string | null = null;
  private token = "";
  private tokenBuffer = Buffer.alloc(0);
  private lifecycle = Promise.resolve();

  constructor(private readonly options: DesktopControlServerOptions) {
    this.discoveryPath = join(resolve(options.dataDirectory), "cli-control.json");
    this.platform = options.platform ?? process.platform;
  }

  get isRunning(): boolean {
    return this.server !== null;
  }

  endpoint(): DesktopControlDiscoveryRecord | null {
    if (!this.server || !this.token) return null;
    return {
      pid: process.pid,
      version: this.options.version,
      profile: this.options.profile,
      ...(this.socketPath ? { socketPath: this.socketPath } : {}),
      ...(this.url ? { url: this.url } : {}),
      token: this.token,
    };
  }

  start(): Promise<DesktopControlDiscoveryRecord> {
    const next = this.lifecycle.then(async () => {
      if (this.server) {
        const current = this.endpoint();
        if (current) return current;
      }
      try {
        return await this.listen();
      } catch (error) {
        await this.close();
        throw error;
      }
    });
    this.lifecycle = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  stop(): Promise<void> {
    this.lifecycle = this.lifecycle.then(() => this.close());
    return this.lifecycle;
  }

  private async listen(): Promise<DesktopControlDiscoveryRecord> {
    const token = randomBytes(32).toString("base64url");
    this.token = token;
    this.tokenBuffer = Buffer.from(token, "utf8");

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.server = server;

    if (this.platform === "win32") {
      this.socketPath = null;
      this.identity = null;
      const port = await listenLoopback(server);
      this.url = `http://127.0.0.1:${port}`;
    } else {
      const uid = process.getuid?.();
      if (uid === undefined) {
        throw new Error("POSIX DesktopControlServer requires process.getuid()");
      }
      const runtimeDir = join(resolve(this.options.dataDirectory), "cli-run");
      const socketPath = resolveDaemonSocketPath(runtimeDir, "elo-control.sock");
      if (isDaemonNamedPipe(socketPath)) {
        throw new Error("Expected a Unix domain socket path on POSIX");
      }
      ensureDaemonSocketDir(socketPath, uid);
      ensureOwnedPrivateDir(dirname(socketPath), uid);

      server.on("connection", (socket) => {
        try {
          if (!peerUidMatches(socket as PeerSocket, uid) || this.options.verifyPeerUid?.(socket) === false) {
            socket.destroy();
          }
        } catch {
          socket.destroy();
        }
      });

      const bindPath = getDaemonSocketBindPath(socketPath);
      const listening = once(server, "listening");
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
        throw new Error(
          published.status === "occupied"
            ? `Desktop control socket is already in use: ${socketPath}`
            : `Could not safely publish desktop control socket: ${socketPath}`,
        );
      }
      this.socketPath = socketPath;
      this.url = null;
      this.identity = published.identity;
    }

    const record: DesktopControlDiscoveryRecord = {
      pid: process.pid,
      version: this.options.version,
      profile: this.options.profile,
      ...(this.socketPath ? { socketPath: this.socketPath } : {}),
      ...(this.url ? { url: this.url } : {}),
      token: this.token,
    };
    this.writeDiscoveryFile(record);
    return record;
  }

  private async close(): Promise<void> {
    const server = this.server;
    const identity = this.identity;
    const socketPath = this.socketPath;
    const token = this.token;
    this.server = null;
    this.identity = null;
    this.socketPath = null;
    this.url = null;
    this.token = "";
    this.tokenBuffer = Buffer.alloc(0);

    this.removeDiscoveryFile(token);

    if (socketPath && identity && readDaemonEndpointOwnershipState(socketPath, identity) === "owned") {
      try {
        unlinkSync(socketPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          // Best-effort cleanup on shutdown.
        }
      }
    }

    if (server) {
      await new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections?.();
      });
    }
  }

  private writeDiscoveryFile(record: DesktopControlDiscoveryRecord): void {
    const dir = dirname(this.discoveryPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.discoveryPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    if (this.platform !== "win32") {
      chmodSync(tmpPath, 0o600);
    }
    renameSync(tmpPath, this.discoveryPath);
  }

  private removeDiscoveryFile(expectedToken: string): void {
    if (!expectedToken) return;
    try {
      const raw = readFileSync(this.discoveryPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<DesktopControlDiscoveryRecord>;
      if (parsed.pid !== process.pid || parsed.token !== expectedToken) return;
      unlinkSync(this.discoveryPath);
    } catch {
      // File already missing or replaced by another process.
    }
  }

  private authenticate(request: IncomingMessage): boolean {
    if (!this.tokenBuffer.length) return false;
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
    const candidate = Buffer.from(header.slice(7).trim(), "utf8");
    return candidate.length === this.tokenBuffer.length && timingSafeEqual(candidate, this.tokenBuffer);
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      // Block browser-originated requests and enforce loopback Host when listening over TCP.
      if (request.headers.origin) {
        sendJson(response, 403, { ok: false, error: "Forbidden origin." });
        return;
      }
      if (this.url) {
        const host = request.headers.host ?? "";
        if (!LOOPBACK_HOST_PATTERN.test(host)) {
          sendJson(response, 403, { ok: false, error: "Forbidden host." });
          return;
        }
      }

      if (!this.authenticate(request)) {
        sendJson(response, 401, { ok: false, error: "Unauthorized: invalid or missing control token." });
        return;
      }

      const parsedUrl = new URL(request.url ?? "/", "http://localhost");
      const pathname = parsedUrl.pathname;
      const method = (request.method ?? "GET").toUpperCase();

      const result = await this.dispatch(method, pathname, parsedUrl.searchParams, request);
      sendJson(response, 200, { ok: true, result });
    } catch (error) {
      if (error instanceof DesktopControlHttpError) {
        sendJson(response, error.statusCode, { ok: false, error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 500, { ok: false, error: message });
    }
  }

  private async dispatch(
    method: string,
    pathname: string,
    query: URLSearchParams,
    request: IncomingMessage,
  ): Promise<unknown> {
    const { handlers } = this.options;

    if (pathname === "/v1/desktop/ping") {
      assertMethod(method, "GET");
      return {
        status: "ok",
        pid: process.pid,
        version: this.options.version,
        profile: this.options.profile,
        transport: this.socketPath ? "unix" : "http",
      };
    }

    // --- Worktree ---
    if (pathname === "/v1/desktop/worktree/list") {
      assertMethod(method, "GET");
      const hostId = optionalQuery(query, "hostId");
      const repoPath = optionalQuery(query, "repoPath");
      return handlers.worktree.list({
        ...(hostId ? { hostId } : {}),
        ...(repoPath ? { repoPath } : {}),
      });
    }
    if (pathname === "/v1/desktop/worktree/create") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const repoPath = requireString(body.repoPath, "repoPath");
      const branchName = requireString(body.branchName, "branchName");
      const hostId = optionalString(body.hostId, "hostId");
      const baseRef = optionalString(body.baseRef, "baseRef");
      const targetPath = optionalString(body.targetPath, "targetPath");
      return handlers.worktree.create({
        repoPath,
        branchName,
        ...(hostId ? { hostId } : {}),
        ...(baseRef ? { baseRef } : {}),
        ...(targetPath ? { targetPath } : {}),
      });
    }
    if (pathname === "/v1/desktop/worktree/remove") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const repoPath = requireString(body.repoPath, "repoPath");
      const worktreePath = requireString(body.worktreePath, "worktreePath");
      const hostId = optionalString(body.hostId, "hostId");
      const force = optionalBoolean(body.force, "force");
      return handlers.worktree.remove({
        repoPath,
        worktreePath,
        ...(hostId ? { hostId } : {}),
        ...(force !== undefined ? { force } : {}),
      });
    }

    // --- Session ---
    if (pathname === "/v1/desktop/session/list") {
      assertMethod(method, "GET");
      const hostId = optionalQuery(query, "hostId");
      return handlers.session.list({ ...(hostId ? { hostId } : {}) });
    }
    if (pathname === "/v1/desktop/session/start") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const cwd = requireString(body.cwd, "cwd");
      const hostId = optionalString(body.hostId, "hostId");
      const agent = optionalString(body.agent, "agent");
      const name = optionalString(body.name, "name");
      const model = optionalString(body.model, "model");
      const prompt = optionalString(body.prompt, "prompt");
      const branchName = optionalString(body.branchName, "branchName");
      const taskName = optionalString(body.taskName, "taskName");
      let checkout: "direct" | "worktree" | undefined;
      if (body.checkout !== undefined) {
        if (body.checkout !== "direct" && body.checkout !== "worktree") {
          throw new DesktopControlHttpError(400, 'checkout must be "direct" or "worktree".');
        }
        checkout = body.checkout;
      }
      return handlers.session.start({
        cwd,
        ...(hostId ? { hostId } : {}),
        ...(agent ? { agent } : {}),
        ...(name ? { name } : {}),
        ...(model ? { model } : {}),
        ...(prompt ? { prompt } : {}),
        ...(checkout ? { checkout } : {}),
        ...(branchName ? { branchName } : {}),
        ...(taskName ? { taskName } : {}),
      });
    }
    if (pathname === "/v1/desktop/session/stop") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      return handlers.session.stop({ sessionId: requireString(body.sessionId, "sessionId") });
    }
    if (pathname === "/v1/desktop/session/delete") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      return handlers.session.delete({ sessionId: requireString(body.sessionId, "sessionId") });
    }

    // --- Terminal ---
    if (pathname === "/v1/desktop/terminal/list") {
      assertMethod(method, "GET");
      const hostId = optionalQuery(query, "hostId");
      return handlers.terminal.list({ ...(hostId ? { hostId } : {}) });
    }
    if (pathname === "/v1/desktop/terminal/read") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const sessionId = requireString(body.sessionId, "sessionId");
      const lines = optionalPositiveInt(body.lines, "lines", 2_000);
      return handlers.terminal.read({ sessionId, ...(lines !== undefined ? { lines } : {}) });
    }
    if (pathname === "/v1/desktop/terminal/send") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const sessionId = requireString(body.sessionId, "sessionId");
      if (typeof body.text !== "string" || body.text.length === 0) {
        throw new DesktopControlHttpError(400, "text must be a non-empty string.");
      }
      const submit = optionalBoolean(body.submit, "submit");
      return handlers.terminal.send({
        sessionId,
        text: body.text,
        ...(submit !== undefined ? { submit } : {}),
      });
    }

    // --- Browser ---
    if (pathname === "/v1/desktop/browser/list") {
      assertMethod(method, "GET");
      return handlers.browser.list();
    }
    if (pathname === "/v1/desktop/browser/open") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const url = requireString(body.url, "url");
      const id = optionalString(body.id, "id");
      return handlers.browser.open({ url, ...(id ? { id } : {}) });
    }
    if (pathname === "/v1/desktop/browser/inspect") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request, true);
      const id = optionalString(body.id, "id");
      if (handlers.browser.inspect) {
        return handlers.browser.inspect({ ...(id ? { id } : {}) });
      }
      return handlers.browser.diagnostics({ ...(id ? { id } : {}) });
    }
    if (pathname === "/v1/desktop/browser/screenshot") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request, true);
      const id = optionalString(body.id, "id");
      return handlers.browser.screenshot({ ...(id ? { id } : {}) });
    }
    if (pathname === "/v1/desktop/browser/diagnostics") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request, true);
      const id = optionalString(body.id, "id");
      return handlers.browser.diagnostics({ ...(id ? { id } : {}) });
    }

    // --- Inbox ---
    if (pathname === "/v1/desktop/inbox/list") {
      assertMethod(method, "GET");
      const bucket = optionalQuery(query, "bucket");
      const unreadRaw = optionalQuery(query, "unreadOnly");
      const unreadOnly = unreadRaw === "true" || unreadRaw === "1";
      return handlers.inbox.list({
        ...(bucket ? { bucket } : {}),
        ...(unreadRaw !== undefined ? { unreadOnly } : {}),
      });
    }
    if (pathname === "/v1/desktop/inbox/action") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const action = requireString(body.action, "action") as DesktopInboxAction;
      if (!VALID_INBOX_ACTIONS.has(action)) {
        throw new DesktopControlHttpError(
          400,
          'action must be one of "read", "unread", "settle", "unsettle", or "archive".',
        );
      }
      const threadKey = optionalString(body.threadKey, "threadKey");
      const eventId = optionalString(body.eventId, "eventId");
      const hostId = optionalString(body.hostId, "hostId");
      const all = optionalBoolean(body.all, "all");
      if (!all && !threadKey) {
        throw new DesktopControlHttpError(400, "threadKey is required unless all: true.");
      }
      return handlers.inbox.action({
        action,
        ...(threadKey ? { threadKey } : {}),
        ...(eventId ? { eventId } : {}),
        ...(hostId ? { hostId } : {}),
        ...(all !== undefined ? { all } : {}),
      });
    }

    // --- Chat ---
    if (pathname === "/v1/desktop/chat/list") {
      assertMethod(method, "GET");
      const dailyRaw = optionalQuery(query, "daily");
      const daily = dailyRaw === "true" || dailyRaw === "1";
      return handlers.chat.list({ ...(dailyRaw !== undefined ? { daily } : {}) });
    }
    if (pathname === "/v1/desktop/chat/read") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const chatId = requireString(body.chatId, "chatId");
      const daily = optionalBoolean(body.daily, "daily");
      const limit = optionalPositiveInt(body.limit, "limit", 500);
      return handlers.chat.read({
        chatId,
        ...(daily !== undefined ? { daily } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    }
    if (pathname === "/v1/desktop/chat/send") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const message = requireString(body.message, "message");
      const chatId = optionalString(body.chatId, "chatId");
      const daily = optionalBoolean(body.daily, "daily");
      const model = optionalString(body.model, "model");
      if (!daily && !chatId) {
        throw new DesktopControlHttpError(400, "chatId is required for workspace structured chat.");
      }
      return handlers.chat.send({
        message,
        ...(chatId ? { chatId } : {}),
        ...(daily !== undefined ? { daily } : {}),
        ...(model ? { model } : {}),
      });
    }
    if (pathname === "/v1/desktop/chat/stop") {
      assertMethod(method, "POST");
      const body = await readJsonObject(request);
      const chatId = requireString(body.chatId, "chatId");
      const daily = optionalBoolean(body.daily, "daily");
      return handlers.chat.stop({
        chatId,
        ...(daily !== undefined ? { daily } : {}),
      });
    }

    throw new DesktopControlHttpError(404, `Unknown desktop control endpoint: ${pathname}`);
  }
}

function assertMethod(actual: string, expected: "GET" | "POST"): void {
  if (actual !== expected) {
    throw new DesktopControlHttpError(405, `Method not allowed; expected ${expected}.`);
  }
}

function optionalQuery(query: URLSearchParams, name: string): string | undefined {
  const value = query.get(name)?.trim();
  return value ? value : undefined;
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "" || value.includes("\0")) {
    throw new DesktopControlHttpError(400, `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.includes("\0")) {
    throw new DesktopControlHttpError(400, `${field} must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") {
    throw new DesktopControlHttpError(400, `${field} must be a boolean.`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) {
    throw new DesktopControlHttpError(400, `${field} must be an integer between 1 and ${max}.`);
  }
  return value;
}

async function readJsonObject(request: IncomingMessage, allowEmpty = false): Promise<Record<string, unknown>> {
  const raw = await readBody(request);
  if (raw.trim() === "") {
    if (allowEmpty) return {};
    throw new DesktopControlHttpError(400, "Request body must be a JSON object.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new DesktopControlHttpError(400, "Invalid JSON request body.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DesktopControlHttpError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new DesktopControlHttpError(413, "Request body too large."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  if (response.writableEnded) return;
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      resolvePort((server.address() as AddressInfo).port);
    });
  });
}
