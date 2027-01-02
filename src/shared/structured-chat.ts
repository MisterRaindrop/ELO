// A structured chat: Claude Code (stream-json, through the Agent SDK) or Codex (`codex app-server`)
// that Moshi runs with no terminal and talks to directly, on this Mac or on a host over ssh.
//
// The chat view's types (ChatEvent … ChatImage) are copies of src/renderer/src/chat/chat-feed.ts,
// kept identical so the main process can build snapshots without importing renderer code;
// src/renderer/src/chat/structured-chat-feed.ts fails to compile if the two ever differ.
import type { NewSessionEffort, NewSessionPermission, NewWorktreeOutcome } from "./contracts";
import type { StructuredChatAgentId } from "./agent-catalog";
import type { ChatAttachmentPayload, MessageAttachmentSummary } from "./attachments";
import type {
  ChatArtifact,
  ChatDecisionEffect,
  ChatDecisionScope,
  ChatInteraction,
  ChatInteractionAnswer,
  ChatTurnDiff,
} from "./chat-interaction";

import type { ChatTurnActivity } from "./chat-turn-activity";

export type {
  ChatArtifact,
  ChatDecisionEffect,
  ChatDecisionScope,
  ChatInteraction,
  ChatInteractionAnswer,
  ChatTurnDiff,
};

export type ChatToolStatus = "running" | "completed" | "failed";

export interface ChatActiveTurn {
  /** Stable identifier for the currently executing turn. */
  id: string;
  /** User event ID anchoring this turn, when known. */
  userEventId?: string;
  /** Epoch milliseconds when execution of this turn began. */
  startedAt: number;
  /** Epoch milliseconds when the turn entered a waiting (approval/question) pause, if currently paused. */
  waitingSince?: number;
  /** Total accumulated milliseconds spent waiting on user input in this turn (excluding ongoing waitingSince). */
  waitedMs?: number;
}

export interface ChatApprovalReceipt {
  toolCallId?: string;
  title: string;
  answer: string;
  denied?: boolean;
  /** Explicit decision semantics returned by the adapter (replaces regex guessing on optionId). */
  effect?: ChatDecisionEffect;
  scope?: ChatDecisionScope;
  /** True when the answer was secret and its raw value was withheld from receipts. */
  isSecret?: boolean;
}

/** One row of a conversation. */
export interface ChatEvent {
  /** Stable across reloads of the same conversation; a list key. */
  id: string;
  kind: "user" | "assistant" | "tool" | "result" | "notice" | "thinking";
  /** Message text (Markdown for user/assistant), a tool's input, or a tool's output. */
  text: string;
  /** The tool's name, for "tool". */
  name?: string;
  /** Pairs a "tool" row with its "result" row. */
  callID?: string;
  model?: string;
  /** A tool result that reported an error. */
  failed?: boolean;
  /** ISO time, when the record says. */
  at?: string;
  /** Sent from this view and not confirmed by the conversation yet ("Sending…"). */
  pending?: boolean;
  /** Verified tool receipts displayed after the reply that produced them. */
  turnActivity?: ChatTurnActivity;
  /** Structured approval receipt attached to a tool call (inline badge when matched). */
  approvalReceipt?: ChatApprovalReceipt;
  /** Shadow checkpoint captured right before this user turn ran, for rewind / diff preview. */
  checkpointId?: string;
  /** Turn identifier linking events produced within the same execution turn. */
  turnId?: string;
  /** Epoch milliseconds when this event/tool/thought first began. */
  startedAt?: number;
  /** Epoch milliseconds when this event/tool/thought completed. */
  endedAt?: number;
  /** Normalized tool category kind (e.g. "read", "search", "execute", "edit", "fetch", "other"). */
  toolKind?: string;
  /** Explicit lifecycle status for tool events so streaming output never prematurely marks a tool finished. */
  toolStatus?: ChatToolStatus;
  /** Native provider message / turn UUID for exact fork or rewind anchors when available. */
  providerMessageId?: string;
  /** Marks meta/orchestration tool calls (e.g. Antigravity update_steps) for presentation-layer folding without dropping raw events. */
  metaTool?: "plan";
  /** User-facing or reviewable artifacts produced by this event (e.g. Agy ArtifactMetadata, HTML widgets, plans). */
  artifacts?: readonly ChatArtifact[];
  /** User-attached files/folders/media delivered with this user message. */
  attachments?: readonly MessageAttachmentSummary[];
}

export interface ChatTargetSelection {
  agent: StructuredChatAgentId;
  model?: string;
  effort?: NewSessionEffort | "auto";
  accountId?: string;
  confirmedRelaxation?: boolean;
}

/** A queued follow-up message waiting behind a running turn in a structured chat. */
export interface QueuedChatMessage {
  id: string;
  text: string;
  imageCount: number;
  attachmentCount?: number;
  target?: ChatTargetSelection;
  createdAt: string;
}

export interface ChatLiveModelOption {
  id: string;
  label: string;
  group?: string;
  supportedEfforts?: ReadonlyArray<NewSessionEffort | "auto">;
}

export interface ChatLiveOptions {
  models?: readonly ChatLiveModelOption[];
  efforts?: ReadonlyArray<NewSessionEffort | "auto">;
  modelConfigId?: string;
  effortConfigId?: string;
}

export interface ChatOptionState {
  model?: "applied" | "next_turn";
  effort?: "applied" | "next_turn";
}

export interface ChatPlanStep {
  id?: string;
  title: string;
  status: "pending" | "in_progress" | "completed" | "failed" | "skipped";
}

export type ChatRunningItemKind = "background_task" | "subagent";

export type ChatRunningItemStatus = "running" | "completed" | "failed" | "cancelled" | "unknown";

/** Ultra-lightweight summary placed in ChatSnapshot.head (never carries raw logs or command text). */
export interface ChatRunningSummary {
  /** Monotonic revision incremented when the chat's inspectable running items change. */
  revision: number;
  /** Active background command tasks currently running. */
  backgroundTaskCount: number;
  /** Active subagents currently running. */
  subagentCount: number;
  /** Total items currently inspectable in the popover (active + recent in current turn). */
  totalCount: number;
}

/** Redacted summary of a single background task or subagent returned on demand via IPC. */
export interface ChatRunningItem {
  id: string;
  kind: ChatRunningItemKind;
  title: string;
  status: ChatRunningItemStatus;
  detail?: string;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
  inspectId: string;
  stepCount?: number;
}

export interface StructuredChatRunningItemsResult {
  chatId: string;
  revision: number;
  items: readonly ChatRunningItem[];
}

export interface ChatRunningItemStep {
  at?: string;
  label: string;
  status?: string;
  detail?: string;
}

export interface StructuredChatRunningItemDetail {
  chatId: string;
  inspectId: string;
  kind: ChatRunningItemKind;
  title: string;
  status: ChatRunningItemStatus;
  startedAt?: number;
  updatedAt?: number;
  endedAt?: number;
  /** Redacted tail output for background_task (bounded to <= 64 KiB and 200 lines). */
  logTail?: string;
  /** Redacted chronological steps for subagent (bounded, excludes raw thinking/prompts). */
  steps?: readonly ChatRunningItemStep[];
  truncated?: boolean;
}

export interface ChatSlashCommand {
  name: string;
  description?: string;
  inputHint?: string;
}

export type ChatStopReason = "app_quit" | "user_closed" | "idle_timeout" | "crashed" | "switched";

export interface ChatPendingSubmission {
  clientMessageId: string;
  status: "not_sent" | "sent_unknown";
  text: string;
}

/** A permission request or a question the Agent is waiting on an answer to. */
export interface ChatPrompt {
  id: string;
  kind: "permission" | "question";
  title: string;
  detail?: string;
  /** Tool call ID that triggered this permission request, when known. */
  toolCallId?: string;
  options: ReadonlyArray<{ id: string; label: string; description?: string; recommended?: boolean }>;
  multiSelect?: boolean;
  /** A free-text answer is accepted besides the options. */
  allowsText?: boolean;
  /** Rich V2 interaction model (multi-question wizard, structured permission diff, plan/artifact review). */
  interaction?: ChatInteraction;
}

export type ChatStatus =
  /** The Agent is starting, or the record is being found. */
  | "starting"
  /** Waiting for the next message. */
  | "idle"
  /** A turn is running. */
  | "working"
  /** A `prompt` waits for an answer. */
  | "waiting"
  /** The Agent is no longer running; the rows stay readable. */
  | "stopped"
  /** Nothing can be shown; `reason` says why (no record found, host offline...). */
  | "unavailable";

export interface ChatContextUsage {
  /** Tokens currently occupying the context window. */
  usedTokens: number;
  /** Maximum context window size in tokens, when reported by the agent. */
  maxTokens?: number;
  /** Optional token breakdown from the latest turn. */
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
  reasoningTokens?: number;
}

export interface ChatSnapshot {
  agent: "claude" | "codex" | (string & {});
  model?: string;
  /** Active thinking/reasoning effort ("auto" clears explicit override). */
  effort?: NewSessionEffort | "auto";
  /** Active permission mode for this structured chat ("default" | "read-only" | "auto" | "full"). */
  permission?: NewSessionPermission;
  /** Set when a permission change requires restarting the live process to drop launch flags. */
  permissionPendingRestart?: boolean;
  /** Runtime model/effort options reported by the active agent connection. */
  liveOptions?: ChatLiveOptions;
  /** Whether model/effort selections are already applied or pending the next turn. */
  optionState?: ChatOptionState;
  /** Latest structured plan steps reported by the agent for the active turn. */
  plan?: readonly ChatPlanStep[];
  /** Lightweight counts/revision for inspectable running background tasks & subagents (desktop only). */
  runningSummary?: ChatRunningSummary;
  /** Slash commands advertised dynamically by the active agent (e.g. ACP available_commands_update). */
  availableCommands?: readonly ChatSlashCommand[];
  /** Latest context window usage reported by the agent. */
  contextUsage?: ChatContextUsage;
  compacting?: boolean;
  /** Durable submission whose delivery outcome is unknown after a crash/disconnect. */
  pendingSubmission?: ChatPendingSubmission;
  /** Persisted reason why this chat stopped, when known. */
  stopReason?: ChatStopReason;
  status: ChatStatus;
  /**
   * Why the chat is "stopped" or "unavailable", in the user's language. With another status it
   * says why rows are missing (a new Agent that has not written its record yet).
   */
  reason?: string;
  /**
   * Set while nothing can be sent though the chat is otherwise live, saying why in the user's
   * language (an Agent busy with a turn it cannot queue behind, one Moshi can only read).
   */
  cannotSend?: string;
  /** A "stopped" chat that a message starts again on the same conversation (a structured chat). */
  resumable?: boolean;
  /** A turn cut short that Moshi can pick up for the user (a structured chat). */
  recovery?: ChatRecovery;
  /** Outcome of the last turn reported by the live structured chat. */
  lastTurn?: StructuredChatTurnResult;
  /** Live metadata for the currently active turn (working or waiting), omitted when idle/stopped. */
  activeTurn?: ChatActiveTurn;
  /** Oldest first. */
  events: readonly ChatEvent[];
  /** Earlier rows exist before `events[0]`; `loadEarlier` fetches them. */
  hasEarlier: boolean;
  prompt?: ChatPrompt;
  /** Total number of pending prompts waiting in the queue (including `prompt`). */
  pendingPromptCount?: number;
  /** Live aggregated net diff for the currently running turn (e.g. Codex `turn/diff/updated`). */
  turnDiff?: ChatTurnDiff;
  /** Queued follow-up messages waiting to run FIFO after the active turn completes. */
  queuedMessages?: readonly QueuedChatMessage[];
  /** True when the queue auto-paused after a failed, interrupted, or usage-limited turn. */
  queuePaused?: boolean;
  /** Optional reason the queue paused, in the user's language. */
  queuePauseReason?: string;
  /** Whether the active agent connection supports mid-turn steering (e.g. Codex). */
  supportsSteer?: boolean;
}

/**
 * A turn cut short: by Moshi quitting or crashing (`restart`), the account's usage limit, an error
 * (`failed`), or the Agent's process exiting mid-turn (`crashed`). "continue" sends "从中断的地方继续。";
 * "retry" sends the last message again. `continueAt` (ISO): Moshi continues by itself then, once.
 */
export interface ChatRecovery {
  kind: "restart" | "usage_limit" | "failed" | "crashed";
  /** What happened, in the user's language. */
  text: string;
  action: "continue" | "retry";
  continueAt?: string;
}

export interface StructuredChatTurnResult {
  status: "done" | "failed" | "interrupted";
  endedAt: string;
}

export interface ChatImage {
  name: string;
  mimeType: string;
  /** Base64, no data: prefix. */
  data: string;
}

export type StructuredChatAgent = StructuredChatAgentId;

/**
 * What Moshi keeps of a structured chat across restarts (structured-chats.json in the data
 * directory). The conversation itself lives in the Agent's own record on its host.
 */
export interface StructuredChatRecord {
  id: string;
  hostId: string;
  /** Absolute directory on the host the Agent runs in. */
  cwd: string;
  agent: StructuredChatAgent;
  /** Claude Code's session id or Codex's thread id, once the Agent has named it. */
  agentSessionId?: string;
  title: string;
  /** ISO time. */
  createdAt: string;
  /** ISO time of the last message sent. */
  updatedAt?: string;
  /** The launch options it was made with; a resume starts the Agent with them again. */
  model?: string;
  effort?: NewSessionEffort;
  permission?: NewSessionPermission;
  /** Provider account id ("system" or managed profile id) pinned when this local chat was created. */
  accountId?: string;
  /**
   * A turn is running: set when a message goes to the Agent, cleared when its turn ends. Found set
   * when Moshi starts, the turn was cut by a quit, crash or update. `auto`: Moshi sent it itself,
   * continuing an earlier cut, so a cut of it is not continued automatically again.
   */
  turn?: { startedAt: string; auto?: true };
  /**
   * The last turn ended on the account's usage limit (`resetsAt` when the Agent said); cleared once
   * anything is sent. `autoSpent`: that turn was Moshi's own continue, so this cut waits for the user.
   */
  usageLimit?: { at: string; resetsAt?: string; cancelled?: true; autoSpent?: true };
}

/** A structured chat in the list, with where it stands now. */
export interface StructuredChatSummary extends StructuredChatRecord {
  status: ChatStatus;
  effort?: NewSessionEffort;
  prompt?: Pick<ChatPrompt, "id" | "kind" | "title">;
  reason?: string;
  lastTurn?: StructuredChatTurnResult;
  recovery?: ChatRecovery;
  runningSummary?: ChatRunningSummary;
}

/** Whether a structured chat has live background tasks or subagents still running. */
export function hasActiveRunningItems(summary?: ChatRunningSummary): boolean {
  return Boolean(summary && (summary.backgroundTaskCount > 0 || summary.subagentCount > 0));
}

/** Whether a structured chat is actively executing in its main turn or in background tasks/subagents. */
export function isChatWorking(chat: Pick<StructuredChatSummary, "status" | "runningSummary">): boolean {
  return chat.status === "working" || (chat.status === "idle" && hasActiveRunningItems(chat.runningSummary));
}

/**
 * `structured-chat:create`: the same fields as the new-session page's `session:start`
 * (StartSessionInput) minus the session name, plus the first message's images.
 */
export interface CreateStructuredChatInput {
  hostId: string;
  /** Absolute directory on the host; absent: the home directory. */
  directory?: string;
  /** "worktree": a new git worktree and branch `moshi/<id>` of `directory`'s repository. */
  checkout?: "current" | "worktree";
  baseRef?: string;
  /** As StartSessionInput's: a remote branch or a commit to start from, the task and branch names. */
  baseRemote?: string;
  baseCommit?: string;
  taskName?: string;
  branchName?: string;
  /** A chat has no terminal: the repository's setup script is never run for it. */
  runSetup?: boolean;
  agent: StructuredChatAgent;
  model?: string;
  effort?: NewSessionEffort | "auto";
  permission?: NewSessionPermission;
  /** The first message; absent: the chat starts and waits. */
  prompt?: string;
  images?: ChatImage[];
  /** Staged file/folder/media attachments for the first message. */
  attachments?: ChatAttachmentPayload[];
  /** Absent: generated with the same `<directory>-<agent>` naming rule as terminal sessions. */
  title?: string;
  /** Optional explicit provider account id to pin on local chats (used by handoff / side-chat). */
  accountId?: string;
  /** When true, return the created chat immediately and deliver the first prompt asynchronously. */
  deferDelivery?: boolean;
}

export interface CreateStructuredChatResult {
  chat: StructuredChatSummary;
  /** Set when the chat was made but its first message could not be delivered. */
  sendError?: string;
  /** Set when `deferDelivery` was requested and initial prompt dispatch is still running in the background. */
  deliveryPending?: boolean;
  worktree?: NewWorktreeOutcome;
}

/** A full snapshot and the patch version it reflects. */
export interface StructuredChatSnapshotResult {
  chatId: string;
  version: number;
  snapshot: ChatSnapshot;
}

/**
 * A change pushed on `structured-chat:changed`. Versions go up by one per chat; a renderer that
 * sees a gap (or a `reset`) takes a fresh snapshot instead of applying the patch.
 * Applied in this order: `remove`, `prepend`, then `upsert` (an id already shown is replaced in
 * place, a new one is appended at the end).
 */
/** `structured-chat:recover`: picks up a cut turn now, or calls off its automatic continue (`cancel`). */
export interface RecoverStructuredChatInput {
  chatId: string;
  action?: "now" | "cancel";
}

/** `structured-chat:runtime-settings`: runtime preferences synced from Settings > Chat UI. */
export interface StructuredChatRuntimeSettings {
  /** Stop idle chat agent connections after this many minutes; 0 disables automatic idle stopping. */
  idleStopMinutes: number;
  /** Inherit the user's login shell environment when launching local chat agents. */
  inheritShellEnvironment: boolean;
  /** Automatically generate titles for new chats, synced with 设置 › 聊天界面 › 自动命名对话. */
  autoName: boolean;
  /** Queue follow-up messages while a turn is running instead of steering immediately. */
  queueFollowUps?: boolean;
}

export type StructuredChatRuntimeSettingsResponse = StructuredChatRuntimeSettings & { autoNameConfirmed: boolean };

export interface SetStructuredChatOptionsInput {
  chatId: string;
  model?: string;
  effort?: NewSessionEffort | "auto";
}

export interface SetStructuredChatOptionsResult {
  model?: string;
  effort?: NewSessionEffort | "auto";
  optionState?: ChatOptionState;
}

export interface StructuredChatPatch {
  chatId: string;
  version: number;
  /** The chat was closed for good (forgotten); the feed shows its last state as stopped. */
  removed?: boolean;
  /** The whole state; nothing else in the patch applies. */
  reset?: ChatSnapshot;
  /** What changed in the kept chat (the Agent named its conversation, a message was sent, permission/model/agent changed), for the list. */
  record?: Partial<Pick<StructuredChatRecord, "agent" | "accountId" | "agentSessionId" | "updatedAt" | "title" | "permission" | "model" | "effort">> & {
    clearAgentSessionId?: true;
    clearEffort?: true;
  };
  head: Omit<ChatSnapshot, "events">;
  upsert?: ChatEvent[];
  prepend?: ChatEvent[];
  remove?: string[];
}
