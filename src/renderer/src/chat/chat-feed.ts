// What a chat view shows and how it talks back, whatever runs the conversation.
//
// Two kinds of conversation feed one chat view, as in Orca's Chat UI:
// - a chat view over an Agent running in a terminal (tmux or the Moshi daemon): the rows come
//   from the Agent's own record on its host, and what is sent is typed into the terminal;
// - a structured chat: Moshi runs Claude Code (stream-json) or Codex (app-server) with no
//   terminal and talks to it directly.
// The view only ever sees a `ChatFeed`; each kind supplies its own.

import type { ChatTurnActivity } from "../../../shared/chat-turn-activity";
import type { ChatAttachmentPayload, MessageAttachmentSummary } from "../../../shared/attachments";
import type { NewSessionEffort, NewSessionPermission } from "../../../shared/contracts";
import type {
  ChatActiveTurn,
  ChatApprovalReceipt,
  ChatArtifact,
  ChatInteraction,
  ChatInteractionAnswer,
  ChatLiveOptions,
  ChatOptionState,
  ChatPendingSubmission,
  ChatPlanStep,
  ChatRunningItem,
  ChatRunningItemKind,
  ChatRunningItemStatus,
  ChatRunningItemStep,
  ChatRunningSummary,
  ChatSlashCommand,
  ChatStopReason,
  ChatTargetSelection,
  ChatToolStatus,
  ChatTurnDiff,
  QueuedChatMessage,
  SetStructuredChatOptionsResult,
  StructuredChatRunningItemDetail,
  StructuredChatRunningItemsResult,
  StructuredChatTurnResult,
} from "../../../shared/structured-chat";

export type {
  ChatActiveTurn,
  ChatApprovalReceipt,
  ChatArtifact,
  ChatInteraction,
  ChatInteractionAnswer,
  ChatLiveOptions,
  ChatOptionState,
  ChatPendingSubmission,
  ChatPlanStep,
  ChatRunningItem,
  ChatRunningItemKind,
  ChatRunningItemStatus,
  ChatRunningItemStep,
  ChatRunningSummary,
  ChatSlashCommand,
  ChatStopReason,
  ChatTargetSelection,
  ChatToolStatus,
  ChatTurnDiff,
  QueuedChatMessage,
  SetStructuredChatOptionsResult,
  StructuredChatRunningItemDetail,
  StructuredChatRunningItemsResult,
  StructuredChatTurnResult,
};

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
  /** User-facing or reviewable artifacts produced by this event. */
  artifacts?: readonly ChatArtifact[];
  /** User-attached files/folders/media delivered with this user message. */
  attachments?: readonly MessageAttachmentSummary[];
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

export interface ChatImage {
  name: string;
  mimeType: string;
  /** Base64, no data: prefix. */
  data: string;
}

export interface ChatFeed {
  /** Stable across closing and reopening this conversation. */
  readonly draftKey?: string;
  /** Synchronous access to the latest cached snapshot, when available, so switching tabs paints at the bottom immediately. */
  getSnapshot?(): ChatSnapshot;
  /** Calls `listener` at once with the current snapshot and again on every change. Returns the unsubscribe. */
  subscribe(listener: (snapshot: ChatSnapshot) => void): () => void;
  loadEarlier(): Promise<void>;
  /** Sends a message; rejects with a user-facing Error when it cannot be delivered. */
  send(
    text: string,
    images?: readonly ChatImage[],
    options?: {
      mode?: "queue" | "steer";
      target?: ChatTargetSelection;
      clientMessageId?: string;
      attachments?: readonly ChatAttachmentPayload[];
    },
  ): Promise<void>;
  /** Answers the open `prompt` with the chosen option ids, free text, and/or structured V2 answer payload. */
  answer(promptId: string, optionIds: readonly string[], text?: string, structured?: ChatInteractionAnswer): Promise<void>;
  /** Interrupts the running turn (Esc in a terminal Agent, interrupt in a structured chat). */
  stop(): Promise<void>;
  /** Updates the active permission mode for a structured chat at runtime. */
  setPermission?(permission: NewSessionPermission): Promise<void>;
  /** Updates the active model / reasoning effort for a structured chat at runtime. */
  setOptions?(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<SetStructuredChatOptionsResult>;
  /** Explicitly reconnects a stopped structured chat using strict resume. */
  reconnect?(): Promise<void>;
  /** Resets the agent's context epoch while keeping visual history with a clear divider. */
  clearContext?(): Promise<void>;
  compactContext?(instructions?: string): Promise<void>;
  /** Rewinds conversation history to strictly before `upToEventId` and resets provider context. */
  rewind?(upToEventId: string): Promise<void>;
  /** Picks up the snapshot's `recovery` now, or calls off its automatic continue (a structured chat). */
  recover?(action?: "now" | "cancel"): Promise<void>;
  /** Reorders a queued follow-up message to a new 0-based index. */
  queueReorder?(id: string, toIndex: number): Promise<void>;
  /** Edits a queued follow-up message's text in place. */
  queueEdit?(id: string, text: string): Promise<void>;
  /** Removes a queued follow-up message. */
  queueRemove?(id: string): Promise<void>;
  /** Immediately sends / steers a specific queued follow-up message. */
  queueSteer?(id: string): Promise<void>;
  /** Combines all queued follow-up messages into a single message. */
  queueSendAll?(): Promise<void>;
  /** Resumes a paused follow-up queue and drains FIFO when idle. */
  queueResume?(): Promise<void>;
  /** Lists redacted running/recent background tasks & subagents on demand (desktop structured chats only). */
  listRunningItems?(): Promise<StructuredChatRunningItemsResult>;
  /** Reads redacted tail logs or subagent steps for one registered running item on demand. */
  inspectRunningItem?(inspectId: string, options?: { tailLines?: number }): Promise<StructuredChatRunningItemDetail>;
  /** Stops polling or listening; the feed is not used afterwards. */
  dispose(): void;
}
