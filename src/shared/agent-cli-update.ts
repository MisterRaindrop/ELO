// Shared contracts for local + remote SSH Agent CLI update detection and execution.
// Desktop main-window only: never exposed to mobile command registries or Bot MCP tools.

export const AGENT_CLI_UPDATE_AGENTS = [
  "claude",
  "codex",
  "opencode",
  "opencode2",
  "gemini",
  "cursor",
  "kimi",
  "qwen-code",
  "copilot",
  "grok",
  "codebuddy",
] as const;

export type AgentCliUpdateAgent = (typeof AGENT_CLI_UPDATE_AGENTS)[number];

const AGENT_CLI_UPDATE_AGENT_SET = new Set<string>(AGENT_CLI_UPDATE_AGENTS);

export function isAgentCliUpdateAgent(value: unknown): value is AgentCliUpdateAgent {
  return typeof value === "string" && AGENT_CLI_UPDATE_AGENT_SET.has(value);
}

/** Recognized installation channel for a discovered CLI binary. */
export type AgentCliInstallChannel =
  | "native"
  | "npm"
  | "homebrew"
  | "winget"
  | "unknown";

/** Outcome of a CLI update run after re-probing the same installation. */
export type AgentCliUpdateVerificationOutcome =
  | "applied"
  | "pending-restart"
  | "still-outdated"
  | "unknown";

/** Structured failure categories so diagnostics stay safe and actionable. */
export type AgentCliUpdateErrorCategory =
  | "not-found"
  | "manual-only"
  | "install-changed"
  | "timeout-idle"
  | "timeout-max"
  | "timeout-after-exit"
  | "disconnected"
  | "permission-denied"
  | "network"
  | "still-outdated"
  | "command-failed";

/** Safe, pre-filtered diagnostic summary safe to send to the main desktop window. */
export interface AgentCliUpdateDiagnostic {
  category: AgentCliUpdateErrorCategory;
  summary: string;
  /** Redacted, bounded excerpt lines (never raw env/askpass secrets). */
  lines: string[];
  /** Command executed or suggested manual command. */
  command?: string;
}

/** A discovered user CLI behind its latest known upstream release. */
export interface AgentCliUpdateItem {
  hostId: string;
  agent: AgentCliUpdateAgent;
  installedVersion: string;
  latestVersion: string;
  /** Command run by Update, or manual command when runnable is false. */
  command: string;
  runnable: boolean;
  channel: AgentCliInstallChannel;
  /** Opaque identity token for the installation discovered during probe (verified before running). */
  installId: string;
  /** True when the upstream version lookup fell back to a cached answer after a network error. */
  stale?: boolean;
}

export type AgentCliUpdateRunState =
  | { phase: "queued"; installId: string }
  | { phase: "running"; installId: string; startedAt: string }
  | {
      phase: "pending-restart";
      installId: string;
      finishedAt: string;
      message: string;
    }
  | {
      phase: "unknown";
      installId: string;
      finishedAt: string;
      diagnostic: AgentCliUpdateDiagnostic;
    }
  | {
      phase: "failed";
      installId: string;
      finishedAt: string;
      diagnostic: AgentCliUpdateDiagnostic;
    };

export interface AgentCliUpdateHostState {
  hostId: string;
  hostName: string;
  isLocal: boolean;
  checkedAt?: string;
  checking: boolean;
  /** True when last check had upstream lookup failure and kept stale results. */
  stale?: boolean;
  updates: AgentCliUpdateItem[];
  runs: Partial<Record<AgentCliUpdateAgent, AgentCliUpdateRunState>>;
}

export interface AgentCliUpdateSnapshot {
  hosts: AgentCliUpdateHostState[];
}

export interface AgentCliUpdateCheckInput {
  hostId: string;
  force?: boolean;
  shortCooldown?: boolean;
}

export interface AgentCliUpdateRunInput {
  hostId: string;
  agentId: AgentCliUpdateAgent;
  expectedInstallId?: string;
}

export interface AgentCliUpdateRunAllInput {
  hostId?: string;
}

export interface AgentCliUpdateRunResponse {
  ok: boolean;
  outcome: AgentCliUpdateVerificationOutcome;
  diagnostic?: AgentCliUpdateDiagnostic;
  message?: string;
}

export const agentCliUpdateChannels = {
  getState: "agent-cli-update:get-state",
  check: "agent-cli-update:check",
  run: "agent-cli-update:run",
  runAll: "agent-cli-update:run-all",
} as const;

export const agentCliUpdateEventChannels = {
  changed: "agent-cli-update:changed",
} as const;

export const agentCliUpdateInvokeChannels: readonly string[] = Object.values(agentCliUpdateChannels);
