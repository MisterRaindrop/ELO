import { findModelOption } from "./agent-launch-selection";
import type { StructuredChatAgentId, TerminalAgentId } from "./agent-catalog";
import type { ChatAttachmentPayload } from "./attachments";
import type { ReasoningEffort } from "./bot-contracts";
import type { NewSessionPermission } from "./contracts";
import type { ChatEvent, ChatImage, ChatInteractionAnswer, ChatPrompt, ChatSnapshot } from "./structured-chat";

export type DailyChatNativeDriver = "codex" | "claude" | "antigravity";
export type DailyChatHeadlessCliDriver = "gemini" | "opencode";
export type DailyChatCliProvider = DailyChatNativeDriver | DailyChatHeadlessCliDriver;
export type DailyChatApiProvider = "deepseek" | "openai" | "gemini" | "custom";
export type DailyChatDriver = "api" | DailyChatCliProvider;
export type DailyChatPermission = "read-only" | "approve-each" | "full";
export type DailyChatStatus = "idle" | "working" | "waiting" | "stopped" | "error";

export function isDailyChatPermission(value: unknown): value is DailyChatPermission {
  return value === "read-only" || value === "approve-each" || value === "full";
}

export function isNativeDailyChatDriver(driver: DailyChatDriver): driver is DailyChatNativeDriver {
  return driver === "codex" || driver === "claude" || driver === "antigravity";
}

export type DailyChatTargetBinding =
  | { kind: "api"; provider: DailyChatApiProvider; model: string; endpointFingerprint: string; endpointHost: string }
  | { kind: "cli"; provider: DailyChatCliProvider; model?: string; effort?: ReasoningEffort; accountId: string; accountLabel?: string };

export interface DailyChatPromotedTarget {
  kind: "workspace-chat" | "terminal-session";
  targetId: string;
  hostId: string;
  cwd: string;
  label?: string;
  createdAt: string;
}

export interface DailyChatRecord {
  id: string;
  driver: DailyChatDriver;
  binding: DailyChatTargetBinding;
  /** Durable idempotency key for the first send. */
  draftId: string;
  nativeSessionId?: string;
  /** Derived by the store from the validated id on this installation. */
  scratchCwd?: string;
  /** Display title, including any user rename. */
  title: string;
  customTitle?: string;
  /** Whether this chat's original turn can still trigger automatic naming. */
  autoTitlePending?: boolean;
  pinned: boolean;
  pinnedAt?: string;
  createdAt: string;
  updatedAt: string;
  lastReplySeq: number;
  readReplySeq: number;
  /** Native chats default to read-only when absent. */
  permission?: DailyChatPermission;
  promotedTargets?: DailyChatPromotedTarget[];
}

export interface DailyChatSummary extends Pick<DailyChatRecord,
  "id" | "driver" | "binding" | "title" | "pinned" | "pinnedAt" | "createdAt" | "updatedAt" |
  "lastReplySeq" | "readReplySeq" | "permission" | "promotedTargets"> {
  status: DailyChatStatus;
  unread: boolean;
  hasPendingPrompt: boolean;
}

export type DailyChatModelStatus = "ready" | "candidate" | "unconfigured" | "unavailable";

export interface DailyChatModelOption {
  id: string;
  variants?: Partial<Record<Exclude<ReasoningEffort, "auto">, string>>;
  driver: DailyChatDriver;
  provider: DailyChatTargetBinding["provider"];
  providerLabel: string;
  providerLabelEn: string;
  model: string;
  label: string;
  labelEn?: string;
  status: DailyChatModelStatus;
  unavailableReason?: string;
  binding: DailyChatTargetBinding;
  isDefault?: boolean;
  capabilities: {
    supportsEffort: boolean;
    supportedEfforts: ReasoningEffort[];
    supportsImages: boolean;
    supportsTools: boolean;
    resumeMode: "native" | "local-jsonl";
  };
}

export const DAILY_CHAT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[47][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export function isValidDailyChatId(value: unknown): value is string {
  return typeof value === "string" && DAILY_CHAT_UUID_RE.test(value);
}

export const DAILY_CHAT_HANDOFF_MAX_CHARS_CHAT = 16_000;
export const DAILY_CHAT_HANDOFF_MAX_CHARS_TERMINAL = 12_000;
export const DAILY_CHAT_MAX_TITLE_CHARS = 200;
export const DAILY_CHAT_STORE_MAX_RECORDS = 2_000;

/** Timestamps are canonical UTC ISO strings. Compare ids directly for a locale-independent tie break. */
export function compareDailyChatSummaries(a: DailyChatSummary, b: DailyChatSummary): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const aTime = a.pinned ? a.pinnedAt ?? "" : a.updatedAt;
  const bTime = b.pinned ? b.pinnedAt ?? "" : b.updatedAt;
  if (aTime !== bTime) return aTime > bTime ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export const dailyChatChannels = {
  list: "daily-chat:list",
  models: "daily-chat:models",
  snapshot: "daily-chat:snapshot",
  createAndSend: "daily-chat:create-and-send",
  send: "daily-chat:send",
  stop: "daily-chat:stop",
  recover: "daily-chat:recover",
  answer: "daily-chat:answer",
  rename: "daily-chat:rename",
  pin: "daily-chat:pin",
  markRead: "daily-chat:mark-read",
  delete: "daily-chat:delete",
  promotePreview: "daily-chat:promote-preview",
  promoteExecute: "daily-chat:promote-execute",
} as const;

export const dailyChatInvokeChannels: readonly (typeof dailyChatChannels)[keyof typeof dailyChatChannels][] = Object.values(dailyChatChannels);

export const dailyChatEventChannels = {
  modelsInvalidated: "daily-chat:models-invalidated",
  summaryPatch: "daily-chat:summary-patch",
  snapshotPatch: "daily-chat:snapshot-patch",
} as const;

export type DailyChatListRequest = void;
export interface DailyChatListResponse {
  summaryVersion: number;
  chats: DailyChatSummary[];
}

export type DailyChatModelsRequest = { refresh?: boolean } | undefined;
export interface DailyChatModelsResponse {
  models: DailyChatModelOption[];
  /** Mobile can re-read the snapshot while main is still discovering models. */
  discoveryPending?: true;
}

export interface DailyChatSnapshotRequest {
  chatId: string;
  beforeCursor?: string;
  limit?: number;
  includeImages?: boolean;
  /** Version of the latest page already held for this chat, with the same limit and image mode. */
  sinceVersion?: number;
  excludeImageEventIds?: string[];
}

export interface DailyChatSnapshotResponse {
  chatId: string;
  snapshotVersion: number;
  unchanged?: false;
  /** Merge an earlier page only at the current snapshot version. A page never advances the live version. */
  snapshot: ChatSnapshot;
  earlierCursor?: string;
  /** Present when the snapshot offers retry or dismiss for a persisted turn. */
  recoveryTurnId?: string;
  activeTurnId?: string;
  lastReplySeq?: number;
  workingDirectory?: string;
  imagesByEvent?: Record<string, readonly ChatImage[]>;
}

export interface DailyChatUnchangedSnapshotResponse {
  unchanged: true;
  chatId: string;
  snapshotVersion: number;
  lastReplySeq: number;
}

/** A regenerated thumbnail or a refreshed folder sample does not change the delivery. */
export function sameDailyChatAttachments(a: readonly ChatAttachmentPayload[] = [], b: readonly ChatAttachmentPayload[] = []): boolean {
  return a.length === b.length && a.every((item, index) => {
    const other = b[index];
    return item.id === other.id && item.kind === other.kind && item.name === other.name
      && item.sizeBytes === other.sizeBytes && item.hostPath === other.hostPath;
  });
}

export interface DailyChatCreateAndSendRequest {
  draftId: string;
  clientMessageId: string;
  binding: DailyChatTargetBinding;
  permission?: DailyChatPermission;
  text: string;
  images?: readonly ChatImage[];
  attachments?: readonly ChatAttachmentPayload[];
}

export interface DailyChatCreateAndSendResponse {
  chat: DailyChatSummary;
  turnId: string;
  summaryVersion: number;
}

export interface DailyChatSendRequest {
  chatId: string;
  clientMessageId: string;
  text: string;
  images?: readonly ChatImage[];
  attachments?: readonly ChatAttachmentPayload[];
  binding?: DailyChatTargetBinding;
  permission?: DailyChatPermission;
}
export type DailyChatSendResponse = DailyChatCreateAndSendResponse;

export interface DailyChatStopRequest { chatId: string; turnId?: string }
export type DailyChatStopResponse = void;

export interface DailyChatRecoverRequest {
  chatId: string;
  turnId: string;
  action: "retry" | "dismiss";
}
export type DailyChatRecoverResponse = DailyChatCreateAndSendResponse;

export interface DailyChatPromptAnswer { optionIds?: readonly string[]; text?: string; structured?: ChatInteractionAnswer }
export interface DailyChatAnswerRequest { chatId: string; promptId: string; answer: DailyChatPromptAnswer }
export type DailyChatAnswerResponse = void;

// The shared V1 command parser projects answers onto optionIds and text.
// Only parse explicitly framed V2 answers, never a user's free-form text.
export const DAILY_CHAT_INTERACTION_FRAME = "elo:interaction:v2";
export function frameDailyChatAnswer(value: unknown): unknown {
  const request = value as DailyChatAnswerRequest;
  if (request?.answer?.structured === undefined) return value;
  return {
    ...request,
    answer: { optionIds: [DAILY_CHAT_INTERACTION_FRAME], text: JSON.stringify(request.answer) },
  };
}

export interface DailyChatRenameRequest { chatId: string; title: string }
export interface DailyChatPinRequest { chatId: string; pinned: boolean }
/** Advance the read watermark through the last reply the renderer actually saw. */
export interface DailyChatMarkReadRequest { chatId: string; readReplySeq: number }

export interface DailyChatSummaryResponse { chat: DailyChatSummary; summaryVersion: number }
export type DailyChatRenameResponse = DailyChatSummaryResponse;
export type DailyChatPinResponse = DailyChatSummaryResponse;
export type DailyChatMarkReadResponse = DailyChatSummaryResponse;

export interface DailyChatDeleteRequest { chatId: string }
export interface DailyChatDeleteResponse { summaryVersion: number }

export type DailyChatPromotePreviewRequest = {
  chatId: string;
  hostId: string;
  directory: string;
  createWorktree: boolean;
} & (
  | { targetMode: "workspace-chat"; targetAgent: StructuredChatAgentId }
  | { targetMode: "terminal"; targetAgent: TerminalAgentId }
);

export interface DailyChatPromotePreviewResponse {
  handoffText: string;
  truncated: boolean;
  scratchFiles: Array<{ relativePath: string; sizeBytes: number }>;
  canCopyScratchFiles: boolean;
}

export type DailyChatPromoteExecuteRequest = DailyChatPromotePreviewRequest & {
  handoffText: string;
  copyScratchFiles?: string[];
  targetPermission?: NewSessionPermission;
};

export type DailyChatPromoteExecuteResponse =
  | ({ handoffSent: true; target: DailyChatPromotedTarget } & DailyChatSummaryResponse)
  | { handoffSent: false; target: DailyChatPromotedTarget; sendError: string };

export interface DailyChatInvokeContract {
  [dailyChatChannels.list]: { request: DailyChatListRequest; response: DailyChatListResponse };
  [dailyChatChannels.models]: { request: DailyChatModelsRequest; response: DailyChatModelsResponse };
  [dailyChatChannels.snapshot]: {
    request: Omit<DailyChatSnapshotRequest, "sinceVersion" | "excludeImageEventIds"> & { sinceVersion?: never };
    response: DailyChatSnapshotResponse;
  };
  [dailyChatChannels.createAndSend]: { request: DailyChatCreateAndSendRequest; response: DailyChatCreateAndSendResponse };
  [dailyChatChannels.send]: { request: DailyChatSendRequest; response: DailyChatSendResponse };
  [dailyChatChannels.stop]: { request: DailyChatStopRequest; response: DailyChatStopResponse };
  [dailyChatChannels.recover]: { request: DailyChatRecoverRequest; response: DailyChatRecoverResponse };
  [dailyChatChannels.answer]: { request: DailyChatAnswerRequest; response: DailyChatAnswerResponse };
  [dailyChatChannels.rename]: { request: DailyChatRenameRequest; response: DailyChatRenameResponse };
  [dailyChatChannels.pin]: { request: DailyChatPinRequest; response: DailyChatPinResponse };
  [dailyChatChannels.markRead]: { request: DailyChatMarkReadRequest; response: DailyChatMarkReadResponse };
  [dailyChatChannels.delete]: { request: DailyChatDeleteRequest; response: DailyChatDeleteResponse };
  [dailyChatChannels.promotePreview]: { request: DailyChatPromotePreviewRequest; response: DailyChatPromotePreviewResponse };
  [dailyChatChannels.promoteExecute]: { request: DailyChatPromoteExecuteRequest; response: DailyChatPromoteExecuteResponse };
}

/** Monotonic per service instance. Fetch list after a gap, or use a fullList as the new baseline. */
export interface DailyChatSummaryPatch {
  summaryVersion: number;
  upsert?: DailyChatSummary;
  removeId?: string;
  fullList?: DailyChatSummary[];
}

/** Per-chat versions increase by one. Fetch snapshot after a gap or when reset is true. */
export type DailyChatSnapshotPatch = {
  chatId: string;
  snapshotVersion: number;
} & (
  | { reset: true }
  | { snapshot: ChatSnapshot; earlierCursor?: string; recoveryTurnId?: string }
  | {
    /** Full current header. Keep existing paged rows, then remove and upsert rows by id. */
    head: Omit<ChatSnapshot, "events" | "hasEarlier">;
    upsert?: readonly ChatEvent[];
    remove?: readonly string[];
    recoveryTurnId?: string;
  }
);

export type DailyChatTurnState = "accepted" | "completed" | "stopped" | "failed" | "interrupted";

interface DailyChatTranscriptTurn {
  clientMessageId: string;
  turnId: string;
  /** One-based attempt within the same turn id. Retries reuse the original user entry. */
  attempt: number;
  at: string;
}

export type DailyChatTranscriptUserEntry = DailyChatTranscriptTurn & {
  kind: "user";
  state: "accepted";
  draftId?: string;
  text: string;
  images?: readonly ChatImage[];
  attachments?: readonly ChatAttachmentPayload[];
};

/** Turns and their final event snapshots are appended in order. Repeated rows merge by event id. */
export type DailyChatTranscriptEntry =
  | DailyChatTranscriptUserEntry
  | (DailyChatTranscriptTurn & { kind: "assistant"; state: Exclude<DailyChatTurnState, "accepted">; events: readonly ChatEvent[] })
  | (DailyChatTranscriptTurn & { kind: "turn-meta"; state: DailyChatTurnState; error?: string; dismissed?: true });

export interface DailyChatTranscriptPage {
  entries: DailyChatTranscriptEntry[];
  earlierCursor?: string;
}

export type DailyChatRecordUpdate = Partial<Pick<DailyChatRecord,
  "driver" | "binding" | "permission" | "nativeSessionId" | "title" | "customTitle" | "pinned" | "pinnedAt" | "updatedAt" |
  "lastReplySeq" | "readReplySeq" | "promotedTargets" | "autoTitlePending">>;

export interface DailyChatStoreContract {
  /** Reconcile the index, tombstones and JSONL tails before serving requests. */
  initialize(): Promise<void>;
  listRecords(): Promise<DailyChatRecord[]>;
  getRecord(chatId: string): Promise<DailyChatRecord | undefined>;
  findByDraftId(draftId: string): Promise<DailyChatRecord | undefined>;
  /** Append the first accepted message before publishing its record. Return the existing record for a replayed draft. */
  createRecord(record: DailyChatRecord, firstMessage: DailyChatTranscriptUserEntry): Promise<DailyChatRecord>;
  updateRecord(chatId: string, update: DailyChatRecordUpdate): Promise<DailyChatRecord>;
  appendTranscript(chatId: string, entries: readonly DailyChatTranscriptEntry[]): Promise<void>;
  /** Opaque exclusive cursor. Entries in each page are oldest first. */
  readTranscript(chatId: string, page?: { beforeCursor?: string; limit?: number }): Promise<DailyChatTranscriptPage>;
  /** Return every entry for the matching turn, in append order, including previous attempts. */
  findTurn(chatId: string, lookup: { turnId: string } | { clientMessageId: string }): Promise<DailyChatTranscriptEntry[]>;
  /** Create and verify the scratch directory lazily for a native chat, then persist its derived path. */
  ensureScratch(chatId: string): Promise<string>;
  /** Persist the tombstone first, then await agent exit before unlinking any chat data. */
  deleteRecord(chatId: string, waitForExit: () => Promise<void>): Promise<void>;
}

export interface DailyChatAdapterTurn {
  chatId: string;
  turnId: string;
  clientMessageId: string;
  attempt: number;
  text: string;
  images?: readonly ChatImage[];
  attachments?: readonly ChatAttachmentPayload[];
  /** Prior persisted turns, oldest first. The current user entry is passed above. */
  history: readonly DailyChatTranscriptEntry[];
}

export type DailyChatAdapterUpdate =
  | { kind: "events"; upsert: readonly ChatEvent[]; remove?: readonly string[]; plan?: ChatSnapshot["plan"]; turnDiff?: ChatSnapshot["turnDiff"] }
  | { kind: "prompt"; prompt?: ChatPrompt; pendingPromptCount?: number }
  | { kind: "native-session"; nativeSessionId: string }
  | { kind: "model"; model: string };

export type DailyChatAdapterOutcome =
  | { state: "completed" | "stopped" | "interrupted" }
  | { state: "failed"; error: string };

export interface DailyChatAdapterContract {
  /** Emit turn updates in order. Resolve after the final update and turn outcome. */
  sendTurn(turn: DailyChatAdapterTurn, emit: (update: DailyChatAdapterUpdate) => void): Promise<DailyChatAdapterOutcome>;
  stopTurn(turnId: string): Promise<void>;
  answerPrompt?(promptId: string, answer: DailyChatPromptAnswer): Promise<void>;
  /** Resolve after any native child process has exited. */
  close(): Promise<void>;
  /** Whether the adapter has a running native process or an active API request. */
  isRunning(): boolean;
}

function matchDailyModel(models: readonly DailyChatModelOption[], provider: string, model: string) {
  const match = findModelOption(models.map((option) => ({
    provider: option.provider, id: option.model, variants: option.variants, original: option,
  })), provider, model);
  if (match) return { model: match.option.original, embeddedEffort: match.embeddedEffort };
}

/** Resolve raw CLI IDs within the bound account. API bindings also pin their endpoint. */
export function findDailyChatBinding(models: readonly DailyChatModelOption[], binding: DailyChatTargetBinding) {
  const scoped = models.filter(({ binding: candidate }) => binding.kind === "cli"
    ? candidate.kind === "cli" && candidate.accountId === binding.accountId
    : candidate.kind === "api" && candidate.endpointFingerprint === binding.endpointFingerprint && candidate.endpointHost === binding.endpointHost);
  return matchDailyModel(scoped, binding.provider, binding.model ?? "");
}

function preferredDailyChatModel(models: readonly DailyChatModelOption[]) {
  return models.find((option) => option.status === "ready" && option.isDefault)
    ?? models.find((option) => option.status === "ready")
    ?? models.find((option) => option.status === "candidate");
}

interface DailyChatSelection {
  model?: DailyChatModelOption;
  matched: boolean;
  embeddedEffort?: Exclude<ReasoningEffort, "auto">;
}

/** Persisted CLI keys have the form [provider, account, rawModel]. Keep recovery within that provider. */
export function resolveDailyChatModel(
  models: readonly DailyChatModelOption[], saved?: string | DailyChatTargetBinding,
): DailyChatSelection {
  if (typeof saved === "object") {
    const match = findDailyChatBinding(models, saved);
    if (match) return { ...match, matched: true };
    // A conversation is bound to a particular endpoint or account, unlike a draft.
    const account = models.filter(({ binding }) => binding.kind === "cli" && saved.kind === "cli"
      && binding.provider === saved.provider && binding.accountId === saved.accountId);
    return { model: preferredDailyChatModel(account), matched: false };
  }
  const exact = models.find((option) => option.id === saved);
  if (exact) return { model: exact, matched: true };
  let scoped = models;
  if (saved) {
    try {
      const parts: unknown = JSON.parse(saved);
      if (Array.isArray(parts) && parts.length === 3 && parts.every((part) => typeof part === "string")) {
        const [provider, account, model] = parts;
        scoped = models.filter((option) => option.provider === provider);
        const sameAccount = scoped.filter(({ binding }) => binding.kind === "cli" && binding.accountId === account);
        const match = matchDailyModel(sameAccount, provider, model);
        if (match) return { ...match, matched: true };
        const fallback = preferredDailyChatModel(sameAccount);
        if (fallback) return { model: fallback, matched: false };
      } else if (Array.isArray(parts) && parts.length === 4 && parts[0] === "api") {
        scoped = models.filter((option) => option.provider === parts[1]);
      }
    } catch { /* Older opaque choice keys have no provider information. */ }
  }
  return { model: preferredDailyChatModel(scoped), matched: false };
}
