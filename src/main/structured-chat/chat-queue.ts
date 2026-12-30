// Per-chat follow-up message queue for structured chats:
// supports FIFO enqueue/shift, drag or button reorder, in-place text edit, removal,
// combineAll (merging multiple queued items into one payload), and pause/resume on error.
import { randomUUID } from "node:crypto";
import { ATTACHMENT_MAX_ITEMS, type ChatAttachmentPayload } from "../../shared/attachments";
import { MAX_ATTACHED_IMAGES } from "../../shared/image-limits";
import type { ChatImage, ChatTargetSelection, QueuedChatMessage } from "../../shared/structured-chat";
import { checkChatAttachments, MAX_CHAT_MESSAGE_CHARS } from "./connection";

export const MAX_QUEUED_MESSAGES = 50;

export interface QueuedMessageEntry {
  id: string;
  text: string;
  images: ChatImage[];
  attachments?: ChatAttachmentPayload[];
  target?: ChatTargetSelection;
  createdAt: string;
}

export interface CombinedQueuePayload {
  text: string;
  images: ChatImage[];
  attachments?: ChatAttachmentPayload[];
  target?: ChatTargetSelection;
  count: number;
}

function targetKey(target: ChatTargetSelection | undefined): string {
  if (!target) return "";
  return JSON.stringify([target.agent, target.model ?? "", target.effort ?? "", target.accountId ?? ""]);
}

export class ChatMessageQueue {
  private entries: QueuedMessageEntry[] = [];
  private paused = false;
  private reason?: string;

  constructor(private readonly now: () => Date = () => new Date()) {}

  get size(): number {
    return this.entries.length;
  }

  get isEmpty(): boolean {
    return this.entries.length === 0;
  }

  get isPaused(): boolean {
    return this.paused;
  }

  get pauseReason(): string | undefined {
    return this.paused ? this.reason : undefined;
  }

  get items(): readonly QueuedMessageEntry[] {
    return this.entries;
  }

  /** Restores persisted queue state from the SQLite ledger. */
  restore(entries: readonly QueuedMessageEntry[], paused: boolean, pauseReason?: string): void {
    this.entries = entries.map((entry) => ({
      ...entry,
      ...(entry.attachments ? { attachments: checkChatAttachments(entry.attachments) } : {}),
      images: entry.images.map((image) => ({ ...image })),
      ...(entry.target ? { target: { ...entry.target } } : {}),
    }));
    this.paused = this.entries.length > 0 && paused;
    this.reason = this.paused ? pauseReason : undefined;
  }

  /** Lightweight DTO suitable for ChatSnapshot / StructuredChatPatch. */
  snapshot(): QueuedChatMessage[] {
    return this.entries.map((entry) => ({
      id: entry.id,
      text: entry.text,
      imageCount: entry.images.length,
      ...(entry.attachments?.length ? { attachmentCount: entry.attachments.length } : {}),
      ...(entry.target ? { target: { ...entry.target } } : {}),
      createdAt: entry.createdAt,
    }));
  }

  enqueue(text: string, images: readonly ChatImage[] = [], target?: ChatTargetSelection, attachments?: readonly ChatAttachmentPayload[]): QueuedMessageEntry {
    if (this.entries.length >= MAX_QUEUED_MESSAGES) {
      throw new Error(`队列已满（最多 ${MAX_QUEUED_MESSAGES} 条待发消息）`);
    }
    const entry: QueuedMessageEntry = {
      id: `queue:${randomUUID()}`,
      text,
      images: images.map((image) => ({ ...image })),
      ...(attachments?.length ? { attachments: checkChatAttachments(attachments) } : {}),
      ...(target ? { target: { ...target } } : {}),
      createdAt: this.now().toISOString(),
    };
    this.entries.push(entry);
    return entry;
  }

  /** Returns the oldest item without removing it (used for safe dequeue after acceptance). */
  peek(options: { ignorePause?: boolean } = {}): QueuedMessageEntry | undefined {
    if (this.entries.length === 0) return undefined;
    if (this.paused && !options.ignorePause) return undefined;
    return this.entries[0];
  }

  /** Re-inserts a previously removed entry at the front (e.g. if dispatch fails before acceptance). */
  unshift(entry: QueuedMessageEntry): void {
    if (this.entries.some((candidate) => candidate.id === entry.id)) return;
    this.entries.unshift(entry);
  }

  /** Moves item `id` to `toIndex` (clamped to valid bounds). Returns true if moved or found. */
  reorder(id: string, toIndex: number): boolean {
    const from = this.entries.findIndex((entry) => entry.id === id);
    if (from === -1) return false;
    if (!Number.isFinite(toIndex)) throw new Error("无效的目标位置");
    const target = Math.max(0, Math.min(this.entries.length - 1, Math.trunc(toIndex)));
    if (from === target) return true;
    const [item] = this.entries.splice(from, 1);
    this.entries.splice(target, 0, item!);
    return true;
  }

  /** Updates the text of queued item `id` in place. */
  edit(id: string, text: string): QueuedMessageEntry | undefined {
    if (typeof text !== "string" || text.includes("\0")) throw new Error("消息无效");
    if (text.length > MAX_CHAT_MESSAGE_CHARS) {
      throw new Error(`消息太长（上限 ${MAX_CHAT_MESSAGE_CHARS} 字）`);
    }
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index === -1) return undefined;
    const current = this.entries[index]!;
    if (!text.trim() && current.images.length === 0 && !current.attachments?.length) {
      throw new Error("请输入消息");
    }
    const updated: QueuedMessageEntry = { ...current, text };
    this.entries[index] = updated;
    return updated;
  }

  /** Removes and returns the queued item with `id`, or undefined if not found. */
  remove(id: string): QueuedMessageEntry | undefined {
    const index = this.entries.findIndex((entry) => entry.id === id);
    if (index === -1) return undefined;
    const [removed] = this.entries.splice(index, 1);
    if (this.entries.length === 0) {
      this.paused = false;
      this.reason = undefined;
    }
    return removed;
  }

  /** Pops the oldest item FIFO (returns undefined if empty or paused unless `ignorePause` is set). */
  shift(options: { ignorePause?: boolean } = {}): QueuedMessageEntry | undefined {
    if (this.entries.length === 0) return undefined;
    if (this.paused && !options.ignorePause) return undefined;
    const next = this.entries.shift();
    if (this.entries.length === 0) {
      this.paused = false;
      this.reason = undefined;
    }
    return next;
  }

  /**
   * Combines all currently queued messages into a single payload and empties the queue.
   * Returns undefined when the queue is empty.
   */
  combineAll(): CombinedQueuePayload | undefined {
    if (this.entries.length === 0) return undefined;
    const distinctTargets = new Set(this.entries.map((entry) => targetKey(entry.target)));
    if (distinctTargets.size > 1) {
      throw new Error("队列中包含不同目标 Agent/模型的消息，不能直接合并发送，请逐条发送或先统一目标");
    }
    const parts = this.entries.map((entry) => entry.text.trim()).filter(Boolean);
    const combinedText = parts.join("\n\n");
    if (combinedText.length > MAX_CHAT_MESSAGE_CHARS) {
      throw new Error(`合并后的消息太长（上限 ${MAX_CHAT_MESSAGE_CHARS} 字）`);
    }
    const totalImages = this.entries.reduce((sum, entry) => sum + entry.images.length, 0);
    if (totalImages > MAX_ATTACHED_IMAGES) {
      throw new Error(`合并后的图片太多（共 ${totalImages} 张，上限 ${MAX_ATTACHED_IMAGES} 张），请先删除部分图片或逐条发送`);
    }
    const attachments = this.entries.flatMap((entry) => entry.attachments ?? []);
    if (attachments.length > ATTACHMENT_MAX_ITEMS) throw new Error(`合并后的附件太多（上限 ${ATTACHMENT_MAX_ITEMS} 个），请逐条发送`);
    const images: ChatImage[] = [];
    for (const entry of this.entries) {
      for (const image of entry.images) {
        images.push({ ...image });
      }
    }
    const target = this.entries[0]?.target ? { ...this.entries[0].target } : undefined;
    const count = this.entries.length;
    this.entries = [];
    this.paused = false;
    this.reason = undefined;
    return { text: combinedText, images, ...(attachments.length ? { attachments } : {}), ...(target ? { target } : {}), count };
  }

  /** Pauses automatic FIFO draining (e.g. after a turn failed, was interrupted, or hit a usage limit). */
  pause(reason?: string): void {
    if (this.entries.length === 0) return;
    this.paused = true;
    this.reason = reason;
  }

  /** Clears the paused flag so FIFO draining can resume. */
  resume(): void {
    this.paused = false;
    this.reason = undefined;
  }

  clear(): void {
    this.entries = [];
    this.paused = false;
    this.reason = undefined;
  }
}
