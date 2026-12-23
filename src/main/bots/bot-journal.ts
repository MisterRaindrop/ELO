// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// The journal Moshi keeps for a Bot: one line each time it finishes a piece of work, with the pull
// and merge requests the work links to. No model writes it and no Bot needs to, so finished work stays
// findable after it leaves the notebook. Today a finished piece of work is a completed execution;
// Bot work items are journaled as they close (`watchItemsForJournal`).
import { randomUUID } from "node:crypto";
import type { BotItem } from "../../shared/bot-items";
import type { BotJournalEntry, BotJournalLink } from "../../shared/bot-core-contracts";
import type { ExecutionRecord, WorkItemOutcome } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";

/** How far back the first pass after a start looks, so work that finished just before a quit counts. */
export const JOURNAL_FIRST_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Links kept per line. */
export const JOURNAL_LINKS_PER_ENTRY = 8;

/** What a finished piece of work tells the journal. */
export interface JournalInput {
  botId: string;
  /** What finished: an execution, a work item, …; each is journaled once. */
  source: { kind: string; id: string };
  title: string;
  outcome?: string;
  links?: readonly BotJournalLink[];
  /** Text the work ended with; its pull and merge request links are added to `links`. */
  text?: string;
  conversationId?: string;
  finishedAt: string | Date;
}

interface JournalRow {
  id: string;
  bot_id: string;
  source_kind: string;
  source_id: string;
  title: string;
  outcome: string;
  links_json: string;
  conversation_id: string | null;
  finished_at: string;
}

export class BotJournalStore {
  constructor(private readonly core: CoreDatabase, private readonly now: () => Date = () => new Date()) {}

  /** Adds the line for a finished piece of work; undefined when that work was journaled already. */
  record(input: JournalInput): BotJournalEntry | undefined {
    const title = oneLine(input.title).slice(0, 300) || "（没有标题）";
    const links = mergeLinks(input.links ?? [], input.text ? reviewLinks(input.text) : []);
    const finishedAt = typeof input.finishedAt === "string" ? input.finishedAt : input.finishedAt.toISOString();
    const id = `j-${randomUUID()}`;
    const result = this.core.db.prepare(`
      INSERT OR IGNORE INTO bot_journal (id, bot_id, source_kind, source_id, title, outcome, links_json, conversation_id, finished_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, input.botId, input.source.kind.slice(0, 32), input.source.id.slice(0, 200), title, oneLine(input.outcome ?? "").slice(0, 600),
      JSON.stringify(links), input.conversationId ?? null, finishedAt, this.now().toISOString());
    if (Number(result.changes) === 0) return undefined;
    return toEntry(this.core.db.prepare("SELECT * FROM bot_journal WHERE id = ?").get(id) as unknown as JournalRow);
  }

  /** Newest first; `before` is the id of the last line of the previous page. */
  list(botId: string, options: { limit?: number; before?: string } = {}): BotJournalEntry[] {
    const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50) || 50, 1), 200);
    const cursor = options.before
      ? this.core.db.prepare("SELECT finished_at, seq FROM bot_journal WHERE bot_id = ? AND id = ?").get(botId, options.before) as { finished_at: string; seq: number } | undefined
      : undefined;
    const rows = cursor
      ? this.core.db.prepare("SELECT * FROM bot_journal WHERE bot_id = ? AND (finished_at < ? OR (finished_at = ? AND seq < ?)) ORDER BY finished_at DESC, seq DESC LIMIT ?")
        .all(botId, cursor.finished_at, cursor.finished_at, cursor.seq, limit)
      : this.core.db.prepare("SELECT * FROM bot_journal WHERE bot_id = ? ORDER BY finished_at DESC, seq DESC LIMIT ?").all(botId, limit);
    return (rows as unknown as JournalRow[]).map(toEntry);
  }

  /** The latest lines as a brain call reads them, newest first. */
  recentLines(botId: string, count = 5): string[] {
    return this.list(botId, { limit: count }).map(journalLine);
  }
}

/** "11-20 · 修好登录页 · 完成 · owner/repo#12". */
export function journalLine(entry: BotJournalEntry): string {
  const date = entry.finishedAt.slice(5, 10);
  return [date, entry.title, entry.outcome, ...entry.links.map((link) => link.ref)].filter(Boolean).join(" · ");
}

const GITHUB_PR = /https?:\/\/[^\s/<>()"'`]+\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/giu;
const GITLAB_MR = /https?:\/\/[^\s/<>()"'`]+\/((?:[\w.-]+\/)+?[\w.-]+)\/-\/merge_requests\/(\d+)/giu;

/** Pull requests (GitHub and its kin) and merge requests (GitLab) named in `text`, once each, in order. */
export function reviewLinks(text: string): BotJournalLink[] {
  const found: Array<BotJournalLink & { at: number }> = [];
  for (const match of text.matchAll(GITHUB_PR)) {
    found.push({ kind: "pr", url: match[0], ref: `${match[1]}/${match[2]}#${match[3]}`, at: match.index ?? 0 });
  }
  for (const match of text.matchAll(GITLAB_MR)) {
    found.push({ kind: "mr", url: match[0], ref: `${match[1]}!${match[2]}`, at: match.index ?? 0 });
  }
  return mergeLinks([], found.sort((a, b) => a.at - b.at).map(({ at: _at, ...link }) => link));
}

function mergeLinks(first: readonly BotJournalLink[], second: readonly BotJournalLink[]): BotJournalLink[] {
  const byUrl = new Map<string, BotJournalLink>();
  for (const link of [...first, ...second]) {
    const url = link.url.replace(/[.,;:!?)\]}'"]+$/u, "");
    if (!byUrl.has(url.toLowerCase())) byUrl.set(url.toLowerCase(), { ...link, url });
  }
  return [...byUrl.values()].slice(0, JOURNAL_LINKS_PER_ENTRY);
}

const outcomeLabels: Record<WorkItemOutcome, string> = {
  succeeded: "完成", not_reproduced: "未复现", insufficient_environment: "条件不足", blocked: "受阻", skipped: "跳过", failed: "失败",
};

/** The journal line a finished execution makes: only work that completed, never a chat reply. */
export function journalFromExecution(execution: ExecutionRecord): JournalInput | undefined {
  if (execution.state !== "done" || execution.mode === "chat") return undefined;
  const items = execution.workItems ?? [];
  const outcomes = new Map<string, number>();
  for (const item of items) {
    const label = item.outcome ? outcomeLabels[item.outcome] : item.state === "done" ? "完成" : undefined;
    if (label) outcomes.set(label, (outcomes.get(label) ?? 0) + 1);
  }
  const outcome = items.length > 1
    ? `${items.length} 项：${[...outcomes].map(([label, count]) => `${count} ${label}`).join("、")}`
    : [...outcomes.keys()][0] ?? "完成";
  const title = oneLine(execution.goal.split("\n").find((line) => line.trim()) ?? execution.goal);
  return {
    botId: execution.botId,
    source: { kind: "execution", id: execution.id },
    title: title.length > 200 ? `${title.slice(0, 199)}…` : title,
    outcome,
    text: [execution.lastReply ?? "", ...items.map((item) => item.result ?? "")].join("\n"),
    conversationId: execution.conversationId,
    finishedAt: execution.finishedAt ?? execution.updatedAt,
  };
}

/**
 * Journals each execution as it completes, and on start the ones that completed in the last day,
 * once each. Returns the unsubscribe.
 */
export function watchExecutionsForJournal(
  executions: { onChange(listener: (execution: ExecutionRecord) => void): () => void; list(options: { limit?: number }): ExecutionRecord[] },
  journal: Pick<BotJournalStore, "record">,
  options: { now?: () => number; onRecorded?: (entry: BotJournalEntry) => void } = {},
): () => void {
  const now = options.now ?? Date.now;
  const add = (execution: ExecutionRecord): void => {
    const input = journalFromExecution(execution);
    if (!input) return;
    try {
      const entry = journal.record(input);
      if (entry) options.onRecorded?.(entry);
    } catch (error) {
      console.warn("[bots] could not write the journal", error);
    }
  };
  const since = new Date(now() - JOURNAL_FIRST_LOOKBACK_MS).toISOString();
  for (const execution of executions.list({ limit: 500 }).reverse()) {
    if ((execution.finishedAt ?? execution.updatedAt) >= since) add(execution);
  }
  return executions.onChange(add);
}

/** For Bot work items: journals an item that closed. `status` is how it closed ("done", "canceled", …). */
export function journalClosedItem(
  journal: Pick<BotJournalStore, "record">,
  item: { botId: string; id: string; title: string; status: string; links?: readonly BotJournalLink[]; text?: string; closedAt: string | Date; conversationId?: string },
): BotJournalEntry | undefined {
  return journal.record({
    botId: item.botId, source: { kind: "item", id: item.id }, title: item.title, outcome: item.status,
    ...(item.links ? { links: item.links } : {}), ...(item.text ? { text: item.text } : {}),
    ...(item.conversationId ? { conversationId: item.conversationId } : {}), finishedAt: item.closedAt,
  });
}

/**
 * Journals each Bot item as it closes (done or canceled), with its pull and merge requests and its
 * close note, once per item. Returns the unsubscribe.
 */
export function watchItemsForJournal(
  items: { onChange(listener: (change: { uids: string[] }) => void): () => void; get(uid: string): BotItem | undefined },
  journal: Pick<BotJournalStore, "record">,
): () => void {
  return items.onChange((change) => {
    for (const uid of change.uids) {
      const item = items.get(uid);
      if (!item || item.closedAt === null || (item.status !== "done" && item.status !== "canceled")) continue;
      const links: BotJournalLink[] = item.links.flatMap((link) => link.kind === "pr" || link.kind === "mr" ? [{ kind: link.kind, url: link.url, ref: link.ref }] : []);
      try {
        journalClosedItem(journal, {
          botId: item.owner.botId, id: item.uid, title: item.title, status: item.status, links,
          ...(item.closeNote ? { text: item.closeNote } : {}), closedAt: new Date(item.closedAt), conversationId: item.chat.id,
        });
      } catch (error) {
        console.warn("[bots] could not write the journal", error);
      }
    }
  });
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

function toEntry(row: JournalRow): BotJournalEntry {
  let links: BotJournalLink[] = [];
  try {
    const parsed = JSON.parse(row.links_json) as unknown;
    if (Array.isArray(parsed)) links = parsed as BotJournalLink[];
  } catch { /* a line with unreadable links shows none */ }
  return {
    id: row.id, botId: row.bot_id, source: { kind: row.source_kind, id: row.source_id }, title: row.title, outcome: row.outcome, links,
    ...(row.conversation_id ? { conversationId: row.conversation_id } : {}), finishedAt: row.finished_at,
  };
}
