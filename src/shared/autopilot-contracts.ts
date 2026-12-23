import type { AgentBackendId, AgentBackendDescription, ApprovalRisk } from "./execution-contracts";
import type { ReasoningEffort } from "./bot-contracts";

/** Where a project or Autopilot run executes. */
export type AutopilotLocation =
  | { kind: "local" }
  | { kind: "ssh"; hostId: string };

/** Supported Git forges, including self-hosted / intranet GitLab instances. */
export type ForgeKind = "github" | "gitlab";

export interface ForgeInstanceConfig {
  id: string;
  kind: ForgeKind;
  name: string;
  /** Hostname or base URL, e.g. "github.com", "gitlab.com", "https://gitlab.example.com". */
  baseUrl: string;
  /** Prefer local gh / glab CLI when available; otherwise use Keychain API token. */
  authMode: "cli" | "token";
  /** True when a token is currently saved in macOS Keychain for this instance (never contains the secret). */
  hasToken?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectForgeBinding {
  forgeId: string;
  kind: ForgeKind;
  /** e.g. "owner/repo" for GitHub or "group/subgroup/project" for GitLab. */
  repoPath: string;
  baseUrl?: string;
}

export type IsolationMode = "worktree" | "direct_lock";

/** Parsed contents of `.moshi/workspace.yaml` in a repository. */
export interface WorkspaceYamlConfig {
  isolation?: IsolationMode;
  baseBranch?: string;
  symlinks?: string[];
  copyIgnored?: string[];
  setupCommands?: string[];
  verifyCommands?: string[];
  previewUrl?: string;
  crossReview?: {
    enabled?: boolean;
    reviewerBackend?: AgentBackendId;
    spec?: string;
  };
}

export interface AutopilotProject {
  id: string;
  name: string;
  location: AutopilotLocation;
  /** Absolute path on local Mac or remote SSH host. */
  path: string;
  forge?: ProjectForgeBinding;
  isolation: IsolationMode;
  baseBranch?: string;
  defaultBackend: AgentBackendId;
  defaultModel?: string;
  defaultEffort?: ReasoningEffort;
  verifyCommands: string[];
  symlinks: string[];
  copyIgnored: string[];
  setupCommands: string[];
  previewUrl?: string;
  crossReviewEnabled: boolean;
  crossReviewBackend?: AgentBackendId;
  crossReviewSpec?: string;
  createdAt: string;
  updatedAt: string;
}

export type AutopilotRunKind = "audit" | "fix_ci" | "fix_experiment" | "fix_review" | "general";

export type TriggerKind = "manual" | "schedule" | "continuous" | "watcher";

export type WatcherSource =
  | { kind: "command"; command: string }
  | { kind: "forge_prs"; states?: Array<"open">; onlyUnreviewed?: boolean }
  | { kind: "forge_ci_failed"; branch?: string }
  | { kind: "forge_issues"; labels?: string[] };

export interface AutopilotLoop {
  id: string;
  projectId: string;
  name: string;
  runKind: AutopilotRunKind;
  triggerKind: Exclude<TriggerKind, "manual">;
  enabled: boolean;
  prompt: string;
  /** Read-only audit vs write-capable repair loop. */
  readOnly: boolean;
  backend?: AgentBackendId;
  model?: string;
  effort?: ReasoningEffort;
  /** For schedule/continuous/watcher polling: interval in minutes (minimum 1). */
  intervalMinutes: number;
  /** Optional daily HH:MM time (local) when triggerKind === "schedule". */
  dailyTime?: string;
  /** Watcher probe definition when triggerKind === "watcher". */
  watcher?: WatcherSource;
  verifyCommands?: string[];
  crossReviewEnabled?: boolean;
  lastTriggeredAt?: string;
  lastFingerprint?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export type AutopilotRunState =
  | "queued"
  | "preparing"
  | "running"
  | "verifying"
  | "cross_reviewing"
  | "waiting_decision"
  | "waiting_approval"
  | "rate_limited"
  | "paused"
  | "inbox_ready"
  | "silent_done"
  | "merged"
  | "pr_opened"
  | "discarded"
  | "failed"
  | "cancelled";

export const terminalAutopilotStates: readonly AutopilotRunState[] = [
  "silent_done",
  "merged",
  "pr_opened",
  "discarded",
  "failed",
  "cancelled",
];

export const activeAutopilotStates: readonly AutopilotRunState[] = [
  "queued",
  "preparing",
  "running",
  "verifying",
  "cross_reviewing",
  "waiting_decision",
  "waiting_approval",
  "rate_limited",
  "paused",
];

export interface RunWorktreeInfo {
  mode: IsolationMode;
  location?: AutopilotLocation;
  repoPath: string;
  workPath: string;
  branch?: string;
  baseCommit?: string;
  symlinked?: string[];
  copiedIgnored?: number;
  cleaned?: boolean;
}

export interface VerificationCheckOutput {
  command: string;
  exitCode: number;
  output: string;
  durationMs: number;
}

export interface RunVerificationRecord {
  passed: boolean;
  attempt: number;
  at: string;
  checks: VerificationCheckOutput[];
}

export interface RunCrossReviewRecord {
  backend: AgentBackendId;
  verdict: "approve" | "changes_requested" | "unsure";
  findings: string;
  attempt: number;
  at: string;
}

export interface AutopilotFinding {
  id: string;
  runId: string;
  severity: "high" | "medium" | "low";
  title: string;
  file?: string;
  line?: number;
  evidence: string;
  reproduced: boolean;
  createdAt: string;
}

export interface DecisionGateRecord {
  id: string;
  runId: string;
  title: string;
  question: string;
  options: string[];
  allowCustom: boolean;
  status: "open" | "answered" | "cancelled";
  answer?: string;
  answeredBy?: "desktop" | "mobile";
  createdAt: string;
  answeredAt?: string;
}

export interface AutopilotApprovalRecord {
  id: string;
  runId: string;
  title: string;
  detail: string;
  risk: ApprovalRisk;
  status: "open" | "approved" | "denied";
  decidedBy?: "desktop" | "mobile" | "auto";
  createdAt: string;
  decidedAt?: string;
}

export interface InlineReviewComment {
  id: string;
  runId: string;
  filePath: string;
  line: number;
  side: "old" | "new";
  body: string;
  status: "draft" | "sent" | "resolved";
  createdAt: string;
}

export interface AutopilotTimelineEvent {
  id: string;
  runId: string;
  at: string;
  kind:
    | "state"
    | "turn"
    | "tool"
    | "verify"
    | "cross_review"
    | "worker"
    | "decision"
    | "approval"
    | "comment_batch"
    | "browser"
    | "rate_limit"
    | "error"
    | "ship";
  title: string;
  detail?: string;
}

export interface SubWorkerRecord {
  id: string;
  parentRunId: string;
  backend: AgentBackendId;
  prompt: string;
  readOnly: boolean;
  cwd: string;
  state: "running" | "completed" | "failed" | "cancelled";
  result?: string;
  error?: string;
  createdAt: string;
  finishedAt?: string;
}

export interface AutopilotRun {
  id: string;
  projectId: string;
  loopId?: string;
  /** Optional linked Kanban task ID. */
  taskId?: string;
  title: string;
  goal: string;
  kind: AutopilotRunKind;
  trigger: TriggerKind;
  readOnly: boolean;
  backend: AgentBackendId;
  model?: string;
  effort?: ReasoningEffort;
  state: AutopilotRunState;
  sessionId?: string;
  worktree?: RunWorktreeInfo;
  rounds: number;
  maxRounds: number;
  verifyRetries: number;
  maxVerifyRetries: number;
  reviewRetries: number;
  maxReviewRetries: number;
  /** Persisted per-run verification overrides so restarts never silently drop required checks. */
  verifyCommands?: string[];
  crossReviewEnabled?: boolean;
  summary?: string;
  lastVerification?: RunVerificationRecord;
  lastCrossReview?: RunCrossReviewRecord;
  rateLimitResetsAt?: string;
  failure?: string;
  /** URL of opened PR/MR after human ship action. */
  shipUrl?: string;
  /** Deduplication key for watcher-triggered runs. */
  fingerprint?: string;
  unread: boolean;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface DiffFileSummary {
  path: string;
  status: "added" | "modified" | "deleted" | "renamed" | "untracked";
  additions: number;
  deletions: number;
  oldPath?: string;
}

export interface DiffLineEntry {
  kind: "context" | "add" | "del" | "hunk";
  oldLine?: number;
  newLine?: number;
  text: string;
}

export interface RunDiffSnapshot {
  runId: string;
  branch?: string;
  baseCommit?: string;
  files: DiffFileSummary[];
  /** Unified diff per file path (bounded). */
  patches: Record<string, string>;
  truncated?: boolean;
}

/** Captured visual & DOM context from Embedded Browser Design Mode. */
export interface DesignModeCapture {
  url: string;
  selector: string;
  tagName: string;
  textSnippet: string;
  outerHtml: string;
  computedStyles: Record<string, string>;
  boundingBox: { x: number; y: number; width: number; height: number };
  screenshotDataUrl?: string;
  capturedAt: string;
}

export interface AutopilotSettings {
  maxConcurrentRuns: number;
  defaultMaxRounds: number;
  defaultMaxVerifyRetries: number;
  defaultMaxReviewRetries: number;
  maxDurationMinutes: number;
  maxSubWorkerDepth: number;
  preventSleep: boolean;
  launchAtLogin: boolean;
  proxy?: string;
  defaultBackend: AgentBackendId;
  defaultCrossReviewBackend: AgentBackendId;
  autoResumeRateLimits: boolean;
}

export const defaultAutopilotSettings: AutopilotSettings = {
  maxConcurrentRuns: 3,
  defaultMaxRounds: 20,
  defaultMaxVerifyRetries: 4,
  defaultMaxReviewRetries: 2,
  maxDurationMinutes: 240,
  maxSubWorkerDepth: 2,
  preventSleep: true,
  launchAtLogin: false,
  defaultBackend: "codex",
  defaultCrossReviewBackend: "codex",
  autoResumeRateLimits: true,
};

/** Full snapshot pushed/fetched by the Renderer. */
export interface AutopilotSnapshot {
  projects: AutopilotProject[];
  forges: ForgeInstanceConfig[];
  loops: AutopilotLoop[];
  runs: AutopilotRun[];
  openDecisions: DecisionGateRecord[];
  openApprovals: AutopilotApprovalRecord[];
  settings: AutopilotSettings;
  backends: AgentBackendDescription[];
  cliPath?: string;
  skillPath?: string;
}

/** Detailed view for one selected run. */
export interface AutopilotRunDetail {
  run: AutopilotRun;
  events: AutopilotTimelineEvent[];
  findings: AutopilotFinding[];
  decisions: DecisionGateRecord[];
  approvals: AutopilotApprovalRecord[];
  comments: InlineReviewComment[];
  subWorkers: SubWorkerRecord[];
}

export interface CreateRunInput {
  projectId: string;
  title?: string;
  goal: string;
  kind?: AutopilotRunKind;
  trigger?: TriggerKind;
  loopId?: string;
  taskId?: string;
  readOnly?: boolean;
  backend?: AgentBackendId;
  model?: string;
  effort?: ReasoningEffort;
  verifyCommands?: string[];
  crossReviewEnabled?: boolean;
  fingerprint?: string;
}

export interface ShipRunInput {
  runId: string;
  action: "commit" | "create_pr" | "merge" | "discard";
  commitMessage?: string;
  prTitle?: string;
  prBody?: string;
  targetBranch?: string;
  cleanWorktree?: boolean;
}

export interface ShipRunResult {
  ok: boolean;
  commitSha?: string;
  url?: string;
  message: string;
}

/** Forge PR/MR & CI types shared between ForgeProvider and UI/Watchers. */
export interface ForgePullRequest {
  id: string;
  number: number;
  title: string;
  url: string;
  author: string;
  sourceBranch: string;
  targetBranch: string;
  headSha: string;
  state: "open" | "closed" | "merged";
  draft: boolean;
  updatedAt: string;
}

export interface ForgeFailedCheck {
  id: string;
  name: string;
  url?: string;
  branch?: string;
  commitSha?: string;
  status: string;
  logExcerpt?: string;
  updatedAt: string;
}

export interface ForgeIssue {
  id: string;
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
  updatedAt: string;
}

/** Mobile light-client DTO for Phase 1 Autopilot sync. */
export interface MobileAutopilotSummary {
  activeRuns: Array<Pick<AutopilotRun, "id" | "projectId" | "title" | "kind" | "state" | "rounds" | "maxRounds" | "updatedAt"> & { projectName: string }>;
  inboxRuns: Array<Pick<AutopilotRun, "id" | "projectId" | "title" | "kind" | "state" | "summary" | "unread" | "updatedAt"> & { projectName: string; findingsCount: number }>;
  openDecisions: Array<DecisionGateRecord & { runTitle: string; projectName: string }>;
  openApprovals: Array<AutopilotApprovalRecord & { runTitle: string; projectName: string }>;
}

/** Electron IPC channels for Autopilot IDE. */
export const autopilotChannels = {
  snapshot: "autopilot:snapshot",
  projectList: "autopilot:project-list",
  projectSave: "autopilot:project-save",
  projectDelete: "autopilot:project-delete",
  projectPickLocal: "autopilot:project-pick-local",
  projectInspectYaml: "autopilot:project-inspect-yaml",
  forgeSave: "autopilot:forge-save",
  forgeDelete: "autopilot:forge-delete",
  forgeTest: "autopilot:forge-test",
  loopSave: "autopilot:loop-save",
  loopDelete: "autopilot:loop-delete",
  loopRunNow: "autopilot:loop-run-now",
  runCreate: "autopilot:run-create",
  runDetail: "autopilot:run-detail",
  runPause: "autopilot:run-pause",
  runResume: "autopilot:run-resume",
  runCancel: "autopilot:run-cancel",
  runFollowUp: "autopilot:run-follow-up",
  runMarkRead: "autopilot:run-mark-read",
  runDiff: "autopilot:run-diff",
  runShip: "autopilot:run-ship",
  runTerminalCommand: "autopilot:run-terminal-command",
  commentAdd: "autopilot:comment-add",
  commentDelete: "autopilot:comment-delete",
  commentSendBatch: "autopilot:comment-send-batch",
  decisionAnswer: "autopilot:decision-answer",
  approvalDecide: "autopilot:approval-decide",
  browserNavigate: "autopilot:browser-navigate",
  browserSendCapture: "autopilot:browser-send-capture",
  browserCommandReply: "autopilot:browser-command-reply",
  browserCapturePage: "autopilot:browser-capture-page",
  settingsSave: "autopilot:settings-save",
  agentSecretStatus: "autopilot:agent-secret-status",
  agentSecretSet: "autopilot:agent-secret-set",
  agentSecretClear: "autopilot:agent-secret-clear",
  taskDispatch: "autopilot:task-dispatch",
  taskLinks: "autopilot:task-links",
} as const;

export const autopilotChangedChannel = "autopilot:changed";
export const autopilotFocusChannel = "autopilot:focus";
export const autopilotBrowserCommandChannel = "autopilot:browser-command";

export interface AutopilotChangedEvent {
  runIds?: string[];
  reason: string;
}

export interface AutopilotBrowserCommand {
  requestId: string;
  runId: string;
  action: "open" | "inspect" | "screenshot";
  url?: string;
}
