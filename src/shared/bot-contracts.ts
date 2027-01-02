import { MAX_ATTACHED_IMAGES } from "./image-limits";
import { pluginModelChannels } from "./settings/plugin-model-channels";
import type { NewSessionEffort } from "./contracts";
import type { AgentBackendId, AgentChoiceOption, ApprovalRecord, ExecutionRecord, TakeoverTarget } from "./execution-contracts";

/** "animal": one of the app's animal pictures, `avatar` being its id (shared/bot-animals). */
export type BotAvatarKind = "emoji" | "symbol" | "monogram" | "image" | "animal";
/** A custom avatar is a square picture the editor has already cropped and shrunk, kept inline. */
export const MAX_AVATAR_IMAGE_CHARS = 300_000;
const avatarImagePattern = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;

export function isAvatarImage(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_AVATAR_IMAGE_CHARS && avatarImagePattern.test(value);
}
export type BotStatus = "idle" | "working" | "replying" | "waiting";
export type LeadLevel = "readonly" | "auto" | "full";
export const brainProviders = ["codex", "claude", "antigravity", "gemini", "opencode", "deepseek", "openai", "custom"] as const;
export type BrainProvider = (typeof brainProviders)[number];

export function isBrainProvider(value: unknown): value is BrainProvider {
  return typeof value === "string" && (brainProviders as readonly string[]).includes(value);
}

export const brainProviderLabels: Record<BrainProvider, { zh: string; en: string }> = {
  codex: { zh: "Codex / GPT", en: "Codex / GPT" },
  claude: { zh: "Claude Code", en: "Claude Code" },
  antigravity: { zh: "Antigravity (AGY)", en: "Antigravity (AGY)" },
  gemini: { zh: "Gemini", en: "Gemini" },
  opencode: { zh: "OpenCode", en: "OpenCode" },
  deepseek: { zh: "DeepSeek", en: "DeepSeek" },
  openai: { zh: "OpenAI API", en: "OpenAI API" },
  custom: { zh: "其他（OpenAI 兼容）", en: "Custom (OpenAI-compatible)" },
};
/** How hard the Bot's brain thinks; "auto" keeps Moshi's per-step defaults. */
export type ReasoningEffort = "auto" | NewSessionEffort;
export const reasoningEfforts: readonly ReasoningEffort[] = ["auto", "low", "medium", "high", "xhigh", "max"];

/** Something attached to a message: a board task, a whole column, a host, a local text file, or a pasted image. */
export interface MessageAttachment {
  /** An image's `id` is its stored file's name (see `IMAGE_ATTACHMENT_ID`). */
  kind: "task" | "stage" | "host" | "file" | "image";
  id: string;
  label: string;
  /** What the Bot reads about it (task description, open checklist, file text, ...). Not shown in the chat. */
  context?: string;
  /** Board tasks this attachment stands for, linked to executions it starts. */
  taskIds?: string[];
}

/** A pasted image is stored by Core under this name; the bytes never travel in the message. */
export const IMAGE_ATTACHMENT_ID = /^[0-9a-f]{32}\.(?:png|jpg|gif|webp)$/u;
/** Claude accepts images up to 5 MB. */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES_PER_MESSAGE = MAX_ATTACHED_IMAGES;

/** Per-conversation retention (B-12). Older messages are pruned on write. */
export const MAX_CONVERSATION_MESSAGES = 10_000;
export const MAX_MESSAGE_TEXT = 100_000;

/** Per-Bot verification & constraint overrides; absent fields inherit global defaults. */
export interface BotRules {
  inspectConclusions?: boolean;
  crossReview?: boolean;
  reviewSpec?: string;
  dispatchRules?: string;
}

export interface BotRecord {
  id: string;
  name: string;
  /** Emoji character, symbol id, an image data URL, or empty for monograms. */
  avatar: string;
  avatarKind: BotAvatarKind;
  avatarColor?: string;
  responsibility: string;
  environment: string;
  /** Host used when the Bot opens new sessions later; taken-over sessions keep their own host. */
  runHostId?: string;
  /** Hosts the takeover picker shows first; empty means any host. */
  hostIds?: string[];
  /** Agent the Bot works with when Moshi starts a session for it; absent means automatic. */
  defaultAgent?: AgentBackendId;
  /** Model of `defaultAgent` for the Bot's brain and Agent; absent uses that provider's default. */
  model?: string;
  /** Per-Agent saved default model map so switching a Bot's defaultAgent preserves each Agent's own model without cross-contamination. */
  agentModels?: Partial<Record<string, string>>;
  /** Thinking depth for the Bot's brain and Agent; absent follows the conversation's. */
  reasoningEffort?: ReasoningEffort;
  /** Per-Bot verification & constraint rules; absent fields fall back to global defaults. */
  rules?: BotRules;
  createdAt: string;
  updatedAt: string;
}

export interface BotModelSelectionTag {
  provider: string;
  model?: string;
  effort?: string;
}

export interface BotModelSwitchInfo {
  from: BotModelSelectionTag;
  to: BotModelSelectionTag;
}

export interface BotMessageRecord {
  id: string;
  conversationId: string;
  sender: "me" | "bot" | "system";
  senderBotId?: string;
  text: string;
  /** Structured payload for cards such as plan confirmation and approvals. */
  meta?: BotMessageMeta;
  /** Optional persisted effective model/effort transition marker for timeline dividers. */
  modelSwitch?: BotModelSwitchInfo;
  /** The message this one replies to (the user's reply to a member or a question in a group room). */
  replyTo?: BotMessageReplyTo;
  createdAt: string;
}

/** What a reply keeps of the message it answers: whose it was and its first words, for the quote. */
export interface BotMessageReplyTo {
  messageId: string;
  sender: "me" | "bot" | "system";
  botId?: string;
  /** The first words of the quoted message (bounded by `MAX_REPLY_EXCERPT`). */
  excerpt: string;
}

/** Longest quote a reply keeps of the message it answers. */
export const MAX_REPLY_EXCERPT = 280;

export type BotMessageMeta =
  | { kind: "plan"; executionId: string }
  /** `decision` once answered or expired: the card then shows one line instead of the whole request. */
  | { kind: "approval"; executionId: string; approvalId: string; decision?: "approved" | "denied" | "expired"; canAlwaysAllow?: boolean }
  | {
    kind: "question";
    executionId: string;
    confirmDone?: boolean;
    native?: NativeAgentQuestion[];
    /** Who asked: the provider's own question tool, an Agent reply listing choices, or the Bot's brain. */
    source?: "provider" | "agent" | "bot";
  }
  | { kind: "choice"; executionId: string; choiceId: string; options: AgentChoiceOption[]; multiple: boolean }
  | { kind: "report"; executionId: string }
  | { kind: "attachments"; items: MessageAttachment[] }
  /** `held`: waiting for a workspace or an Agent that can run; the card offers to try again. */
  | { kind: "handoff"; handoffId: string; state: BotHandoffState; fromBotId: string; toBotId: string; hop: number; executionId?: string; held?: boolean }
  /** A single chat's Bot offering to start work in the workspace; nothing runs until the user accepts. */
  | { kind: "work_offer"; botId: string; goal: string; state: "open" | "started" | "declined"; executionId?: string }
  /** The Bot changed its notebook while replying; the quiet line under the reply offers to undo it. */
  /** `kept`: entries the undo left alone because the user changed them since. */
  | { kind: "memory"; botId: string; changes: BotMemoryChange[]; undone?: boolean; kept?: number }
  /**
   * A member answered another member's request in a group room: `answererBotId` did what
   * `askerBotId` asked in `requestMessageId` (the asker's message), with the answer in the text.
   */
  | { kind: "peer_answer"; handoffId: string; answererBotId: string; askerBotId: string; requestMessageId: string }
  /** A chat turn finished without a final text reply; rendered as a compact collapsible receipt in the stream. */
  | { kind: "turn_receipt"; executionId: string; botId?: string }
  /** A legacy worktree whose branch drifted before `moshi-lease` existed; user can claim it in one click. */
  | { kind: "worktree_claim"; path: string; branch: string; expectedBranch: string; state: "open" | "claimed" | "dismissed" }
  /** Native in-chat Forge onboarding offer (GitHub / self-hosted GitLab); host is strictly server-parsed from Owner's message. */
  | {
    kind: "connector_offer";
    offerId: string;
    provider: "github" | "gitlab";
    instanceId: string;
    hostDisplay: string;
    webBaseUrl: string;
    subjectUrl: string;
    repositoryPath: string;
    number: number;
    firstTimeHost: boolean;
    lookalikeWarning?: string;
    detectedCliAccount?: { user: string; host: string };
    patDeepLink?: string;
    scopes: string[];
    state: "open" | "connected" | "consumed" | "dismissed";
    connectedUsername?: string | null;
    sourceMessageId?: string;
  };

/** One entry of a Bot's notebook: what it keeps across conversations. */
export interface BotMemoryEntry {
  id: string;
  botId: string;
  text: string;
  /** "bot": the Bot wrote it while replying; "user": written in the Bot's settings. */
  source: "bot" | "user";
  /** The conversation it came from, when the Bot wrote it. */
  conversationId?: string;
  /** Absent: the notebook every reply carries first; "archive": put away by a tidy-up; else a topic. */
  topic?: string;
  createdAt: string;
  updatedAt: string;
}

/** What one change did, with what undoing it needs. */
export type BotMemoryChange =
  | { op: "add"; entry: BotMemoryEntry }
  | { op: "update"; entry: BotMemoryEntry; previous: string }
  /** `evicted`: dropped to make room for a new entry in a full notebook. */
  | { op: "remove"; entry: BotMemoryEntry; evicted?: true };

/** A Bot's notebook for its settings; `omittedIds` are past the budget each reply carries. */
export interface BotMemoryView {
  entries: BotMemoryEntry[];
  omittedIds: string[];
}

/** Longest notebook entry, in characters. */
export const BOT_MEMORY_ENTRY_MAX = 500;

/** `waiting`: a lead's dispatch entry waiting for earlier entries of the same dispatch to complete. */
export type BotHandoffState = "waiting" | "pending" | "dispatched" | "completed" | "skipped" | "loop_blocked" | "failed";

/** One durable Bot-to-Bot handoff created when a Bot's completed reply @mentions another member. */
export interface BotHandoffRecord {
  id: string;
  conversationId: string;
  /** The first Bot reply of the chain; every hop of one chain shares it. */
  chainId: string;
  hop: number;
  /** Bots that already took part in the chain; a handoff back to one of them is a loop. */
  visited: string[];
  fromBotId: string;
  toBotId: string;
  sourceMessageId: string;
  sourceExecutionId?: string;
  evidence: BotHandoffEvidence;
  state: BotHandoffState;
  reason?: string;
  /** The recipient's execution when the handoff runs on an Agent session. */
  executionId?: string;
  /** Handoffs of the same dispatch that must complete before this one starts. */
  dependsOn?: string[];
  /** The recipient's reply or report once the handoff completed (bounded). */
  result?: string;
  createdAt: string;
  updatedAt: string;
}

/** One line of a group's blackboard: a task handed to a member, built from its handoff record. */
export interface GroupBoardEntry {
  handoffId: string;
  member: string;
  task: string;
  state: BotHandoffState;
  /** The result once completed, or why it did not run. */
  outcome?: string;
  /** Members whose work it waits for. */
  waitingFor?: string[];
  updatedAt: string;
}

/**
 * API keys Moshi keeps in the Keychain: the DeepSeek ACP Agent's (plugins use it too when their
 * model is DeepSeek), and the keys of the other providers of 插件用的模型 (`pluginModelProviderInfo`).
 */
export { agentSecretIds } from "./settings/plugin-model-channels";

export const handoffStateLabels: Record<BotHandoffState, string> = {
  waiting: "等待前置", pending: "待开始", dispatched: "进行中", completed: "已完成", skipped: "已跳过", loop_blocked: "已阻止", failed: "失败",
};

/** What the previous Bot produced, kept whole (bounded) instead of a lossy one-line prompt. */
export interface BotHandoffEvidence {
  fromBotName: string;
  toBotName: string;
  /** The lines of the reply that address the recipient. */
  request: string;
  /** The previous Bot's full reply (bounded). */
  result: string;
  target?: string;
  provider?: AgentBackendId;
  nativeSessionId?: string;
  sessionIsolation?: "independent" | "shared_legacy";
  workItems?: Array<{ title: string; state: string; outcome?: string; result?: string }>;
  verification?: { passed: boolean; checks: Array<{ command: string; exitCode: number }> };
  /** Results of the entries this one waited for, added when it starts. */
  dependencies?: Array<{ botName: string; task: string; result: string }>;
  /** What the user last said before the chain started, so the recipient needs no chat history. */
  userRequest?: string;
  /** The lead marked the task as read-only: it runs read-only in the project, without a worktree. */
  readOnly?: boolean;
  /**
   * One of several members doing the same task, as the user asked (`group` is the dispatching
   * message). `chosen` is set on every attempt of the group once the user picked one.
   */
  /** `expired`: the user never picked one, and the group is no longer offered to the lead. */
  attempt?: { group: string; index: number; of: number; members: string[]; chosen?: string; expired?: true };
}

export interface BotConversationRecord {
  id: string;
  kind: "direct" | "group";
  name: string;
  memberIds: string[];
  leadBotId?: string;
  leadLevel: LeadLevel;
  /** Thinking depth for this conversation's Bot work. */
  reasoningEffort: ReasoningEffort;
  /** Local subscription CLI used as this conversation's decision brain. */
  brainProvider: BrainProvider;
  /** Provider model id; absent follows that provider's current/default model. */
  brainModel?: string;
  /** Direct chats: which Agent permission requests the Bot may approve (same levels as a group lead). */
  approvalLevel: LeadLevel;
  /** Agent sessions kept attached to this conversation until the user removes them. */
  linkedTargets: TakeoverTarget[];
  /** Where Moshi starts Agents for this conversation when no session is linked; absent is a temporary workspace not created yet. */
  workspace?: ConversationWorkspace;
  createdAt: string;
  updatedAt: string;
  lastMessage?: BotMessageRecord;
  messageCount: number;
  /**
   * Set on a task's own chat (a thread): the conversation it belongs to. A thread takes its kind,
   * members, lead, levels, brain and workspace from there; only its worktree is its own.
   */
  parentId?: string;
  /** The board task a thread is about. */
  taskId?: string;
}

/** Where a task's thread stands, as the task switcher shows it. */
export type ThreadStatus = "running" | "waiting" | "idle" | "closed";

export interface ThreadSummary {
  /** The thread's conversation id. */
  id: string;
  taskId: string;
  title: string;
  status: ThreadStatus;
  /** Waiting threads: when it joined the review queue (or was skipped to its end); the queue is oldest first. */
  queuedAt?: string;
  /** Waiting since the user last opened it. */
  unread: boolean;
  /** Who works on it and where, from its latest execution. */
  botId?: string;
  agent?: string;
  hostId?: string;
  /** The thread's latest message, for the folded task in the conversation. */
  preview?: { sender: BotMessageRecord["sender"]; text: string; createdAt: string };
  updatedAt: string;
}

/** `read`: opened; `skip`: to the end of the queue; `close`: done (ticks the board card); `reopen`: back to work. */
export type ThreadReviewAction = "read" | "skip" | "close" | "reopen";

/**
 * A conversation's workspace: a project the user chose, or a temporary directory Moshi creates on
 * this Mac the first time it is needed (its path is fixed then, so renaming the chat keeps it).
 */
export interface ConversationWorkspace {
  kind: "project" | "temp";
  hostId: string;
  /** Absolute; for a temporary workspace, set once it exists. */
  path?: string;
  /** Projects only: writes go to the conversation's own worktree. Absent means on. */
  isolate?: boolean;
  /** The conversation's worktree once created (local git projects that allow writes). */
  worktree?: ConversationWorktree;
}

export interface ConversationWorktree {
  repo: string;
  path: string;
  branch: string;
  /** Commit it started from. */
  base: string;
  /** Where the Agent works inside it: the project's subdirectory of the repository. */
  cwd: string;
  /** Immutable ownership nonce written to `<git_admin_dir>/moshi-lease`. */
  leaseNonce?: string;
  /** Canonical `<common>/worktrees/<name>` administrative directory. */
  gitAdminDir?: string;
  /** Timestamp when a drifted legacy worktree was explicitly claimed by the user. */
  claimedAt?: string;
  /** Preserve forward-compatible extension fields across parse/serialize cycles. */
  [extra: string]: unknown;
}

/** A worktree under Moshi's worktree directory that no execution or conversation refers to any more. */
export interface OrphanWorktree {
  path: string;
  repo?: string;
  branch?: string;
  /** Uncommitted or untracked changes: Moshi never removes it. */
  dirty: boolean;
}

export interface BotWorkspaceSnapshot {
  bots: BotRecord[];
  conversations: BotConversationRecord[];
  /** Active executions and the most recent finished ones, newest first. */
  executions?: ExecutionRecord[];
  /** Permission requests waiting for the user. */
  pendingApprovals?: ApprovalRecord[];
  /** Bots writing a chat reply right now (or queued to). */
  replying?: Array<{ conversationId: string; botId: string }>;
  /** Durable automations owned by the Mac Bot Core. */
  schedules?: BotScheduleRecord[];
  /** Recent durable schedule runs for the global runtime center. */
  scheduleRuns?: BotScheduleRunRecord[];
}

export type BotScheduleKind = "daily" | "interval";
export type BotScheduleMisfirePolicy = "run_once" | "skip" | "catch_up";
export type BotScheduleRunState = "pending" | "running" | "dispatched" | "retry_wait" | "succeeded" | "failed" | "skipped";

export interface BotScheduleRecord {
  id: string;
  conversationId: string;
  name: string;
  prompt: string;
  kind: BotScheduleKind;
  /** Local HH:mm for daily schedules. */
  localTime?: string;
  /** Daily schedules only: run Monday through Friday in `timeZone`. */
  weekdaysOnly?: boolean;
  /** IANA time zone, for example Asia/Shanghai. */
  timeZone: string;
  /** Interval schedules only. */
  intervalMinutes?: number;
  enabled: boolean;
  retryLimit: number;
  retryInitialMinutes: number;
  retryMaxMinutes: number;
  misfirePolicy: BotScheduleMisfirePolicy;
  misfireGraceMinutes: number;
  notifyOnFailure: boolean;
  lastRunAt?: string;
  lastRunKey?: string;
  lastError?: string;
  lastExecutionIds: string[];
  nextRunAt?: string;
  /** Workspace reset policy for scheduled runs; defaults to preserving the conversation's workspace. */
  resetPolicy?: "conversation" | "sticky_branch" | "reusable_clean_reset" | "ephemeral_fresh";
  /** Persistent plan-level circuit breaker state. */
  breakerState?: "closed" | "open" | "half_open";
  breakerEpoch?: number;
  breakerReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface BotScheduleRunRecord {
  id: string;
  scheduleId: string;
  runKey: string;
  trigger: "schedule" | "manual" | "retry";
  scheduledAt: string;
  state: BotScheduleRunState;
  attempt: number;
  nextAttemptAt?: string;
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  executionIds: string[];
  createdAt: string;
  updatedAt: string;
}

export interface BotScheduleDraft {
  id?: string;
  conversationId: string;
  name: string;
  prompt: string;
  kind: BotScheduleKind;
  localTime?: string;
  weekdaysOnly?: boolean;
  timeZone?: string;
  intervalMinutes?: number;
  enabled: boolean;
  retryLimit?: number;
  retryInitialMinutes?: number;
  retryMaxMinutes?: number;
  misfirePolicy?: BotScheduleMisfirePolicy;
  misfireGraceMinutes?: number;
  notifyOnFailure?: boolean;
}

export interface BotDraftInput {
  name: string;
  avatar: string;
  avatarKind: BotAvatarKind;
  avatarColor?: string;
  responsibility: string;
  environment: string;
  runHostId?: string;
  hostIds?: string[];
  /** When explicitly false, empty `hostIds` is rejected instead of widening to all hosts. */
  allowAllHosts?: boolean;
  defaultAgent?: AgentBackendId;
  model?: string;
  agentModels?: Partial<Record<string, string>>;
  reasoningEffort?: ReasoningEffort;
  rules?: BotRules;
}

export interface ConversationOptionsInput {
  id: string;
  reasoningEffort?: ReasoningEffort;
  approvalLevel?: LeadLevel;
  brainProvider?: BrainProvider;
  brainModel?: string;
  linkedTargets?: TakeoverTarget[];
  /** null goes back to a temporary workspace. */
  workspace?: ConversationWorkspace | null;
}

export interface NativeAgentQuestionOption {
  label: string;
  description?: string;
}

export interface NativeAgentQuestion {
  id: string;
  header: string;
  question: string;
  options: NativeAgentQuestionOption[];
  allowOther?: boolean;
  secret?: boolean;
  /** More than one option may be picked; otherwise the card is single-choice. */
  multiSelect?: boolean;
}

export interface BrainModelOption {
  /** Bundled choices are distinguishable from CLI/API catalog entries. */
  catalogSource?: "fallback" | "cli" | "api";
  provider: BrainProvider;
  /** Group display label for the model picker; falls back to `brainProviderLabels[provider]`. */
  providerLabel?: string;
  providerLabelEn?: string;
  /** Active managed CLI account id/label when applicable. */
  accountId?: string;
  accountLabel?: string;
  /** Empty means use the provider's current/default model. */
  id: string;
  label: string;
  /** English variant of labels added by the catalogue, never a saved user value. */
  labelEn?: string;
  isDefault?: boolean;
  supportedEfforts: ReasoningEffort[];
  variants?: Partial<Record<NewSessionEffort, string>>;
  /** Optional reason shown when a configured provider is not currently runnable. */
  unavailableReason?: string;
}

export type QueuedBotMessageState = "queued" | "sending" | "paused" | "unconfirmed" | "cancelled";

export interface QueuedBotMessage {
  id: string;
  clientMessageId: string;
  conversationId: string;
  targetExecutionId: string;
  targetAgentId: AgentBackendId;
  text: string;
  attachments?: MessageAttachment[];
  replyToMessageId?: string;
  revision: number;
  order: number;
  state: QueuedBotMessageState;
  submittedAt: string;
  pauseReason?: string;
}

export interface SendBotMessageInput {
  conversationId: string;
  clientMessageId: string;
  text: string;
  /** Answers this execution's plan or question, whoever else is waiting. */
  replyToExecutionId?: string;
  /** Quotes this message of the same conversation (a member's reply, a question). */
  replyToMessageId?: string;
  attachments?: MessageAttachment[];
  /** Optional explicit delivery hint from the composer ("auto" | "queue" | "steer" | "parallel"). */
  deliveryMode?: "auto" | "queue" | "steer" | "parallel";
  /** Optional explicit target Agent when dispatching a parallel sub-execution. */
  targetAgentId?: AgentBackendId;
}

/** What a group's Stop did: executions it stopped, handoffs it called off, and any that would not stop. */
export interface GroupStopResult {
  stopped: number;
  skipped: number;
  failed: Array<{ executionId: string; message: string }>;
}

export interface MessagePageInput {
  conversationId: string;
  /** Return messages strictly older than this message id. */
  beforeId?: string;
  limit?: number;
}

export interface BotChangedEvent {
  /** Conversations whose data changed. An empty list signals a workspace-wide change. */
  conversationIds: string[];
  /** Members of the changed conversations, resolving task threads through their parents. */
  botIds?: string[];
}

/** Shape of the renderer's pre-Core localStorage data (`moshi-hub.bot-workspace.v1`). */
export interface LegacyBotWorkspace {
  bots?: unknown;
  conversations?: unknown;
}

export const botChannels = {
  snapshot: "bot:snapshot",
  messages: "bot:messages",
  createBot: "bot:create",
  updateBot: "bot:update",
  deleteBot: "bot:delete",
  openDirect: "bot:open-direct",
  createGroup: "bot:create-group",
  renameConversation: "bot:rename-conversation",
  deleteConversation: "bot:delete-conversation",
  setLead: "bot:set-lead",
  setConversationOptions: "bot:set-conversation-options",
  /** Thinking depths the local Codex model supports. */
  effortOptions: "bot:effort-options",
  /** Display name of the Codex model currently configured for the Bot brain. */
  modelLabel: "bot:model-label",
  /** Models available through the locally installed Codex and Claude CLIs. */
  modelOptions: "bot:model-options",
  /** Opens a folder picker and creates a durable Core-owned native Agent target. */
  nativeTargetPick: "bot:native-target-pick",
  /** Core-owned Agent backends with their availability (`AgentBackendDescription[]`). */
  agentBackends: "bot:agent-backends",
  /** Single chat: hand a native session to the user's terminal / back to the Bot, list handed ones, or adopt a tmux session. */
  terminalContinue: "bot:terminal-continue",
  terminalReturn: "bot:terminal-return",
  terminalSessions: "bot:terminal-sessions",
  terminalAdopt: "bot:terminal-adopt",
  /** API keys in the Keychain (`agentSecretIds`): status `{ [agentId]: boolean }`, set `{ agentId, secret }`, clear `{ agentId }`. The key is never sent back. */
  agentSecretStatus: pluginModelChannels.agentSecretStatus,
  agentSecretSet: pluginModelChannels.agentSecretSet,
  agentSecretClear: pluginModelChannels.agentSecretClear,
  /** A group's blackboard (`GroupBoardEntry[]`, oldest first). */
  groupBoard: "bot:group-board",
  /** Picks a local project folder as a conversation's workspace (`{ conversationId }`). */
  workspacePick: "bot:workspace-pick",
  /** Shows a conversation's workspace in Finder, creating a temporary one first (`{ conversationId }`). */
  workspaceReveal: "bot:workspace-reveal",
  /** Persistent mid-turn follow-up queue (docked above the composer, below active turns). */
  queueList: "bot:queue-list",
  queueUpdate: "bot:queue-update",
  queueCancel: "bot:queue-cancel",
  queueMove: "bot:queue-move",
  queueSendNow: "bot:queue-send-now",
  queueResume: "bot:queue-resume",
  /** Accepts or declines a single chat's work offer (`{ messageId, accept }`). */
  workOfferAnswer: "bot:work-offer-answer",
  /** Claims or dismisses a legacy drifted conversation worktree (`{ conversationId, messageId, accept }`). */
  worktreeClaim: "bot:worktree-claim",
  /** Native Forge onboarding card actions (never routed through MCP `request_secret`). */
  connectorOfferAdoptCli: "bot:connector-offer-adopt-cli",
  connectorOfferSavePat: "bot:connector-offer-save-pat",
  connectorOfferDismiss: "bot:connector-offer-dismiss",
  connectorOfferRetry: "bot:connector-offer-retry",
  /** A Bot's notebook: list `{ botId }` → `BotMemoryView`; save `{ botId, id?, text }` adds or rewrites one entry; delete `{ botId, id }`; clear `{ botId }`. */
  memoryList: "bot:memory-list",
  memorySave: "bot:memory-save",
  memoryDelete: "bot:memory-delete",
  memoryClear: "bot:memory-clear",
  /** Takes back what the Bot changed in its notebook with one reply (`{ messageId }` of the quiet line). */
  memoryUndo: "bot:memory-undo",
  /** Starts a group's handoffs that were held for lack of a workspace or Agent (`{ conversationId }`). */
  handoffRetry: "bot:handoff-retry",
  /** Stops every member's running work in a group room, or one member's (`{ conversationId, botId? }` → `GroupStopResult`). */
  groupStop: "bot:group-stop",
  /** A group's members and lead (`{ conversationId, memberIds, leadBotId?, leadLevel? }` → the conversation). */
  groupMembers: "bot:group-members",
  /** A fresh room with a group's members, lead and workspace, its history empty (`{ conversationId }` → the new conversation). */
  groupNewThread: "bot:group-new-thread",
  /** Worktrees nothing refers to any more (`OrphanWorktree[]`), and removing clean ones the user confirmed (`{ paths }`). */
  orphanWorktrees: "bot:orphan-worktrees",
  orphanWorktreeRemove: "bot:orphan-worktree-remove",
  /** Gives each board task its own thread under a conversation and starts it (`{ conversationId, taskIds }` → `ThreadSummary[]`). */
  linkTasks: "bot:link-tasks",
  /** A conversation's task threads (`{ conversationId }` → `ThreadSummary[]`, review queue first). */
  threads: "bot:threads",
  /** `{ threadId, action: ThreadReviewAction }`. */
  threadReview: "bot:thread-review",
  /** Removes a thread that has nothing running (`{ threadId }`); its chat is cleared. */
  unlinkThread: "bot:unlink-thread",
  /** The conversation a thread belongs to (`{ threadId }` → id, or null for no thread), e.g. to open it from a notification. */
  threadParent: "bot:thread-parent",
  sendMessage: "bot:send-message",
  /** Stores pasted image bytes and returns the attachment that refers to them. */
  saveImage: "bot:save-image",
  /** A stored image as a data URL, for showing it in the chat. */
  image: "bot:image",
  addSystemNote: "bot:add-note",
  importLegacy: "bot:import-legacy",
  scheduleList: "bot:schedule-list",
  scheduleSave: "bot:schedule-save",
  scheduleDelete: "bot:schedule-delete",
  scheduleRun: "bot:schedule-run",
  /** Manually resets an open schedule circuit breaker into half-open verification (`{ scheduleId }`). */
  scheduleBreakerReset: "bot:schedule-breaker-reset",
  /** Read-only Bot runtime diagnostics snapshot (owner, checkout writers, leases, breakers, logs). */
  runtimeDiagnostics: "bot:runtime-diagnostics",
  /** Reads or toggles Bot runtime switches backed by the settings table. */
  runtimeSwitchesGet: "bot:runtime-switches-get",
  runtimeSwitchesSet: "bot:runtime-switches-set",
  /** Declarative repository PR/MR & CI trigger rules. */
  repoRulesList: "bot:repo-rules-list",
  repoRulesSave: "bot:repo-rules-save",
  repoRulesDelete: "bot:repo-rules-delete",
  repoRulesRunNow: "bot:repo-rules-run-now",
} as const;

export const botModelOptionsUpdatedChannel = "bot:model-options-updated";
export const botChangedChannel = "bot:changed";
/** Main asks the window to open a conversation (e.g. after a notification click). */
export const botFocusChannel = "bot:focus-conversation";
