import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type {
  AutopilotFinding,
  RunVerificationRecord,
  SubWorkerRecord,
} from "../../shared/autopilot-contracts";
import type { Language } from "../../shared/contracts";
import { autopilotClassifyRisk, autopilotReadOnlyCommandVerdict } from "./read-only-policy";

export interface SpawnWorkerRequest {
  backend?: string;
  prompt: string;
  readOnly?: boolean;
  worktree?: boolean;
}

export interface AskDecisionRequest {
  title: string;
  question: string;
  options?: string[];
  allowCustom?: boolean;
}

export interface AddFindingRequest {
  severity: "high" | "medium" | "low";
  title: string;
  file?: string;
  line?: number;
  evidence: string;
  reproduced?: boolean;
}

export interface BrowserControlRequest {
  action: "open" | "inspect" | "screenshot";
  url?: string;
}

export interface ControlServerHandlers {
  status(runId: string): Promise<Record<string, unknown>>;
  spawnWorker(runId: string, depth: number, req: SpawnWorkerRequest): Promise<SubWorkerRecord>;
  waitWorker(runId: string, workerId: string, timeoutMs?: number): Promise<SubWorkerRecord>;
  ask(runId: string, req: AskDecisionRequest): Promise<{ decisionId: string; answer: string }>;
  verify(runId: string, commands?: string[], readOnly?: boolean): Promise<RunVerificationRecord>;
  addFinding(runId: string, req: AddFindingRequest): Promise<AutopilotFinding>;
  browser(runId: string, req: BrowserControlRequest): Promise<unknown>;
}

/** Per-run scoped credentials for talking to the local ControlServer. */
export interface ControlGrant {
  url: string;
  token: string;
  runId: string;
  depth: number;
  readOnly: boolean;
  workerId?: string;
  revoke(): void;
}

/** Optional typed error handlers may throw to return a specific HTTP status code. */
export class ControlHttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ControlHttpError";
  }
}

interface StoredGrant {
  id: string;
  runId: string;
  token: string;
  tokenBuffer: Buffer;
  depth: number;
  readOnly: boolean;
  workerId?: string;
}

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOST_PATTERN = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i;
const VALID_SEVERITIES = new Set<AddFindingRequest["severity"]>(["high", "medium", "low"]);
const VALID_BROWSER_ACTIONS = new Set<BrowserControlRequest["action"]>([
  "open",
  "inspect",
  "screenshot",
]);

/**
 * Local-only HTTP control server for Moshi Autopilot IDE (`127.0.0.1:0`).
 *
 * Every request is authenticated with a per-run scoped bearer token verified via
 * constant-time `timingSafeEqual`. Read-only grants are enforced at the HTTP boundary
 * so read-only runs cannot spawn write-capable sub-workers.
 */
export class ControlServer {
  private server?: Server;
  private boundPort = 0;
  private readonly grants = new Map<string, StoredGrant>();

  constructor(
    private readonly handlers: ControlServerHandlers,
    private readonly getLanguage?: () => Language | undefined,
  ) {}

  async start(): Promise<number> {
    if (this.server) return this.boundPort;
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    this.boundPort = await listenLoopback(server);
    this.server = server;
    return this.boundPort;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.boundPort = 0;
    this.grants.clear();
    if (!server) return;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
      server.closeAllConnections?.();
    });
  }

  get isRunning(): boolean {
    return this.server !== undefined;
  }

  get port(): number {
    return this.boundPort;
  }

  get url(): string {
    return this.server ? `http://127.0.0.1:${this.boundPort}` : "";
  }

  issueGrant(runId: string, depth = 0, readOnly = false, workerId?: string): ControlGrant {
    if (!this.server) {
      throw new Error("ControlServer is not running; call start() before issueGrant().");
    }
    const trimmedRunId = runId.trim();
    if (!trimmedRunId) {
      throw new Error("runId must be a non-empty string.");
    }
    if (!Number.isInteger(depth) || depth < 0) {
      throw new Error("depth must be a non-negative integer.");
    }
    const trimmedWorkerId = workerId?.trim() || undefined;

    const id = randomBytes(12).toString("base64url");
    const token = randomBytes(32).toString("base64url");
    const entry: StoredGrant = {
      id,
      runId: trimmedRunId,
      token,
      tokenBuffer: Buffer.from(token, "utf8"),
      depth,
      readOnly,
      ...(trimmedWorkerId ? { workerId: trimmedWorkerId } : {}),
    };
    this.grants.set(id, entry);

    return {
      url: this.url,
      token,
      runId: trimmedRunId,
      depth,
      readOnly,
      ...(trimmedWorkerId ? { workerId: trimmedWorkerId } : {}),
      revoke: () => {
        this.grants.delete(id);
      },
    };
  }

  revokeRun(runId: string): void {
    for (const [id, grant] of this.grants.entries()) {
      if (grant.runId === runId) {
        this.grants.delete(id);
      }
    }
  }

  revokeWorker(workerId: string): void {
    const trimmed = workerId.trim();
    if (!trimmed) return;
    for (const [id, grant] of this.grants.entries()) {
      if (grant.workerId === trimmed) {
        this.grants.delete(id);
      }
    }
  }

  revokeGrant(token: string): void {
    const trimmed = token.trim();
    if (!trimmed) return;
    const candidate = Buffer.from(trimmed, "utf8");
    for (const [id, grant] of this.grants.entries()) {
      if (
        candidate.length === grant.tokenBuffer.length &&
        timingSafeEqual(candidate, grant.tokenBuffer)
      ) {
        this.grants.delete(id);
      }
    }
  }

  activeGrantCount(runId?: string): number {
    if (runId === undefined) return this.grants.size;
    let count = 0;
    for (const grant of this.grants.values()) {
      if (grant.runId === runId) count += 1;
    }
    return count;
  }

  private authenticate(request: IncomingMessage): StoredGrant | undefined {
    const header = request.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) {
      return undefined;
    }
    const token = header.slice(7).trim();
    if (!token) return undefined;

    const candidate = Buffer.from(token, "utf8");
    let matched: StoredGrant | undefined;
    for (const grant of this.grants.values()) {
      if (
        candidate.length === grant.tokenBuffer.length &&
        timingSafeEqual(candidate, grant.tokenBuffer)
      ) {
        matched = grant;
      }
    }
    return matched;
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    try {
      // Block browser-originated requests and DNS rebinding (allow loopback Host on any port for SSH -R tunnels).
      const host = request.headers.host ?? "";
      if (request.headers.origin || !LOOPBACK_HOST_PATTERN.test(host)) {
        sendJson(response, 403, { ok: false, error: "Forbidden host or origin." });
        return;
      }

      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = (request.method ?? "GET").toUpperCase();

      const grant = this.authenticate(request);
      if (!grant) {
        sendJson(response, 401, { ok: false, error: "Unauthorized: invalid or revoked run token." });
        return;
      }

      if (pathname === "/v1/status") {
        if (method !== "GET") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected GET." });
          return;
        }
        const result = await this.handlers.status(grant.runId);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      if (pathname === "/v1/worker/spawn") {
        if (method !== "POST") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected POST." });
          return;
        }
        const body = await readJsonObject(request);
        const req = parseSpawnWorkerRequest(body);
        if (grant.readOnly && req.readOnly !== true) {
          sendJson(response, 403, {
            ok: false,
            error: "Read-only run cannot spawn a write-capable sub-worker; set readOnly: true.",
          });
          return;
        }
        const result = await this.handlers.spawnWorker(grant.runId, grant.depth, req);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      if (pathname === "/v1/worker/wait") {
        if (method !== "POST") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected POST." });
          return;
        }
        const body = await readJsonObject(request);
        const { workerId, timeoutMs } = parseWaitWorkerRequest(body);
        const result = await this.handlers.waitWorker(grant.runId, workerId, timeoutMs);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      if (pathname === "/v1/ask") {
        if (method !== "POST") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected POST." });
          return;
        }
        const body = await readJsonObject(request);
        const req = parseAskRequest(body);
        const result = await this.handlers.ask(grant.runId, req);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      if (pathname === "/v1/verify") {
        if (method !== "POST") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected POST." });
          return;
        }
        const body = await readJsonObject(request, true);
        const commands = parseVerifyCommands(body);
        if (commands) {
          for (const cmd of commands) {
            if (autopilotClassifyRisk(cmd) === "hard_floor") {
              throw new ControlHttpError(403, `Verify command blocked by hard-floor policy: ${cmd}`);
            }
            if (grant.readOnly) {
              const verdict = autopilotReadOnlyCommandVerdict(cmd, this.getLanguage?.());
              if (!verdict.allowed) {
                throw new ControlHttpError(
                  403,
                  `Read-only run cannot execute verify command "${cmd}": ${verdict.reason}`,
                );
              }
            }
          }
        }
        const result = await this.handlers.verify(grant.runId, commands, grant.readOnly);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      if (pathname === "/v1/finding/add") {
        if (method !== "POST") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected POST." });
          return;
        }
        const body = await readJsonObject(request);
        const req = parseAddFindingRequest(body);
        const result = await this.handlers.addFinding(grant.runId, req);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      if (pathname === "/v1/browser") {
        if (method !== "POST") {
          sendJson(response, 405, { ok: false, error: "Method not allowed; expected POST." });
          return;
        }
        const body = await readJsonObject(request);
        const req = parseBrowserRequest(body);
        const result = await this.handlers.browser(grant.runId, req);
        sendJson(response, 200, { ok: true, result });
        return;
      }

      sendJson(response, 404, { ok: false, error: `Unknown endpoint: ${pathname}` });
    } catch (error) {
      if (error instanceof ControlHttpError) {
        sendJson(response, error.statusCode, { ok: false, error: error.message });
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      sendJson(response, 500, { ok: false, error: message });
    }
  }
}

/**
 * Builds argv-safe SSH remote port forwarding flags (`-R`) to expose the local
 * `ControlServer` exclusively on `127.0.0.1` of a remote SSH host.
 */
export function sshReverseTunnelArgs(
  localPort: number,
  remotePort?: number,
): { remotePort: number; args: string[] } {
  assertValidPort(localPort, "localPort");
  const resolvedRemotePort =
    remotePort !== undefined ? assertValidPort(remotePort, "remotePort") : randomInt(30_000, 60_000);
  return {
    remotePort: resolvedRemotePort,
    args: [
      "-R",
      `127.0.0.1:${resolvedRemotePort}:127.0.0.1:${localPort}`,
      "-o",
      "ExitOnForwardFailure=yes",
    ],
  };
}

/**
 * Builds the environment variables injected into a local or SSH-forwarded Agent process
 * so it can invoke the standalone `moshi` CLI against this run's scoped control grant.
 */
export function agentCliEnv(
  grant: ControlGrant,
  cliPath: string,
  remotePort?: number,
): Record<string, string> {
  const apiUrl =
    remotePort !== undefined
      ? `http://127.0.0.1:${assertValidPort(remotePort, "remotePort")}`
      : grant.url;
  return {
    MOSHI_API_URL: apiUrl,
    MOSHI_RUN_TOKEN: grant.token,
    MOSHI_RUN_ID: grant.runId,
    MOSHI_CLI_COMMAND: cliPath,
  };
}

function assertValidPort(port: number, label: string): number {
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new RangeError(`${label} must be an integer between 1 and 65535.`);
  }
  return port;
}

function listenLoopback(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once("error", onError);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", onError);
      const address = server.address() as AddressInfo | null;
      if (!address) {
        reject(new Error("ControlServer failed to bind an ephemeral port."));
        return;
      }
      resolve(address.port);
    });
  });
}

function sendJson(response: ServerResponse, statusCode: number, payload: unknown): void {
  if (response.writableEnded) return;
  response
    .writeHead(statusCode, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    })
    .end(JSON.stringify(payload));
}

async function readJsonObject(
  request: IncomingMessage,
  allowEmpty = false,
): Promise<Record<string, unknown>> {
  const raw = await readBody(request);
  if (raw.trim() === "") {
    if (allowEmpty) return {};
    throw new ControlHttpError(400, "Request body must be a JSON object.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ControlHttpError(400, "Invalid JSON in request body.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ControlHttpError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let rejected = false;

    request.on("data", (chunk: Buffer) => {
      if (rejected) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        rejected = true;
        reject(new ControlHttpError(413, "Request body exceeds 2 MiB limit."));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!rejected) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", (error) => {
      if (!rejected) reject(error);
    });
  });
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new ControlHttpError(400, `Field "${field}" must be a non-empty string.`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new ControlHttpError(400, `Field "${field}" must be a string.`);
  }
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new ControlHttpError(400, `Field "${field}" must be a boolean.`);
  }
  return value;
}

function parseSpawnWorkerRequest(body: Record<string, unknown>): SpawnWorkerRequest {
  const prompt = requireNonEmptyString(body.prompt, "prompt");
  const backend = optionalString(body.backend, "backend");
  const readOnly = optionalBoolean(body.readOnly, "readOnly");
  const worktree = optionalBoolean(body.worktree, "worktree");
  return {
    prompt,
    ...(backend !== undefined ? { backend } : {}),
    ...(readOnly !== undefined ? { readOnly } : {}),
    ...(worktree !== undefined ? { worktree } : {}),
  };
}

function parseWaitWorkerRequest(body: Record<string, unknown>): {
  workerId: string;
  timeoutMs?: number;
} {
  const workerId = requireNonEmptyString(body.workerId, "workerId");
  let timeoutMs: number | undefined;
  if (body.timeoutMs !== undefined) {
    if (
      typeof body.timeoutMs !== "number" ||
      !Number.isFinite(body.timeoutMs) ||
      body.timeoutMs <= 0
    ) {
      throw new ControlHttpError(400, 'Field "timeoutMs" must be a positive number.');
    }
    timeoutMs = body.timeoutMs;
  }
  return { workerId, ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}

function parseAskRequest(body: Record<string, unknown>): AskDecisionRequest {
  const title = requireNonEmptyString(body.title, "title");
  const question = requireNonEmptyString(body.question, "question");
  const allowCustom = optionalBoolean(body.allowCustom, "allowCustom");
  let options: string[] | undefined;
  if (body.options !== undefined) {
    if (!Array.isArray(body.options) || !body.options.every((item) => typeof item === "string")) {
      throw new ControlHttpError(400, 'Field "options" must be an array of strings.');
    }
    options = body.options.map((item) => item.trim()).filter((item) => item.length > 0);
  }
  return {
    title,
    question,
    ...(options !== undefined ? { options } : {}),
    ...(allowCustom !== undefined ? { allowCustom } : {}),
  };
}

function parseVerifyCommands(body: Record<string, unknown>): string[] | undefined {
  if (body.commands === undefined) return undefined;
  if (
    !Array.isArray(body.commands) ||
    !body.commands.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    throw new ControlHttpError(400, 'Field "commands" must be an array of non-empty strings.');
  }
  return body.commands.map((cmd) => cmd.trim());
}

function parseAddFindingRequest(body: Record<string, unknown>): AddFindingRequest {
  const severity = body.severity;
  if (typeof severity !== "string" || !VALID_SEVERITIES.has(severity as AddFindingRequest["severity"])) {
    throw new ControlHttpError(400, 'Field "severity" must be one of "high", "medium", or "low".');
  }
  const title = requireNonEmptyString(body.title, "title");
  const evidence = requireNonEmptyString(body.evidence, "evidence");
  const file = optionalString(body.file, "file");
  const reproduced = optionalBoolean(body.reproduced, "reproduced");
  let line: number | undefined;
  if (body.line !== undefined) {
    if (typeof body.line !== "number" || !Number.isInteger(body.line) || body.line < 1) {
      throw new ControlHttpError(400, 'Field "line" must be a positive integer.');
    }
    line = body.line;
  }
  return {
    severity: severity as AddFindingRequest["severity"],
    title,
    evidence,
    ...(file !== undefined ? { file } : {}),
    ...(line !== undefined ? { line } : {}),
    ...(reproduced !== undefined ? { reproduced } : {}),
  };
}

function parseBrowserRequest(body: Record<string, unknown>): BrowserControlRequest {
  const action = body.action;
  if (
    typeof action !== "string" ||
    !VALID_BROWSER_ACTIONS.has(action as BrowserControlRequest["action"])
  ) {
    throw new ControlHttpError(
      400,
      'Field "action" must be one of "open", "inspect", or "screenshot".',
    );
  }
  const url = optionalString(body.url, "url");
  if (action === "open") {
    if (!url) {
      throw new ControlHttpError(400, 'Field "url" is required when action is "open".');
    }
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      throw new ControlHttpError(400, 'Field "url" must be a valid http(s) URL.');
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new ControlHttpError(400, 'Field "url" must use http: or https: protocol.');
    }
  }
  return {
    action: action as BrowserControlRequest["action"],
    ...(url !== undefined ? { url } : {}),
  };
}
