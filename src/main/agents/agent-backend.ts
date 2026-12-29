import type { MoshiMcpAccess } from "../mcp/mcp-access";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, join } from "node:path";
import type { NativeAgentQuestion, ReasoningEffort } from "../../shared/bot-contracts";
import type { HostRecord } from "../../shared/contracts";
import type { AgentBackendId, AgentBackendInfo, AgentRuntimeEvent, ApprovalRisk } from "../../shared/execution-contracts";
import type { ProviderAccountLaunchEnv } from "../../shared/provider-accounts";
import { loginEnvironment } from "../login-environment";

export type { AgentBackendId, AgentBackendInfo } from "../../shared/execution-contracts";

/** Where a Core-owned Agent runs: this Mac, or a Moshi host reached over SSH. */
export type AgentLocation = { kind: "local" } | { kind: "ssh"; host: HostRecord };

/** A tool call or command that read-only enforcement refused before it ran. */
export interface AgentBlockedAction {
  tool: string;
  command?: string;
  reason: string;
}

export interface AgentApprovalRequest {
  title: string;
  detail: string;
  /** Plain text the risk rules match against (JSON escaping could hide a command boundary). */
  riskDetail: string;
  tool?: string;
  /** Actual working directory requested by the provider when it differs from the execution cwd. */
  cwd?: string;
  /** True only for real shell command execution requests (never arbitrary MCP tools with a `command` field). */
  isShellCommand?: boolean;
  /** True when the request asks for network/sandbox/permission escalation beyond a routine command. */
  hasExtraPermissions?: boolean;
  /** Provider tool call ID when the request maps to a structured runtime tool row. */
  callId?: string;
  /** Optional structured approval event payload emitted only if the request is handed off to the user. */
  eventData?: Record<string, unknown>;
  risk?: ApprovalRisk;
  /** The tool's own input, for Auto's path checks (which file a read or an edit touches). */
  input?: Record<string, unknown>;
  /** The Agent's own auto mode already judged this and hands it to the user. */
  autoReviewed?: boolean;
  /** Per-request feedback for adapters that can explain a classifier refusal to the Agent. */
  onAutoDenied?(reason: string): void;
  /** The Agent can remember an approval for good (Codex writes it to its config); the user may choose that. */
  canAlwaysAllow?: boolean;
}

/** An approval answer: allowed or not, or "always" when the user allowed it for good (only for `canAlwaysAllow`). */
export type AgentApprovalAnswer = boolean | "always";

/** A runtime event as a backend reports it; the caller decides where it is stored. */
export type AgentEvent = Omit<AgentRuntimeEvent, "id" | "executionId" | "at">;

export interface AgentRunInput {
  location: AgentLocation;
  cwd: string;
  prompt: string;
  /** Full prompt including the preamble when the backend starts a fresh session. */
  freshPrompt?: string;
  /** Image files on this Mac the user pasted for this turn; a backend that cannot show them says so in the prompt. */
  images?: string[];
  /** Moshi's read-only lookups (MCP) for this run; the backend adds the server to the Agent's tools. */
  mcp?: MoshiMcpAccess;
  /** Resume this provider session; a backend that cannot resume it starts a new one and reports it via `onSession`. */
  sessionId?: string;
  model?: string;
  effort?: ReasoningEffort;
  signal?: AbortSignal;
  /**
   * Hard read-only: every tool call and command is checked against the read-only policy before it
   * runs, whatever the provider's own permission settings would allow. Callers never pass it to a
   * backend whose `capabilities.enforcesReadOnly` is false.
   */
  readOnly?: boolean;
  /** The approver is at Auto: a backend with an auto mode of its own (Claude) runs in it. */
  autoMode?: boolean;
  /** The approver is at Full Access: run without restricting local sandbox beyond hard-floor checks. */
  fullAccess?: boolean;
  /** Extra environment variables injected into the Agent process for this run (local and SSH). */
  extraEnv?: Record<string, string>;
  /** Local-only managed provider account launch env (CLAUDE_CONFIG_DIR / CODEX_HOME / unset); never forwarded over SSH. */
  accountEnv?: ProviderAccountLaunchEnv;
  /** Human-readable account label for sanitized diagnostics (never contains secrets). */
  accountLabel?: string;
  /** Read-only command/tool policy to apply when `readOnly` is true (defaults to `"legacy"`). */
  readOnlyPolicy?: "legacy" | "autopilot";
  /** Additional domains allowed in Claude's read-only network sandbox (e.g. self-hosted GitLab host). */
  allowedReadOnlyDomains?: readonly string[];
  /** Extra arguments prepended to the SSH client argv for remote runs (e.g. reverse port-forward `-R`). */
  sshExtraArgs?: readonly string[];
  approve?(request: AgentApprovalRequest, signal: AbortSignal): Promise<AgentApprovalAnswer>;
  ask?(questions: NativeAgentQuestion[], signal: AbortSignal): Promise<Record<string, string[]>>;
  /** Record the new writer's identity before sending the user's instruction. */
  onProcessSpawn?(proc: { pid: number; pgid?: number | null; startedAt: number }): void;
  onSession?(sessionId: string): void;
  /** Session controls negotiated before the prompt, including fallback to provider defaults. */
  onSelection?(model: string | undefined, effort: ReasoningEffort): void;
  onBlocked?(action: AgentBlockedAction): void;
  /** The Agent's own auto mode refused a call; `reason` is its explanation. */
  onAutoDenied?(reason: string): void;
  /** `key` is unique within one backend's events, so the caller can deduplicate repeats. */
  onEvent?(key: string, event: AgentEvent): void;
}

export interface AgentRunResult {
  sessionId: string;
  text: string;
}

/** Only "exited" proves process exit. A pool miss still requires checking for an active run. */
export interface EvictSessionResult {
  state: "exited" | "not_in_pool" | "unknown";
  exitCode?: number | null;
}

export type AgentAvailability = { ok: true } | { ok: false; reason: string };

/** The instruction may have executed. Reconcile the turn before sending anything again. */
export class TurnAcceptanceUnknownError extends Error {
  readonly code = "TURN_ACCEPTANCE_UNKNOWN";

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TurnAcceptanceUnknownError";
  }
}

/** The account's usage limit stopped the turn; `resetsAt` (ms since epoch) when the vendor said when it resets. */
export class AgentUsageLimitError extends Error {
  constructor(message: string, readonly resetsAt?: number) {
    super(message);
    this.name = "AgentUsageLimitError";
  }
}

/** Vendors report reset times in Unix seconds; anything already in milliseconds passes through. */
export function epochMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return value < 1e12 ? value * 1_000 : value;
}

/**
 * When the used-up limit resets: the latest `resetsAt` among windows at 100% in any limit bucket.
 * A window that is not full says nothing about this block (a weekly window at 95% may reset days
 * later than the one that stopped the turn), so without a full window the time is unknown.
 */
export function codexLimitResetsAt(snapshots: unknown[]): number | undefined {
  const windows = snapshots.flatMap((snapshot) => [(snapshot as any)?.primary, (snapshot as any)?.secondary]).filter((window) => window && typeof window === "object");
  const times = windows.filter((window) => typeof window.usedPercent === "number" && window.usedPercent >= 100)
    .map((window) => epochMs(window.resetsAt)).filter((time): time is number => time !== undefined);
  return times.length ? Math.max(...times) : undefined;
}

/** One way for Core to run an Agent turn in a session it owns (not a user's tmux pane). */
export interface AgentBackend extends AgentBackendInfo {
  /** Whether the backend can start here (CLI installed and runnable); the reason is shown to the user. */
  availability(): Promise<AgentAvailability>;
  run(input: AgentRunInput): Promise<AgentRunResult>;
  /** Evicts a warm persistent session and awaits actual process exit before handing it off. */
  evictSession?(key: { sessionId: string; cwd?: string }): Promise<EvictSessionResult>;
  /** Closes any warm persistent CLI processes held by this backend (called on shutdown). */
  dispose?(): void;
}

export class AgentBackendRegistry {
  private readonly backends = new Map<AgentBackendId, AgentBackend>();

  constructor(backends: readonly AgentBackend[] = []) {
    for (const backend of backends) this.register(backend);
  }

  register(backend: AgentBackend): void {
    if (this.backends.has(backend.id)) throw new Error(`Agent 后端重复注册：${backend.id}`);
    this.backends.set(backend.id, backend);
  }

  get(id: AgentBackendId | undefined): AgentBackend | undefined {
    return id === undefined ? undefined : this.backends.get(id);
  }

  list(): AgentBackendInfo[] {
    return [...this.backends.values()].map(({ id, label, capabilities }) => ({ id, label, capabilities }));
  }

  /** Each backend's info with its current availability, for the picker. */
  async describe(): Promise<Array<AgentBackendInfo & { availability: AgentAvailability }>> {
    return Promise.all([...this.backends.values()].map(async (backend) => ({
      id: backend.id,
      label: backend.label,
      capabilities: backend.capabilities,
      availability: await backend.availability().catch((error: unknown) => ({ ok: false as const, reason: error instanceof Error ? error.message : String(error) })),
    })));
  }

  /** Closes all warm persistent backend sessions held by registered backends. */
  dispose(): void {
    for (const backend of this.backends.values()) backend.dispose?.();
  }
}

/** Finds an executable on the login shell's PATH or in the usual install locations. */
export async function findExecutable(name: string, extraDirectories: (home: string) => string[] = () => []): Promise<string | undefined> {
  const env = await loginEnvironment();
  const directories = [...(env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin", ...extraDirectories(env.HOME ?? "")];
  for (const directory of directories.filter(Boolean)) {
    const path = join(directory, name);
    try { await access(path, constants.X_OK); return path; } catch { /* try next location */ }
  }
  return undefined;
}

export function requireLocation(backend: Pick<AgentBackendInfo, "label" | "capabilities">, location: AgentLocation): void {
  if (!backend.capabilities.locations.includes(location.kind)) {
    throw new Error(location.kind === "local" ? `${backend.label} 不能在本机运行` : `${backend.label} 不能在远程主机上运行`);
  }
}

/** For an Agent that cannot see images: tells it what the user pasted, so it can say it did not see them. */
export function unseenImagesNote(images: readonly string[] | undefined): string {
  return images?.length ? `\n\n（用户还贴了 ${images.length} 张图片，这个 Agent 看不到图片；需要时请让用户用文字描述。）` : "";
}
