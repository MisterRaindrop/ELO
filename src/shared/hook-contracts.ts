export interface AgentHookStatus {
  /** The agent's config directory exists on the host. */
  available: boolean;
  installedEvents: string[];
  complete: boolean;
  /** Codex only: managed hooks whose automatic approval is missing or failed. */
  untrustedEvents: string[];
  trustFailure?: HookTrustFailure;
  enabled?: boolean;
  disabledEvents?: string[];
}

export type HookTrustFailure = "parser-unavailable" | "unreadable-config" | "invalid-config" | "config-changed" | "invalid-edit" | "write-failed" | "missing-approval" | "approval-conflict";
export const hookTrustFailureCopy: Record<"zh-CN" | "en", Record<HookTrustFailure, string>> = {
  "zh-CN": {
    "parser-unavailable": "自动信任需要主机安装 Python 3.11 或更新版本。", "unreadable-config": "无法读取 Codex 配置。",
    "invalid-config": "Codex 配置无法解析，未写入信任。", "config-changed": "Codex 配置已被其他程序修改，请重试。",
    "invalid-edit": "无法安全合并 Codex 信任配置。", "write-failed": "写入 Codex 信任失败。", "missing-approval": "Moshi 钩子尚未自动信任，下次连接时会重试。",
    "approval-conflict": "该位置已有其他钩子的信任记录，未覆盖。",
  },
  en: {
    "parser-unavailable": "Automatic trust requires Python 3.11 or newer on the host.", "unreadable-config": "Cannot read the Codex configuration.",
    "invalid-config": "Cannot parse the Codex configuration; trust was not written.", "config-changed": "Another program changed the Codex configuration. Retry.",
    "invalid-edit": "Cannot safely merge Codex hook trust.", "write-failed": "Could not write Codex hook trust.", "missing-approval": "Moshi hook trust is pending; it will retry on connection.",
    "approval-conflict": "Another hook already has an approval at this position; it was kept.",
  },
};

export interface HostHookStatus {
  hostId: string;
  scriptVersion?: number;
  /** The installed script is this Moshi's version or newer (another Moshi installed it). */
  scriptCurrent: boolean;
  /** The version this Moshi installs. */
  expectedScriptVersion?: number;
  tmuxVersion?: string;
  /** Pane options need tmux 3.0+. */
  tmuxSupported: boolean;
  claude: AgentHookStatus;
  codex: AgentHookStatus;
  antigravity?: AgentHookStatus;
  installed: boolean;
  /** Things the user should know after an install or uninstall. */
  notes?: string[];
}

export type PaneAgentState = "idle" | "working" | "waiting_permission" | "ended";

/** Only the daemon supplies this evidence; hook options cannot grant restore continuity. */
export interface DaemonTerminalIdentity {
  /** Created once per terminal, kept in its history; recreating an id starts a new lineage. */
  lineageId: string;
  /** 0 at creation, then the restore claim's strictly increasing generation. */
  generation: number;
}

export const RESUMABLE_AGENTS = ["claude", "codex", "antigravity"] as const;
export type ResumableAgent = (typeof RESUMABLE_AGENTS)[number];

export function isResumableAgent(value: unknown): value is ResumableAgent {
  return RESUMABLE_AGENTS.some((agent) => agent === value);
}

export function isLaunchId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/u.test(value);
}

export interface DaemonAgentResume {
  state: "pending" | "resumed" | "failed";
  agent?: ResumableAgent;
  sessionId?: string;
  reason?: string;
}

export interface DaemonTerminalState extends DaemonTerminalIdentity {
  agentSession?: { agent: ResumableAgent; sessionId: string };
  resume?: DaemonAgentResume;
}

/** Bounds both a missing restored terminal and an Agent that never confirms its resume. */
export const DAEMON_AGENT_RESUME_WAIT_MS = 60_000;

/** Agent state written by the Moshi hook into tmux pane options. */
export interface PaneHookState {
  /** Snapshot clock of the daemon that also timestamps its hooks and program reports. */
  observedAtMs?: number;
  programStatus?: import("./program-status/state").ProgramStatusSnapshot;
  /** Live child/nested agents observed for this pane or daemon terminal. */
  subagents?: import("./subagent-roster").SessionSubagent[];
  /** Installer evidence that the managed state channel is absent, disabled or untrusted. */
  hooksUsable?: boolean;
  paneId: string;
  sessionName: string;
  windowIndex: number;
  paneIndex: number;
  active: boolean;
  /** The pane's window is the session's current window. */
  windowActive: boolean;
  /** tmux is handling keystrokes in a pane mode such as copy mode. */
  inCopyMode?: boolean;
  currentCommand: string;
  currentPath: string;
  state?: PaneAgentState;
  agent?: "codex" | "claude" | "antigravity";
  event?: string;
  seq: number;
  /** Epoch milliseconds when the backing terminal was created (daemon terminals). */
  createdAtMs?: number;
  /** Host clock, epoch seconds. */
  updatedAt?: number;
  /** `seq` of the permission request that is still open. */
  permissionSeq?: number;
  /** Process the pane runs; identifies the pane across session renames, not across tmux restarts. */
  panePid?: number;
  daemon?: DaemonTerminalState;
  detail?: string;
}

export const hookChannels = {
  status: "hooks:status",
  install: "hooks:install",
  /** Brings hooks installed earlier up to date; installs nothing new (HookInstaller.update). */
  update: "hooks:update",
  uninstall: "hooks:uninstall",
} as const;

/** Main → renderer: a host's hooks changed without the renderer asking (updated on connect). */
export const hookEventChannels = {
  updated: "hooks:updated",
} as const;
