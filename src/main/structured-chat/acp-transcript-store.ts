import { createHash, randomUUID } from "node:crypto";
import { constants, promises as fs } from "node:fs";
import path from "node:path";
import type { FileHandle } from "node:fs/promises";
import type { ChatEvent, ChatPlanStep } from "../../shared/structured-chat";

export interface LocalTranscriptEntry {
  v: 1;
  rewind?: true;
  event: ChatEvent;
  /** Last record of a finalized batch. Empty means the new turn has no plan. */
  plan?: readonly ChatPlanStep[];
}

export interface ActiveTurnSnapshot {
  generation: number;
  turnSeq: number;
  events: readonly ChatEvent[];
  plan?: readonly ChatPlanStep[];
}

const ACTIVE_BYTES = 2 * 1024 * 1024;
export const ACTIVE_EVENTS = 256;
// Fixed prefix on the first retained event of a rewind segment. No additional JSONL rows.
const REWIND_PREFIX = Buffer.from('{"v":1,"rewind":true,');

function validPlan(value: unknown): value is ChatPlanStep[] {
  return Array.isArray(value) && value.length <= 64 && value.every(step =>
    step && typeof step.title === "string" && ["pending", "in_progress", "completed", "failed", "skipped"].includes(step.status)
    && (step.id === undefined || typeof step.id === "string"));
}

export interface LocalTranscriptPage {
  events: ChatEvent[];
  startOffset: number;
  hasEarlier: boolean;
  rewind?: boolean;
  eventOffsets?: Map<string, number>;
  plan?: readonly ChatPlanStep[];
  /** Byte position of the last finalized batch, for recovery after fsync but before snapshot removal. */
  finalizedOffset?: number;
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

function parseEntryLine(line: string): LocalTranscriptEntry | undefined {
  const trimmed = line.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as Partial<LocalTranscriptEntry>;
    if (parsed && parsed.v === 1 && isChatEvent(parsed.event)) {
      return { v: 1, event: parsed.event, ...(validPlan(parsed.plan) ? { plan: parsed.plan } : {}) };
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** Read at least one whole line. Exclude the final LF when looking for the preceding boundary. */
async function readWindow(handle: FileHandle, end: number, window: number): Promise<{ start: number; data: Buffer }> {
  let start = end;
  const chunks: Buffer[] = [];
  while (start > 0) {
    const length = Math.min(start, chunks.length ? 64 * 1024 : window);
    start -= length;
    const buf = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
      if (!bytesRead) throw new Error("ACP transcript changed while reading");
      offset += bytesRead;
    }
    const limit = chunks.length === 0 && buf[length - 1] === 10 ? length - 1 : length;
    const boundary = start === 0 && chunks.length === 0 ? -1 : chunks.length === 0
      ? buf.subarray(0, limit).indexOf(10)
      : buf.subarray(0, limit).lastIndexOf(10);
    chunks.push(buf.subarray(boundary + 1));
    if (boundary >= 0) {
      start += boundary + 1;
      break;
    }
  }
  return { start, data: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks.reverse()) };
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

  activeFile(chatId: string, segmentSeq: number): string {
    return this.segmentFile(chatId, segmentSeq).replace(/\.jsonl$/u, ".active.json");
  }

  writeActiveTurnSnapshot(chatId: string, segmentSeq: number, snapshot: ActiveTurnSnapshot,
    current: () => boolean = () => true): Promise<void> {
    return this.enqueue(chatId, async () => {
      if (!current()) return;
      const file = this.activeFile(chatId, segmentSeq);
      await fs.mkdir(this.chatDirectory(chatId), { recursive: true, mode: 0o700 });
      const baseOffset = await fs.stat(this.segmentFile(chatId, segmentSeq)).then(info => info.size, error => {
        if (error.code === "ENOENT") return 0;
        throw error;
      });
      const header = { v: 1, chatId, segmentSeq, generation: snapshot.generation, turnSeq: snapshot.turnSeq, baseOffset,
        ...(validPlan(snapshot.plan) ? { plan: snapshot.plan } : {}) };
      const items: ChatEvent[] = [];
      let remaining = ACTIVE_BYTES - Buffer.byteLength(JSON.stringify({ ...header, events: [] }));
      if (remaining < 0) throw new Error("ACP plan exceeds snapshot budget");
      for (const event of snapshot.events.slice(-ACTIVE_EVENTS).reverse()) {
        if (event.pending) continue;
        const encoded = JSON.stringify(event);
        remaining -= Buffer.byteLength(encoded) + 1;
        if (remaining < 0) break;
        items.push(event);
      }
      const data = JSON.stringify({ ...header, events: items.reverse() });
      if (!current()) return;
      const temp = file + "." + randomUUID() + ".tmp";
      const handle = await fs.open(temp, "wx", 0o600);
      try {
        try {
          await handle.writeFile(data);
          await handle.sync();
        } finally { await handle.close(); }
        if (!current()) return;
        await fs.rename(temp, file);
        // No newer writer can run between the rename and this check (per-chat queue).
        if (!current()) await fs.rm(file, { force: true });
      } finally {
        await fs.rm(temp, { force: true });
      }
    });
  }

  async readActiveTurnSnapshot(chatId: string, segmentSeq: number): Promise<(ActiveTurnSnapshot & { baseOffset: number }) | undefined> {
    await this.writeQueues.get(chatId);
    try {
      const file = await fs.open(this.activeFile(chatId, segmentSeq), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.size > ACTIVE_BYTES) return;
        const data = Buffer.alloc(stat.size);
        const { bytesRead } = await file.read(data, 0, data.length, 0);
        if (bytesRead !== data.length) return;
        const value = JSON.parse(data.toString("utf8"));
        if (value?.v !== 1 || value.chatId !== chatId || value.segmentSeq !== segmentSeq
          || ![value.generation, value.turnSeq, value.baseOffset].every(n => Number.isSafeInteger(n) && n >= 0)
          || !Array.isArray(value.events) || value.events.length > ACTIVE_EVENTS || !value.events.every(isChatEvent)
          || (value.plan !== undefined && !validPlan(value.plan))) return;
        return value;
      } finally { await file.close(); }
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  clearActiveTurnSnapshot(chatId: string, segmentSeq: number, current: () => boolean = () => true): Promise<void> {
    return this.enqueue(chatId, async () => {
      if (current()) await fs.rm(this.activeFile(chatId, segmentSeq), { force: true });
    });
  }

  /** Appends finalized events atomically with 0600 permissions and fsync. */
  append(chatId: string, segmentSeq: number, events: readonly ChatEvent[], plan?: readonly ChatPlanStep[]): Promise<void> {
    if (!events.length) return Promise.resolve();
    return this.enqueue(chatId, async () => {
      const dir = this.chatDirectory(chatId);
      await fs.mkdir(dir, { recursive: true, mode: 0o700 });
      const file = this.segmentFile(chatId, segmentSeq);
      await this.repairTail(file);
      const rewind = events.some(event => event.kind === "notice" && event.id.startsWith("rewind:"));
      const lines = events.map((event, index) => JSON.stringify({
        v: 1, ...(rewind && index === 0 ? { rewind: true } : {}), event, ...(index === events.length - 1 && validPlan(plan) ? { plan } : {}),
      } satisfies LocalTranscriptEntry) + "\n").join("");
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
    const maxBytes = Math.max(4_096, Math.trunc(options.maxBytes || DEFAULT_PAGE_BYTES));
    const handle = await fs.open(file, constants.O_RDONLY);
    try {
      // A row with several thumbnails can exceed the page. readWindow skips its
      // trailing LF when finding the previous boundary so the cursor advances.
      const { start, data } = await readWindow(handle, end, maxBytes);
      const byId = new Map<string, ChatEvent>();
      const page: LocalTranscriptPage = { events: [], startOffset: start, hasEarlier: start > 0 };
      if (segmentSeq > 1 && start > 0) {
        // The rewind notice itself can be many pages before the newest artifact.
        const prefix = Buffer.alloc(REWIND_PREFIX.length);
        await handle.read(prefix, 0, prefix.length, 0);
        if (prefix.equals(REWIND_PREFIX)) page.rewind = true;
      }
      const offsets = new Map<string, number>();
      let offset = start;
      for (const line of data.toString("utf8").split("\n")) {
        offset += Buffer.byteLength(line) + 1;
        const entry = parseEntryLine(line);
        if (!entry) continue;
        byId.set(entry.event.id, entry.event);
        offsets.set(entry.event.id, offset);
        if (entry.event.kind === "notice" && entry.event.id.startsWith("rewind:")) page.rewind = true;
        if (entry.plan) {
          page.plan = entry.plan;
          page.finalizedOffset = offset;
        }
      }
      page.events = [...byId.values()];
      page.eventOffsets = offsets;
      return page;
    } finally { await handle.close(); }
  }

  /** Locate the previous complete record even for a torn multi-hundred-KiB artifact. */
  async repairTail(file: string): Promise<void> {
    const handle = await fs.open(file, constants.O_RDWR).catch(error => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (!handle) return;
    try {
      const { size } = await handle.stat();
      if (!size) return;
      const { start, data } = await readWindow(handle, size, 64 * 1024);
      const terminated = data[data.length - 1] === 10;
      const previous = data.subarray(0, terminated ? -1 : data.length).lastIndexOf(10);
      if (terminated && parseEntryLine(data.subarray(previous + 1).toString("utf8"))) return;
      await handle.truncate(start + previous + 1);
      await handle.sync();
    } finally { await handle.close(); }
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
