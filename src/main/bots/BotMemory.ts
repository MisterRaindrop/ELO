import { randomUUID } from "node:crypto";
import { BOT_MEMORY_ENTRY_MAX, type BotMemoryChange, type BotMemoryEntry, type BotMemoryView } from "../../shared/bot-contracts";
import {
  BOT_MEMORY_ARCHIVE_TOPIC,
  BOT_MEMORY_MAIN_TOPIC,
  BOT_MEMORY_TOPIC_MAX,
  type BotMemoryAuthor,
  type BotMemoryHistoryChange,
  type BotMemoryHistoryRow,
  type BotMemoryTopicsView,
} from "../../shared/bot-core-contracts";
import type { CoreDatabase } from "../core/database";
import { holdsSecret } from "../../shared/secret-policy";
import type { Language } from "../../shared/contracts";

/** Moved to src/shared/secret-policy.ts, the one policy Bot sharing, memory and previews use. */
export { holdsSecret };

/** Most entries one Bot keeps; adding past it drops the oldest entry the Bot wrote, never one the user wrote. */
export const BOT_MEMORY_MAX_ENTRIES = 200;
/** Characters of notebook each brain call carries, most recently changed entries first. */
export const BOT_MEMORY_PROMPT_BUDGET = 4_000;
/** Characters of topic entries a brain call carries after the notebook, most recently changed first. */
export const BOT_MEMORY_TOPIC_BUDGET = 2_000;
/** Entries the archive keeps; archiving past it drops its oldest. */
export const BOT_MEMORY_ARCHIVE_MAX = 300;
/** History rows kept per Bot, and for how long. */
export const BOT_MEMORY_HISTORY_MAX = 500;
export const BOT_MEMORY_HISTORY_DAYS = 90;
/** How long a line the user took back (or a tidy-up put away) stays out of what the Bot writes. */
export const READD_GUARD_MS = 14 * 24 * 60 * 60 * 1000;
/** Lines this alike count as the same line again. */
const READD_SAME_LINE = 0.75;
/** Share of the line the user's own last message must hold for the user to have asked for it. */
const READD_OWNER_ASKED = 0.5;

/** What the brain asked for: add a new entry, rewrite one by id, or remove one by id. */
export interface MemoryRequest {
  op: "add" | "update" | "remove";
  id: string;
  text: string;
}

/** The notebook as one brain call sees it, with who the Bot is. */
export interface MemoryNotes {
  /** The notebook first, then topic entries (with their `topic`) while room remains. */
  notes: Array<{ id: string; text: string; topic?: string }>;
  /** Entries left out for the budget. */
  omitted: number;
  /** The Bot's soul, as the user wrote it. */
  soul?: string;
  /** The Bot's own skills, which the Agents it drives are given too. */
  skills?: Array<{ name: string; description: string }>;
  /** Its latest journal lines, newest first. */
  journal?: string[];
}

/** Who the Bot is, read for each brain call beside its notebook. */
export type MemoryIdentitySource = (botId: string) => Pick<MemoryNotes, "soul" | "skills" | "journal">;

interface MemoryRow {
  id: string;
  bot_id: string;
  text: string;
  source: "bot" | "user";
  conversation_id: string | null;
  topic: string;
  created_at: string;
  updated_at: string;
}

interface HistoryRow {
  id: string;
  bot_id: string;
  at: string;
  author: BotMemoryAuthor;
  conversation_id: string | null;
  changes_json: string;
  undone_at: string | null;
}

/** Each Bot's notebook in the Core database: the Bot writes it while replying, the user reads and edits it in settings. */
export class BotMemoryStore {
  private identity?: MemoryIdentitySource;

  constructor(private readonly core: CoreDatabase, private readonly now: () => Date = () => new Date()) {}

  /** Where each brain call reads the Bot's soul, skills and journal from. */
  useIdentity(source: MemoryIdentitySource): void {
    this.identity = source;
  }

  /** Newest change first, every topic and the archive included. */
  list(botId: string): BotMemoryEntry[] {
    return (this.core.db.prepare("SELECT * FROM bot_memories WHERE bot_id = ? ORDER BY updated_at DESC, rowid DESC").all(botId) as unknown as MemoryRow[]).map(toEntry);
  }

  view(botId: string): BotMemoryView {
    const entries = this.list(botId);
    const kept = new Set(this.notes(botId).notes.map((note) => note.id));
    return { entries, omittedIds: entries.filter((entry) => !kept.has(entry.id) && entry.topic !== BOT_MEMORY_ARCHIVE_TOPIC).map((entry) => entry.id) };
  }

  /** The memory grouped by topic: the notebook first, then topics by name, the archive last. */
  topics(botId: string, language?: Language): BotMemoryTopicsView {
    const { entries, omittedIds } = this.view(botId);
    const counts = new Map<string, number>([[BOT_MEMORY_MAIN_TOPIC, 0]]);
    for (const entry of entries) counts.set(entry.topic ?? BOT_MEMORY_MAIN_TOPIC, (counts.get(entry.topic ?? BOT_MEMORY_MAIN_TOPIC) ?? 0) + 1);
    const rank = (name: string): number => name === BOT_MEMORY_MAIN_TOPIC ? 0 : name === BOT_MEMORY_ARCHIVE_TOPIC ? 2 : 1;
    const topics = [...counts].map(([name, count]) => ({ name, count }))
      .sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name, language === "en" ? "en-US" : "zh-CN"));
    return { entries, topics, omittedIds };
  }

  /**
   * What one brain call carries: the notebook, most recently changed first, until the budget is
   * used; then topic entries while their own budget lasts. The archive is never carried.
   */
  notes(botId: string, budget = BOT_MEMORY_PROMPT_BUDGET, topicBudget = BOT_MEMORY_TOPIC_BUDGET): MemoryNotes {
    const notes: MemoryNotes["notes"] = [];
    const entries = this.list(botId).filter((entry) => entry.topic !== BOT_MEMORY_ARCHIVE_TOPIC);
    const fill = (from: BotMemoryEntry[], room: number): void => {
      for (const entry of from) {
        if (entry.text.length > room) break;
        notes.push({ id: entry.id, text: entry.text, ...(entry.topic ? { topic: entry.topic } : {}) });
        room -= entry.text.length;
      }
    };
    fill(entries.filter((entry) => !entry.topic), budget);
    fill(entries.filter((entry) => entry.topic), topicBudget);
    const identity = this.identity?.(botId) ?? {};
    return {
      notes, omitted: entries.length - notes.length,
      ...(identity.soul?.trim() ? { soul: identity.soul.trim() } : {}),
      ...(identity.skills?.length ? { skills: identity.skills } : {}),
      ...(identity.journal?.length ? { journal: identity.journal } : {}),
    };
  }

  /** The user adds an entry (no id), in a topic if one is named, or rewrites one in the Bot's settings. */
  save(botId: string, input: { id?: string; text: unknown; topic?: unknown }): BotMemoryEntry {
    const text = entryText(input.text);
    if (!text) throw new Error("记忆不能为空");
    if (holdsSecret(text)) throw new Error("记忆里不能写密码、token、密钥等秘密");
    if (input.id === undefined) {
      const added = this.insert(botId, text, "user", undefined, input.topic === undefined ? BOT_MEMORY_MAIN_TOPIC : memoryTopic(input.topic));
      if (!added) throw new Error(`记事本已满（${BOT_MEMORY_MAX_ENTRIES} 条，都是你写的），请先删掉一些`);
      this.record(botId, "user", [...(added.evicted ? [{ op: "remove" as const, entry: added.evicted, evicted: true as const }] : []), { op: "add", entry: added.entry }]);
      return added.entry;
    }
    const entry = this.get(botId, input.id);
    if (!entry) throw new Error("这条记忆已经不在了");
    if (entry.text === text) return entry;
    const rewritten = this.rewrite(entry, text);
    this.record(botId, "user", [{ op: "update", entry: rewritten, previous: entry.text }]);
    return rewritten;
  }

  delete(botId: string, id: string): void {
    const entry = this.get(botId, id);
    if (!entry) return;
    this.remove(botId, id);
    this.record(botId, "user", [{ op: "remove", entry }]);
  }

  clear(botId: string): number {
    const entries = this.list(botId);
    const removed = Number(this.core.db.prepare("DELETE FROM bot_memories WHERE bot_id = ?").run(botId).changes);
    this.record(botId, "user", entries.map((entry) => ({ op: "remove" as const, entry })));
    return removed;
  }

  /** The user moves an entry to another topic, the archive included. */
  move(botId: string, id: string, topic: unknown): BotMemoryEntry {
    const entry = this.get(botId, id);
    if (!entry) throw new Error("这条记忆已经不在了");
    const to = memoryTopic(topic);
    if ((entry.topic ?? BOT_MEMORY_MAIN_TOPIC) === to) return entry;
    let moved!: BotMemoryEntry;
    this.core.transaction(() => {
      if (to !== BOT_MEMORY_ARCHIVE_TOPIC && entry.topic === BOT_MEMORY_ARCHIVE_TOPIC && this.liveCount(botId) >= BOT_MEMORY_MAX_ENTRIES) {
        throw new Error(`记事本已满（${BOT_MEMORY_MAX_ENTRIES} 条），请先删掉一些再从归档里拿回来`);
      }
      moved = this.relocate(entry, to);
      this.record(botId, "user", [{ op: "move", entry: moved, fromTopic: entry.topic ?? BOT_MEMORY_MAIN_TOPIC }, ...this.trimArchive(botId)]);
    });
    return moved;
  }

  /**
   * Moves entries between topics as one change by `author` (a tidy-up), each only while it is still
   * as `expected` says (its updatedAt) and `still` accepts it; the rest are skipped.
   */
  moveAll(
    botId: string,
    moves: ReadonlyArray<{ id: string; topic: string; expected: string }>,
    author: BotMemoryAuthor,
    /** Checked against each line as it is now; false skips it. */
    still: (entry: BotMemoryEntry) => boolean = () => true,
  ): { historyId?: string; moved: number; skipped: string[] } {
    const skipped: string[] = [];
    let historyId: string | undefined;
    let moved = 0;
    this.core.transaction(() => {
      const changes: BotMemoryHistoryChange[] = [];
      for (const move of moves) {
        const entry = this.get(botId, move.id);
        if (!entry) { skipped.push(move.id); continue; }
        if (entry.updatedAt !== move.expected || !still(entry)) { skipped.push(move.id); continue; }
        const to = memoryTopic(move.topic);
        if ((entry.topic ?? BOT_MEMORY_MAIN_TOPIC) === to) continue;
        changes.push({ op: "move", entry: this.relocate(entry, to), fromTopic: entry.topic ?? BOT_MEMORY_MAIN_TOPIC });
        moved += 1;
      }
      changes.push(...this.trimArchive(botId));
      historyId = this.record(botId, author, changes);
    });
    return { ...(historyId ? { historyId } : {}), moved, skipped };
  }

  /**
   * Applies what the brain asked for while replying in `conversationId`. Requests naming an id the
   * notebook does not have, repeating an entry, or holding a secret are refused and listed.
   */
  apply(
    botId: string,
    conversationId: string,
    requests: readonly MemoryRequest[],
    expectedUpdatedAt?: ReadonlyMap<string, string>,
  ): { changes: BotMemoryChange[]; refused: string[] } {
    const changes: BotMemoryChange[] = [];
    const refused: string[] = [];
    let readd: ReturnType<BotMemoryStore["readdGuard"]> | undefined;
    const guard = (): ReturnType<BotMemoryStore["readdGuard"]> => (readd ??= this.readdGuard(botId, conversationId));
    this.core.transaction(() => {
      for (const request of requests.slice(0, 10)) {
        const text = entryText(request.text);
        if (request.op === "remove") {
          const entry = this.get(botId, request.id);
          if (!entry) continue;
          if (expectedUpdatedAt && (!expectedUpdatedAt.has(entry.id) || entry.updatedAt !== expectedUpdatedAt.get(entry.id))) {
            refused.push("用户刚修改过这条记忆，已保留用户版本");
            continue;
          }
          this.remove(botId, entry.id);
          changes.push({ op: "remove", entry });
          continue;
        }
        if (!text) continue;
        if (holdsSecret(text)) { refused.push("含有密码、token 或密钥的内容不会记下"); continue; }
        if (request.op === "update") {
          const entry = this.get(botId, request.id);
          if (!entry) { refused.push(`没有编号为 ${request.id} 的记忆，没有改`); continue; }
          if (expectedUpdatedAt && (!expectedUpdatedAt.has(entry.id) || entry.updatedAt !== expectedUpdatedAt.get(entry.id))) {
            refused.push("用户刚修改过这条记忆，已保留用户版本");
            continue;
          }
          if (entry.text === text) continue;
          if (guard().keepsOut(text)) { refused.push(`用户撤销或删掉过“${clipText(text)}”，没有再记`); continue; }
          changes.push({ op: "update", entry: this.rewrite(entry, text), previous: entry.text });
          continue;
        }
        if (this.list(botId).some((entry) => entry.topic !== BOT_MEMORY_ARCHIVE_TOPIC && sameText(entry.text, text))) continue;
        if (guard().keepsOut(text)) { refused.push(`用户撤销或删掉过“${clipText(text)}”，没有再记`); continue; }
        const added = this.insert(botId, text, "bot", conversationId);
        if (!added) { refused.push(`记事本已满（${BOT_MEMORY_MAX_ENTRIES} 条，都是用户写的），没有记下新的`); continue; }
        // Making room is a change of its own: shown under the reply, and undone with it.
        if (added.evicted) changes.push({ op: "remove", entry: added.evicted, evicted: true });
        changes.push({ op: "add", entry: added.entry });
      }
      this.record(botId, "bot", changes, conversationId);
    });
    return { changes, refused };
  }

  /**
   * Takes back changes from `apply` (or one history row). Each entry goes back to how it was before
   * the first of them, however many changed it in between; an entry changed since is left as it is,
   * and `kept` counts those, so the chat can say so instead of claiming the undo.
   */
  undo(changes: readonly BotMemoryHistoryChange[]): { kept: number } {
    let kept = 0;
    // One entry's changes, oldest first: where it started, and where they left it.
    const byEntry = new Map<string, BotMemoryHistoryChange[]>();
    for (const change of changes) {
      const key = `${change.entry.botId}\u0000${change.entry.id}`;
      byEntry.set(key, [...(byEntry.get(key) ?? []), change]);
    }
    this.core.transaction(() => {
      const made = new Map<string, BotMemoryHistoryChange[]>();
      // The entry changed last is put back first.
      for (const list of [...byEntry.values()].reverse()) {
        const first = list[0];
        const last = list[list.length - 1];
        const { botId, id } = first.entry;
        const done = made.get(botId) ?? [];
        made.set(botId, done);
        const current = this.get(botId, id);
        // Where the changes left it: there at that revision, or gone.
        if (last.op === "remove") {
          if (current) continue;
        } else if (!current || current.updatedAt !== last.entry.updatedAt) {
          if (current) kept += 1;
          continue;
        }
        // Where it was before them: not there, or as it read then.
        const before: BotMemoryEntry | undefined = first.op === "add" ? undefined
          : first.op === "update" ? { ...first.entry, text: first.previous }
            : first.op === "move" ? withTopic(first.entry, first.fromTopic)
              : first.entry;
        if (!before) {
          // Added and taken out again by the same changes: nothing to put back.
          if (!current) continue;
          this.remove(botId, id);
          done.push({ op: "remove", entry: current });
        } else if (!current) {
          this.core.db.prepare("INSERT INTO bot_memories (id, bot_id, text, source, conversation_id, topic, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, botId, before.text, before.source, before.conversationId ?? null, before.topic ?? BOT_MEMORY_MAIN_TOPIC, before.createdAt, this.timestamp(before.updatedAt));
          done.push({ op: "add", entry: this.get(botId, id)! });
        } else {
          // A new revision: a draft or an undo that read the entry before can tell it changed.
          this.core.db.prepare("UPDATE bot_memories SET text = ?, topic = ?, updated_at = ? WHERE id = ?")
            .run(before.text, before.topic ?? BOT_MEMORY_MAIN_TOPIC, this.timestamp(current.updatedAt), id);
          const restored = this.get(botId, id)!;
          if (restored.text !== current.text) done.push({ op: "update", entry: restored, previous: current.text });
          if ((restored.topic ?? BOT_MEMORY_MAIN_TOPIC) !== (current.topic ?? BOT_MEMORY_MAIN_TOPIC)) done.push({ op: "move", entry: restored, fromTopic: current.topic ?? BOT_MEMORY_MAIN_TOPIC });
        }
      }
      for (const [botId, done] of made) this.record(botId, "undo", done);
    });
    return { kept };
  }

  /** Every change to the Bot's memory, newest first. */
  history(botId: string, limit = 100): BotMemoryHistoryRow[] {
    const rows = this.core.db.prepare("SELECT * FROM bot_memory_history WHERE bot_id = ? ORDER BY seq DESC LIMIT ?")
      .all(botId, Math.min(Math.max(Math.trunc(limit) || 100, 1), BOT_MEMORY_HISTORY_MAX)) as unknown as HistoryRow[];
    return rows.map(toHistoryRow);
  }

  /** Takes back one history row, leaving alone entries changed since; the row is then marked undone. */
  undoHistory(botId: string, id: string): { kept: number } {
    const row = this.core.db.prepare("SELECT * FROM bot_memory_history WHERE bot_id = ? AND id = ?").get(botId, id) as unknown as HistoryRow | undefined;
    if (!row) throw new Error("这条记录已经不在了");
    if (row.undone_at) throw new Error("这次改动已经撤销过了");
    return this.core.transaction(() => {
      const result = this.undo(toHistoryRow(row).changes);
      this.core.db.prepare("UPDATE bot_memory_history SET undone_at = ? WHERE id = ?").run(this.now().toISOString(), id);
      return result;
    });
  }

  /**
   * Lines the user took back lately (an undo of what the Bot wrote, a delete) or a tidy-up put away:
   * the Bot does not write one of them again, or nearly the same words, unless the user's own last
   * message in the conversation asks for it.
   */
  private readdGuard(botId: string, conversationId: string): { keepsOut(text: string): boolean } {
    const since = new Date(this.now().getTime() - READD_GUARD_MS).toISOString();
    const rows = this.core.db.prepare("SELECT * FROM bot_memory_history WHERE bot_id = ? AND at >= ? AND author IN ('undo', 'user', 'tidy-up')")
      .all(botId, since) as unknown as HistoryRow[];
    const taken = rows.flatMap((row) => toHistoryRow(row).changes.flatMap((change): Array<{ text: string; at: string }> => {
      if (row.author === "tidy-up") return change.op === "move" && change.fromTopic === BOT_MEMORY_MAIN_TOPIC && change.entry.topic === BOT_MEMORY_ARCHIVE_TOPIC ? [{ text: change.entry.text, at: row.at }] : [];
      if (change.op === "remove" && !change.evicted) return [{ text: change.entry.text, at: row.at }];
      // An undone rewrite: the words it took back.
      return row.author === "undo" && change.op === "update" ? [{ text: change.previous, at: row.at }] : [];
    }));
    if (taken.length === 0) return { keepsOut: () => false };
    const owner = this.core.db.prepare("SELECT text, created_at FROM messages WHERE conversation_id = ? AND sender = 'me' ORDER BY seq DESC LIMIT 1")
      .get(conversationId) as { text: string; created_at: string } | undefined;
    return {
      keepsOut: (text) => {
        const matching = taken.filter((old) => sameText(old.text, text) || lineSimilarity(old.text, text) >= READD_SAME_LINE);
        if (matching.length === 0) return false;
        // Only words the user said after taking it back ask for it again.
        const latest = matching.reduce((at, old) => old.at > at ? old.at : at, "");
        return !(owner && owner.created_at > latest && lineCoverage(text, owner.text) >= READD_OWNER_ASKED);
      },
    };
  }

  get(botId: string, id: string): BotMemoryEntry | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_memories WHERE bot_id = ? AND id = ?").get(botId, id) as unknown as MemoryRow | undefined;
    return row ? toEntry(row) : undefined;
  }

  private remove(botId: string, id: string): void {
    this.core.db.prepare("DELETE FROM bot_memories WHERE bot_id = ? AND id = ?").run(botId, id);
  }

  /** Entries that count toward the notebook's limit: every topic but the archive. */
  private liveCount(botId: string): number {
    return (this.core.db.prepare("SELECT COUNT(*) AS count FROM bot_memories WHERE bot_id = ? AND topic != ?").get(botId, BOT_MEMORY_ARCHIVE_TOPIC) as { count: number }).count;
  }

  /**
   * Adds an entry. A full notebook makes room by dropping the oldest entry the Bot wrote; when every
   * entry is the user's, nothing is dropped and nothing is added (undefined).
   */
  private insert(botId: string, text: string, source: "bot" | "user", conversationId?: string, topic = BOT_MEMORY_MAIN_TOPIC): { entry: BotMemoryEntry; evicted?: BotMemoryEntry } | undefined {
    const timestamp = this.timestamp();
    const id = `m-${randomUUID().slice(0, 8)}`;
    let evicted: BotMemoryEntry | undefined;
    let full = false;
    this.core.transaction(() => {
      if (topic !== BOT_MEMORY_ARCHIVE_TOPIC && this.liveCount(botId) >= BOT_MEMORY_MAX_ENTRIES) {
        const oldest = this.core.db.prepare("SELECT * FROM bot_memories WHERE bot_id = ? AND source = 'bot' AND topic != ? ORDER BY updated_at ASC, rowid ASC LIMIT 1").get(botId, BOT_MEMORY_ARCHIVE_TOPIC) as unknown as MemoryRow | undefined;
        if (!oldest) { full = true; return; }
        evicted = toEntry(oldest);
        this.remove(botId, oldest.id);
      }
      this.core.db.prepare("INSERT INTO bot_memories (id, bot_id, text, source, conversation_id, topic, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, botId, text, source, conversationId ?? null, topic, timestamp, timestamp);
    });
    return full ? undefined : { entry: this.get(botId, id)!, ...(evicted ? { evicted } : {}) };
  }

  private rewrite(entry: BotMemoryEntry, text: string): BotMemoryEntry {
    this.core.db.prepare("UPDATE bot_memories SET text = ?, updated_at = ? WHERE id = ?").run(text, this.timestamp(entry.updatedAt), entry.id);
    return this.get(entry.botId, entry.id)!;
  }

  private relocate(entry: BotMemoryEntry, topic: string): BotMemoryEntry {
    this.core.db.prepare("UPDATE bot_memories SET topic = ?, updated_at = ? WHERE id = ?").run(topic, this.timestamp(entry.updatedAt), entry.id);
    return this.get(entry.botId, entry.id)!;
  }

  /** Drops the archive's oldest entries past its limit; the drops are part of the change that archived. */
  private trimArchive(botId: string): BotMemoryHistoryChange[] {
    const over = this.core.db.prepare("SELECT * FROM bot_memories WHERE bot_id = ? AND topic = ? ORDER BY updated_at DESC, rowid DESC LIMIT -1 OFFSET ?")
      .all(botId, BOT_MEMORY_ARCHIVE_TOPIC, BOT_MEMORY_ARCHIVE_MAX) as unknown as MemoryRow[];
    return over.map((row) => {
      this.remove(botId, row.id);
      return { op: "remove" as const, entry: toEntry(row), evicted: true as const };
    });
  }

  /** One history row for `changes` (none for no change); old rows past the limits go. */
  private record(botId: string, author: BotMemoryAuthor, changes: readonly BotMemoryHistoryChange[], conversationId?: string): string | undefined {
    if (changes.length === 0) return undefined;
    const id = `h-${randomUUID()}`;
    const at = this.now();
    this.core.db.prepare("INSERT INTO bot_memory_history (id, bot_id, at, author, conversation_id, changes_json) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, botId, at.toISOString(), author, conversationId ?? null, JSON.stringify(changes));
    const since = new Date(at.getTime() - BOT_MEMORY_HISTORY_DAYS * 86_400_000).toISOString();
    this.core.db.prepare(`
      DELETE FROM bot_memory_history WHERE bot_id = ? AND (at < ? OR seq <= (
        SELECT seq FROM bot_memory_history WHERE bot_id = ? ORDER BY seq DESC LIMIT 1 OFFSET ?
      ))
    `).run(botId, since, botId, BOT_MEMORY_HISTORY_MAX);
    return id;
  }

  /** Strictly later than `after`, so an undo can tell an entry changed since. */
  private timestamp(after?: string): string {
    const now = this.now().toISOString();
    return after && now <= after ? new Date(Date.parse(after) + 1).toISOString() : now;
  }
}

/** A topic name: "" for the notebook, "archive" for the archive, else one line of at most 40 characters. */
export function memoryTopic(value: unknown): string {
  if (value === undefined || value === null) return BOT_MEMORY_MAIN_TOPIC;
  if (typeof value !== "string") throw new Error("无效的主题");
  const topic = value.replace(/\s+/gu, " ").trim();
  if (topic.length > BOT_MEMORY_TOPIC_MAX) throw new Error(`主题名最多 ${BOT_MEMORY_TOPIC_MAX} 个字`);
  if (/[\u0000-\u001f\u007f/\\]/u.test(topic)) throw new Error("主题名不能含有斜杠或控制字符");
  return topic.toLowerCase() === BOT_MEMORY_ARCHIVE_TOPIC ? BOT_MEMORY_ARCHIVE_TOPIC : topic;
}

function entryText(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/gu, " ").trim().slice(0, BOT_MEMORY_ENTRY_MAX);
}

/** The same note told again: case and spacing do not make it new. */
function sameText(a: string, b: string): boolean {
  const key = (text: string) => text.replace(/\s+/gu, "").toLowerCase();
  return key(a) === key(b);
}

/** A line's letters and digits, lowercased: what two wordings of one line share. */
function lineKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** Its pairs of neighbouring characters, which work for Chinese and English alike. */
function bigrams(text: string): string[] {
  const chars = [...lineKey(text)];
  return chars.length < 2 ? chars : chars.slice(1).map((char, index) => chars[index] + char);
}

/** How alike two lines are, 0–1 (Dice over character pairs). */
export function lineSimilarity(a: string, b: string): number {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.length === 0 || right.length === 0) return 0;
  const pool = new Map<string, number>();
  for (const pair of right) pool.set(pair, (pool.get(pair) ?? 0) + 1);
  let shared = 0;
  for (const pair of left) {
    const count = pool.get(pair) ?? 0;
    if (count > 0) { shared += 1; pool.set(pair, count - 1); }
  }
  return (2 * shared) / (left.length + right.length);
}

/** Share of `line`'s character pairs that `words` hold. */
export function lineCoverage(line: string, words: string): number {
  const pairs = bigrams(line);
  if (pairs.length === 0) return 0;
  const held = new Set(bigrams(words));
  return pairs.filter((pair) => held.has(pair)).length / pairs.length;
}

function clipText(text: string): string {
  return text.length > 60 ? `${text.slice(0, 59)}…` : text;
}


function toEntry(row: MemoryRow): BotMemoryEntry {
  return {
    id: row.id, botId: row.bot_id, text: row.text, source: row.source,
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    ...(row.topic ? { topic: row.topic } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

/** The entry in `topic` ("" the notebook, which an entry marks by having no topic). */
function withTopic(entry: BotMemoryEntry, topic: string): BotMemoryEntry {
  const { topic: _topic, ...rest } = entry;
  return topic ? { ...rest, topic } : rest;
}

function toHistoryRow(row: HistoryRow): BotMemoryHistoryRow {
  let changes: BotMemoryHistoryChange[] = [];
  try {
    const parsed = JSON.parse(row.changes_json) as unknown;
    if (Array.isArray(parsed)) changes = parsed as BotMemoryHistoryChange[];
  } catch { /* an unreadable row lists no changes */ }
  return {
    id: row.id, botId: row.bot_id, at: row.at, author: row.author,
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
    changes,
    ...(row.undone_at ? { undoneAt: row.undone_at } : {}),
  };
}
