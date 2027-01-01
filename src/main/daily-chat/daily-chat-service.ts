import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import {
  ATTACHMENT_CONTEXT_END, ATTACHMENT_CONTEXT_START, formatAttachmentsContextBlock, stripAttachmentContextBlock,
  type MessageAttachmentSummary,
} from "../../shared/attachments";
import { reasoningEfforts } from "../../shared/bot-contracts";
import type { Language } from "../../shared/contracts";
import {
  compareDailyChatSummaries, dailyChatChannels, DAILY_CHAT_INTERACTION_FRAME, DAILY_CHAT_MAX_TITLE_CHARS, DAILY_CHAT_STORE_MAX_RECORDS,
  findDailyChatBinding, isDailyChatPermission, isNativeDailyChatDriver, isValidDailyChatId, sameDailyChatAttachments,
  type DailyChatAdapterContract, type DailyChatAdapterOutcome, type DailyChatAdapterUpdate,
  type DailyChatCreateAndSendResponse, type DailyChatDriver, type DailyChatInvokeContract,
  type DailyChatModelsRequest, type DailyChatModelsResponse, type DailyChatPromotedTarget, type DailyChatRecord,
  type DailyChatSnapshotPatch, type DailyChatSnapshotRequest, type DailyChatSnapshotResponse, type DailyChatStatus, type DailyChatStoreContract,
  type DailyChatSummary, type DailyChatSummaryPatch, type DailyChatSummaryResponse, type DailyChatTargetBinding,
  type DailyChatTranscriptEntry, type DailyChatTranscriptUserEntry, type DailyChatUnchangedSnapshotResponse,
} from "../../shared/daily-chat";
import { isSafeAccountId, SYSTEM_ACCOUNT_ID } from "../../shared/provider-accounts";
import type { ChatEvent, ChatImage, ChatPrompt, ChatRecovery, ChatSnapshot } from "../../shared/structured-chat";
import { checkChatMessage } from "../structured-chat/connection";
import { isDailyChatApiProvider, isDailyChatCliProvider } from "./daily-chat-models";
import type { LocalizedDailyChatTurn } from "./daily-chat-language";
import {
  executePromote, previewPromote, type DailyChatPromoteDependencies, type DailyChatPromoteTargetDependencies,
} from "./daily-chat-promote";
import {
  DAILY_CHAT_AUTO_TITLE_DEFAULT_TIMEOUT_MS, prepareAutoTitleInput, sanitizeGeneratedTitle,
  type DailyChatAutoTitleGenerator, type DailyChatAutoTitleInput, type DailyChatAutoTitleTarget,
} from "./daily-chat-title";

type Operation<K extends keyof typeof dailyChatChannels> = DailyChatInvokeContract[(typeof dailyChatChannels)[K]];
type Request<K extends keyof typeof dailyChatChannels> = Operation<K>["request"];
type Response<K extends keyof typeof dailyChatChannels> = Operation<K>["response"];
type DailyChatOperations = { [K in keyof typeof dailyChatChannels]: (req: Request<K>) => Promise<Response<K>> };

const mobileSnapshotOptions = new AsyncLocalStorage<{
  chatId: string;
  sinceVersion?: number;
  excludeImageEventIds?: unknown[];
}>();

/** Preserve phone-only options across the shared command parser, which validates the desktop request fields. */
export function withMobileDailyChatSnapshotOptions<T>(input: unknown, handle: () => T): T {
  if (!input || typeof input !== "object" || !("chatId" in input) || typeof input.chatId !== "string") return handle();
  const sinceVersion = "sinceVersion" in input && typeof input.sinceVersion === "number" ? input.sinceVersion : undefined;
  const excludeImageEventIds = "excludeImageEventIds" in input && Array.isArray(input.excludeImageEventIds)
    ? input.excludeImageEventIds
    : undefined;
  if (sinceVersion === undefined && !excludeImageEventIds) return handle();
  return mobileSnapshotOptions.run({ chatId: input.chatId, sinceVersion, excludeImageEventIds }, handle);
}

interface HistoryPage {
  events: readonly ChatEvent[];
  earlierCursor?: string;
  model?: string;
}

export interface DailyChatServiceDependencies {
  store: DailyChatStoreContract & {
    findTurnId?(chatId: string, clientMessageId: string): Promise<string | undefined>;
  };
  getLanguage?: () => Language;
  models(req: DailyChatModelsRequest): Promise<DailyChatModelsResponse>;
  createAdapter(driver: DailyChatDriver, record: DailyChatRecord): DailyChatAdapterContract;
  generateTitle?: DailyChatAutoTitleGenerator;
  resolveAuthFingerprint?: (target: DailyChatAutoTitleTarget) => Promise<string | undefined>;
  isAutoNameEnabled?: () => boolean;
  maxPendingAutoTitleJobs?: number;
  promoteDeps: DailyChatPromoteTargetDependencies;
  publishSummaryPatch?(patch: DailyChatSummaryPatch): void;
  publishSnapshotPatch?(patch: DailyChatSnapshotPatch): void;
  /** Use the account bound to this record. Throw/return undefined when its original history is unavailable. */
  readNativeHistory?(record: DailyChatRecord, page: { beforeCursor?: string; limit: number }): Promise<HistoryPage | undefined>;
  idleStopMinutes?: number;
  maxActiveNativeProcesses?: number;
  patchIntervalMs?: number;
  now?: () => Date;
}

interface ActiveTurn {
  user: DailyChatTranscriptUserEntry;
  language?: Language;
  binding: DailyChatTargetBinding;
  attempt: number;
  rows: Map<string, ChatEvent>;
  timing: NonNullable<ChatSnapshot["activeTurn"]>;
  turnDiff?: ChatSnapshot["turnDiff"];
  pendingPromptCount?: number;
  started: boolean;
  cancel?: "stopped" | "interrupted";
  nativeSessionId?: string;
  authFingerprint?: string;
}

interface AutoTitleJob {
  token: symbol;
  chatId: string;
  controller: AbortController;
  input: DailyChatAutoTitleInput & { authFingerprint?: string };
  target: DailyChatAutoTitleTarget;
  deadlineAt: number;
}

interface AdapterSlot {
  adapter: DailyChatAdapterContract;
  driver: DailyChatDriver;
  retiring?: true;
  closing?: Promise<void>;
}

interface Runtime {
  record: DailyChatRecord;
  status: DailyChatStatus;
  prompt?: ChatPrompt;
  plan?: ChatSnapshot["plan"];
  lastTurn?: ChatSnapshot["lastTurn"];
  model?: string;
  turn?: ActiveTurn;
  adapter?: AdapterSlot;
  recovery?: { turnId: string; view: ChatRecovery };
  lastActive: number;
  idleTimer?: ReturnType<typeof setTimeout>;
  version: number;
  latestSnapshot?: { version: number; state?: string; shape?: string };
  live: boolean;
  patchTimer?: ReturnType<typeof setTimeout>;
  dirty: Map<string, ChatEvent>;
  removed: Set<string>;
}

const DEFAULT_PAGE = 80;
const MAX_PAGE = 200;
// API and headless CLI both use priorDailyChatTurns. Let the adapter apply its character budget.
const LOCAL_HISTORY_TURNS = 40;
const MAX_EXCLUDED_IMAGE_EVENTS = 500;
const CLI_AUTO_TITLE_TIMEOUT_MS = 15_000;
const STOPPED_REASON = "这一轮在完成前中断，可以重试或忽略。";
const MISSING_CHAT = "找不到这段日常 Chat。";

function chatKey(id: unknown): string {
  if (!isValidDailyChatId(id) || id.length !== 36) throw new Error("无效的日常 Chat 标识。");
  return id.toLowerCase();
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && value.length <= 200 && !!value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && !!value.trim() && !/[\u0000-\u001f\u007f]/u.test(value);
}

function checkBinding(binding: DailyChatTargetBinding): void {
  if (binding?.kind === "api" && isDailyChatApiProvider(binding.provider) &&
      boundedString(binding.model, 256) && boundedString(binding.endpointFingerprint, 256) &&
      boundedString(binding.endpointHost, 256)) return;
  if (binding?.kind === "cli" && isDailyChatCliProvider(binding.provider) &&
      (binding.accountId === SYSTEM_ACCOUNT_ID || isSafeAccountId(binding.accountId)) &&
      (binding.model === undefined || boundedString(binding.model, 256)) &&
      (binding.effort === undefined || reasoningEfforts.includes(binding.effort))) return;
  throw new Error("模型或账号绑定无效。");
}

function matchesBinding(a: DailyChatTargetBinding, b: DailyChatTargetBinding): boolean {
  return a.kind === "api" ? b.kind === "api" && a.provider === b.provider && a.model === b.model &&
    a.endpointFingerprint === b.endpointFingerprint && a.endpointHost === b.endpointHost
    : b.kind === "cli" && a.provider === b.provider && a.accountId === b.accountId && a.model === b.model;
}

function sameBinding(a: DailyChatTargetBinding, b: DailyChatTargetBinding): boolean {
  return !!b && matchesBinding(a, b) && (a.kind !== "cli" || b.kind !== "cli" || a.effort === b.effort);
}

function isAutoTitleTarget(binding: DailyChatTargetBinding): binding is DailyChatAutoTitleTarget {
  return binding.kind === "api" || binding.provider === "codex" || binding.provider === "claude";
}

function conflictsWithTarget(activeBinding: DailyChatTargetBinding, target: DailyChatAutoTitleTarget): boolean {
  if (activeBinding.provider !== target.provider) return false;
  return target.kind === "api"
    ? activeBinding.kind === "api" && activeBinding.endpointFingerprint === target.endpointFingerprint
    : activeBinding.kind === "cli" && activeBinding.accountId === target.accountId;
}

// Floating Chat sends a one-line workspace header over the existing text-only IPC field.
// Keep it separate in the local transcript and restore it only for the model (including retries).
type WorkspaceUserEntry = DailyChatTranscriptUserEntry & { workspaceContext?: string };

function splitWorkspacePrompt(text: string): { text: string; workspaceContext?: string } {
  const workspaceContext = /^\[(?:Current )?workspace context: [^\r\n]+\]\r?\n\r?\n/iu.exec(text)?.[0];
  if (!workspaceContext) return { text };
  const prompt = text.slice(workspaceContext.length);
  return prompt.trim() ? { text: prompt, workspaceContext } : { text };
}

function adapterUser({ workspaceContext, ...user }: WorkspaceUserEntry): DailyChatTranscriptUserEntry {
  return workspaceContext ? { ...user, text: workspaceContext + user.text } : user;
}

function promptText(user: WorkspaceUserEntry): string {
  // Older transcripts stored the header as part of the first user row.
  return user.draftId && !user.workspaceContext ? splitWorkspacePrompt(user.text).text : user.text;
}

function usesNativeHistory(driver: DailyChatDriver): boolean {
  // ACP resumes its own session, but the UI always pages the local Antigravity transcript.
  return driver === "codex" || driver === "claude";
}

function attachmentLabel(items?: readonly { name: string }[]): string {
  if (!items?.length) return "";
  return items.length === 1 ? items[0].name : `${items[0].name} +${items.length - 1}`;
}

function userEvent(user: DailyChatTranscriptUserEntry, includeImageCount = true, language?: Language): ChatEvent {
  const summaries: MessageAttachmentSummary[] | undefined = user.attachments?.map(({ sampleEntries: _samples, ...item }) => item);
  const count = includeImageCount && !summaries?.length ? user.images?.length ?? 0 : 0;
  const imageLabel = language === "en" ? `(images attached: ${count})` : `（附图 ${count} 张）`;
  const prompt = promptText(user);
  const text = count ? `${prompt}${prompt.trim() ? "\n\n" : ""}${imageLabel}` : prompt;
  return { id: `user:${user.turnId}`, kind: "user", text, at: user.at, ...(summaries?.length ? { attachments: summaries } : {}) };
}

function transcriptEvents(entries: readonly DailyChatTranscriptEntry[], includeImageCount = true, language?: Language): ChatEvent[] {
  const rows = new Map<string, ChatEvent>();
  for (const entry of entries) {
    if (entry.kind === "user") {
      const event = userEvent(entry, includeImageCount, language);
      rows.set(event.id, event);
    } else if (entry.kind === "assistant") {
      for (const event of entry.events) rows.set(event.id, event);
    }
  }
  return [...rows.values()];
}

function recoveryFrom(entry: DailyChatTranscriptEntry | undefined): Runtime["recovery"] {
  if (!entry || (entry.kind === "turn-meta" && entry.dismissed)) return;
  if (entry.state !== "failed" && entry.state !== "accepted" && entry.state !== "interrupted") return;
  return {
    turnId: entry.turnId,
    view: {
      kind: entry.state === "failed" ? "failed" : "restart", action: "retry",
      text: entry.kind === "turn-meta" && entry.error ? entry.error : STOPPED_REASON,
    },
  };
}

export class DailyChatService implements DailyChatOperations {
  private readonly chats = new Map<string, Runtime>();
  private readonly tombstones = new Set<string>();
  private readonly deletions = new Map<string, Promise<void>>();
  private readonly jobs = new Set<Promise<void>>();
  private readonly autoTitleJobs = new Map<string, AutoTitleJob>();
  private readonly autoTitleQueue: AutoTitleJob[] = [];
  private readonly pendingAutoTitleLimit: number;
  private activeAutoTitleJob?: AutoTitleJob;
  private readonly capacityWaiters = new Set<() => void>();
  private readonly store: DailyChatServiceDependencies["store"];
  private readonly idleMs: number;
  private readonly processLimit: number;
  private readonly patchInterval: number;
  private summaryVersion = 0;
  private activityOrder = 0;
  private initialized?: Promise<void>;
  private mutations: Promise<unknown> = Promise.resolve();
  private closing = false;
  private shutdown?: Promise<void>;

  constructor(private readonly deps: DailyChatServiceDependencies) {
    this.store = deps.store;
    this.idleMs = (deps.idleStopMinutes ?? 15) * 60_000;
    this.processLimit = Math.max(1, Math.trunc(deps.maxActiveNativeProcesses ?? 4));
    const pendingAutoTitleLimit = deps.maxPendingAutoTitleJobs ?? 4;
    this.pendingAutoTitleLimit = Number.isFinite(pendingAutoTitleLimit) ? Math.max(0, Math.trunc(pendingAutoTitleLimit)) : 4;
    this.patchInterval = deps.patchIntervalMs ?? 50;
  }

  list(): Promise<Response<"list">> {
    return this.serial(async () => ({
      chats: (await this.store.listRecords()).filter((record) => !this.tombstones.has(chatKey(record.id)))
        .map((record) => this.summary(record)).sort(compareDailyChatSummaries),
      summaryVersion: this.summaryVersion,
    }));
  }

  models(req?: DailyChatModelsRequest): Promise<DailyChatModelsResponse> {
    return this.deps.models(req);
  }

  snapshot(req: DailyChatSnapshotRequest & { sinceVersion?: undefined }): Promise<DailyChatSnapshotResponse>;
  snapshot(req: DailyChatSnapshotRequest): Promise<DailyChatSnapshotResponse | DailyChatUnchangedSnapshotResponse>;
  async snapshot(req: DailyChatSnapshotRequest): Promise<DailyChatSnapshotResponse | DailyChatUnchangedSnapshotResponse> {
    const mobile = mobileSnapshotOptions.getStore();
    const options = mobile?.chatId === req.chatId ? mobile : undefined;
    const sinceVersion = req.sinceVersion ?? options?.sinceVersion;
    const excludeImageEventIds = req.excludeImageEventIds ?? options?.excludeImageEventIds;
    const limit = req.limit ?? DEFAULT_PAGE;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE) throw new Error("历史分页大小无效。");
    const cursor = req.beforeCursor;
    if (cursor !== undefined && (typeof cursor !== "string" || !/^[nt]:./su.test(cursor) || cursor.length > 4_096)) {
      throw new Error("历史游标无效。");
    }
    const page = { beforeCursor: cursor?.slice(2), limit };
    const nativeCursor = cursor?.startsWith("n:");
    const readNative = this.deps.readNativeHistory;
    const nativeRecord = readNative && (nativeCursor || (!cursor && !req.includeImages)) ? await this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      if (usesNativeHistory(chat.record.driver) && chat.record.nativeSessionId && (nativeCursor || !chat.live)) return chat.record;
    }) : undefined;
    let read: HistoryPage | undefined;
    if (nativeRecord && readNative) {
      try {
        const native = await readNative(nativeRecord, page);
        if (native) read = { ...native, events: await this.restoreAttachmentRows(nativeRecord.id, native.events) };
      } catch {
        // The local transcript still provides the conversation when the native record is gone.
      }
    }

    return this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      if (nativeCursor && !usesNativeHistory(chat.record.driver)) throw new Error("历史游标无效。");
      if (!cursor && !chat.turn && chat.patchTimer) this.flush(chat);
      // Native history can change outside this service. Stable local pages can use the
      // patch version together with the request shape and metadata outside the patch stream.
      const mayReadNative = readNative && !chat.live && !req.includeImages && chat.record.nativeSessionId &&
        usesNativeHistory(chat.record.driver);
      const state = !cursor && !chat.turn && !chat.patchTimer && !nativeRecord && !mayReadNative
        ? JSON.stringify([chat.record.binding, chat.record.scratchCwd,
          chat.record.lastReplySeq, chat.recovery?.turnId, this.head(chat)])
        : undefined;
      const shape = `${limit}:${!!req.includeImages}`;
      const baseline = chat.latestSnapshot;
      if (sinceVersion === chat.version && baseline?.version === chat.version &&
          state !== undefined && state === baseline.state && shape === baseline.shape) {
        return { unchanged: true, chatId: chat.record.id, snapshotVersion: chat.version, lastReplySeq: chat.record.lastReplySeq };
      }
      // Native history can be slow. Recheck its identity and whether live rows arrived during the read.
      const nativeHistory = (nativeCursor || !chat.live) && nativeRecord?.nativeSessionId === chat.record.nativeSessionId ? read : undefined;
      const useNative = !!nativeHistory?.events.length || !!nativeCursor;
      const local = useNative && cursor ? undefined : await this.store.readTranscript(chat.record.id, useNative ? { limit: 1 } : page);
      const language = this.deps.getLanguage?.();
      let events = useNative ? nativeHistory?.events ?? [] : transcriptEvents(local?.entries ?? [], true, language);
      if (useNative && !nativeHistory?.earlierCursor) {
        const first = events.find((event) => event.kind === "user");
        if (first) events = events.map((event) => event === first ? { ...event, text: splitWorkspacePrompt(event.text).text } : event);
      }
      let displayEntries = local?.entries ?? [];
      let next = useNative ? nativeHistory?.earlierCursor : local?.earlierCursor;
      // Transcript bookkeeping can occupy a whole small page. Keep looking for display rows.
      while (!useNative && events.length === 0 && next) {
        const earlier = await this.store.readTranscript(chat.record.id, { beforeCursor: next, limit });
        displayEntries = earlier.entries;
        events = transcriptEvents(earlier.entries, true, language);
        next = earlier.earlierCursor;
      }
      const latest = !chat.turn && !chat.recovery
        ? cursor ? (await this.store.readTranscript(chat.record.id, { limit: 1 })).entries.at(-1) : local?.entries.at(-1)
        : undefined;
      const recovery = chat.turn ? undefined : chat.recovery ?? recoveryFrom(latest);
      const visible = new Map(events.map((event) => [event.id, event]));
      if (!cursor && chat.turn) {
        const user = userEvent(chat.turn.user, true, language);
        visible.set(user.id, user);
        for (const event of chat.turn.rows.values()) visible.set(event.id, event);
      }
      if (!cursor && chat.patchTimer) this.flush(chat);
      const earlierCursor = next ? `${useNative ? "n" : "t"}:${next}` : undefined;
      // Keep inline attachments bounded as older pages and active snapshots can be requested repeatedly.
      const imagesByEvent: Record<string, ChatImage[]> = {};
      if (req.includeImages) {
        const excluded = new Set(Array.isArray(excludeImageEventIds)
          ? excludeImageEventIds.slice(0, MAX_EXCLUDED_IMAGE_EVENTS).filter((id) => typeof id === "string")
          : []);
        let budget = 4_000_000;
        const users = displayEntries.filter((entry) => entry.kind === "user");
        if (!cursor && chat.turn && !users.some((entry) => entry.turnId === chat.turn?.user.turnId)) users.push(chat.turn.user);
        for (const entry of users.reverse()) {
          const key = `user:${entry.turnId}`;
          if (excluded.has(key)) continue;
          const images = entry.images?.filter((image) => {
            if (image.data.length > budget) return false;
            budget -= image.data.length;
            return true;
          });
          if (images?.length) imagesByEvent[key] = images;
        }
      }
      if (state !== undefined) {
        // If state changed under this version, an older client may still hold either view.
        chat.latestSnapshot = baseline?.version === chat.version && baseline.state !== state
          ? { version: chat.version }
          : { version: chat.version, state, shape };
      }
      return {
        chatId: chat.record.id, snapshotVersion: chat.version, earlierCursor, recoveryTurnId: recovery?.turnId,
        activeTurnId: chat.turn?.user.turnId, lastReplySeq: chat.record.lastReplySeq,
        ...(chat.record.scratchCwd ? { workingDirectory: chat.record.scratchCwd } : {}),
        ...(req.includeImages ? { imagesByEvent } : {}),
        snapshot: {
          ...this.head(chat, recovery, nativeHistory?.model),
          events: [...visible.values()], hasEarlier: !!earlierCursor,
        },
      };
    });
  }

  private async restoreAttachmentRows(chatId: string, events: readonly ChatEvent[]): Promise<readonly ChatEvent[]> {
    // Native logs can append image placeholders after the last text block. Match the actual
    // prompt and paths, never just the filename or the user row's position on a native page.
    const pending = new Map<string, number[]>();
    const restored = events.map((event, index) => {
      if (event.kind !== "user") return event;
      const start = event.text.lastIndexOf(ATTACHMENT_CONTEXT_START);
      if (start < 0) return event;
      const end = event.text.lastIndexOf(ATTACHMENT_CONTEXT_END);
      // The native history reader can clip a long row in the middle of the path list.
      if (end < start) return { ...event, text: stripAttachmentContextBlock(event.text.slice(0, start)).trim() };
      const wire = event.text.slice(0, end + ATTACHMENT_CONTEXT_END.length).trim();
      const indices = pending.get(wire) ?? [];
      indices.push(index);
      pending.set(wire, indices);
      return { ...event, text: stripAttachmentContextBlock(event.text).trim() };
    });
    let beforeCursor: string | undefined;
    while (pending.size) {
      const page = await this.store.readTranscript(chatId, { beforeCursor, limit: DEFAULT_PAGE });
      for (const user of [...page.entries].reverse()) {
        if (user.kind !== "user" || !user.attachments?.length) continue;
        const wire = [adapterUser(user).text, formatAttachmentsContextBlock(user.attachments)].filter(Boolean).join("\n\n").trim();
        const indices = pending.get(wire);
        const index = indices?.pop();
        if (index === undefined) continue;
        const { text, attachments } = userEvent(user, false);
        restored[index] = { ...events[index], text, attachments };
        if (!indices?.length) pending.delete(wire);
      }
      beforeCursor = page.earlierCursor;
      if (!beforeCursor) break;
    }
    return restored;
  }

  createAndSend(req: Request<"createAndSend">): Promise<Response<"createAndSend">> {
    return this.serial(async () => {
      this.requireOpen();
      if (!validKey(req.draftId)) throw new Error("草稿标识无效。");
      const message = checkChatMessage(req.text, req.images, req.attachments);
      const existing = await this.store.findByDraftId(req.draftId);
      if (existing && !this.tombstones.has(chatKey(existing.id))) {
        const first = await this.firstUser(existing.id);
        const incomingPrompt = splitWorkspacePrompt(message.text);
        const existingImages = first.images ?? [];
        const sameImages = existingImages.length === message.images.length
          && existingImages.every((img, index) => img.mimeType === message.images[index]?.mimeType && img.data === message.images[index]?.data);
        const existingContext = (first as WorkspaceUserEntry).workspaceContext;
        const sameText = first.text === incomingPrompt.text
          && existingContext === incomingPrompt.workspaceContext;
        if (!sameText || !sameImages || !sameDailyChatAttachments(first.attachments, message.attachments)) {
          throw new Error("草稿内容已修改，请重新发送。");
        }
        return this.turnResponse(this.adopt(existing), first.turnId);
      }
      if (!validKey(req.clientMessageId)) throw new Error("消息标识无效。");
      const binding = await this.selectBinding(req.binding, message.images.length > 0);
      if (req.permission !== undefined && !isDailyChatPermission(req.permission)) {
        throw new Error("日常 Chat 权限无效。");
      }
      this.requireOpen();
      await this.makeRoomForRecord();
      this.requireOpen();
      const at = this.now();
      const prompt = splitWorkspacePrompt(message.text);
      const firstLine = stripAttachmentContextBlock(prompt.text).split(/\r?\n/u).find((line) => line.trim())?.trim()
        ?? (attachmentLabel(message.attachments) || (this.deps.getLanguage?.() === "en" ? "Image conversation" : "图片对话"));
      const record: DailyChatRecord = {
        id: randomUUID(), driver: binding.kind === "api" ? "api" : binding.provider, binding, draftId: req.draftId,
        title: firstLine.length <= 60 ? firstLine : firstLine.slice(0, 59) + "…", pinned: false,
        createdAt: at, updatedAt: at, lastReplySeq: 0, readReplySeq: 0, autoTitlePending: true,
        ...(binding.kind === "cli" ? { permission: req.permission ?? "read-only" } : {}),
      };
      const user: WorkspaceUserEntry = { ...this.newUser(req.clientMessageId, at, message, req.draftId), ...prompt };
      const saved = await this.store.createRecord(record, user);
      const chat = this.adopt(saved);
      if (saved.id !== record.id) return this.turnResponse(chat, (await this.firstUser(saved.id)).turnId);
      this.accept(chat, user, 1, true);
      return this.turnResponse(chat, user.turnId);
    });
  }

  send(req: Request<"send">): Promise<Response<"send">> {
    return this.serial(async () => {
      this.requireOpen();
      const chat = await this.requireChat(req.chatId);
      if (!validKey(req.clientMessageId)) throw new Error("消息标识无效。");
      const id = chat.record.id;
      const priorId = this.store.findTurnId
        ? await this.store.findTurnId(id, req.clientMessageId)
        : (await this.store.findTurn(id, { clientMessageId: req.clientMessageId }))[0]?.turnId;
      if (priorId !== undefined) return this.turnResponse(chat, priorId);
      if (chat.turn) throw new Error("请先等待当前回合结束。");
      const message = checkChatMessage(req.text, req.images, req.attachments);
      if (req.permission !== undefined && !isDailyChatPermission(req.permission)) {
        throw new Error("日常 Chat 权限无效。");
      }
      const nextBinding = req.binding !== undefined && !sameBinding(chat.record.binding, req.binding)
        ? await this.selectBinding(req.binding, message.images.length > 0)
        : undefined;
      if (!nextBinding && message.images.length) {
        const { models } = await this.models();
        const option = findDailyChatBinding(models, chat.record.binding)?.model;
        if (option && !option.capabilities.supportsImages) throw new Error("这个模型不支持图片。");
      }
      this.requireOpen();
      const at = this.now();
      let useLocalHistory = false;
      const { driver, binding, permission } = chat.record;
      const target = nextBinding ?? binding;
      const nextDriver = target.kind === "api" ? "api" : target.provider;
      const nextPermission = isNativeDailyChatDriver(nextDriver) ? req.permission ?? permission ?? "read-only" : permission;
      // A transcript append can succeed before a later record update fails.
      chat.latestSnapshot = { version: chat.version };
      if (nextBinding || nextPermission !== permission) {
        this.cancelAutoTitle(chatKey(id));
        const sameNativeThread = !nextBinding || (isNativeDailyChatDriver(driver) && nextDriver === driver &&
          binding.kind === "cli" && nextBinding.kind === "cli" && binding.accountId === nextBinding.accountId);
        useLocalHistory = !sameNativeThread;
        chat.record = await this.store.updateRecord(id, {
          driver: nextDriver, binding: target, updatedAt: at, autoTitlePending: undefined,
          permission: nextPermission,
          ...(sameNativeThread ? {} : { nativeSessionId: undefined }),
        });
        if (chat.adapter) chat.adapter.retiring = true;
        // Adapter acquisition waits for the old slot to close outside the mutation queue.
        void this.closeAdapter(chat).catch(() => undefined);
        chat.model = undefined;
        this.publishSummary(chat);
      }
      const user = this.newUser(req.clientMessageId, at, message);
      await this.store.appendTranscript(id, [user]);
      if (!nextBinding && nextPermission === permission) chat.record = await this.store.updateRecord(id, { updatedAt: at, autoTitlePending: undefined });
      this.accept(chat, user, 1, true, useLocalHistory);
      return this.turnResponse(chat, user.turnId);
    });
  }

  async stop(req: Request<"stop">): Promise<void> {
    const work = await this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      const turn = chat.turn;
      if (!turn || (req.turnId !== undefined && turn.user.turnId !== req.turnId) || turn.cancel) return;
      turn.cancel = "stopped";
      this.wakeCapacityWaiters();
      return { turn, adapter: turn.started ? chat.adapter?.adapter : undefined };
    });
    if (work?.adapter) await work.adapter.stopTurn(work.turn.user.turnId);
  }

  recover(req: Request<"recover">): Promise<Response<"recover">> {
    return this.serial(async () => {
      this.requireOpen();
      const chat = await this.requireChat(req.chatId);
      if (!validKey(req.turnId) || (req.action !== "retry" && req.action !== "dismiss")) throw new Error("恢复操作无效。");
      const id = chat.record.id;
      const entries = await this.store.findTurn(id, { turnId: req.turnId });
      const user = entries.find((entry) => entry.kind === "user");
      const last = entries.at(-1);
      if (!user || !last) throw new Error("找不到要恢复的回合。");
      const response = () => this.turnResponse(chat, req.turnId);
      if ((last.kind === "turn-meta" && last.dismissed) || (req.action === "retry" && last.attempt > 1)) return response();
      const latest = (await this.store.readTranscript(id, { limit: 1 })).entries.at(-1);
      if (chat.turn || latest?.turnId !== req.turnId || !recoveryFrom(last)) return response();

      const at = this.now();
      const attempt = last.attempt + (req.action === "retry" ? 1 : 0);
      chat.latestSnapshot = { version: chat.version };
      if (req.action === "dismiss" && chat.record.autoTitlePending !== undefined) {
        chat.record = await this.store.updateRecord(id, { autoTitlePending: undefined });
      }
      await this.store.appendTranscript(id, [{
        kind: "turn-meta", turnId: user.turnId, clientMessageId: user.clientMessageId, attempt, at,
        ...(req.action === "retry" ? { state: "accepted" } : {
          state: last.state === "accepted" ? "interrupted" : last.state, dismissed: true,
        }),
      }]);
      if (req.action === "retry") {
        chat.record = await this.store.updateRecord(id, { updatedAt: at });
        this.accept(chat, user, attempt, false);
      } else {
        chat.recovery = undefined;
        this.schedulePatch(chat);
      }
      return response();
    });
  }

  answer(req: Request<"answer">): Promise<void> {
    return this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      const slot = chat.adapter;
      if (chat.prompt?.id !== req.promptId || !slot?.adapter.answerPrompt || chat.turn?.cancel) {
        throw new Error("这个问题已结束。");
      }
      let answer = req.answer;
      // Both mobile and preload use the same V1 parser. Direct service clients use the typed request.
      if (!answer.structured && answer.optionIds?.length === 1 && answer.optionIds[0] === DAILY_CHAT_INTERACTION_FRAME) {
        if (typeof answer.text !== "string" || answer.text.length > 100_000) throw new Error("这个回答无效。");
        try {
          answer = JSON.parse(answer.text);
        } catch {
          throw new Error("这个回答无效。");
        }
        if (!answer?.structured) throw new Error("这个回答无效。");
      }
      const { optionIds, text, structured } = answer;
      if (structured !== undefined) {
        if (structured?.kind === "question") {
          if (!Array.isArray(structured.answers) || !structured.answers.every((item) =>
            validKey(item?.questionId) && Array.isArray(item.optionIds) && item.optionIds.every(validKey)
            && (item.otherText === undefined || typeof item.otherText === "string"))) {
            throw new Error("这个回答无效。");
          }
        } else if ((structured?.kind !== "permission" && structured?.kind !== "review")
          || !validKey(structured.decisionId)
          || (structured.comment !== undefined && typeof structured.comment !== "string")) {
          throw new Error("这个回答无效。");
        }
      }
      if ((optionIds !== undefined && (!Array.isArray(optionIds) || !optionIds.every(validKey))) ||
          (text !== undefined && (typeof text !== "string" || text.length > 100_000 || text.includes("\0")))) {
        throw new Error("这个回答无效。");
      }
      await slot.adapter.answerPrompt(req.promptId, answer);
      if (chat.prompt?.id === req.promptId && chat.turn) this.setPrompt(chat, undefined);
    });
  }

  rename(req: Request<"rename">): Promise<Response<"rename">> {
    return this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      if (typeof req.title !== "string" || !req.title.trim() || req.title.trim().length > DAILY_CHAT_MAX_TITLE_CHARS || req.title.includes("\0")) {
        throw new Error("标题无效。");
      }
      const title = req.title.trim();
      this.cancelAutoTitle(chatKey(chat.record.id));
      if (title === chat.record.title && chat.record.customTitle === title && !chat.record.autoTitlePending) return this.response(chat);
      return this.updateSummary(chat, { title, customTitle: title, autoTitlePending: undefined });
    });
  }

  pin(req: Request<"pin">): Promise<Response<"pin">> {
    return this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      if (typeof req.pinned !== "boolean") throw new Error("置顶状态无效。");
      return req.pinned === chat.record.pinned ? this.response(chat)
        : this.updateSummary(chat, { pinned: req.pinned, pinnedAt: req.pinned ? this.now() : undefined });
    });
  }

  markRead(req: Request<"markRead">): Promise<Response<"markRead">> {
    return this.serial(async () => {
      const chat = await this.requireChat(req.chatId);
      if (!Number.isSafeInteger(req.readReplySeq)) throw new Error("已读位置无效。");
      const readReplySeq = Math.max(chat.record.readReplySeq, Math.min(req.readReplySeq, chat.record.lastReplySeq));
      return readReplySeq === chat.record.readReplySeq ? this.response(chat) : this.updateSummary(chat, { readReplySeq });
    });
  }

  async delete(req: Request<"delete">): Promise<Response<"delete">> {
    const { deletion } = await this.serial(async () => {
      const key = chatKey(req.chatId);
      const pending = this.deletions.get(key);
      if (pending) return { deletion: pending };
      const record = await this.store.getRecord(key);
      const chat = this.chats.get(key) ?? (record && this.adopt(record));
      if (!chat) return { deletion: undefined };
      return { deletion: this.deleteChat(chat.record.id, chat) };
    });
    await deletion;
    return { summaryVersion: this.summaryVersion };
  }

  async promotePreview(req: Request<"promotePreview">): Promise<Response<"promotePreview">> {
    return previewPromote(req, this.promoteDependencies());
  }

  async promoteExecute(req: Request<"promoteExecute">): Promise<Response<"promoteExecute">> {
    this.requireOpen();
    return executePromote(req, this.promoteDependencies());
  }

  /** Chats currently streaming a reply, starting a turn, or waiting on an approval prompt. */
  activeBusyChatCount(): number {
    let count = 0;
    for (const chat of this.chats.values()) {
      if (chat.turn || chat.prompt || chat.status === "working" || chat.status === "waiting") {
        count += 1;
      }
    }
    return count;
  }

  cancelAutoTitleJobs(): void {
    const jobs = [...this.autoTitleJobs.values()];
    this.autoTitleJobs.clear();
    this.autoTitleQueue.length = 0;
    for (const job of jobs) job.controller.abort();
  }

  closeAll(): Promise<void> {
    if (this.shutdown) return this.shutdown;
    this.closing = true;
    this.wakeCapacityWaiters();
    this.shutdown = (async () => {
      const { pending } = await this.serial(async () => {
        const pending = [...this.deletions.values()];
        for (const chat of this.chats.values()) {
          this.clearIdleTimer(chat);
          if (chat.turn) chat.turn.cancel ??= "interrupted";
          if (chat.adapter) pending.push(this.closeAdapter(chat));
        }
        return { pending };
      });
      const results = await Promise.allSettled(pending);
      const failure = results.find((result) => result.status === "rejected");
      // A failed close means a running adapter may still be holding its send promise.
      if (failure) throw failure.reason;
      await Promise.all(this.jobs);
      for (const chat of this.chats.values()) if (chat.patchTimer) this.flush(chat);
    })();
    this.cancelAutoTitleJobs();
    return this.shutdown;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(async () => {
      this.initialized ??= this.store.initialize().catch((error: unknown) => {
        this.initialized = undefined;
        throw error;
      });
      await this.initialized;
      return work();
    });
    this.mutations = result.catch(() => undefined);
    return result;
  }

  private now(): string {
    return (this.deps.now?.() ?? new Date()).toISOString();
  }

  private requireOpen(): void {
    if (this.closing) throw new Error("Moshi 正在退出。");
  }

  private async requireChat(id: string): Promise<Runtime> {
    const key = chatKey(id);
    const record = !this.tombstones.has(key) && await this.store.getRecord(key);
    if (!record) throw new Error(MISSING_CHAT);
    return this.adopt(record);
  }

  private adopt(record: DailyChatRecord): Runtime {
    const key = chatKey(record.id);
    const current = this.chats.get(key);
    if (current) {
      current.record = record;
      return current;
    }
    const chat: Runtime = {
      record, status: "idle", version: 0, live: false, lastActive: 0, dirty: new Map(), removed: new Set(),
    };
    this.chats.set(key, chat);
    return chat;
  }

  private async selectBinding(binding: DailyChatTargetBinding, withImages: boolean): Promise<DailyChatTargetBinding> {
    checkBinding(binding);
    const { models } = await this.models();
    const match = findDailyChatBinding(models, binding);
    const option = match?.model;
    if (!option || (option.status !== "ready" && option.status !== "candidate")) throw new Error("这个模型或账号当前不可用。");
    if (withImages && !option.capabilities.supportsImages) throw new Error("这个模型不支持图片。");
    if (option.binding.kind !== "cli") return { ...option.binding };
    if (binding.kind !== "cli") throw new Error("模型绑定无效。");
    const effort = match?.embeddedEffort ?? binding.effort ?? "auto";
    if (effort !== "auto" && (!option.capabilities.supportsEffort || !option.capabilities.supportedEfforts.includes(effort))) {
      throw new Error("这个模型不支持所选的推理强度。");
    }
    return { ...option.binding, effort };
  }

  private newUser(clientMessageId: string, at: string, message: ReturnType<typeof checkChatMessage>, draftId?: string): DailyChatTranscriptUserEntry {
    return {
      kind: "user", state: "accepted", clientMessageId, turnId: randomUUID(), attempt: 1, at, draftId,
      text: message.text, ...(message.images.length ? { images: message.images } : {}),
      ...(message.attachments?.length ? { attachments: message.attachments } : {}),
    };
  }

  private async firstUser(chatId: string): Promise<DailyChatTranscriptUserEntry> {
    let first: DailyChatTranscriptUserEntry | undefined;
    let beforeCursor: string | undefined;
    do {
      const page = await this.store.readTranscript(chatId, { beforeCursor, limit: MAX_PAGE });
      first = page.entries.find((entry): entry is DailyChatTranscriptUserEntry =>
        entry.kind === "user" && entry.draftId !== undefined) ?? first;
      beforeCursor = page.earlierCursor;
    } while (beforeCursor && !first);
    if (!first) throw new Error("找不到草稿的首条消息。");
    return first;
  }

  private accept(chat: Runtime, user: DailyChatTranscriptUserEntry, attempt: number, newMessage: boolean, useLocalHistory = false): void {
    const turn: ActiveTurn = {
      user, binding: structuredClone(chat.record.binding), attempt, rows: new Map(), started: false,
      language: this.deps.getLanguage?.(),
      timing: { id: user.turnId, userEventId: `user:${user.turnId}`, startedAt: Date.parse(this.now()), waitedMs: 0 },
    };
    chat.turn = turn;
    chat.lastTurn = undefined;
    const titleJob = this.activeAutoTitleJob;
    if (titleJob && (conflictsWithTarget(turn.binding, titleJob.target) ||
        (titleJob.target.kind === "cli" && isNativeDailyChatDriver(chat.record.driver) && this.nativeProcessBudgetFull()))) {
      titleJob.controller.abort();
    }
    chat.live = true;
    chat.status = "working";
    chat.prompt = undefined;
    chat.plan = undefined;
    chat.recovery = undefined;
    chat.lastActive = ++this.activityOrder;
    this.clearIdleTimer(chat);
    if (newMessage) this.putEvent(chat, userEvent(user, true, turn.language));
    this.publishSummary(chat);
    this.schedulePatch(chat);

    const job = this.run(chat, turn, useLocalHistory);
    this.jobs.add(job);
    void job.then(() => this.jobs.delete(job), () => this.jobs.delete(job));
  }

  private async adapterHistory(record: DailyChatRecord, current: DailyChatTranscriptUserEntry): Promise<DailyChatTranscriptEntry[]> {
    if (usesNativeHistory(record.driver)) {
      // Switching to a new native thread still supplies the complete local conversation.
      return (await this.store.readTranscript(record.id)).entries.filter((entry) => entry.turnId !== current.turnId);
    }
    const history: DailyChatTranscriptEntry[] = [];
    const turns = new Set<string>();
    let beforeCursor: string | undefined;
    do {
      const page = await this.store.readTranscript(record.id, { beforeCursor, limit: DEFAULT_PAGE });
      for (let i = page.entries.length - 1; i >= 0; i--) {
        const entry = page.entries[i];
        if (entry.turnId === current.turnId || entry.clientMessageId === current.clientMessageId) continue;
        history.push(entry);
        // A retry can span several pages. Only the original user row completes a prior turn.
        if (entry.kind === "user" && turns.add(entry.turnId).size === LOCAL_HISTORY_TURNS) return history.reverse();
      }
      beforeCursor = page.earlierCursor;
    } while (beforeCursor);
    return history.reverse();
  }

  private async run(chat: Runtime, turn: ActiveTurn, useLocalHistory: boolean): Promise<void> {
    let outcome: DailyChatAdapterOutcome;
    try {
      const slot = await this.acquireAdapter(chat, turn);
      const history = slot && (useLocalHistory || !isNativeDailyChatDriver(chat.record.driver)
        || (chat.record.driver === "antigravity" && !slot.adapter.isRunning()))
        ? await this.adapterHistory(chat.record, turn.user)
        : [];
      if (slot && !turn.cancel && !this.closing && chat.record.autoTitlePending && turn.user.draftId !== undefined &&
          this.deps.resolveAuthFingerprint && isAutoTitleTarget(turn.binding)) {
        try {
          turn.authFingerprint = await this.deps.resolveAuthFingerprint(turn.binding);
        } catch {
          // An unavailable fingerprint must not prevent the foreground reply.
        }
      }
      if (!slot || !this.isCurrent(chat, turn) || turn.cancel || this.closing) {
        outcome = { state: turn.cancel ?? "interrupted" };
      } else {
        turn.started = true;
        const { at: _at, kind: _kind, state: _state, draftId: _draftId, ...user } = adapterUser(turn.user);
        const input: LocalizedDailyChatTurn = {
          ...user, chatId: chat.record.id, attempt: turn.attempt,
          history: history.map((entry) => entry.kind === "user" ? adapterUser(entry) : entry),
          ...(turn.language === undefined ? {} : { language: turn.language }),
        };
        outcome = await slot.adapter.sendTurn(input, (update) => this.onUpdate(chat, turn, update));
      }
    } catch (error) {
      outcome = { state: "failed", error: error instanceof Error ? error.message : "发送消息失败。" };
    }
    await this.serial(async () => {
      if (!this.isCurrent(chat, turn)) return;
      if (turn.cancel) outcome = { state: turn.cancel };
      const entries = this.turnResult(turn, outcome);
      let titleText: string | undefined;
      try {
        await this.store.appendTranscript(chat.record.id, entries);
        const assistantRows = [...turn.rows.values()].filter((event) => event.kind === "assistant" && !!event.text.trim());
        const replied = assistantRows.length > 0;
        const finishFirstTurn = outcome.state === "completed" && turn.user.draftId !== undefined &&
          chat.record.autoTitlePending === true;
        const nativeSessionId = turn.nativeSessionId;
        if (replied || finishFirstTurn || (nativeSessionId && nativeSessionId !== chat.record.nativeSessionId)) {
          chat.record = await this.store.updateRecord(chat.record.id, {
            ...(replied ? { lastReplySeq: chat.record.lastReplySeq + 1 } : {}),
            ...(nativeSessionId ? { nativeSessionId } : {}),
            ...(finishFirstTurn ? { autoTitlePending: undefined } : {}),
          });
        }
        if (finishFirstTurn && !chat.record.customTitle && replied) {
          titleText = assistantRows.map((event) => event.text.trim()).join("\n\n");
        }
        chat.recovery = recoveryFrom(entries.at(-1));
      } catch {
        chat.recovery = { turnId: turn.user.turnId, view: { kind: "failed", text: "本机未能保存这一轮。", action: "retry" } };
        outcome = { state: "failed", error: chat.recovery.view.text };
      }
      chat.lastTurn = {
        status: outcome.state === "completed" ? "done" : outcome.state === "failed" ? "failed" : "interrupted",
        endedAt: entries.at(-1)!.at,
      };
      chat.turn = undefined;
      chat.prompt = undefined;
      chat.plan = undefined;
      chat.status = outcome.state === "completed" ? "idle" : outcome.state === "failed" ? "error" : "stopped";
      chat.lastActive = ++this.activityOrder;
      this.publishSummary(chat);
      this.schedulePatch(chat);
      this.scheduleIdleStop(chat);
      this.wakeCapacityWaiters();
      if (titleText) this.enqueueAutoTitle(chatKey(chat.record.id), turn, titleText);
    });
  }

  private isAutoNameEnabled(): boolean {
    return this.deps.isAutoNameEnabled?.() ?? true;
  }

  private enqueueAutoTitle(chatId: string, { user, binding, authFingerprint, language }: ActiveTurn, assistantText: string): void {
    if (this.closing || !this.deps.generateTitle || !isAutoTitleTarget(binding) || !this.isAutoNameEnabled()) return;
    const userText = stripAttachmentContextBlock(promptText(user)).trim() || attachmentLabel(user.attachments);
    const input = prepareAutoTitleInput({ userText, userImageCount: user.images?.length ?? 0, assistantText, language });
    if (!input) return;
    const job: AutoTitleJob = {
      token: Symbol(), chatId, controller: new AbortController(), target: binding,
      input: authFingerprint === undefined ? input : { ...input, authFingerprint },
      deadlineAt: Date.now() + (binding.kind === "api" ? DAILY_CHAT_AUTO_TITLE_DEFAULT_TIMEOUT_MS : CLI_AUTO_TITLE_TIMEOUT_MS),
    };
    this.autoTitleJobs.set(chatId, job);
    this.autoTitleQueue.push(job);
    void this.runAutoTitleQueue();
    if (this.autoTitleQueue.length > this.pendingAutoTitleLimit) this.cancelAutoTitle(this.autoTitleQueue[0].chatId);
  }

  private cancelAutoTitle(chatId: string): void {
    const job = this.autoTitleJobs.get(chatId);
    if (!job) return;
    this.autoTitleJobs.delete(chatId);
    const index = this.autoTitleQueue.indexOf(job);
    if (index !== -1) this.autoTitleQueue.splice(index, 1);
    job.controller.abort();
  }

  private async runAutoTitleQueue(): Promise<void> {
    const generateTitle = this.deps.generateTitle;
    if (this.activeAutoTitleJob || !generateTitle) return;
    let job: AutoTitleJob | undefined;
    while ((job = this.autoTitleQueue.shift())) {
      const { chatId, controller, input, target, token, deadlineAt } = job;
      // An aborted generator occupies its slot until it returns.
      this.activeAutoTitleJob = job;
      try {
        const remainingMs = deadlineAt - Date.now();
        const busy = [...this.chats.values()].some((chat) => chat.turn && conflictsWithTarget(chat.turn.binding, target));
        if (remainingMs <= 0 || this.closing || busy || !this.isAutoNameEnabled() ||
            (target.kind === "cli" && this.nativeProcessBudgetFull())) {
          controller.abort();
          continue;
        }
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(remainingMs)]);
        const generated = await generateTitle(input, target, signal);
        const title = generated === undefined ? undefined : sanitizeGeneratedTitle(generated);
        if (!title || signal.aborted) continue;

        await this.serial(async () => {
          const chat = this.chats.get(chatId);
          if (signal.aborted || Date.now() >= deadlineAt || this.closing || this.tombstones.has(chatId) ||
              this.autoTitleJobs.get(chatId)?.token !== token ||
              !this.isAutoNameEnabled() || !chat || chat.record.customTitle ||
              !sameBinding(chat.record.binding, target) || title === chat.record.title) return;
          await this.updateSummary(chat, { title, autoTitlePending: undefined });
        });
      } catch {
        // Automatic naming is best effort, including the local title write.
      } finally {
        if (this.autoTitleJobs.get(chatId)?.token === token) this.autoTitleJobs.delete(chatId);
        this.activeAutoTitleJob = undefined;
      }
    }
  }

  private nativeProcessBudgetFull(): boolean {
    let reserved = 0;
    for (const chat of this.chats.values()) {
      // A foreground turn can be waiting for its native adapter to be allocated.
      if ((chat.adapter && isNativeDailyChatDriver(chat.adapter.driver)) ||
          (chat.turn && !chat.turn.cancel && isNativeDailyChatDriver(chat.record.driver))) reserved++;
    }
    return reserved >= this.processLimit;
  }

  private turnResult(turn: ActiveTurn, outcome: DailyChatAdapterOutcome): DailyChatTranscriptEntry[] {
    const { clientMessageId, turnId } = turn.user;
    const common = { clientMessageId, turnId, attempt: turn.attempt, at: this.now(), state: outcome.state };
    const events = [...turn.rows.values()];
    return [
      ...(events.length ? [{ kind: "assistant" as const, ...common, events }] : []),
      { kind: "turn-meta", ...common, ...(outcome.state === "failed" ? { error: outcome.error } : {}) },
    ];
  }

  private onUpdate(chat: Runtime, turn: ActiveTurn, update: DailyChatAdapterUpdate): void {
    if (!this.isCurrent(chat, turn)) return;
    switch (update.kind) {
      case "events":
        if ("plan" in update) chat.plan = update.plan;
        if ("turnDiff" in update) turn.turnDiff = update.turnDiff;
        for (const id of update.remove ?? []) {
          if (turn.rows.delete(id)) {
            chat.dirty.delete(id);
            chat.removed.add(id);
          }
        }
        for (const event of update.upsert) {
          // Native events use the provider's turn ID. The user anchor and
          // outer activeTurnId retain the durable Daily Chat turn ID.
          if (event.turnId && turn.timing.id === turn.user.turnId) turn.timing = { ...turn.timing, id: event.turnId };
          turn.rows.set(event.id, event);
          this.putEvent(chat, event);
        }
        this.schedulePatch(chat);
        break;
      case "prompt":
        if (!turn.cancel) this.setPrompt(chat, update.prompt, update.pendingPromptCount);
        break;
      case "native-session":
        if (!isNativeDailyChatDriver(chat.record.driver) || !/^[a-zA-Z0-9_-]{1,160}$/u.test(update.nativeSessionId) ||
          turn.nativeSessionId === update.nativeSessionId) break;
        turn.nativeSessionId = update.nativeSessionId;
        void this.serial(async () => {
          if (this.isCurrent(chat, turn) && chat.record.nativeSessionId !== update.nativeSessionId) {
            chat.record = await this.store.updateRecord(chat.record.id, { nativeSessionId: update.nativeSessionId });
          }
        }).catch(() => undefined);
        break;
      case "model":
        if (chat.model === update.model) break;
        chat.model = update.model;
        this.schedulePatch(chat);
        break;
    }
  }

  private setPrompt(chat: Runtime, prompt: ChatPrompt | undefined, count = 1): void {
    const hadPrompt = !!chat.prompt;
    const turn = chat.turn;
    if (turn) {
      turn.pendingPromptCount = prompt ? count : undefined;
      const { waitingSince, ...timing } = turn.timing;
      if (prompt && waitingSince === undefined) turn.timing = { ...timing, waitingSince: Date.parse(this.now()) };
      if (!prompt && waitingSince !== undefined) {
        turn.timing = { ...timing, waitedMs: (timing.waitedMs ?? 0) + Math.max(0, Date.parse(this.now()) - waitingSince) };
      }
    }
    chat.prompt = prompt;
    chat.status = prompt ? "waiting" : "working";
    if (hadPrompt !== !!prompt) this.publishSummary(chat);
    this.schedulePatch(chat);
  }

  private isCurrent(chat: Runtime, turn: ActiveTurn): boolean {
    return chat.turn === turn && !this.tombstones.has(chatKey(chat.record.id));
  }

  private summary(record: DailyChatRecord): DailyChatSummary {
    const runtime = this.chats.get(chatKey(record.id));
    const { id, driver, binding, title, pinned, pinnedAt, createdAt, updatedAt, lastReplySeq, readReplySeq, permission, promotedTargets } = record;
    return {
      id, driver, binding, title, pinned, pinnedAt, createdAt, updatedAt, lastReplySeq, readReplySeq, permission, promotedTargets,
      status: runtime?.status ?? "idle", unread: lastReplySeq > readReplySeq, hasPendingPrompt: !!runtime?.prompt,
    };
  }

  private response(chat: Runtime): DailyChatSummaryResponse {
    return { chat: this.summary(chat.record), summaryVersion: this.summaryVersion };
  }

  private turnResponse(chat: Runtime, turnId: string): DailyChatCreateAndSendResponse {
    return { ...this.response(chat), turnId };
  }

  private publishSummary(chat: Runtime): void {
    const summaryVersion = ++this.summaryVersion;
    this.deps.publishSummaryPatch?.({ summaryVersion, upsert: this.summary(chat.record) });
  }

  private async updateSummary(chat: Runtime, update: Parameters<DailyChatStoreContract["updateRecord"]>[1]): Promise<DailyChatSummaryResponse> {
    chat.record = await this.store.updateRecord(chat.record.id, update);
    this.publishSummary(chat);
    return this.response(chat);
  }

  private head(chat: Runtime, recovery = chat.recovery, model = chat.model): Omit<ChatSnapshot, "events" | "hasEarlier"> {
    const status = recovery || chat.status === "error" ? "stopped" : chat.status;
    return {
      agent: chat.record.binding.provider, model: model ?? chat.model ?? chat.record.binding.model, status,
      ...(status === "stopped" ? { resumable: true } : {}), prompt: chat.prompt,
      ...(chat.plan?.length ? { plan: chat.plan } : {}),
      ...(chat.turn ? { activeTurn: chat.turn.timing } : {}),
      ...(chat.turn?.turnDiff ? { turnDiff: chat.turn.turnDiff } : {}),
      ...(chat.turn?.pendingPromptCount ? { pendingPromptCount: chat.turn.pendingPromptCount } : {}),
      ...(chat.lastTurn ? { lastTurn: chat.lastTurn } : {}),
      ...(recovery ? { recovery: recovery.view, reason: recovery.view.text } : {}),
    };
  }

  private putEvent(chat: Runtime, event: ChatEvent): void {
    chat.removed.delete(event.id);
    chat.dirty.set(event.id, event);
  }

  private schedulePatch(chat: Runtime): void {
    chat.patchTimer ??= setTimeout(() => this.flush(chat), this.patchInterval);
    chat.patchTimer.unref?.();
  }

  private flush(chat: Runtime): void {
    if (chat.patchTimer) clearTimeout(chat.patchTimer);
    chat.patchTimer = undefined;
    if (this.tombstones.has(chatKey(chat.record.id))) return;
    const upsert = [...chat.dirty.values()];
    const remove = [...chat.removed];
    chat.dirty.clear();
    chat.removed.clear();
    const patch: DailyChatSnapshotPatch = {
      chatId: chat.record.id, snapshotVersion: ++chat.version, head: this.head(chat),
      ...(upsert.length ? { upsert } : {}), ...(remove.length ? { remove } : {}),
      recoveryTurnId: chat.recovery?.turnId,
    };
    this.deps.publishSnapshotPatch?.(patch);
  }

  private async acquireAdapter(chat: Runtime, turn: ActiveTurn): Promise<AdapterSlot | undefined> {
    for (;;) {
      const result = await this.serial(async (): Promise<{ slot?: AdapterSlot; wait?: Promise<void> }> => {
        if (this.closing || turn.cancel || !this.isCurrent(chat, turn)) return {};
        if (chat.adapter?.closing) return { wait: chat.adapter.closing };
        if (chat.adapter?.retiring) return { wait: this.closeAdapter(chat) };
        if (chat.adapter) return { slot: chat.adapter };
        if (isNativeDailyChatDriver(chat.record.driver)) {
          const native = [...this.chats.values()].filter((item) => item.adapter && isNativeDailyChatDriver(item.adapter.driver));
          if (native.length >= this.processLimit) {
            const idle = native.filter((item) => !item.turn && !item.adapter?.closing && !this.tombstones.has(chatKey(item.record.id)))
              .sort((a, b) => a.lastActive - b.lastActive);
            const candidate = idle.find((item) => !item.adapter?.adapter.isRunning()) ?? idle[0];
            if (candidate) return { wait: this.closeAdapter(candidate) };
            return { wait: new Promise<void>((resolve) => this.capacityWaiters.add(resolve)) };
          }
          const scratchCwd = await this.store.ensureScratch(chat.record.id);
          chat.record = { ...chat.record, scratchCwd };
          if (this.closing || turn.cancel) return {};
        }
        const driver = chat.record.driver;
        const slot = { driver, adapter: this.deps.createAdapter(driver, chat.record) };
        chat.adapter = slot;
        return { slot };
      });
      if (!result.wait) return result.slot;
      await result.wait;
    }
  }

  private wakeCapacityWaiters(): void {
    for (const resolve of this.capacityWaiters) resolve();
    this.capacityWaiters.clear();
  }

  private clearIdleTimer(chat: Runtime): void {
    if (chat.idleTimer) clearTimeout(chat.idleTimer);
    chat.idleTimer = undefined;
  }

  private scheduleIdleStop(chat: Runtime): void {
    if (this.closing || this.idleMs <= 0 || !chat.adapter || !isNativeDailyChatDriver(chat.adapter.driver)) return;
    chat.idleTimer = setTimeout(() => {
      chat.idleTimer = undefined;
      if (!chat.turn && !this.tombstones.has(chatKey(chat.record.id))) void this.closeAdapter(chat).catch(() => undefined);
    }, this.idleMs);
    chat.idleTimer.unref?.();
  }

  private closeAdapter(chat: Runtime): Promise<void> {
    this.clearIdleTimer(chat);
    const slot = chat.adapter;
    if (!slot) return Promise.resolve();
    slot.closing ??= Promise.resolve().then(() => slot.adapter.close()).then(() => {
      if (chat.adapter === slot) chat.adapter = undefined;
      this.wakeCapacityWaiters();
    }, (error: unknown) => {
      slot.closing = undefined;
      throw error;
    });
    return slot.closing;
  }

  private deleteChat(id: string, chat: Runtime | undefined): Promise<void> {
    const key = chatKey(id);
    const first = !this.tombstones.has(key);
    this.tombstones.add(key);
    this.cancelAutoTitle(key);
    if (chat) {
      this.clearIdleTimer(chat);
      if (chat.patchTimer) clearTimeout(chat.patchTimer);
      if (chat.turn) chat.turn.cancel = "interrupted";
    }
    if (first) {
      const summaryVersion = ++this.summaryVersion;
      this.deps.publishSummaryPatch?.({ summaryVersion, removeId: id });
    }
    this.wakeCapacityWaiters();
    const deletion = this.store.deleteRecord(id, () => chat ? this.closeAdapter(chat) : Promise.resolve())
      .then(() => { this.chats.delete(key); })
      .finally(() => { this.deletions.delete(key); });
    this.deletions.set(key, deletion);
    return deletion;
  }

  private async makeRoomForRecord(): Promise<void> {
    const records = (await this.store.listRecords()).filter((record) => !this.tombstones.has(chatKey(record.id)));
    if (records.length < DAILY_CHAT_STORE_MAX_RECORDS) return;
    const oldest = records.filter((record) => !record.pinned && !this.chats.get(chatKey(record.id))?.turn)
      .sort((a, b) => compareDailyChatSummaries(this.summary(b), this.summary(a)))[0];
    if (!oldest) throw new Error("日常 Chat 已达到保留上限。");
    await this.deleteChat(oldest.id, this.chats.get(chatKey(oldest.id)));
  }

  private promoteDependencies(): DailyChatPromoteDependencies {
    return {
      language: this.deps.getLanguage?.(),
      isLocalHost: (id) => this.deps.promoteDeps.isLocalHost(id),
      prepareTargetDirectory: (req) => this.deps.promoteDeps.prepareTargetDirectory(req),
      startWorkspaceChat: (req) => this.deps.promoteDeps.startWorkspaceChat(req),
      startTerminalSession: (req) => this.deps.promoteDeps.startTerminalSession(req),
      getRecord: (id) => this.serial(async () => (await this.requireChat(id)).record),
      readHistory: (id) => this.serial(async () => {
        const chat = await this.requireChat(id);
        const pages: ChatEvent[][] = [];
        let beforeCursor: string | undefined;
        do {
          const page = await this.store.readTranscript(chat.record.id, { beforeCursor, limit: MAX_PAGE });
          pages.push(transcriptEvents(page.entries, false).filter((event) => event.kind === "user" || event.kind === "assistant"));
          beforeCursor = page.earlierCursor;
        } while (beforeCursor);
        const events = new Map<string, ChatEvent>();
        for (const page of pages.reverse()) for (const event of page) events.set(event.id, event);
        return [...events.values()].map((event) => {
          const clean = stripAttachmentContextBlock(event.text).trim();
          return { ...event, text: clean || (event.kind === "user" ? attachmentLabel(event.attachments) : "") };
        });
      }),
      recordPromotion: (id: string, target: DailyChatPromotedTarget) => this.serial(async () => {
        const chat = await this.requireChat(id);
        const promotedTargets = [...(chat.record.promotedTargets ?? []), target];
        return this.updateSummary(chat, { promotedTargets });
      }),
    };
  }
}
