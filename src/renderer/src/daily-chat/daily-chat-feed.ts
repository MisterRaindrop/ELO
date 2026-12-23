import type { DailyChatSnapshotPatch, DailyChatSnapshotResponse, DailyChatTargetBinding } from "../../../shared/daily-chat";
import type { ChatFeed, ChatImage, ChatSnapshot } from "../chat/chat-feed";
import { applyRows } from "../chat/chat-rows";
import { fitStructuredChatImage } from "../chat/structured-chat-feed";
import { dailyChatError, type DailyChatClient } from "./use-daily-chats";

export type DailyChatFeedClient = Pick<DailyChatClient, "snapshot" | "onDailyChatSnapshotPatch" | "send" | "stop" | "answer" | "recover">;

class DailyChatFeed implements ChatFeed {
  readonly draftKey: string;
  private current: ChatSnapshot = { agent: "", status: "starting", events: [], hasEarlier: false };
  private readonly listeners = new Set<(snapshot: ChatSnapshot) => void>();
  private readonly pending = new Map<number, DailyChatSnapshotPatch>();
  private version?: number;
  private earlierCursor?: string;
  private recoveryTurnId?: string;
  private unsubscribe?: () => void;
  private refreshing = false;
  private earlierRequest?: Promise<void>;
  private generation = 0;
  private disposed = false;
  private failedSend?: { text: string; images: readonly ChatImage[]; clientMessageId: string };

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
  }

  private applyPending(): void {
    if (this.version === undefined) return;
    for (const queued of this.pending.keys()) if (queued <= this.version) this.pending.delete(queued);
    let patch = this.pending.get(this.version + 1);
    while (patch && !("reset" in patch)) {
      if ("snapshot" in patch) {
        this.setSnapshot(patch);
      } else {
        this.version = patch.snapshotVersion;
        this.recoveryTurnId = patch.recoveryTurnId;
        this.current = {
          ...patch.head,
          hasEarlier: this.current.hasEarlier,
          events: applyRows(this.current.events, patch),
        };
      }
      this.pending.delete(patch.snapshotVersion);
      patch = this.pending.get(patch.snapshotVersion + 1);
    }
  }

  private receive(patch: DailyChatSnapshotPatch): void {
    if (!this.listeners.size || patch.chatId !== this.chatId) return;
    if (this.version !== undefined && patch.snapshotVersion <= this.version) return;
    this.pending.set(patch.snapshotVersion, patch);
    const previous = this.current;
    this.applyPending();
    if (previous !== this.current) this.emit();
    if (this.pending.size) void this.refresh();
  }

  private async refresh(): Promise<void> {
    if (this.refreshing || !this.listeners.size) return;
    const generation = this.generation;
    const wanted = Math.max(-1, ...this.pending.keys());
    this.refreshing = true;
    try {
      const result = await this.client.snapshot({ chatId: this.chatId });
      if (generation !== this.generation) return;
      if (result.chatId !== this.chatId) throw new Error("Snapshot belongs to another daily chat");
      if (this.version === undefined || result.snapshotVersion > this.version || this.current.status === "unavailable") {
        if (this.version === undefined || result.snapshotVersion >= this.version) this.setSnapshot(result);
      }
      this.applyPending();
      this.refreshing = false;
      this.emit();
      // A reset or a gap announced during the request may be newer than its result.
      if (Math.max(-1, ...this.pending.keys()) > wanted) void this.refresh();
    } catch (error) {
      if (generation !== this.generation) return;
      this.refreshing = false;
      this.current = { ...this.current, status: "unavailable", reason: dailyChatError(error), prompt: undefined };
      this.emit();
    }
  }

  loadEarlier(): Promise<void> {
    const cursor = this.earlierCursor;
    const version = this.version;
    const generation = this.generation;
    if (this.earlierRequest) return this.earlierRequest;
    if (!cursor || version === undefined || this.disposed || this.pending.size) return Promise.resolve();
    const request = this.client.snapshot({ chatId: this.chatId, beforeCursor: cursor }).then((page) => {
      if (this.generation !== generation || this.version !== version || this.pending.size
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

  async send(text: string, images?: readonly ChatImage[]): Promise<void> {
    const failed = this.failedSend;
    const attachments = images ?? [];
    const isRetry = failed?.text === text && failed.images.length === attachments.length
      && attachments.every(({ name, mimeType, data }, index) => {
        const previous = failed.images[index];
        return name === previous.name && mimeType === previous.mimeType && data === previous.data;
      });
    const clientMessageId = isRetry ? failed.clientMessageId : crypto.randomUUID();
    try {
      const binding = this.getBinding?.();
      const fitted = await Promise.all(attachments.map((image) => fitStructuredChatImage(image)));
      await this.client.send({
        chatId: this.chatId, clientMessageId, text,
        ...(fitted.length ? { images: fitted } : {}),
        ...(binding ? { binding } : {}),
      });
      this.failedSend = undefined;
    } catch (error) {
      this.failedSend = { text, images: attachments, clientMessageId };
      throw new Error(dailyChatError(error));
    }
  }

  async stop(): Promise<void> {
    await this.client.stop({ chatId: this.chatId });
  }

  async answer(promptId: string, optionIds: readonly string[], text?: string): Promise<void> {
    await this.client.answer({ chatId: this.chatId, promptId, answer: { optionIds, ...(text !== undefined ? { text } : {}) } });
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
