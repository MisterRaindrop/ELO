// Desktop handoff compaction, /side & /btw side-chat forking, and Chat <-> Terminal switching.
// Desktop-only IPC channels; reuses MobileHandoff compaction logic across both terminal sessions
// and structured chats.
import type { StructuredChatAgentId, TerminalAgentId } from "./agent-catalog";
import type { NewSessionEffort, NewSessionPermission, SessionRecord } from "./contracts";
import type { StructuredChatSummary } from "./structured-chat";

export const handoffChannels = {
  summarize: "handoff:summarize",
  handoff: "handoff:handoff",
  forkSideChat: "handoff:fork-side-chat",
} as const;

export const handoffInvokeChannels: readonly string[] = Object.values(handoffChannels);

export type HandoffSourceKind = "terminal" | "chat";

export interface HandoffSource {
  kind: HandoffSourceKind;
  /** Terminal session id when kind === "terminal", or structured chat id when kind === "chat". */
  id: string;
}

export interface HandoffSummarizeInput {
  source?: HandoffSource;
  /** Convenience shorthand for terminal session source. */
  sessionId?: string;
  /** Convenience shorthand for structured chat source. */
  chatId?: string;
  /** Optional event id upper bound (inclusive) when summarizing a partial conversation. */
  upToEventId?: string;
}

export interface HandoffSummaryResponse {
  sourceKind: HandoffSourceKind;
  sourceId: string;
  sourceName: string;
  hostId: string;
  directory: string;
  branch: string;
  summary: string;
  changedFiles: string[];
  latestConclusion: string;
  agentType?: string;
}

export interface HandoffInput extends HandoffSummarizeInput {
  /** Whether to continue in a new structured chat or a new terminal session. */
  targetMode: "chat" | "terminal";
  /** Target agent id; defaults to the source conversation's agent. */
  targetAgentType?: TerminalAgentId;
  /** Optional target model override when continuing in chat/terminal. */
  model?: string;
  /** Optional target thinking effort override when continuing in chat/terminal. */
  effort?: NewSessionEffort | "auto";
  /** Optional target permission mode override when continuing in chat/terminal. */
  permission?: NewSessionPermission;
  /** Optional extra instruction appended to the compacted handoff prompt. */
  extraInstruction?: string;
}

export interface HandoffResponse {
  sourceKind: HandoffSourceKind;
  sourceId: string;
  targetMode: "chat" | "terminal";
  summary: string;
  prompt: string;
  /** True when the source conversation had readable transcript/history included in the handoff. */
  transcriptAvailable?: boolean;
  /** Set when targetMode === "chat". */
  chat?: StructuredChatSummary;
  /** Set when targetMode === "chat" and initial prompt dispatch is running asynchronously in the background. */
  deliveryPending?: boolean;
  /** Set when targetMode === "terminal". */
  sessionId?: string;
  /** Created terminal session record, avoiding an extra snapshot round-trip in the renderer. */
  session?: SessionRecord;
  launchError?: string;
  sendError?: string;
}

export interface ForkSideChatInput extends HandoffSummarizeInput {
  /** The side question asked via `/side <question>`, `/btw <question>`, or the UI button. */
  question?: string;
  /** Optional target structured chat agent; defaults to source agent (or codex if non-structured). */
  targetAgentType?: StructuredChatAgentId;
  /** Optional custom title for the forked side chat. */
  title?: string;
}

export interface ForkSideChatResponse {
  sourceKind: HandoffSourceKind;
  sourceId: string;
  chat: StructuredChatSummary;
  summary: string;
  prompt: string;
  sendError?: string;
}
