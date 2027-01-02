import type { ChatAttachmentPayload } from "../../../shared/attachments";
import { sameDailyChatAttachments, type DailyChatSnapshotPatch, type DailyChatSnapshotResponse, type DailyChatTargetBinding } from "../../../shared/daily-chat";
import type { ChatFeed, ChatImage, ChatInteractionAnswer, ChatSnapshot } from "../chat/chat-feed";
import { applyRows } from "../chat/chat-rows";
import { fitStructuredChatImage } from "../chat/structured-chat-feed";
import { dailyChatError, type DailyChatClient } from "./use-daily-chats";

export type DailyChatFeedClient = Pick<DailyChatClient, "snapshot" | "onDailyChatSnapshotPatch" | "send" | "stop" | "answer" | "recover">;

type Delta = Extract<DailyChatSnapshotPatch, { head: unknown }>;
const MAX_PENDING_PATCHES = 256;
const MAX_PENDING_BYTES = 4 * 1024 * 1024;

// IPC patches are plain data. Count UTF-16 payloads without serializing cumulative replies again.
function estimatedBytes(value: unknown): number {
  if (typeof value === "string") return value.length * 2;
  if (!value || typeof value !== "object") return 8;
  let bytes = 32;
  for (const [key, child] of Object.entries(value)) bytes += 8 + key.length * 2 + estimatedBytes(child);
  return bytes;
}

class DailyChatFeed implements ChatFeed {
  readonly draftKey: string;
  private current: ChatSnapshot = { agent: "", status: "starting", events: [], hasEarlier: false };
  private readonly listeners = new Set<(snapshot: ChatSnapshot) => void>();
  private readonly pending = new Map<number, { patch: Delta; bytes: number }>();
  private pendingBytes = 0;
  private wantedVersion = -1;
  private overflowed = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryDelay = 250;
  private version?: number;
  private earlierCursor?: string;
  private recoveryTurnId?: string;
  private unsubscribe?: () => void;
  private refreshing = false;
  private earlierRequest?: Promise<void>;
  private generation = 0;
  private disposed = false;
  private failedSend?: {
    text: string; images: readonly ChatImage[]; attachments?: readonly ChatAttachmentPayload[]; clientMessageId: string;
  };

  constructor(
    private readonly chatId: string,
    private readonly client: DailyChatFeedClient,
    private readonly getBinding?: () => DailyChatTargetBinding | undefined,
  ) {
    this.draftKey = `daily-chat:${chatId}`;
  }

  getSnapshot(): ChatSnapshot {
    return this.current;
  }

  subscribe(listener: (snapshot: ChatSnapshot) => void): () => void {
    listener(this.current);
    if (this.disposed) return () => {};
    this.listeners.add(listener);
    if (this.listeners.size === 1) {
      this.unsubscribe = this.client.onDailyChatSnapshotPatch?.((patch) => this.receive(patch));
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) this.disconnect();
    };
  }

  private disconnect(): void {
    this.generation += 1;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.pending.clear();
    this.pendingBytes = 0;
    this.wantedVersion = -1;
    this.clearRetry();
    this.refreshing = false;
    this.earlierRequest = undefined;
  }

  dispose(): void {
    this.disposed = true;
    this.disconnect();
    this.listeners.clear();
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.current);
  }

  private setSnapshot(result: Pick<DailyChatSnapshotResponse, "snapshot" | "snapshotVersion" | "earlierCursor" | "recoveryTurnId">): void {
    this.version = result.snapshotVersion;
    this.earlierCursor = result.earlierCursor;
    this.recoveryTurnId = result.recoveryTurnId;
    this.current = { ...result.snapshot, hasEarlier: Boolean(result.earlierCursor) };
    // Only a snapshot can leap over buffered versions. Consecutive deltas use O(1) lookups.
    for (const [version, queued] of this.pending) {
      if (version > this.version) continue;
      this.pending.delete(version);
      this.pendingBytes -= queued.bytes;
    }
  }

  private get behind(): boolean {
    return this.wantedVersion > (this.version ?? -1);
  }

  private clearRetry(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelay = 250;
    this.overflowed = false;
  }

  private applyDelta(patch: Delta): void {
    this.version = patch.snapshotVersion;
    this.recoveryTurnId = patch.recoveryTurnId;
    this.current = {
      ...patch.head,
      hasEarlier: this.current.hasEarlier,
      events: applyRows(this.current.events, patch),
    };
  }

  private applyPending(): void {
    while (this.version !== undefined) {
      const queued = this.pending.get(this.version + 1);
      if (!queued) break;
      this.pending.delete(queued.patch.snapshotVersion);
      this.pendingBytes -= queued.bytes;
      this.applyDelta(queued.patch);
    }
    if (!this.behind) this.clearRetry();
  }

  private buffer(patch: Delta): void {
    if (this.pending.has(patch.snapshotVersion)) return;
    const bytes = estimatedBytes(patch);
    if (this.pending.size >= MAX_PENDING_PATCHES || this.pendingBytes + bytes > MAX_PENDING_BYTES) {
      // Coalesce everything up to the next snapshot request into one high-water mark.
      this.pending.clear();
      this.pendingBytes = 0;
      this.overflowed = true;
      return;
    }
    this.pending.set(patch.snapshotVersion, { patch, bytes });
    this.pendingBytes += bytes;
  }

  private receive(patch: DailyChatSnapshotPatch): void {
    if (!this.listeners.size || patch.chatId !== this.chatId) return;
    if (this.version !== undefined && patch.snapshotVersion <= this.version) return;
    this.wantedVersion = Math.max(this.wantedVersion, patch.snapshotVersion);
    const previous = this.current;
    if ("snapshot" in patch) this.setSnapshot(patch);
    else if ("head" in patch && !this.overflowed) {
      if (this.version !== undefined && patch.snapshotVersion === this.version + 1) this.applyDelta(patch);
      else this.buffer(patch);
    }
    this.applyPending();
    if (previous !== this.current) this.emit();
    if (this.behind) void this.refresh();
  }

  private async refresh(followUp = false): Promise<void> {
    if (this.refreshing || this.retryTimer !== undefined || !this.listeners.size) return;
    const generation = this.generation;
    const wanted = this.wantedVersion;
    const version = this.version;
    this.overflowed = false;
    this.refreshing = true;
    let failed = false;
    try {
      const result = await this.client.snapshot({ chatId: this.chatId });
      if (generation !== this.generation) return;
      if (result.chatId !== this.chatId) throw new Error("Snapshot belongs to another daily chat");
      const previous = this.current;
      if (this.version === undefined || result.snapshotVersion > this.version
        || (result.snapshotVersion === this.version && this.current.status === "unavailable" && !this.behind)) {
        this.setSnapshot(result);
      }
      this.applyPending();
      if (previous !== this.current) this.emit();
    } catch (error) {
      if (generation !== this.generation) return;
      failed = true;
      if (this.behind || version === this.version) {
        this.current = { ...this.current, status: "unavailable", reason: dailyChatError(error), prompt: undefined };
        this.emit();
      }
    }
    if (generation !== this.generation) return;
    this.refreshing = false;
    if (!this.behind) return;
    // A second read covers patches lost during a slow request. Back off even if a
    // persistently stale source keeps publishing more versions between reads.
    if (!failed && !followUp && this.wantedVersion > wanted) return this.refresh(true);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      void this.refresh(true);
    }, this.retryDelay);
    this.retryDelay = Math.min(8000, this.retryDelay * 2);
  }

  loadEarlier(): Promise<void> {
    const cursor = this.earlierCursor;
    const version = this.version;
    const generation = this.generation;
    if (this.earlierRequest) return this.earlierRequest;
    if (!cursor || version === undefined || this.disposed || this.behind) return Promise.resolve();
    const request = this.client.snapshot({ chatId: this.chatId, beforeCursor: cursor }).then((page) => {
      if (this.generation !== generation || this.version !== version || this.behind
        || page.chatId !== this.chatId || page.snapshotVersion !== version) return;
      // Pages are oldest first. When a page overlaps live rows, the live copy wins.
      const rows = new Map(page.snapshot.events.map((event) => [event.id, event]));
      for (const event of this.current.events) rows.set(event.id, event);
      this.earlierCursor = page.earlierCursor;
      this.current = { ...this.current, events: Array.from(rows.values()), hasEarlier: Boolean(page.earlierCursor) };
      this.emit();
    }).catch((error: unknown) => { throw new Error(dailyChatError(error)); }).finally(() => {
      if (this.earlierRequest === request) this.earlierRequest = undefined;
    });
    this.earlierRequest = request;
    return request;
  }

  async send(text: string, images: readonly ChatImage[] = [], options?: Parameters<ChatFeed["send"]>[2]): Promise<void> {
    const failed = this.failedSend;
    const attachments = options?.attachments;
    const isRetry = failed?.text === text && failed.images.length === images.length
      && sameDailyChatAttachments(failed.attachments, attachments)
      && images.every(({ name, mimeType, data }, index) => {
        const previous = failed.images[index];
        return name === previous.name && mimeType === previous.mimeType && data === previous.data;
      });
    const clientMessageId = isRetry ? failed.clientMessageId : crypto.randomUUID();
    try {
      const binding = this.getBinding?.();
      const fitted = await Promise.all(images.map((image) => fitStructuredChatImage(image)));
      await this.client.send({
        chatId: this.chatId, clientMessageId, text,
        ...(fitted.length ? { images: fitted } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...(binding ? { binding } : {}),
      });
      this.failedSend = undefined;
    } catch (error) {
      this.failedSend = { text, images, attachments, clientMessageId };
      throw new Error(dailyChatError(error));
    }
  }

  async stop(): Promise<void> {
    await this.client.stop({ chatId: this.chatId });
  }

  async answer(promptId: string, optionIds: readonly string[], text?: string, structured?: ChatInteractionAnswer): Promise<void> {
    await this.client.answer({
      chatId: this.chatId, promptId,
      answer: { optionIds, ...(text !== undefined ? { text } : {}), ...(structured ? { structured } : {}) },
    });
  }

  async recover(action: "now" | "cancel" = "now"): Promise<void> {
    if (this.recoveryTurnId) {
      await this.client.recover({ chatId: this.chatId, turnId: this.recoveryTurnId, action: action === "now" ? "retry" : "dismiss" });
    }
  }
}

export function createDailyChatFeed(
  chatId: string, client: DailyChatFeedClient, getBinding?: () => DailyChatTargetBinding | undefined,
): ChatFeed {
  return new DailyChatFeed(chatId, client, getBinding);
}
