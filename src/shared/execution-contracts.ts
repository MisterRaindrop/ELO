import { botGlobalChannels } from "./settings/bot-global-channels";
import { terminalAgentLabel } from "./agent-catalog";
import type { MessageAttachment } from "./bot-contracts";
import { defaultPluginModelSettings, type PluginModelSettings } from "./plugins/plugin-model-settings";
export type ExecutionState =
  | "queued"
  | "understanding"
  | "waiting_user"
  | "running"
  | "waiting_approval"
  | "reconnecting"
  | "verifying"
  | "done"
  | "failed"
  | "cancelled";

export const terminalExecutionStates: readonly ExecutionState[] = ["done", "failed", "cancelled"];

/** Ordinary Agent chat is transient; supervised work keeps the plan and verification workflow. */
export type ExecutionMode = "chat" | "supervised";

export type WorkflowKind = "general" | "pr_review" | "ci_investigation" | "implementation" | "test_closure" | "release_check";

/** Picks a safe workflow without making ordinary chat open a configuration form. */
export function workflowForMessage(text: string): WorkflowKind {
  const value = text.trim();
  if (/(?:审核|review).{0,30}(?:PR|pull request)|(?:PR|pull request).{0,30}(?:审核|review)/iu.test(value)) return "pr_review";
  if (/(?:CI|工作流|流水线).{0,30}(?:失败|调查|排查|复现)|(?:复现|调查|排查).{0,30}(?:CI|失败)/iu.test(value)) return "ci_investigation";
  if (/(?:发布|release|上线|发版).{0,30}(?:检查|验收|准备|确认)/iu.test(value)) return "release_check";
  if (/(?:测试|test).{0,30}(?:收尾|跑完|验证|修复)/iu.test(value)) return "test_closure";
  if (/(?:实现|开发|修复|重构|build|implement|fix|refactor)/iu.test(value)) return "implementation";
  return "general";
}

/** Routes natural conversation without making the user open a separate task form. */
export function executionModeForMessage(text: string, attachments: readonly MessageAttachment[] = []): ExecutionMode {
  if (attachments.some((item) => item.kind === "task" || item.kind === "stage")) return "supervised";
  const value = text.trim();
  if (!value) return "chat";
  // Status/explanation questions stay ordinary conversation even if they mention a task.
  if (/^(?:当前|现在|有没有|是否|为什么|怎么|如何|能不能|可以吗|状态|进度)/u.test(value) && /[?？吗呢]?[。.!！]?$/u.test(value)) return "chat";
  const action = /(?:完成|做完|修复|实现|开发|审核|review|执行|推进|处理|重构|验证|测试|发布|部署|排查|解决)/iu.test(value);
  const bounded = /(?:\d+\s*个|全部|这一列|这些|逐个|依次|直到|任务|PR|代码|测试|问题|功能|目标)/iu.test(value);
  const explicit = /(?:作为任务|交给\s*Bot|持续推进|自动推进|帮我|请你|开始做)/iu.test(value);
  return action && (bounded || explicit) ? "supervised" : "chat";
}

/** What a `waiting_user` execution is waiting for. */
export type WaitingFor = "plan" | "question" | "choice" | "paused";

/** One option from an Agent-owned terminal menu mirrored into Bot chat. */
export interface AgentChoiceOption {
  /** Stable only for this prompt; normally the option number shown by the Agent. */
  id: string;
  label: string;
  selected?: boolean;
}

export interface AcceptanceCheck {
  /** Shell command run on the session host, in the session's working directory. */
  command: string;
  description?: string;
}

/** How Moshi decides whether one work item may finish. */
export type AcceptancePolicy = "must_pass" | "best_effort" | "human_confirm" | "read_only";

/** The evidence-bounded conclusion of a finished work item. */
export type WorkItemOutcome =
  | "succeeded"
  | "not_reproduced"
  | "insufficient_environment"
  | "blocked"
  | "skipped"
  | "failed";

export type WorkItemState = "queued" | "running" | "verifying" | "done" | "failed" | "skipped";

/** A durable, independently reportable step owned by the Bot rather than the Agent. */
export interface ExecutionWorkItem {
  id: string;
  title: string;
  /** One bounded instruction for the Agent. */
  instruction: string;
  acceptance: AcceptanceCheck[];
  /** Defaults are inferred for records created before this field existed. */
  acceptancePolicy?: AcceptancePolicy;
  /** Work-item ids that must finish before this item can start. */
  dependsOn?: string[];
  state: WorkItemState;
  outcome?: WorkItemOutcome;
  /** The evidence/result summary accepted by the Bot for this item. */
  result?: string;
  verification?: VerificationResult;
}

/** A live Agent hook event shown while an ordinary chat turn is running. */
export interface AgentActivity {
  seq: number;
  /** Runtime event identity including the hook producer, whose sequence may restart. */
  hookEventId?: string;
  event: string;
  detail?: string;
  at: string;
  /** Stable per-tool-call identifier (toolUseId / callID / toolCallId / itemId) for in-place status merging. */
  callId?: string;
  /** Semantic category separating tools, reasoning/thinking, approvals, status, and errors. */
  kind?: "tool" | "reasoning" | "approval" | "status" | "error";
  /** Normalized lifecycle status for single-row in-place updates. */
  status?: "pending_approval" | "running" | "done" | "failed" | "cancelled";
  /** Tool or command name (e.g. Bash, Read, Grep, Edit). */
  tool?: string;
  /** Human-readable concise summary (stripping `/bin/zsh -lc` shell wrappers). */
  summary?: string;
  /** Linked approval record ID when waiting on or resolved by an approval decision. */
  approvalId?: string;
  /** Resolution receipt for an inline approval. */
  approvalDecision?: "approved_once" | "approved_always" | "denied" | "auto_approved";
  /** Optional short output or visible thinking summary shown when expanded. */
  output?: string;
}

/** Host id of native targets that run on this Mac; any other host id is a Moshi host reached over SSH. */
export const coreHostId = "moshi-core";

/** A Core-owned Agent backend: the built-in "codex" and "claude"; later e.g. "acp:gemini". */
export type AgentBackendId = string;

export function isAgentBackendId(value: unknown): value is AgentBackendId {
  return typeof value === "string" && /^[a-z][a-z0-9_-]{0,31}(?::[a-z0-9][a-z0-9._-]{0,63})?$/u.test(value);
}

/** Display name for a backend id when the registry is not at hand (shared code, the renderer). */
export function agentBackendLabel(id: AgentBackendId): string {
  return id === "codex" ? "Codex" : id === "claude" ? "Claude" : id === "deepseek" ? "DeepSeek（OpenCode）" : terminalAgentLabel(id) ?? id;
}

export interface AgentBackendCapabilities {
  /** Refuses writes, network and unknown tools before they run, whatever the provider's own settings allow. */
  enforcesReadOnly: boolean;
  /** Continues the same provider session in a later turn. */
  resume: boolean;
  /** Hands permission requests to Moshi. */
  approvals: boolean;
  /** Hands structured questions to Moshi. */
  questions: boolean;
  /** "local": this Mac; "ssh": a Moshi host over SSH. */
  locations: ReadonlyArray<"local" | "ssh">;
}

export interface AgentBackendInfo {
  id: AgentBackendId;
  /** Display name, e.g. "Codex". */
  label: string;
  capabilities: AgentBackendCapabilities;
}

export interface AgentBackendDescription extends AgentBackendInfo {
  availability: { ok: true } | { ok: false; reason: string };
}

/** One normalized Agent event. Native adapters and the tmux fallback use the same shape. */
export interface AgentRuntimeEvent {
  id: string;
  executionId: string;
  /** "tmux" or an Agent backend id. */
  source: AgentBackendId | "tmux";
  type: "turn_started" | "turn_completed" | "tool_started" | "tool_completed" | "reasoning" | "approval_requested" | "approval_resolved" | "question" | "message" | "error"
    /** A tool or command refused by read-only enforcement before it ran. */
    | "blocked"
    /** A Bot-to-Bot handoff was received, dispatched, skipped, or blocked. */
    | "handoff";
  at: string;
  title?: string;
  detail?: string;
  /** Provider payload kept for diagnostics and evidence export. */
  data?: Record<string, unknown>;
}

export interface ExecutionRecord {
  id: string;
  /** Missing only on records created before chat mode existed; those are supervised. */
  mode?: ExecutionMode;
  workflow?: WorkflowKind;
  botId: string;
  conversationId: string;
  hostId: string;
  /** How the Agent is driven. Old records and omitted values use the tmux fallback. */
  transport?: "tmux" | "native";
  /** tmux target (session name) of the taken-over Agent session. */
  target: string;
  sessionId?: string;
  /** Working directory of a Core-owned native Agent. */
  cwd?: string;
  /** Codex thread id or Claude session id used to resume the native conversation. */
  nativeSessionId?: string;
  /**
   * Native executions run in the Bot's own provider session. Legacy tmux takeovers drive
   * whatever Agent runs in the pane, so every Bot using that pane shares one session.
   */
  sessionIsolation?: "independent" | "shared_legacy";
  paneId?: string;
  /** Native: the Agent backend. tmux: the Agent detected in the pane ("codex" or "claude"). */
  agent?: AgentBackendId;
  worktree?: ExecutionWorktree;
  goal: string;
  taskId?: string;
  /** Board tasks attached when the request was made. */
  linkedTaskIds?: string[];
  batchId?: string;
  /** Stable global queue position. Smaller values run first. */
  queueOrder?: number;
  state: ExecutionState;
  waitingFor?: WaitingFor;
  /** Projection kind separating chat / turn / task / worker / legacy_supervised without changing legacy `mode`/`state` literals. */
  runKind?: "chat" | "turn" | "task" | "worker" | "legacy_supervised";
  /** Structured pause reason when `waitingFor` is set (e.g. checkpoint, usage_limit, connector). */
  pauseReason?: string;
  /** Explicit flag so Desktop & iOS highlight human decisions even when `waitingFor === "paused"`. */
  requiresUserDecision?: boolean;
  plan?: string;
  acceptance: AcceptanceCheck[];
  contextReport?: string;
  lastReply?: string;
  question?: string;
  rounds: number;
  maxRounds: number;
  deadlineAt: string;
  failure?: string;
  verification?: VerificationResult;
  /** Ordered task graph for supervised work. Old executions may not have one. */
  workItems?: ExecutionWorkItem[];
  currentWorkItemId?: string;
  /** Recent hook activity for the in-chat live status. */
  activities?: AgentActivity[];
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
}

export type ExecutionReportFormat = "markdown" | "json";

export interface ExecutionReport {
  filename: string;
  mimeType: string;
  content: string;
}

/** A branch and worktree Core created for one execution; `path` is set once it exists. */
export interface ExecutionWorktree {
  requested: true;
  /** "conversation": the conversation's shared worktree, reused by every task of the conversation. */
  scope?: "conversation";
  repo?: string;
  /** Original project directory requested before moving into the worktree (may be a repo subdirectory). */
  sourceCwd?: string;
  path?: string;
  branch?: string;
  /** Commit the worktree started from. */
  base?: string;
  /** Immutable ownership nonce written to `<git_admin_dir>/moshi-lease`. */
  leaseNonce?: string;
  /** Canonical `<common>/worktrees/<name>` administrative directory. */
  gitAdminDir?: string;
  /** A parallel attempt the user did not pick: nothing refers to it any more, so it is listed for cleanup. */
  released?: true;
}

export interface VerificationResult {
  passed: boolean;
  at: string;
  checks: Array<{ command: string; exitCode: number; output: string }>;
  /** The Bot's own read-only Agent checked a conclusion that had no acceptance commands. */
  inspection?: ConclusionInspection;
  /** Another vendor's read-only Agent reviewed the task's changes before it was marked done. */
  review?: CrossReview;
}

export interface CrossReview {
  backend: AgentBackendId;
  verdict: "approve" | "changes_requested" | "unsure";
  findings: string;
  sessionId?: string;
}

export interface ConclusionInspection {
  backend: AgentBackendId;
  verdict: "confirmed" | "refuted" | "unsure";
  evidence: string;
  sessionId?: string;
}

/**
 * How a result was checked: Moshi ran acceptance commands that passed, the Bot's read-only
 * inspector confirmed it, or nobody checked it independently.
 */
export function verificationKind(verification: VerificationResult | undefined): "commands" | "inspected" | "unverified" {
  if (verification?.passed && verification.checks.length > 0) return "commands";
  if (verification?.inspection?.verdict === "confirmed") return "inspected";
  return "unverified";
}

export type ApprovalDecision = "approved" | "denied";
export type ApprovalRisk = "low" | "high" | "hard_floor";

export interface ApprovalRecord {
  id: string;
  executionId: string;
  command: string;
  agent?: AgentBackendId;
  risk: ApprovalRisk;
  requestedAt: string;
  decision?: ApprovalDecision;
  /** "user", "terminal" (answered directly in tmux), or `bot:<id>` for a lead Bot. */
  decidedBy?: string;
  decidedAt?: string;
}

export interface TakeoverTarget {
  hostId: string;
  /** Moshi session id; the tmux target is resolved from it. */
  sessionId: string;
  /** Omitted means the existing tmux transport. */
  transport?: "tmux" | "native";
  /** Agent backend of a Core-owned native target. */
  provider?: AgentBackendId;
  /** Supervised work on this (local, git) target runs in its own new worktree and branch. */
  worktree?: boolean;
  /** Absolute local working directory for a Core-owned native Agent. */
  cwd?: string;
  /** Human-readable project name shown in the picker and composer chip. */
  label?: string;
}

export interface CreateExecutionsInput {
  conversationId: string;
  mode?: ExecutionMode;
  workflow?: WorkflowKind;
  botId?: string;
  clientMessageId: string;
  goal: string;
  targets: TakeoverTarget[];
  /** One board task per target, in the same order (board assignment). */
  taskIds?: string[];
  /** Tasks, columns and hosts attached in the chat: added to the goal; their tasks are linked to every execution. */
  attachments?: MessageAttachment[];
}

export interface CoreSettings {
  maxDurationHours: number;
  maxRounds: number;
  preventSleep: boolean;
  /** Starts the signed production app after the user signs in, so schedules can run without opening a window. */
  launchAtLogin: boolean;
  /** App-level proxy URL (e.g. http://127.0.0.1:7890) for updates, browser, and connectors; empty uses system proxy / shell env. */
  proxy: string;
  /** Optional bypass rules for the app proxy (semicolon-separated when normalized, e.g. localhost;127.0.0.1;*.internal). */
  proxyBypassRules: string;
  /** Dedicated AI proxy URL (e.g. http://127.0.0.1:7890) for AI APIs, quotas, and local Agents; empty falls back to `proxy`. */
  aiProxy: string;
  /** Optional bypass rules for the AI proxy (semicolon-separated when normalized). */
  aiProxyBypassRules: string;
  /** Whether to inject the effective AI proxy into newly created local terminals (default true). */
  proxyLocalTerminals: boolean;
  /** The Bot's own read-only Agent checks read-only conclusions that have no acceptance commands. */
  inspectConclusions: boolean;
  /** Group budget, shared by every task of one busy period of a group chat. */
  groupMaxConcurrent: number;
  groupMaxRounds: number;
  groupMaxDurationHours: number;
  /** Another vendor's read-only Agent reviews native write tasks before they are marked done. */
  crossReview: boolean;
  /** The user's rules for cross review, read like AGENTS.md: what must be fixed and at most how many rounds. */
  reviewSpec: string;
  /**
   * The user's dispatch rules: what Bots and Agents must ask first, in the user's own words. Leads,
   * members and the Auto review read them; empty means none (Moshi ships no policy of its own here).
   */
  dispatchRules: string;
  /** The model plugins call through `model.complete`; API keys are in the Keychain, never here. */
  pluginModel: PluginModelSettings;
  /**
   * 重启后继续工作: structured chats a quit, crash or update cut mid-turn continue by themselves when
   * Moshi opens again (once per cut), and usage-limit pauses waiting across a restart continue too.
   * Off: they wait for the user's 继续. On by default, as Orca's "Resume work on restart".
   */
  resumeWorkOnRestart: boolean;
  /** A chat or Bot task a usage limit stopped continues by itself once the limit resets (on by default, as in Orca). */
  autoContinueAfterUsageLimit: boolean;
}

/** Shown in the empty dispatch-rules field as an example; never applied. */
export const DISPATCH_RULES_EXAMPLE = "例如：\n- 改数据库结构、删除文件、git push 之前先问我\n- 只在 worktree 里改代码，不要动主分支\n- 涉及生产环境的命令一律交给我";

const P0_P1_SPEC = `# 交叉审核规范

## 问题分级
- 只把 P0、P1 当作必须修的问题：
  - P0：结果错误、数据丢失、崩溃、安全漏洞、测试失败
  - P1：遗漏需求、明显的边界情况没处理、错误处理缺失、改动超出范围
- P2 及以下（风格、命名、可选优化）只列出来，不要求修改。

## 迭代
- 改完 → 另一家 Agent 复审 → 有 P0/P1 就退回修改。
- P0、P1 全部修完且复审通过，就算完成。
- 最多 3 轮。第 3 轮后仍有 P0/P1，停下来交给用户决定。

## 汇报
- 每轮写清楚：发现了哪些 P0/P1、改了什么、怎么验证的。
- 还剩哪些 P0/P1，打算怎么处理。`;

/** Cross-review rules the user starts from; the text itself is what the Bot and the reviewer read. */
export const reviewSpecTemplates: ReadonlyArray<{ id: string; name: string; detail: string; text: string }> = [
  { id: "p0-p1", name: "只修 P0/P1", detail: "最多 3 轮", text: P0_P1_SPEC },
  {
    id: "strict", name: "严格", detail: "P0–P2 都修，最多 5 轮",
    text: P0_P1_SPEC
      .replace("- P2 及以下（风格、命名、可选优化）只列出来，不要求修改。", "- P2（可读性、命名、重复代码）也要修；P3 只列出来。")
      .replace("有 P0/P1 就退回修改", "有 P0–P2 就退回修改")
      .replace("P0、P1 全部修完且复审通过", "P0–P2 全部修完且复审通过")
      .replace("最多 3 轮。第 3 轮后仍有 P0/P1", "最多 5 轮。第 5 轮后仍有 P0–P2"),
  },
  {
    id: "p0", name: "只看 P0", detail: "最多 1 轮",
    text: P0_P1_SPEC
      .replace(/ {2}- P1：.*\n/u, "")
      .replace("只把 P0、P1 当作", "只把 P0 当作")
      .replace("- P2 及以下", "- P1 及以下")
      .replace("有 P0/P1 就退回修改", "有 P0 就退回修改")
      .replace("P0、P1 全部修完", "P0 全部修完")
      .replace("最多 3 轮。第 3 轮后仍有 P0/P1", "最多 1 轮。第 1 轮后仍有 P0")
      .replace(/P0\/P1/gu, "P0"),
  },
];

/**
 * How many times a review may send work back before the user decides: the "最多 N 轮" the spec
 * states (1–10), or 3 when it states none.
 */
export function reviewRoundLimit(spec: string): number {
  const stated = /最多\s*(\d+)\s*轮/u.exec(spec);
  const rounds = stated ? Number(stated[1]) : 3;
  return Math.min(10, Math.max(1, rounds));
}

export const defaultCoreSettings: CoreSettings = {
  maxDurationHours: 8,
  maxRounds: 30,
  preventSleep: true,
  launchAtLogin: false,
  proxy: "",
  proxyBypassRules: "",
  aiProxy: "",
  aiProxyBypassRules: "",
  proxyLocalTerminals: true,
  inspectConclusions: true,
  groupMaxConcurrent: 3,
  groupMaxRounds: 60,
  groupMaxDurationHours: 12,
  crossReview: false,
  reviewSpec: P0_P1_SPEC,
  dispatchRules: "",
  pluginModel: defaultPluginModelSettings,
  resumeWorkOnRestart: true,
  autoContinueAfterUsageLimit: true,
};

export const executionChannels = {
  list: "execution:list",
  create: "execution:create",
  confirmPlan: "execution:confirm-plan",
  decideApproval: "execution:decide-approval",
  answerNativeQuestion: "execution:answer-native-question",
  answerChoice: "execution:answer-choice",
  cancel: "execution:cancel",
  pause: "execution:pause",
  resume: "execution:resume",
  approvals: "execution:approvals",
  settingsGet: botGlobalChannels.settingsGet,
  settingsSave: botGlobalChannels.settingsSave,
  taskLinks: "execution:task-links",
  queueUpdate: "execution:queue-update",
  queueMove: "execution:queue-move",
  queueRunNext: "execution:queue-run-next",
  runtimeEvents: "execution:runtime-events",
  exportReport: "execution:export-report",
} as const;

/** The latest Bot execution of a board task, shown on its card. */
export interface TaskExecutionLink {
  taskId: string;
  executionId: string;
  conversationId: string;
  botId: string;
  botName?: string;
  state: ExecutionState;
  waitingFor?: WaitingFor;
  target: string;
  updatedAt: string;
}

export function isActiveExecution(execution: Pick<ExecutionRecord, "state">): boolean {
  return !terminalExecutionStates.includes(execution.state);
}

export function executionStateLabel(execution: Pick<ExecutionRecord, "state" | "waitingFor">): string {
  switch (execution.state) {
    case "queued": return "排队中";
    case "understanding": return "了解上下文";
    case "waiting_user":
      return execution.waitingFor === "plan" ? "等待确认方案" : execution.waitingFor === "choice" ? "等待你选择" : execution.waitingFor === "paused" ? "已暂停" : "等待你回答";
    case "running": return "推进中";
    case "waiting_approval": return "等待批准";
    case "reconnecting": return "重新连接";
    case "verifying": return "验收中";
    case "done": return "已完成";
    case "failed": return "失败";
    case "cancelled": return "已取消";
  }
}
