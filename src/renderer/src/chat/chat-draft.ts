import type { ChatAttachmentPayload, ComposerAttachment } from "../../../shared/attachments";
import { MAX_ATTACHED_IMAGES } from "../../../shared/image-limits";
import { revokeOwnedAttachmentPreview } from "../attachments/attachment-client";
import type { ChatFeed, ChatImage, ChatTargetSelection } from "./chat-feed";
import { failedImageDelivery, failedTextDelivery, hasFailedImageDelivery, saveFailedDelivery, type FailedDelivery } from "./failed-chat-delivery";

type Attachment = { source: File | ChatImage; name: string; preview: string };
type Message = {
  text: string;
  images: Attachment[];
  attachmentPayloads?: ChatAttachmentPayload[];
};
type DraftState = Message & {
  attachments: ComposerAttachment[];
  sending: boolean;
  restoring?: boolean;
  failed?: Message;
  error?: string;
  pendingTarget?: ChatTargetSelection;
};

const sessions = new Map<string, ChatDraft>();
const anonymous = new WeakMap<ChatFeed, ChatDraft>();
const storageKey = (id: string) => `moshi.chat.draft.v1:${id}`;
const revoke = (images: Attachment[]) => images.forEach((image) => { if (image.preview) URL.revokeObjectURL(image.preview); });
const revokeComposerAttachments = (items: readonly ComposerAttachment[]) => items.forEach((item) => revokeOwnedAttachmentPreview(item));

function readAttachment({ source }: Attachment): Promise<ChatImage> {
  if ("data" in source) return Promise.resolve(source);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error ?? new Error("Image could not be read"));
    reader.onload = () => {
      const url = String(reader.result ?? "");
      resolve({ name: source.name || "image", mimeType: source.type, data: url.slice(url.indexOf(",") + 1) });
    };
    reader.readAsDataURL(source);
  });
}

/** Each delivery owns its attachments until acknowledged or explicitly discarded. */
export class ChatDraft {
  private state: DraftState = { text: "", images: [], attachments: [], sending: false };
  private listeners = new Set<() => void>();
  private saved = true;
  private forgotten = false;

  constructor(private readonly id?: string) {
    if (id) {
      try { this.state.text = window.localStorage.getItem(storageKey(id)) ?? ""; } catch { this.saved = false; }
      const failed = failedTextDelivery(id);
      if (failed) this.restoreFailure(failed);
      else if (hasFailedImageDelivery(id) && window.indexedDB) {
        this.state.restoring = true;
        void failedImageDelivery(id).then((delivery) => {
          if (delivery && !this.forgotten) this.restoreFailure(delivery);
        }).catch(() => undefined).finally(() => { this.update({ restoring: false }); });
      }
    }
  }
  getSnapshot = (): DraftState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    if (this.id) window.addEventListener("storage", this.onStorage);
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) {
        window.removeEventListener("storage", this.onStorage);
        queueMicrotask(() => this.releaseIfClosed());
      }
    };
  };
  private onStorage = (event: StorageEvent): void => {
    if (this.id && event.key === storageKey(this.id)) this.update({ text: event.newValue ?? "" }, false);
  };
  private update(patch: Partial<DraftState>, persist = true): void {
    if (this.id && !this.forgotten && persist && patch.text !== undefined && patch.text !== this.state.text) {
      try {
        if (patch.text) window.localStorage.setItem(storageKey(this.id), patch.text);
        else window.localStorage.removeItem(storageKey(this.id));
        this.saved = true;
      } catch { this.saved = false; }
    }
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((listener) => listener());
  }
  setText(text: string): void { this.update({ text }); }
  setPendingTarget(pendingTarget: ChatTargetSelection | undefined): void {
    this.update({ pendingTarget }, false);
  }
  setAttachments(updater: ComposerAttachment[] | ((prev: ComposerAttachment[]) => ComposerAttachment[])): void {
    const prev = this.state.attachments;
    const next = typeof updater === "function" ? updater(prev) : updater;
    for (const item of prev) {
      if (item.ownsPreviewUrl && item.previewUrl && !next.some((kept) => kept.previewUrl === item.previewUrl)) {
        revokeOwnedAttachmentPreview(item);
      }
    }
    this.update({ attachments: next }, false);
  }
  private restoreFailure({ text, images, error }: FailedDelivery): void {
    // Retrying needs the payload, not a thumbnail URL from a previous renderer.
    this.update({ failed: { text, images: images.map((source) => ({ source, name: source.name, preview: "" })) }, error });
  }
  addImages(files: File[]): boolean {
    const room = MAX_ATTACHED_IMAGES - this.state.images.length - this.state.attachments.length;
    const added = files.slice(0, Math.max(0, room)).map((source) => ({ source, name: source.name || "image", preview: URL.createObjectURL(source) }));
    this.update({ images: [...this.state.images, ...added] });
    return files.length <= room;
  }
  removeImage(image: Attachment): void {
    revoke([image]);
    this.update({ images: this.state.images.filter((item) => item !== image) });
  }
  dismissFailure(): void {
    if (this.id) void saveFailedDelivery(this.id);
    revoke(this.state.failed?.images ?? []);
    this.update({ failed: undefined, error: undefined });
  }
  async send(
    feed: ChatFeed,
    retry = false,
    options?: {
      mode?: "queue" | "steer";
      formattedText?: string;
      target?: ChatTargetSelection;
      extraImages?: readonly ChatImage[];
      attachments?: readonly ChatAttachmentPayload[];
    },
  ): Promise<boolean> {
    if (this.state.restoring || this.forgotten) return false;
    const { text, images, attachments: draftAttachments, sending, failed, pendingTarget } = this.state;
    const extraImages = retry ? [] : (options?.extraImages ?? []);
    const outgoingAttachments = retry
      ? (failed?.attachmentPayloads ?? [])
      : (options?.attachments ? [...options.attachments] : []);
    const extraAsAttachments: Attachment[] = extraImages.map((source) => ({ source, name: source.name, preview: "" }));
    const message: Message | undefined = retry
      ? failed
      : {
          text,
          images: [...images, ...extraAsAttachments],
          ...(outgoingAttachments.length ? { attachmentPayloads: outgoingAttachments } : {}),
        };
    const outgoingText = retry ? (message?.text ?? "") : (options?.formattedText ?? text);
    const target = options?.target ?? pendingTarget;
    if (
      !message
      || sending
      || (failed && !retry)
      || (!outgoingText.trim() && !message.images.length && !outgoingAttachments.length)
    ) return false;
    const releasedAttachments = retry ? [] : draftAttachments;
    this.update({
      ...(retry ? {} : { text: "", images: [], attachments: [], pendingTarget: undefined }),
      sending: true,
      failed: undefined,
      error: undefined,
    });
    let payload: ChatImage[] | undefined;
    try {
      // Snapshot the Files with the text before reading them. A new draft can already accept input.
      payload = message.images.length ? await Promise.all(message.images.map(readAttachment)) : [];
      if (this.forgotten) {
        revoke(message.images);
        revokeComposerAttachments(releasedAttachments);
        return false;
      }
      const sendOptions = {
        ...(options?.mode ? { mode: options.mode } : {}),
        ...(target ? { target } : {}),
        ...(outgoingAttachments.length ? { attachments: outgoingAttachments } : {}),
      };
      if (Object.keys(sendOptions).length > 0) await feed.send(outgoingText, payload, sendOptions);
      else await feed.send(outgoingText, payload);
      if (retry && this.id) await saveFailedDelivery(this.id);
      revoke(message.images);
      revokeComposerAttachments(releasedAttachments);
      return true;
    } catch (reason) {
      if (this.forgotten) {
        revoke(message.images);
        revokeComposerAttachments(releasedAttachments);
        return false;
      }
      const error = reason instanceof Error ? reason.message : String(reason);
      if (!message.images.length && !outgoingAttachments.length && !this.state.text && !this.state.images.length && !this.state.attachments.length) {
        if (retry && this.id) void saveFailedDelivery(this.id);
        this.update({ ...message, ...(target && !this.state.pendingTarget ? { pendingTarget: target } : {}), error });
      } else {
        const failedMessage: Message = {
          text: outgoingText,
          images: message.images,
          ...(outgoingAttachments.length ? { attachmentPayloads: outgoingAttachments } : {}),
        };
        if (this.id) await saveFailedDelivery(this.id, { text: outgoingText, images: payload ?? message.images.map((image) => image.source), error });
        if (this.forgotten) {
          revoke(message.images);
          revokeComposerAttachments(releasedAttachments);
          return false;
        }
        revokeComposerAttachments(releasedAttachments);
        this.update({ failed: failedMessage, ...(target && !this.state.pendingTarget ? { pendingTarget: target } : {}), error });
      }
      return false;
    } finally {
      this.update({ sending: false });
      this.releaseIfClosed();
    }
  }
  private releaseIfClosed(): void {
    if (this.listeners.size || this.state.sending) return;
    if (this.id && (this.state.failed || this.state.images.length || this.state.attachments.length)) return;
    revoke(this.state.images);
    revokeComposerAttachments(this.state.attachments);
    this.state = { ...this.state, images: [], attachments: [] };
    if (this.id && (this.saved || !this.state.text) && sessions.get(this.id) === this) sessions.delete(this.id);
  }
  forget(): void {
    this.forgotten = true;
    revoke(this.state.images);
    revokeComposerAttachments(this.state.attachments);
    this.dismissFailure();
    this.update({ text: "", images: [], attachments: [] }, false);
  }
}

export function chatDraft(feed: ChatFeed): ChatDraft {
  if (feed.draftKey) {
    const existing = sessions.get(feed.draftKey) ?? new ChatDraft(feed.draftKey);
    sessions.set(feed.draftKey, existing);
    return existing;
  }
  const existing = anonymous.get(feed) ?? new ChatDraft();
  anonymous.set(feed, existing);
  return existing;
}

export const structuredDraftKey = (chatId: string): string => `structured:${chatId}`;
export const terminalDraftKey = (hostId: string, sessionId: string): string => `terminal:${JSON.stringify([hostId, sessionId])}`;
export function hasChatDraft(id: string): boolean {
  const stored = sessions.get(id);
  if (stored) {
    const snap = stored.getSnapshot();
    if (snap.text.trim().length > 0 || snap.images.length > 0 || snap.attachments.length > 0 || Boolean(snap.failed)) return true;
  }
  try {
    if ((window.localStorage.getItem(storageKey(id)) ?? "").trim().length > 0) return true;
  } catch { /* No persistent storage. */ }
  return Boolean(failedTextDelivery(id)) || hasFailedImageDelivery(id);
}
export function forgetChatDraft(id: string): void {
  const stored = sessions.get(id);
  if (stored) stored.forget();
  else void saveFailedDelivery(id);
  sessions.delete(id);
  try { window.localStorage.removeItem(storageKey(id)); } catch { /* No persistent storage. */ }
}

/** Appends a snippet into a conversation's composer draft without auto-sending or requiring it to be active. */
export function appendChatDraftText(id: string, snippet: string): void {
  const addition = snippet.trim();
  if (!id || !addition) return;
  const stored = sessions.get(id);
  if (stored) {
    const current = stored.getSnapshot().text;
    const next = current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition;
    stored.setText(next);
    return;
  }
  try {
    const current = window.localStorage.getItem(storageKey(id)) ?? "";
    const next = current.trim() ? `${current.trimEnd()}\n\n${addition}` : addition;
    window.localStorage.setItem(storageKey(id), next);
  } catch { /* No persistent storage. */ }
}

const sideChatParents = new Map<string, string>();

/** Records which parent conversation draft a forked side chat originated from. */
export function registerSideChatParent(sideDraftKey: string, parentDraftKey: string): void {
  if (!sideDraftKey || !parentDraftKey || sideDraftKey === parentDraftKey) return;
  sideChatParents.set(sideDraftKey, parentDraftKey);
}

/** Returns the parent conversation's draft key when this chat was forked as a side chat. */
export function getSideChatParentDraftKey(sideDraftKey: string | undefined): string | undefined {
  return sideDraftKey ? sideChatParents.get(sideDraftKey) : undefined;
}
