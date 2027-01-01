// A structured chat as a ChatFeed: Claude Code or Codex that Moshi's main process runs with no
// terminal (src/main/structured-chat). The feed takes a snapshot over IPC, then applies the
// patches main pushes on `structured-chat:changed`; a missed patch means a fresh snapshot.
import { ipcChannels, type NewSessionEffort, type NewSessionPermission } from "../../../shared/contracts";
import { fitImageFile, type ImageEncoder } from "../bot/fit-image";
import { activeLanguage } from "../locale";
import type {
  ChatEvent as SharedChatEvent,
  ChatImage as SharedChatImage,
  ChatPrompt as SharedChatPrompt,
  ChatSnapshot as SharedChatSnapshot,
  ChatStatus as SharedChatStatus,
  ChatInteractionAnswer,
  ChatTargetSelection,
  CreateStructuredChatInput,
  CreateStructuredChatResult,
  SetStructuredChatOptionsResult,
  StructuredChatPatch,
  StructuredChatRunningItemDetail,
  StructuredChatRunningItemsResult,
  StructuredChatSnapshotResult,
  StructuredChatSummary,
} from "../../../shared/structured-chat";
import type { ChatAttachmentPayload } from "../../../shared/attachments";
import type { ChatEvent, ChatFeed, ChatImage, ChatPrompt, ChatSnapshot, ChatStatus } from "./chat-feed";
import { structuredDraftKey } from "./chat-draft";
import { applyRows } from "./chat-rows";

export { applyRows } from "./chat-rows";

// Main builds snapshots with shared/structured-chat.ts's copies of these types; this stops the
// build if the two ever differ (including optional keys added to only one side).
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
const contractsMatch: [
  Same<ChatEvent, SharedChatEvent>, Same<ChatPrompt, SharedChatPrompt>, Same<ChatStatus, SharedChatStatus>,
  Same<ChatSnapshot, SharedChatSnapshot>, Same<ChatImage, SharedChatImage>,
] = [true, true, true, true, true];
void contractsMatch;

/** What the feed needs of `window.moshi`. */
export interface StructuredChatBridge {
  invoke<T = unknown>(channel: string, payload?: unknown): Promise<T>;
  onStructuredChat?(listener: (patch: StructuredChatPatch) => void): () => void;
}

type PatchListener = (patch: StructuredChatPatch) => void;
type PatchRoutes = Map<string | undefined, Set<PatchListener>>;
const dispatchers = new WeakMap<StructuredChatBridge, { routes: PatchRoutes; stop: () => void }>();

/** One IPC subscription per window bridge. Only the sidebar (no chatId) follows every chat. */
export function subscribeStructuredChat(bridge: StructuredChatBridge, listener: PatchListener, chatId?: string): () => void {
  if (!bridge.onStructuredChat) return () => {};
  let dispatcher = dispatchers.get(bridge);
  if (!dispatcher) {
    const routes: PatchRoutes = new Map();
    const stop = bridge.onStructuredChat((patch) => {
      for (const notify of routes.get(undefined) ?? []) notify(patch);
      for (const notify of routes.get(patch.chatId) ?? []) notify(patch);
    });
    dispatcher = { routes, stop };
    dispatchers.set(bridge, dispatcher);
  }
  const { routes, stop } = dispatcher;
  const listeners = routes.get(chatId) ?? new Set<PatchListener>();
  routes.set(chatId, listeners);
  listeners.add(listener);
  return () => {
    if (!listeners.delete(listener)) return;
    if (!listeners.size) routes.delete(chatId);
    if (!routes.size) {
      dispatchers.delete(bridge);
      stop();
    }
  };
}

// About 13 seconds at main's normal 50 ms flush interval. A patch can carry entire rows.
const MAX_WAITING_PATCHES = 256;

function defaultBridge(): StructuredChatBridge {
  const bridge = (globalThis as { window?: { moshi?: StructuredChatBridge } }).window?.moshi;
  if (!bridge) throw new Error(activeLanguage() === "en" ? "ELO window bridge is unavailable" : "ELO 的窗口接口不可用");
  return bridge;
}

/** A sidebar handoff can originate from a cold chat with no mounted feed. */
export async function readStructuredChatQueue(chatId: string, bridge = defaultBridge()): Promise<NonNullable<ChatSnapshot["queuedMessages"]>> {
  const { snapshot, chatId: source } = await bridge.invoke<StructuredChatSnapshotResult>(ipcChannels.structuredChatSnapshot, { chatId });
  if (source !== chatId) throw new Error(activeLanguage() === "en" ? "Chat snapshot mismatch" : "聊天快照不匹配");
  return snapshot.queuedMessages ?? [];
}

/** An IPC error as the user should read it (without Electron's "Error invoking remote method…"). */
function userError(error: unknown): Error {
  const message = (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
  return new Error(message);
}

export class StructuredChatFeed implements ChatFeed {
  readonly draftKey: string;
  private readonly listeners = new Set<(snapshot: ChatSnapshot) => void>();
  private current: ChatSnapshot;
  /** The patch version `current` reflects; -1 before the first snapshot. */
  private version = -1;
  /** Patches that arrived while a snapshot was being taken. */
  private waiting: StructuredChatPatch[] = [];
  /** A snapshot must cover at least this version after dropping an overflowing batch. */
  private resyncThrough = -1;
  private refreshing = false;
  private started = false;
  private disposed = false;
  private stopListening?: () => void;
  private readonly bridge: StructuredChatBridge;

  constructor(readonly chatId: string, options: { agent?: string; bridge?: StructuredChatBridge } = {}) {
    this.draftKey = structuredDraftKey(chatId);
    this.bridge = options.bridge ?? defaultBridge();
    this.current = { agent: options.agent ?? "claude", status: "starting", events: [], hasEarlier: false };
  }

  getSnapshot(): ChatSnapshot {
    return this.current;
  }

  /** During initial load or resync, an empty local queue is not authoritative. */
  getSyncedQueue(): ChatSnapshot["queuedMessages"] {
    if (this.version < 0 || this.refreshing || this.disposed || this.current.status === "unavailable") return undefined;
    return this.current.queuedMessages ?? [];
  }

  subscribe(listener: (snapshot: ChatSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.current);
    if (!this.started && !this.disposed) {
      this.started = true;
      this.stopListening = subscribeStructuredChat(this.bridge, (patch) => this.receive(patch), this.chatId);
      void this.refresh();
    }
    return () => { this.listeners.delete(listener); };
  }

  async loadEarlier(): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatLoadEarlier, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async send(
    text: string,
    images?: readonly ChatImage[],
    options?: {
      mode?: "queue" | "steer";
      target?: ChatTargetSelection;
      clientMessageId?: string;
      attachments?: readonly ChatAttachmentPayload[];
    },
  ): Promise<void> {
    try {
      const fittedImages = images?.length
        ? await Promise.all(images.map((image) => fitStructuredChatImage(image)))
        : undefined;
      await this.bridge.invoke(ipcChannels.structuredChatSend, {
        chatId: this.chatId,
        text,
        ...(fittedImages?.length ? { images: fittedImages } : {}),
        ...(options?.attachments?.length ? { attachments: [...options.attachments] } : {}),
        ...(options?.mode ? { mode: options.mode } : {}),
        ...(options?.target ? { target: options.target } : {}),
        ...(options?.clientMessageId ? { clientMessageId: options.clientMessageId } : {}),
      });
    } catch (error) {
      throw userError(error);
    }
  }

  async answer(promptId: string, optionIds: readonly string[], text?: string, structured?: ChatInteractionAnswer): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatAnswer, {
        chatId: this.chatId, promptId, optionIds: [...optionIds],
        ...(text !== undefined ? { text } : {}),
        ...(structured ? { structured } : {}),
      });
    } catch (error) {
      throw userError(error);
    }
  }

  async stop(): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatInterrupt, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async setPermission(permission: NewSessionPermission): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatSetPermission, { chatId: this.chatId, permission });
    } catch (error) {
      throw userError(error);
    }
  }

  async setOptions(options: { model?: string; effort?: NewSessionEffort | "auto" }): Promise<SetStructuredChatOptionsResult> {
    try {
      return await this.bridge.invoke<SetStructuredChatOptionsResult>(ipcChannels.structuredChatSetOptions, {
        chatId: this.chatId,
        ...options,
      });
    } catch (error) {
      throw userError(error);
    }
  }

  async reconnect(): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatReconnect, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async compactContext(instructions?: string): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatCompact, { chatId: this.chatId, instructions });
    } catch (error) {
      throw userError(error);
    }
  }

  async clearContext(): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatClear, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async rewind(upToEventId: string): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatRewind, { chatId: this.chatId, upToEventId });
    } catch (error) {
      throw userError(error);
    }
  }

  async recover(action: "now" | "cancel" = "now"): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatRecover, { chatId: this.chatId, action });
    } catch (error) {
      throw userError(error);
    }
  }

  async queueReorder(id: string, toIndex: number): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatQueueReorder, { chatId: this.chatId, id, toIndex });
    } catch (error) {
      throw userError(error);
    }
  }

  async queueEdit(id: string, text: string): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatQueueEdit, { chatId: this.chatId, id, text });
    } catch (error) {
      throw userError(error);
    }
  }

  async queueRemove(id: string): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatQueueRemove, { chatId: this.chatId, id });
    } catch (error) {
      throw userError(error);
    }
  }

  async queueSteer(id: string): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatQueueSteer, { chatId: this.chatId, id });
    } catch (error) {
      throw userError(error);
    }
  }

  async queueSendAll(): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatQueueSendAll, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async queueResume(): Promise<void> {
    try {
      await this.bridge.invoke(ipcChannels.structuredChatQueueResume, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async listRunningItems(): Promise<StructuredChatRunningItemsResult> {
    try {
      return await this.bridge.invoke<StructuredChatRunningItemsResult>(ipcChannels.structuredChatRunningItems, { chatId: this.chatId });
    } catch (error) {
      throw userError(error);
    }
  }

  async inspectRunningItem(inspectId: string, options?: { tailLines?: number }): Promise<StructuredChatRunningItemDetail> {
    try {
      return await this.bridge.invoke<StructuredChatRunningItemDetail>(ipcChannels.structuredChatInspectRunningItem, {
        chatId: this.chatId,
        inspectId,
        ...(options?.tailLines !== undefined ? { tailLines: options.tailLines } : {}),
      });
    } catch (error) {
      throw userError(error);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopListening?.();
    this.stopListening = undefined;
    this.waiting = [];
    this.listeners.clear();
  }

  private async refresh(minimumVersion = -1): Promise<void> {
    if (this.refreshing || this.disposed) return;
    this.refreshing = true;
    let result: StructuredChatSnapshotResult | undefined;
    let failure: unknown;
    try {
      result = await this.bridge.invoke<StructuredChatSnapshotResult>(ipcChannels.structuredChatSnapshot, { chatId: this.chatId });
    } catch (error) {
      failure = error;
    }
    if (this.disposed) return;
    this.refreshing = false;
    const through = Math.max(minimumVersion, this.resyncThrough);
    this.resyncThrough = -1;
    const waiting = this.waiting.sort((a, b) => a.version - b.version);
    this.waiting = [];
    if (!result || result.version < through) {
      // A reset is itself a snapshot. A forgotten chat can no longer be fetched at all.
      const recovery = waiting.findIndex((patch) => patch.version >= through && (patch.reset || patch.removed));
      if (recovery !== -1) {
        if (result && waiting[recovery].removed) this.current = result.snapshot;
        for (const patch of waiting.slice(recovery)) this.receive(patch);
      } else if (through > minimumVersion) {
        // Main flushes before taking a snapshot. Coalesce all overflows into one new read.
        this.waiting = waiting;
        void this.refresh(through);
      } else {
        // A stale retry must not roll back the feed or cause another read per queued patch.
        const reason = result
          ? (activeLanguage() === "en" ? "Chat snapshot is out of date" : "聊天快照已过期")
          : userError(failure).message;
        this.current = { ...this.current, status: "unavailable", reason, prompt: undefined };
        this.emit();
      }
      return;
    }
    this.version = result.version;
    this.current = result.snapshot;
    this.emit();
    for (const patch of waiting) this.receive(patch);
  }

  private receive(patch: StructuredChatPatch): void {
    if (this.disposed || patch.version <= this.version) return;
    if (this.refreshing) {
      if (this.waiting.length === MAX_WAITING_PATCHES) {
        for (const pending of this.waiting) this.resyncThrough = Math.max(this.resyncThrough, pending.version);
        this.waiting = [];
      }
      this.waiting.push(patch);
      return;
    }
    if (patch.version !== this.version + 1 && !patch.reset && !patch.removed) {
      // A patch went missing: what is shown can no longer be patched.
      void this.refresh();
      return;
    }
    this.version = patch.version;
    if (patch.reset) {
      this.current = patch.reset;
    } else {
      this.current = { ...patch.head, events: patch.removed ? this.current.events : applyRows(this.current.events, patch) };
    }
    this.emit();
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener(this.current);
  }
}

/** Matches StructuredChatService's per-image limit (src/main/structured-chat/connection.ts). */
export const MAX_STRUCTURED_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;

function base64ToBytes(data: string): Uint8Array<ArrayBuffer> {
  const binary = atob(data);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

/**
 * Brings an attached image under StructuredChatService's per-image byte limit when needed
 * (e.g. a 5–20 MB screenshot accepted by the new-session composer). Images already within the
 * limit are returned unchanged.
 */
export async function fitStructuredChatImage(
  image: ChatImage,
  limit = MAX_STRUCTURED_CHAT_IMAGE_BYTES,
  encode?: ImageEncoder,
): Promise<ChatImage> {
  const maxBase64 = Math.ceil(limit / 3) * 4;
  if (image.data.length <= maxBase64) return image;
  const file = new File([base64ToBytes(image.data)], image.name || "image", { type: image.mimeType });
  const fitted = await fitImageFile(file, limit, encode);
  const imageTooLargeMessage = (): string =>
    activeLanguage() === "en" ? "Image is too large or unreadable (5 MB limit per image)" : "图片太大或无法读取（每张上限 5 MB）";
  if (!fitted || fitted.size > limit) throw new Error(imageTooLargeMessage());
  const data = await blobToBase64(fitted);
  if (data.length > maxBase64) throw new Error(imageTooLargeMessage());
  return {
    name: image.name,
    mimeType: fitted.type || image.mimeType,
    data,
  };
}

/** `structured-chat:create`: a chat on a host, started, with its first message sent when there is one. */
export async function createStructuredChat(input: CreateStructuredChatInput, bridge: StructuredChatBridge = defaultBridge()): Promise<CreateStructuredChatResult> {
  const images = input.images?.length
    ? await Promise.all(input.images.map((image) => fitStructuredChatImage(image)))
    : undefined;
  const payload: CreateStructuredChatInput = images ? { ...input, images } : input;
  return bridge.invoke<CreateStructuredChatResult>(ipcChannels.structuredChatCreate, payload).catch((error: unknown) => { throw userError(error); });
}

/** The structured chats Moshi keeps, newest first, with where each stands now. */
export function listStructuredChats(bridge: StructuredChatBridge = defaultBridge()): Promise<StructuredChatSummary[]> {
  return bridge.invoke<StructuredChatSummary[]>(ipcChannels.structuredChatList).catch((error: unknown) => { throw userError(error); });
}

/** Ends the chat's Agent (a message later continues the conversation); `forget` also takes it off the list. */
export function closeStructuredChat(chatId: string, options: { forget?: boolean } = {}, bridge: StructuredChatBridge = defaultBridge()): Promise<void> {
  return bridge.invoke<void>(ipcChannels.structuredChatClose, { chatId, ...(options.forget ? { forget: true } : {}) }).catch((error: unknown) => { throw userError(error); });
}

export interface StructuredChatFileMatch {
  path: string;
  relativePath: string;
  name: string;
}

/** Searches workspace files scoped to a structured chat's host and cwd (for `@` mentions). */
export function searchStructuredChatFiles(
  chatId: string,
  query: string,
  limit = 20,
  bridge: StructuredChatBridge = defaultBridge(),
): Promise<{ files: StructuredChatFileMatch[] }> {
  return bridge.invoke<{ files: StructuredChatFileMatch[] }>(ipcChannels.structuredChatSearchFiles, {
    chatId,
    query,
    limit,
  }).catch((error: unknown) => { throw userError(error); });
}
