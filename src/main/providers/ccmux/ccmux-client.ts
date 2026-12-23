import type { HostRecord, SessionRecord, SessionRuntimeState } from "../../../shared/contracts";
import { OpenSshRunner, type RemoteCommandRunner } from "./ssh-runner";

export interface CcmuxProbeResult {
  available: boolean;
  durationMs: number;
  sessionCount?: number;
  error?: string;
}

export interface CcmuxScreen {
  content: string;
  remoteSessionId: string;
  paneId?: string;
  lines?: number;
}

export interface CcmuxDaemonTunnel {
  /** Loopback URL such as http://127.0.0.1:49152. */
  readonly baseUrl: string;
  close(): Promise<void>;
}

/**
 * Replaceable boundary for a future REST/SSE transport. Implementations must
 * forward a local loopback port to remote 127.0.0.1:2269 over authenticated
 * SSH; the daemon port must never be exposed directly.
 */
export interface CcmuxDaemonTunnelFactory {
  open(host: HostRecord, remotePort: number): Promise<CcmuxDaemonTunnel>;
}

export interface CcmuxClientOptions {
  createPollAttempts?: number;
  createPollDelayMs?: number;
  tunnelFactory?: CcmuxDaemonTunnelFactory;
}

export interface CreateCcmuxSessionInput {
  taskId?: string;
  hostId: string;
  agent?: string;
  cwd?: string;
  model?: string;
  prompt?: string;
}

export class CcmuxProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CcmuxProtocolError";
  }
}

export class CcmuxClient {
  private readonly createPollAttempts: number;
  private readonly createPollDelayMs: number;
  private readonly tunnelFactory?: CcmuxDaemonTunnelFactory;

  constructor(
    private readonly runner: RemoteCommandRunner = new OpenSshRunner(),
    options: CcmuxClientOptions = {},
  ) {
    this.createPollAttempts = options.createPollAttempts ?? 5;
    this.createPollDelayMs = options.createPollDelayMs ?? 150;
    this.tunnelFactory = options.tunnelFactory;
  }

  async probe(host: HostRecord): Promise<CcmuxProbeResult> {
    const startedAt = Date.now();
    try {
      const sessions = await this.snapshot(host);
      return {
        available: true,
        durationMs: Date.now() - startedAt,
        sessionCount: sessions.length,
      };
    } catch (error) {
      return {
        available: false,
        durationMs: Date.now() - startedAt,
        error: safeErrorMessage(error),
      };
    }
  }

  async snapshot(host: HostRecord): Promise<SessionRecord[]> {
    const result = await this.runner.run(host, ["ccmux", "show", "--json"]);
    return parseCcmuxSessions(result.stdout, host.id);
  }

  async create(
    host: HostRecord,
    input: CreateCcmuxSessionInput,
  ): Promise<SessionRecord> {
    if (input.hostId !== host.id) {
      throw new CcmuxProtocolError("Session host does not match the SSH target");
    }
    const agent = input.agent ?? "";
    const cwd = input.cwd ?? "";
    assertAgentOrModel(agent, "agent");
    if (input.model) assertAgentOrModel(input.model, "model");
    assertSafeText(cwd, "working directory");
    if (!cwd.startsWith("/")) {
      throw new CcmuxProtocolError("Session working directory must be absolute");
    }
    if (input.prompt !== undefined) assertSafeText(input.prompt, "prompt", true);

    const argv = ["ccmux", "spawn", agent, "--cwd", cwd, "--detach"];
    if (input.model) argv.push("--model", input.model);
    if (input.prompt) argv.push("--prompt", input.prompt);

    const result = await this.runner.run(host, argv);
    const paneId = parseSpawnPaneId(result.stdout);

    for (let attempt = 0; attempt < this.createPollAttempts; attempt += 1) {
      if (attempt > 0) await delay(this.createPollDelayMs);
      const session = (await this.snapshot(host)).find(
        (candidate) => candidate.tmuxPane === paneId,
      );
      if (session) return input.taskId ? { ...session, taskId: input.taskId } : session;
    }

    // ccmux accepts pane IDs as session references. Return a connecting row so
    // the UI can render immediately; the next full snapshot replaces it.
    return {
      id: sessionKey(host.id, paneId),
      provider: "ccmux",
      hostId: host.id,
      remoteSessionId: paneId,
      agentType: agent,
      cwd,
      tmuxPane: paneId,
      runtimeState: "connecting",
      ...(input.taskId ? { taskId: input.taskId } : {}),
    };
  }

  async send(
    host: HostRecord,
    session: SessionRecord,
    text: string,
    enter = true,
  ): Promise<void> {
    assertSessionHost(host, session);
    assertSafeText(text, "session input", true);
    const argv = ["ccmux", "send", session.remoteSessionId, "--stdin"];
    if (!enter) argv.push("--no-enter");
    await this.runner.run(host, argv, { stdin: text });
  }

  async dismiss(host: HostRecord, session: SessionRecord): Promise<void> {
    assertSessionHost(host, session);
    // dismiss only removes ccmux's tracking record. It intentionally does not
    // use `ccmux kill` and therefore leaves the remote tmux pane and Agent alive.
    await this.runner.run(host, ["ccmux", "dismiss", session.remoteSessionId]);
  }

  async screen(
    host: HostRecord,
    session: SessionRecord,
    lines = 10_000,
  ): Promise<CcmuxScreen> {
    assertSessionHost(host, session);
    if (!Number.isInteger(lines) || lines < 1 || lines > 1_000_000) {
      throw new CcmuxProtocolError("Screen line count is invalid");
    }

    const result = await this.runner.run(host, [
      "ccmux",
      "screen",
      session.remoteSessionId,
      "--lines",
      String(lines),
      "--json",
    ]);
    return parseCcmuxScreen(result.stdout, session.remoteSessionId);
  }

  openRealtimeTunnel(host: HostRecord): Promise<CcmuxDaemonTunnel> {
    if (!this.tunnelFactory) {
      throw new CcmuxProtocolError("No SSH tunnel factory has been configured");
    }
    return this.tunnelFactory.open(host, 2269);
  }
}

export function parseCcmuxSessions(
  source: string,
  hostId: string,
): SessionRecord[] {
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    throw new CcmuxProtocolError("ccmux returned invalid JSON");
  }

  const rows = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.sessions)
      ? payload.sessions
      : undefined;
  if (!rows) throw new CcmuxProtocolError("ccmux session response has an invalid shape");

  const seen = new Set<string>();
  return rows.map((row) => {
    if (!isRecord(row)) throw new CcmuxProtocolError("ccmux session is not an object");
    const remoteSessionId = readRequiredString(row.id, "id");
    if (seen.has(remoteSessionId)) {
      throw new CcmuxProtocolError(`ccmux returned duplicate session ${remoteSessionId}`);
    }
    seen.add(remoteSessionId);

    const attentionType = normalizeAttention(row.attentionType);
    const cwd = readOptionalString(row.paneCwd) ?? readOptionalString(row.cwd);
    const tmuxPane = readOptionalString(row.tmuxPane);
    const agentType = readOptionalString(row.agentType);
    const pendingTool = readOptionalString(row.pendingTool);
    const lastActivityAt = readOptionalTimestamp(row.lastActivityAt ?? row.updatedAt);
    const preview =
      readOptionalString(row.summary) ??
      readOptionalString(row.lastPrompt) ??
      readOptionalString(row.backgroundDetail);

    return {
      id: sessionKey(hostId, remoteSessionId),
      provider: "ccmux",
      hostId,
      remoteSessionId,
      ...(agentType ? { agentType } : {}),
      ...(cwd ? { cwd } : {}),
      ...(tmuxPane ? { tmuxPane } : {}),
      runtimeState: normalizeStatus(row.status),
      ...(attentionType ? { attentionType } : {}),
      ...(pendingTool ? { pendingTool } : {}),
      ...(lastActivityAt ? { lastActivityAt } : {}),
      ...(preview ? { preview } : {}),
    } satisfies SessionRecord;
  });
}

export function parseCcmuxScreen(
  source: string,
  fallbackSessionId: string,
): CcmuxScreen {
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    throw new CcmuxProtocolError("ccmux screen returned invalid JSON");
  }
  if (!isRecord(payload) || typeof payload.content !== "string") {
    throw new CcmuxProtocolError("ccmux screen response has an invalid shape");
  }
  const paneId = readOptionalString(payload.paneId);
  return {
    content: payload.content,
    remoteSessionId: readOptionalString(payload.sessionId) ?? fallbackSessionId,
    ...(paneId ? { paneId } : {}),
    ...(typeof payload.lines === "number" && Number.isInteger(payload.lines)
      ? { lines: payload.lines }
      : {}),
  };
}

function normalizeStatus(status: unknown): SessionRuntimeState {
  switch (status) {
    case "working":
    case "idle":
    case "waiting":
    case "connecting":
    case "failed":
    case "disconnected":
    case "unavailable":
      return status;
    case "error":
    case "crashed":
      return "failed";
    default:
      return "unknown";
  }
}

function normalizeAttention(
  attention: unknown,
): SessionRecord["attentionType"] | undefined {
  switch (attention) {
    case "permission":
    case "question":
      return attention;
    case "plan":
    case "plan_approval":
      return "plan";
    default:
      return undefined;
  }
}

function parseSpawnPaneId(source: string): string {
  const match = source.match(/\bpane\s+(%[A-Za-z0-9_.:-]+)\b/i);
  if (!match) throw new CcmuxProtocolError("ccmux spawn did not return a pane id");
  return match[1];
}

function assertSessionHost(host: HostRecord, session: SessionRecord): void {
  if (session.provider !== "ccmux" || session.hostId !== host.id) {
    throw new CcmuxProtocolError("Session does not belong to the SSH target");
  }
  assertSafeText(session.remoteSessionId, "session id");
}

function assertAgentOrModel(value: string, label: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value)) {
    throw new CcmuxProtocolError(`Session ${label} contains unsupported characters`);
  }
}

function assertSafeText(value: string, label: string, allowNewlines = false): void {
  if (!value || value.includes("\0") || (!allowNewlines && /[\r\n]/.test(value))) {
    throw new CcmuxProtocolError(`Session ${label} is invalid`);
  }
}

function sessionKey(hostId: string, remoteSessionId: string): string {
  return `ccmux:${encodeURIComponent(hostId)}:${encodeURIComponent(remoteSessionId)}`;
}

function readRequiredString(value: unknown, field: string): string {
  const result = readOptionalString(value);
  if (!result) throw new CcmuxProtocolError(`ccmux session is missing ${field}`);
  return result;
}

function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function readOptionalTimestamp(value: unknown): string | undefined {
  if (typeof value !== "string" || Number.isNaN(Date.parse(value))) return undefined;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof CcmuxProtocolError) return error.message;
  return "Unable to reach ccmux on this host";
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
