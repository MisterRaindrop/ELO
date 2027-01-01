import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  DAILY_CHAT_STORE_MAX_RECORDS, isDailyChatPermission, isNativeDailyChatDriver, isValidDailyChatId,
  type DailyChatRecord, type DailyChatRecordUpdate, type DailyChatStoreContract,
  type DailyChatTranscriptEntry, type DailyChatTranscriptPage, type DailyChatTranscriptUserEntry,
} from "../../shared/daily-chat";
import { isDailyChatApiProvider, isDailyChatCliProvider } from "./daily-chat-models";

const SCHEMA_VERSION = 1;
const NO_FOLLOW = constants.O_NOFOLLOW ?? 0;
const READ_CHUNK_BYTES = 64 * 1024;

export interface DailyChatStoreOptions {
  maxRecords?: number;
  now?: () => Date;
  /** A chat with a turn or native process still active is ineligible for quota eviction. */
  isProtected?: (chatId: string) => boolean;
}

class UnsafeDailyChatPath extends Error {}

function idKey(chatId: string): string {
  if (!isValidDailyChatId(chatId)) throw new Error("Invalid daily chat UUID");
  return chatId.toLowerCase();
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === code;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRecord(value: unknown): value is DailyChatRecord {
  if (!object(value) || !isValidDailyChatId(value.id) || !object(value.binding)) return false;
  const binding = value.binding;
  if (value.driver === "api") {
    if (binding.kind !== "api" || !isDailyChatApiProvider(binding.provider) ||
      typeof binding.model !== "string" || typeof binding.endpointFingerprint !== "string" || typeof binding.endpointHost !== "string") return false;
  } else if (!isDailyChatCliProvider(value.driver) || binding.kind !== "cli" ||
    binding.provider !== value.driver || typeof binding.accountId !== "string") return false;
  return typeof value.draftId === "string" && typeof value.title === "string" && typeof value.pinned === "boolean" &&
    (value.autoTitlePending === undefined || typeof value.autoTitlePending === "boolean") &&
    typeof value.createdAt === "string" && typeof value.updatedAt === "string" &&
    Number.isSafeInteger(value.lastReplySeq) && Number.isSafeInteger(value.readReplySeq);
}

function parseIndex(raw: string | undefined): DailyChatRecord[] | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!object(parsed) || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.records) || !parsed.records.every(isRecord)) return undefined;
    const records: DailyChatRecord[] = parsed.records;
    if (new Set(records.map((record) => idKey(record.id))).size !== records.length ||
      new Set(records.map((record) => record.draftId)).size !== records.length) return undefined;
    return records;
  } catch { return undefined; }
}

function isTranscriptEntry(value: unknown): value is DailyChatTranscriptEntry {
  if (!object(value) || typeof value.turnId !== "string" || typeof value.clientMessageId !== "string" ||
    !Number.isSafeInteger(value.attempt) || typeof value.at !== "string") return false;
  if (value.kind === "user") {
    return value.state === "accepted" && typeof value.text === "string" && (value.images === undefined || Array.isArray(value.images))
      && (value.attachments === undefined || Array.isArray(value.attachments));
  }
  if (["completed", "stopped", "failed", "interrupted"].includes(String(value.state))) {
    return value.kind === "turn-meta" || (value.kind === "assistant" && Array.isArray(value.events));
  }
  return value.kind === "turn-meta" && value.state === "accepted";
}

function parseTranscriptLine(line: Buffer): DailyChatTranscriptEntry | undefined {
  try {
    const value: unknown = JSON.parse(line.toString("utf8"));
    return isTranscriptEntry(value) ? value : undefined;
  } catch { return undefined; }
}

interface TurnRange {
  turnId: string;
  start: number;
  end: number;
}

/** Byte ranges only. Never retain message contents, attachments or mutable caller objects. */
class TranscriptIndex {
  readonly clients = new Map<string, TurnRange>();
  readonly turns = new Map<string, TurnRange>();

  // Only a successful write here guarantees a complete final line. A scan may have skipped junk.
  constructor(public stat: Stats, public cleanTail = false) {}

  matches(stat: Stats): boolean {
    const old = this.stat;
    return old.dev === stat.dev && old.ino === stat.ino && old.size === stat.size &&
      old.mtimeMs === stat.mtimeMs && old.ctimeMs === stat.ctimeMs;
  }

  add(entry: DailyChatTranscriptEntry, start: number, end: number): void {
    this.extend(this.clients, entry.clientMessageId, entry.turnId, start, end);
    this.extend(this.turns, entry.turnId, entry.turnId, start, end);
  }

  private extend(map: Map<string, TurnRange>, id: string, turnId: string, start: number, end: number): void {
    const range = map.get(id);
    if (!range) map.set(id, { turnId, start, end });
    else {
      // Rebuilds read backwards, appends run forwards. Replay always uses the first matching ID.
      if (start < range.start) {
        range.start = start;
        range.turnId = turnId;
      }
      range.end = Math.max(range.end, end);
    }
  }
}

/** Read complete lines in reverse without loading the prefix of the file for each page or turn. */
async function* reverseLines(file: FileHandle, end: number, from = 0): AsyncGenerator<{ start: number; end: number; line: Buffer }> {
  let boundary = end;
  let fragments: Buffer[] = [];
  for (let position = end; position > from;) {
    const length = Math.min(position - from, READ_CHUNK_BYTES);
    position -= length;
    const chunk = Buffer.allocUnsafe(length);
    const { bytesRead } = await file.read(chunk, 0, length, position);
    if (bytesRead !== length) throw new Error("Daily chat transcript changed while reading");
    let segmentEnd = length;
    for (let newline = chunk.lastIndexOf(10); newline !== -1; newline = newline === 0 ? -1 : chunk.lastIndexOf(10, newline - 1)) {
      const start = position + newline + 1;
      if (start < boundary) {
        fragments.push(chunk.subarray(newline + 1, segmentEnd));
        yield { start, end: boundary, line: Buffer.concat(fragments.reverse()) };
      }
      fragments = [];
      boundary = start;
      segmentEnd = newline;
    }
    fragments.push(chunk.subarray(0, segmentEnd));
  }
  if (boundary > from) yield { start: from, end: boundary, line: Buffer.concat(fragments.reverse()) };
}

function cursorOffset(cursor: string): number {
  const encoded = /^v1\.([0-9a-z]+)$/u.exec(cursor)?.[1];
  const offset = encoded ? Number.parseInt(encoded, 36) : NaN;
  if (!Number.isSafeInteger(offset) || offset.toString(36) !== encoded) throw new Error("Invalid daily chat transcript cursor");
  return offset;
}

async function atomicallyWrite(file: string, contents: string): Promise<void> {
  const staged = `${file}.${randomUUID()}.tmp`;
  const handle = await open(staged, "wx", 0o600);
  try {
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally { await handle.close(); }
    await rename(staged, file);
  } finally {
    await rm(staged, { force: true });
  }
}

export class DailyChatStore implements DailyChatStoreContract {
  private root = "";
  private records = new Map<string, DailyChatRecord>();
  private readonly transcripts = new Map<string, TranscriptIndex>();
  private tombstones = new Map<string, string>();
  private initialized = false;
  private queue: Promise<void> = Promise.resolve();
  private readonly deletions = new Map<string, Promise<void>>();
  private readonly maxRecords: number;
  private readonly now: () => Date;

  constructor(private readonly userDataDirectory: string, private readonly options: DailyChatStoreOptions = {}) {
    this.maxRecords = options.maxRecords ?? DAILY_CHAT_STORE_MAX_RECORDS;
    this.now = options.now ?? (() => new Date());
  }

  initialize(): Promise<void> {
    return this.run(async () => {});
  }

  listRecords(): Promise<DailyChatRecord[]> {
    return this.run(async () => structuredClone([...this.records.values()]));
  }

  async getRecord(chatId: string): Promise<DailyChatRecord | undefined> {
    const key = idKey(chatId);
    return this.run(async () => structuredClone(this.records.get(key)));
  }

  findByDraftId(draftId: string): Promise<DailyChatRecord | undefined> {
    return this.run(async () => structuredClone(this.recordForDraft(draftId)));
  }

  async createRecord(record: DailyChatRecord, firstMessage: DailyChatTranscriptUserEntry): Promise<DailyChatRecord> {
    const key = idKey(record.id);
    return this.run(async () => {
      const existing = this.recordForDraft(record.draftId);
      if (existing) return structuredClone(existing);
      if (this.tombstones.has(key) || this.records.has(key)) throw new Error("Daily chat UUID already used");
      if (!isRecord(record) || !isTranscriptEntry(firstMessage) || firstMessage.kind !== "user" || firstMessage.attempt !== 1 ||
        (firstMessage.draftId !== undefined && firstMessage.draftId !== record.draftId)) throw new Error("Invalid daily chat first message");
      const saved = structuredClone(record);
      delete saved.scratchCwd;
      const transcript = await this.chatPath("transcripts", saved.id);
      const first = { ...firstMessage, draftId: saved.draftId };
      const line = JSON.stringify(first) + "\n";
      await atomicallyWrite(transcript, line);
      const stat = await lstat(transcript);
      const next = new Map(this.records).set(key, saved);
      await this.writeIndex(next);
      this.records = next;
      if (stat.size === Buffer.byteLength(line)) {
        const index = new TranscriptIndex(stat, true);
        index.add(first, 0, stat.size);
        this.transcripts.set(key, index);
      }
      // The first send is already committed. A quota cleanup failure must not strand an accepted turn.
      // The next creation or restart reconciles the quota and any persisted tombstones.
      await this.trimQuota(key).catch(() => undefined);
      return structuredClone(saved);
    });
  }

  async updateRecord(chatId: string, update: DailyChatRecordUpdate): Promise<DailyChatRecord> {
    const key = idKey(chatId);
    return this.run(async () => {
      const current = this.requireRecord(key);
      const {
        driver, binding, permission, nativeSessionId, title, customTitle, pinned, pinnedAt, updatedAt, lastReplySeq, readReplySeq, promotedTargets,
        autoTitlePending,
      } = {
        ...current, ...structuredClone(update),
      };
      const saved = {
        ...current, driver, binding, permission, nativeSessionId, title, customTitle, pinned, pinnedAt, updatedAt, lastReplySeq, readReplySeq, promotedTargets,
        autoTitlePending,
      };
      if (nativeSessionId === undefined) delete saved.nativeSessionId;
      if (autoTitlePending === undefined) delete saved.autoTitlePending;
      if (!isNativeDailyChatDriver(current.driver) || !isNativeDailyChatDriver(driver)) delete saved.scratchCwd;
      if (!isRecord(saved)) throw new Error("Invalid daily chat record update");
      const next = new Map(this.records).set(key, saved);
      await this.writeIndex(next);
      this.records = next;
      return structuredClone(saved);
    });
  }

  async appendTranscript(chatId: string, entries: readonly DailyChatTranscriptEntry[]): Promise<void> {
    const key = idKey(chatId);
    return this.run(async () => {
      const record = this.requireRecord(key);
      if (!entries.length) return;
      const file = await this.chatPath("transcripts", record.id);
      const handle = await open(file, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | NO_FOLLOW, 0o600);
      try {
        const before = await handle.stat();
        const cached = this.transcripts.get(key);
        const index = cached?.matches(before) ? cached : undefined;
        // A partial write (including sync failure) must leave the next lookup cold.
        this.transcripts.delete(key);
        if (!index?.cleanTail) await this.repairTail(handle, before.size);
        let end = before.size;
        const data = entries.map((entry) => {
          const line = JSON.stringify(entry) + "\n";
          if (index) {
            const start = end;
            end += Buffer.byteLength(line);
            index.cleanTail = isTranscriptEntry(entry);
            if (index.cleanTail) index.add(entry, start, end);
          }
          return line;
        }).join("");
        await handle.appendFile(data, "utf8");
        await handle.sync();
        if (index) {
          index.stat = await handle.stat();
          // Truncation or a repaired missing newline changes offsets. Rebuild lazily in that case.
          if (index.stat.size === end) this.transcripts.set(key, index);
        }
      } finally { await handle.close(); }
    });
  }

  async readTranscript(chatId: string, page: { beforeCursor?: string; limit?: number } = {}): Promise<DailyChatTranscriptPage> {
    const key = idKey(chatId);
    const { beforeCursor, limit = Infinity } = page;
    if (page.limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) throw new Error("Invalid daily chat transcript page size");
    return await this.withTranscript(key, async (file, stat, cached) => {
      const { size } = stat;
      const end = beforeCursor === undefined ? size : cursorOffset(beforeCursor);
      if (end > size) throw new Error("Invalid daily chat transcript cursor");
      if (beforeCursor !== undefined && end > 0) {
        const boundary = Buffer.alloc(1);
        await file.read(boundary, 0, 1, end - 1);
        if (boundary[0] !== 10) throw new Error("Invalid daily chat transcript cursor");
      }
      const entries: DailyChatTranscriptEntry[] = [];
      const index = !cached && beforeCursor === undefined ? new TranscriptIndex(stat) : undefined;
      let start = end;
      for await (const row of reverseLines(file, end)) {
        const entry = parseTranscriptLine(row.line);
        if (!entry) continue;
        if (entries.length === limit) return { entries: entries.reverse(), earlierCursor: `v1.${start.toString(36)}` };
        index?.add(entry, row.start, row.end);
        entries.push(entry);
        start = row.start;
      }
      // Only a read through the entire file proves that an absent client ID is new.
      if (index) this.transcripts.set(key, index);
      return { entries: entries.reverse() };
    }) ?? { entries: [] };
  }

  async findTurnId(chatId: string, clientMessageId: string): Promise<string | undefined> {
    const key = idKey(chatId);
    return this.withTranscript(key, async (file, stat, cached) => {
      const index = cached ?? await this.indexTranscript(key, file, stat);
      return index.clients.get(clientMessageId)?.turnId;
    });
  }

  async findTurn(chatId: string, lookup: { turnId: string } | { clientMessageId: string }): Promise<DailyChatTranscriptEntry[]> {
    const key = idKey(chatId);
    return await this.withTranscript(key, async (file, stat, cached) => {
      const index = cached ?? await this.indexTranscript(key, file, stat);
      const range = "turnId" in lookup ? index.turns.get(lookup.turnId) : index.clients.get(lookup.clientMessageId);
      const entries: DailyChatTranscriptEntry[] = [];
      if (!range) return entries;
      for await (const row of reverseLines(file, range.end, range.start)) {
        const entry = parseTranscriptLine(row.line);
        if (entry && ("turnId" in lookup ? entry.turnId === lookup.turnId : entry.clientMessageId === lookup.clientMessageId)) entries.push(entry);
      }
      return entries.reverse();
    }) ?? [];
  }

  private withTranscript<T>(key: string, read: (file: FileHandle, stat: Stats, cached?: TranscriptIndex) => Promise<T>): Promise<T | undefined> {
    return this.run(async () => {
      const record = this.records.get(key);
      if (!record) return undefined;
      const path = await this.chatPath("transcripts", record.id);
      const file = await open(path, constants.O_RDONLY | NO_FOLLOW).catch((error: unknown) => {
        if (!hasCode(error, "ENOENT")) throw error;
        return undefined;
      });
      if (!file) {
        this.transcripts.delete(key);
        return undefined;
      }
      try {
        const stat = await file.stat();
        const cached = this.transcripts.get(key);
        if (cached && !cached.matches(stat)) this.transcripts.delete(key);
        return await read(file, stat, this.transcripts.get(key));
      } finally { await file.close(); }
    });
  }

  private async indexTranscript(key: string, file: FileHandle, stat: Stats): Promise<TranscriptIndex> {
    const index = new TranscriptIndex(stat);
    for await (const row of reverseLines(file, stat.size)) {
      const entry = parseTranscriptLine(row.line);
      if (entry) index.add(entry, row.start, row.end);
    }
    this.transcripts.set(key, index);
    return index;
  }

  async ensureScratch(chatId: string): Promise<string> {
    const key = idKey(chatId);
    return this.run(async () => {
      const record = this.requireRecord(key);
      if (!isNativeDailyChatDriver(record.driver)) throw new Error("Only native daily chats use scratch directories");
      const scratchCwd = await this.chatPath("scratch", record.id);
      await this.makeDirectory(scratchCwd);
      if (record.scratchCwd !== scratchCwd) {
        const next = new Map(this.records).set(key, { ...record, scratchCwd });
        await this.writeIndex(next);
        this.records = next;
      }
      return scratchCwd;
    });
  }

  async deleteRecord(chatId: string, waitForExit: () => Promise<void>): Promise<void> {
    const key = idKey(chatId);
    const pending = this.deletions.get(key);
    if (pending) return pending;
    const deletion = this.run(async () => {
      const id = this.records.get(key)?.id ?? this.tombstones.get(key);
      if (id) await this.removeRecords([id]);
      return id;
    }).then(async (id) => {
      if (!id) return;
      await waitForExit();
      await this.run(() => this.removeChatFiles(id));
    }).finally(() => this.deletions.delete(key));
    this.deletions.set(key, deletion);
    return deletion;
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(async () => {
      if (!this.initialized) {
        await this.load();
        this.initialized = true;
      }
      return operation();
    });
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  private recordForDraft(draftId: string): DailyChatRecord | undefined {
    return [...this.records.values()].find((record) => record.draftId === draftId);
  }

  private requireRecord(key: string): DailyChatRecord {
    const record = this.records.get(key);
    if (!record) throw new Error("Daily chat not found");
    return record;
  }

  private async load(): Promise<void> {
    const userData = resolve(this.userDataDirectory);
    await mkdir(userData, { recursive: true, mode: 0o700 });
    this.root = join(await realpath(userData), "daily-chats");
    await this.makeDirectory(this.root);
    await this.makeDirectory(join(this.root, "transcripts"));
    await this.makeDirectory(join(this.root, "scratch"));
    const tombstones = await this.readStoreFile("tombstones.json");
    this.tombstones = new Map();
    if (tombstones !== undefined) {
      const parsed: unknown = JSON.parse(tombstones);
      if (!object(parsed) || parsed.schemaVersion !== SCHEMA_VERSION || !Array.isArray(parsed.ids) || !parsed.ids.every(isValidDailyChatId)) {
        throw new Error("Invalid daily chat tombstones");
      }
      this.tombstones = new Map(parsed.ids.map((id) => [idKey(id), id]));
    }

    const rawIndex = await this.readStoreFile("index.json");
    const primary = parseIndex(rawIndex);
    const rawBackup = primary ? undefined : await this.readStoreFile("index.json.bak");
    const index = primary ?? parseIndex(rawBackup);
    if (!index && (rawIndex !== undefined || rawBackup !== undefined)) throw new Error("Daily chat index and backup could not be read");
    this.records = new Map();
    this.transcripts.clear();
    let changed = !primary && Boolean(index);
    for (const record of index ?? []) {
      const key = idKey(record.id);
      if (this.tombstones.has(key)) {
        changed = true;
        continue;
      }
      if (record.permission !== undefined && !isDailyChatPermission(record.permission)) {
        record.permission = "read-only";
        changed = true;
      }
      if (record.scratchCwd !== undefined) {
        const scratch = isNativeDailyChatDriver(record.driver)
          ? await this.ignoreUnsafe(() => this.chatPath("scratch", record.id)) : undefined;
        if (!scratch || scratch !== record.scratchCwd || !await this.ignoreUnsafe(() => this.checkPath(scratch, true))) {
          delete record.scratchCwd;
          changed = true;
        }
      }
      this.records.set(key, record);
      await this.ignoreUnsafe(() => this.reconcileTranscript(record.id));
    }
    if (changed) await this.writeIndex(this.records);
    for (const id of this.tombstones.values()) await this.ignoreUnsafe(() => this.removeChatFiles(id));
    // Files that never reached the index can be left behind by the first-send commit.
    for (const filename of await readdir(join(this.root, "transcripts"))) {
      if (!filename.endsWith(".jsonl")) continue;
      const id = filename.slice(0, -6);
      if (isValidDailyChatId(id) && !this.records.has(idKey(id))) {
        await this.ignoreUnsafe(async () => rm(await this.chatPath("transcripts", id), { force: true }));
      }
    }
    await this.trimQuota();
  }

  private async reconcileTranscript(chatId: string): Promise<void> {
    const path = await this.chatPath("transcripts", chatId);
    const file = await open(path, constants.O_RDWR | constants.O_APPEND | NO_FOLLOW).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
      return undefined;
    });
    if (!file) return;
    try {
      const last = await this.repairTail(file, (await file.stat()).size);
      if (last?.state === "accepted") {
        const { turnId, clientMessageId, attempt } = last;
        const interrupted: DailyChatTranscriptEntry = { kind: "turn-meta", state: "interrupted", turnId, clientMessageId, attempt, at: this.now().toISOString() };
        await file.writeFile(JSON.stringify(interrupted) + "\n", "utf8");
        await file.sync();
      }
    } finally { await file.close(); }
  }

  private async repairTail(file: FileHandle, size: number): Promise<DailyChatTranscriptEntry | undefined> {
    for await (const row of reverseLines(file, size)) {
      const entry = parseTranscriptLine(row.line);
      if (!entry) continue;
      if (row.end !== size) await file.truncate(row.end);
      const lastByte = Buffer.alloc(1);
      await file.read(lastByte, 0, 1, row.end - 1);
      if (lastByte[0] !== 10) await file.write("\n", row.end, "utf8");
      return entry;
    }
    if (size) await file.truncate(0);
    return undefined;
  }

  private async trimQuota(excludeKey?: string): Promise<void> {
    const excess = this.records.size - this.maxRecords;
    if (excess <= 0) return;
    const oldest = [...this.records.values()].filter((record) => !record.pinned && idKey(record.id) !== excludeKey)
      .sort((a, b) => a.updatedAt < b.updatedAt ? -1 : a.updatedAt > b.updatedAt ? 1 : a.id.localeCompare(b.id));
    const ids = oldest.filter((record) => !this.options.isProtected?.(record.id)).slice(0, excess).map((record) => record.id);
    if (!ids.length) return;
    await this.removeRecords(ids);
    for (const id of ids) await this.ignoreUnsafe(() => this.removeChatFiles(id));
  }

  private async removeRecords(ids: readonly string[]): Promise<void> {
    const tombstones = new Map(this.tombstones);
    const next = new Map(this.records);
    for (const id of ids) {
      const key = idKey(id);
      tombstones.set(key, id);
      next.delete(key);
    }
    if (tombstones.size !== this.tombstones.size) {
      const file = await this.storePath("tombstones.json");
      await atomicallyWrite(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, ids: [...tombstones.values()] }) + "\n");
      this.tombstones = tombstones;
    }
    // The persisted tombstone takes effect even if writing the corresponding index fails.
    this.records = next;
    for (const id of ids) this.transcripts.delete(idKey(id));
    await this.writeIndex(next);
  }

  private async removeChatFiles(chatId: string): Promise<void> {
    const results = await Promise.allSettled([
      this.chatPath("transcripts", chatId).then((path) => rm(path, { force: true })),
      this.chatPath("scratch", chatId).then((path) => rm(path, { recursive: true, force: true })),
    ]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private async writeIndex(records: Map<string, DailyChatRecord>): Promise<void> {
    const previous = await this.readStoreFile("index.json");
    if (previous !== undefined && parseIndex(previous)) await atomicallyWrite(await this.storePath("index.json.bak"), previous);
    const file = await this.storePath("index.json");
    await atomicallyWrite(file, JSON.stringify({ schemaVersion: SCHEMA_VERSION, records: [...records.values()] }) + "\n");
  }

  private async readStoreFile(name: string): Promise<string | undefined> {
    const path = await this.storePath(name);
    const file = await open(path, constants.O_RDONLY | NO_FOLLOW).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
      return undefined;
    });
    if (!file) return undefined;
    try { return await file.readFile("utf8"); } finally { await file.close(); }
  }

  private async storePath(name: string): Promise<string> {
    await this.checkPath(this.root, true);
    const path = join(this.root, name);
    await this.checkPath(path, false);
    return path;
  }

  private async chatPath(directory: "transcripts" | "scratch", chatId: string): Promise<string> {
    idKey(chatId);
    await this.checkPath(this.root, true);
    const parent = join(this.root, directory);
    await this.checkPath(parent, true);
    const path = join(parent, directory === "scratch" ? chatId : `${chatId}.jsonl`);
    if (dirname(path) !== parent) throw new UnsafeDailyChatPath("Daily chat path is outside its directory");
    await this.checkPath(path, directory === "scratch");
    return path;
  }

  private async makeDirectory(path: string): Promise<void> {
    await mkdir(path, { mode: 0o700 }).catch((error: unknown) => { if (!hasCode(error, "EEXIST")) throw error; });
    await this.checkPath(path, true);
  }

  private async checkPath(path: string, directory: boolean): Promise<boolean> {
    const stats = await lstat(path).catch((error: unknown) => {
      if (!hasCode(error, "ENOENT")) throw error;
      return undefined;
    });
    if (!stats) return false;
    if (stats.isSymbolicLink() || (directory ? !stats.isDirectory() : !stats.isFile() || stats.nlink !== 1) || await realpath(path) !== path) {
      throw new UnsafeDailyChatPath("Unsafe daily chat path");
    }
    return true;
  }

  private async ignoreUnsafe<T>(operation: () => Promise<T>): Promise<T | undefined> {
    try { return await operation(); } catch (error) {
      if (!(error instanceof UnsafeDailyChatPath)) throw error;
      return undefined;
    }
  }
}
