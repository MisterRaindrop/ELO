import { isChatCitation, type ChatCitation } from "./message-citation";

export const PROMPT_STASH_MAX_ITEMS = 100;
export const PROMPT_STASH_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1000;

export type StorageLike = Pick<Storage, "getItem" | "setItem">;

export interface StashedAttachmentMeta {
  id: string;
  name: string;
  mimeType?: string;
  sizeBytes?: number;
  uploadedAt: number;
  hostId?: string;
}

export interface PromptStashEntry {
  id: string;
  text: string;
  citations: ChatCitation[];
  attachments: StashedAttachmentMeta[];
  scopeKey?: string;
  hostId?: string;
  createdAt: number;
  updatedAt: number;
  preview: string;
}

type StashInput = Pick<PromptStashEntry, "text" | "scopeKey" | "hostId">
  & Partial<Pick<PromptStashEntry, "citations" | "attachments">>;
type StashState = { entries: PromptStashEntry[]; listeners: Set<() => void> };

const storageKey = "moshi.chat.prompt-stash.v1";
// Composers using the same storage share mutations and keep drafts available after a failed write.
const states = new WeakMap<StorageLike, StashState>();

function browserStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
}

function copyAttachment({ id, name, uploadedAt, mimeType, sizeBytes, hostId }: StashedAttachmentMeta): StashedAttachmentMeta {
  return {
    id, name, uploadedAt,
    ...(mimeType !== undefined && { mimeType }),
    ...(sizeBytes !== undefined && { sizeBytes }),
    ...(hostId !== undefined && { hostId }),
  };
}

function isStashedAttachment(value: unknown): value is StashedAttachmentMeta {
  if (!value || typeof value !== "object") return false;
  const attachment = value as Partial<StashedAttachmentMeta>;
  return typeof attachment.id === "string"
    && typeof attachment.name === "string"
    && typeof attachment.uploadedAt === "number" && Number.isFinite(attachment.uploadedAt)
    && (attachment.mimeType === undefined || typeof attachment.mimeType === "string")
    && (attachment.sizeBytes === undefined || (Number.isFinite(attachment.sizeBytes) && attachment.sizeBytes >= 0))
    && (attachment.hostId === undefined || typeof attachment.hostId === "string");
}

function hasContent({ text, citations, attachments }: Pick<PromptStashEntry, "text" | "citations" | "attachments">): boolean {
  return !!text.trim() || citations.length > 0 || attachments.length > 0;
}

function entryPreview({ text, citations, attachments }: Pick<PromptStashEntry, "text" | "citations" | "attachments">): string {
  const content = text.trim() || citations[0]?.quotedText || attachments[0]?.name || "";
  const preview = content.replace(/\s+/g, " ").trim();
  if (preview.length <= 120) return preview;
  const chars = Array.from(preview);
  return chars.length <= 120 ? preview : `${chars.slice(0, 119).join("").trimEnd()}…`;
}

function readEntry(value: unknown): PromptStashEntry | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { id, text, citations, attachments, scopeKey, hostId, createdAt, updatedAt } = value as Partial<PromptStashEntry>;
  if (typeof id !== "string" || !id || typeof text !== "string"
    || typeof createdAt !== "number" || !Number.isFinite(createdAt)
    || typeof updatedAt !== "number" || !Number.isFinite(updatedAt)) return undefined;
  const content = {
    text,
    citations: Array.isArray(citations) ? citations.filter(isChatCitation) : [],
    attachments: Array.isArray(attachments) ? attachments.filter(isStashedAttachment).map(copyAttachment) : [],
  };
  if (!hasContent(content)) return undefined;
  return {
    id, ...content, createdAt, updatedAt,
    ...(typeof scopeKey === "string" && { scopeKey }),
    ...(typeof hostId === "string" && { hostId }),
    preview: entryPreview(content),
  };
}

function newestFirst(a: PromptStashEntry, b: PromptStashEntry): number {
  return b.createdAt - a.createdAt;
}

function readEntries(storage?: StorageLike): PromptStashEntry[] {
  try {
    const raw = storage?.getItem(storageKey);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.map(readEntry).filter((entry) => entry !== undefined)
      .sort(newestFirst).slice(0, PROMPT_STASH_MAX_ITEMS);
  } catch {
    return [];
  }
}

function copyEntry(entry: PromptStashEntry): PromptStashEntry {
  return {
    ...entry,
    citations: entry.citations.map((citation) => ({ ...citation })),
    attachments: entry.attachments.map(copyAttachment),
  };
}

function matchesScope(entry: PromptStashEntry, scopeKey?: string): boolean {
  return scopeKey === undefined || entry.scopeKey === scopeKey;
}

function matchesQuery(entry: PromptStashEntry, query: string): boolean {
  const includes = (value?: string) => value?.toLowerCase().includes(query);
  return !!includes(entry.text)
    || entry.citations.some(({ quotedText, comment, sourceLabel }) => includes(quotedText) || includes(comment) || includes(sourceLabel))
    || entry.attachments.some(({ name }) => includes(name));
}

export function isAttachmentExpired(attachment: StashedAttachmentMeta, now = Date.now()): boolean {
  return now - attachment.uploadedAt >= PROMPT_STASH_ATTACHMENT_TTL_MS;
}

export function partitionStashAttachments(entry: PromptStashEntry, currentHostId?: string, now = Date.now()): {
  valid: StashedAttachmentMeta[];
  expired: StashedAttachmentMeta[];
  wrongHost: StashedAttachmentMeta[];
} {
  const valid: StashedAttachmentMeta[] = [];
  const expired: StashedAttachmentMeta[] = [];
  const wrongHost: StashedAttachmentMeta[] = [];
  for (const attachment of entry.attachments) {
    const hostId = attachment.hostId ?? entry.hostId;
    if (isAttachmentExpired(attachment, now)) expired.push(attachment);
    else if (currentHostId !== undefined && hostId !== undefined && currentHostId !== hostId) wrongHost.push(attachment);
    else valid.push(attachment);
  }
  return { valid, expired, wrongHost };
}

export class PromptStashStore {
  private readonly state: StashState;

  constructor(private readonly storage: StorageLike | undefined = browserStorage()) {
    this.state = (storage && states.get(storage)) ?? { entries: readEntries(storage), listeners: new Set() };
    if (storage) states.set(storage, this.state);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.state.listeners.add(listener);
    return () => { this.state.listeners.delete(listener); };
  };

  list(filter?: { scopeKey?: string; query?: string }): PromptStashEntry[] {
    const query = filter?.query?.trim().toLowerCase();
    return this.state.entries.filter((entry) => matchesScope(entry, filter?.scopeKey) && (!query || matchesQuery(entry, query)))
      .map(copyEntry);
  }

  stash({ text, citations = [], attachments = [], scopeKey, hostId }: StashInput): PromptStashEntry | null {
    const content = { text, citations, attachments };
    if (!hasContent(content)) return null;
    const now = Date.now();
    const entry = copyEntry({
      id: crypto.randomUUID(), ...content, createdAt: now, updatedAt: now,
      ...(scopeKey !== undefined && { scopeKey }),
      ...(hostId !== undefined && { hostId }),
      preview: entryPreview(content),
    });
    this.save([entry, ...this.state.entries].sort(newestFirst).slice(0, PROMPT_STASH_MAX_ITEMS));
    return copyEntry(entry);
  }

  peekLatest(scopeKey?: string): PromptStashEntry | undefined {
    const entry = this.state.entries.find((item) => matchesScope(item, scopeKey));
    return entry && copyEntry(entry);
  }

  popLatest(scopeKey?: string): PromptStashEntry | undefined {
    const entry = this.state.entries.find((item) => matchesScope(item, scopeKey));
    return entry && this.restore(entry.id, { remove: true });
  }

  restore(id: string, options?: { remove?: boolean }): PromptStashEntry | undefined {
    const entry = this.state.entries.find((item) => item.id === id);
    if (!entry) return undefined;
    if (options?.remove) this.remove(id);
    return copyEntry(entry);
  }

  remove(id: string): boolean {
    const remaining = this.state.entries.filter((entry) => entry.id !== id);
    if (remaining.length === this.state.entries.length) return false;
    this.save(remaining);
    return true;
  }

  clear(scopeKey?: string): number {
    const remaining = this.state.entries.filter((entry) => !matchesScope(entry, scopeKey));
    const removed = this.state.entries.length - remaining.length;
    if (removed) this.save(remaining);
    return removed;
  }

  readonly isAttachmentExpired = isAttachmentExpired;
  readonly partitionStashAttachments = partitionStashAttachments;

  private save(entries: PromptStashEntry[]): void {
    this.state.entries = entries;
    try {
      this.storage?.setItem(storageKey, JSON.stringify(entries));
    } catch {
      // Keep stashed drafts available in this renderer when persistence fails.
    }
    for (const listener of [...this.state.listeners]) listener();
  }
}
