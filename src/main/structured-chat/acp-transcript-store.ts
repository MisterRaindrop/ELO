import { createHash } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { ChatEvent } from "../../shared/structured-chat";

export interface LocalTranscriptEntry {
  v: 1;
  event: ChatEvent;
}

export interface LocalTranscriptPage {
  events: ChatEvent[];
  startOffset: number;
  hasEarlier: boolean;
}

const DEFAULT_PAGE_BYTES = 256 * 1024;
const VALID_KINDS = new Set<ChatEvent["kind"]>(["user", "assistant", "tool", "result", "notice", "thinking"]);

function isChatEvent(value: unknown): value is ChatEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const rec = value as Record<string, unknown>;
  return typeof rec.id === "string"
    && rec.id.length > 0
    && typeof rec.kind === "string"
    && VALID_KINDS.has(rec.kind as ChatEvent["kind"])
    && typeof rec.text === "string";
}

function parseEntryLine(line: string): ChatEvent | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Partial<LocalTranscriptEntry>;
    if (parsed && parsed.v === 1 && isChatEvent(parsed.event)) {
      return parsed.event;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Append-only turn/event JSONL transcript store for local ACP structured chat segments,
 * modeled on DailyChatStore's 0600 file permissions, fsync, tail-tear repair, reverse byte paging,
 * and per-chat write serialization.
 */
export class AcpTranscriptStore {
  private readonly writeQueues = new Map<string, Promise<void>>();

  constructor(private readonly rootDirectory: string) {}

  chatDirectory(chatId: string): string {
    return path.join(this.rootDirectory, createHash("sha256").update(chatId).digest("hex"));
  }

  segmentFile(chatId: string, segmentSeq: number): string {
    return path.join(this.chatDirectory(chatId), `${Math.max(1, Math.floor(segmentSeq))}.jsonl`);
  }

  private enqueue<T>(chatId: string, work: () => Promise<T>): Promise<T> {
    const previous = this.writeQueues.get(chatId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const cleanup = next.then(() => undefined, () => undefined);
    this.writeQueues.set(chatId, cleanup);
    void cleanup.finally(() => {
      if (this.writeQueues.get(chatId) === cleanup) this.writeQueues.delete(chatId);
    });
    return next;
  }

  /** Appends finalized events atomically with 0600 permissions and fsync. */
  append(chatId: string, segmentSeq: number, events: readonly ChatEvent[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    return this.enqueue(chatId, async () => {
      const dir = this.chatDirectory(chatId);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const file = this.segmentFile(chatId, segmentSeq);
      await this.repairTail(file);
      const lines = events.map((event) => `${JSON.stringify({ v: 1, event } satisfies LocalTranscriptEntry)}\n`).join("");
      const handle = await fs.open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o600);
      try {
        await handle.writeFile(lines, "utf8");
        await handle.sync();
      } finally {
        await handle.close();
      }
    });
  }

  /** Reads the newest page (or the page before `beforeOffset`), deduplicating by event id while preserving order. */
  async readPage(
    chatId: string,
    segmentSeq: number,
    options: { beforeOffset?: number; maxBytes?: number } = {},
  ): Promise<LocalTranscriptPage> {
    await (this.writeQueues.get(chatId) ?? Promise.resolve());
    const file = this.segmentFile(chatId, segmentSeq);
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { events: [], startOffset: 0, hasEarlier: false };
      }
      throw error;
    }
    const end = options.beforeOffset !== undefined ? Math.max(0, Math.min(options.beforeOffset, stat.size)) : stat.size;
    if (end === 0) return { events: [], startOffset: 0, hasEarlier: false };
    const maxBytes = Math.max(4_096, options.maxBytes ?? DEFAULT_PAGE_BYTES);
    let start = Math.max(0, end - maxBytes);
    const length = end - start;
    const buffer = Buffer.alloc(length);
    const handle = await fs.open(file, constants.O_RDONLY);
    try {
      await handle.read(buffer, 0, length, start);
    } finally {
      await handle.close();
    }
    let slice = buffer;
    if (start > 0) {
      const nl = buffer.indexOf(0x0a);
      if (nl === -1 || nl === buffer.length - 1) {
        // A row with several thumbnails can exceed the page. Grow until the previous
        // line boundary is visible instead of returning an empty page at the same offset.
        return this.readPage(chatId, segmentSeq, { beforeOffset: end, maxBytes: Math.min(end, maxBytes * 2) });
      }
      start += nl + 1;
      slice = buffer.subarray(nl + 1);
    }
    const text = slice.toString("utf8");
    const byId = new Map<string, ChatEvent>();
    const order: string[] = [];
    for (const line of text.split("\n")) {
      const event = parseEntryLine(line);
      if (!event) continue;
      if (!byId.has(event.id)) order.push(event.id);
      byId.set(event.id, event);
    }
    return {
      events: order.map((id) => byId.get(id)!),
      startOffset: start,
      hasEarlier: start > 0,
    };
  }

  /** Truncates any torn trailing partial JSON line left by an unexpected crash. */
  async repairTail(file: string): Promise<void> {
    let stat;
    try {
      stat = await fs.stat(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (stat.size === 0) return;
    const inspectBytes = Math.min(stat.size, 64 * 1024);
    const offset = stat.size - inspectBytes;
    const buf = Buffer.alloc(inspectBytes);
    const handle = await fs.open(file, constants.O_RDWR);
    try {
      await handle.read(buf, 0, inspectBytes, offset);
      // Fast path: ends with newline and last line parses cleanly.
      const lastNewline = buf.lastIndexOf(0x0a);
      if (lastNewline === buf.length - 1) {
        const prevNewline = buf.lastIndexOf(0x0a, lastNewline - 1);
        const lastLine = buf.subarray(prevNewline + 1, lastNewline).toString("utf8");
        if (parseEntryLine(lastLine)) return;
        const truncateTo = prevNewline === -1 ? (offset === 0 ? 0 : stat.size) : offset + prevNewline + 1;
        await handle.truncate(truncateTo);
        await handle.sync();
        return;
      }
      // Missing trailing newline: truncate back to the last complete newline.
      const truncateTo = lastNewline === -1 ? (offset === 0 ? 0 : stat.size) : offset + lastNewline + 1;
      await handle.truncate(truncateTo);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }

  removeChat(chatId: string): Promise<void> {
    return this.enqueue(chatId, async () => {
      await fs.rm(this.chatDirectory(chatId), { recursive: true, force: true });
    });
  }

  /** Removes transcript directories belonging to chats no longer in `liveChatIds`. */
  async pruneOrphans(liveChatIds: ReadonlySet<string>): Promise<number> {
    const keepHashes = new Set<string>();
    for (const id of liveChatIds) keepHashes.add(createHash("sha256").update(id).digest("hex"));
    let entries: string[];
    try {
      entries = await fs.readdir(this.rootDirectory);
    } catch {
      return 0;
    }
    let removed = 0;
    for (const entry of entries) {
      if (keepHashes.has(entry)) continue;
      await fs.rm(path.join(this.rootDirectory, entry), { recursive: true, force: true }).catch(() => undefined);
      removed += 1;
    }
    return removed;
  }
}
