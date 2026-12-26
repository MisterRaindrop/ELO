// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Bot items in the Core database: a Bot makes and moves its own items from its conversations (through
// Moshi's MCP tools), and the user comments, moves and snoozes them from the window or the phone.
// Every write is one transaction that appends events; the item row keeps what lists read.
import { randomUUID } from "node:crypto";
import type { MessageAttachment } from "../../shared/bot-contracts";
import {
  BOT_ITEM_LIMITS,
  BOT_ITEM_SNOOZE_MAX_MS,
  botItemAskText,
  botItemEventId,
  botItemLinkKey,
  botItemQuestionView,
  formatBotItemNumber,
  isOpenBotItemStatus,
  parseBotItemAsk,
  parseBotItemEventId,
  parseMergeRequestRef,
  parsePullRequestRef,
  type BotItem,
  type BotItemBoardCompletion,
  type BotItemActor,
  type BotItemAsk,
  type BotItemChatKind,
  type BotItemErrorCode,
  type BotItemEvent,
  type BotItemEventKind,
  type BotItemLinkInput,
  type BotItemLinkView,
  type BotItemOwnerCommentInput,
  type BotItemOwnerSnoozeInput,
  type BotItemOwnerStatusInput,
  type BotItemShowRead,
  type BotItemsListRead,
  type BotItemStatus,
  type BotItemWaitReason,
  type BotItemWorkerState,
} from "../../shared/bot-items";
import type { ExecutionState, WaitingFor } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";

export class BotItemError extends Error {
  constructor(readonly code: BotItemErrorCode, message: string) {
    super(message);
    this.name = "BotItemError";
  }
}

export type BotItemBotActor = Extract<BotItemActor, { kind: "bot" }>;
export type BotItemOwnerActor = Extract<BotItemActor, { kind: "owner" }>;

/** What the store reads from the rest of Core to show an item: names, conversations, executions, tasks. */
interface ItemReferences {
  botIds: string[];
  conversationIds: string[];
  executionIds: string[];
  taskIds: string[];
}

export interface BotItemContext {
  batch?(refs: ItemReferences): BotItemContext;
  botName(botId: string): string | null;
  conversation(conversationId: string): { kind: BotItemChatKind; title: string | null } | undefined;
  execution(executionId: string): { goal: string; state: ExecutionState; waitingFor?: WaitingFor; botId: string } | undefined;
  task(taskId: string): { title: string; completed: boolean } | undefined;
}

/** Only the display fields used by item views. Thread titles must disappear
 * when either the thread or the parent conversation has been archived. */
export function coreItemContext(
  core: CoreDatabase,
  tasks: () => readonly { id: string; title: string; completed?: boolean; stage: string }[],
): BotItemContext {
  const batch = ({ botIds, conversationIds, executionIds, taskIds }: ItemReferences): BotItemContext => {
    const ids = (values: string[]) => JSON.stringify([...new Set(values)]);
    const bots = new Map((botIds.length ? core.db.prepare(`
      SELECT id, name FROM bots WHERE archived_at IS NULL AND id IN (SELECT value FROM json_each(?))
    `).all(ids(botIds)) : []).map((r) => [r.id, r.name as string]));
    const conversations = new Map((conversationIds.length ? core.db.prepare(`
      SELECT c.id, CASE WHEN c.parent_id IS NULL THEN c.kind ELSE 'thread' END AS kind,
        CASE WHEN c.parent_id IS NULL THEN c.name ELSE p.name || ' › ' || c.name END AS title
      FROM conversations c LEFT JOIN conversations p ON p.id = c.parent_id
      WHERE c.id IN (SELECT value FROM json_each(?)) AND c.archived_at IS NULL
        AND (c.parent_id IS NULL OR (p.id IS NOT NULL AND p.archived_at IS NULL))
    `).all(ids(conversationIds)) : []).map((r) => [r.id, { kind: r.kind as BotItemChatKind, title: r.title as string }]));
    const executions = new Map((executionIds.length ? core.db.prepare(`
      SELECT id, goal, state, waiting_for, bot_id FROM executions WHERE id IN (SELECT value FROM json_each(?))
    `).all(ids(executionIds)) : []).map((r) => [r.id, {
      goal: r.goal as string, state: r.state as ExecutionState, botId: r.bot_id as string,
      ...(r.waiting_for ? { waitingFor: r.waiting_for as WaitingFor } : {}),
    }]));
    const wanted = new Set(taskIds);
    const byId = new Map((wanted.size ? tasks() : []).filter((t) => wanted.has(t.id))
      .map((t) => [t.id, { title: t.title, completed: t.completed === true || t.stage === "done" }]));
    return {
      botName: (id) => bots.get(id) ?? null, conversation: (id) => conversations.get(id),
      execution: (id) => executions.get(id), task: (id) => byId.get(id),
    };
  };
  const empty: ItemReferences = { botIds: [], conversationIds: [], executionIds: [], taskIds: [] };
  return {
    batch,
    botName: (id) => batch({ ...empty, botIds: [id] }).botName(id),
    conversation: (id) => batch({ ...empty, conversationIds: [id] }).conversation(id),
    execution: (id) => batch({ ...empty, executionIds: [id] }).execution(id),
    task: (id) => batch({ ...empty, taskIds: [id] }).task(id),
  };
}

export interface BotItemAddInput {
  ownerBotId: string;
  conversationId: string;
  title: string;
  description?: string;
  doneMeans?: string;
  status?: "planned" | "working";
  links?: BotItemLinkInput[];
  /** Made by another Bot (or another conversation of this one). */
  madeBy?: { botId: string; conversationId: string };
}

export interface BotItemSetInput {
  title?: string;
  description?: string;
  doneMeans?: string;
  status?: BotItemStatus;
  /** With Waiting: what it waits on (one line). With Done: the result. */
  note?: string;
  /** With Waiting: what kind of thing it waits on. */
  waitReason?: BotItemWaitReason;
  /** With Canceled, which needs it. */
  reason?: string;
  /** With a status move: the Bot's comment. With Needs you it is the question. */
  comment?: string;
  /** With Needs you: question lines and their quick replies. */
  ask?: BotItemAsk;
}

/** What a write did. */
export interface BotItemWriteOutcome {
  uid: string;
  number: number;
  /** The event it wrote; null when nothing changed. */
  eventId: string | null;
  created?: true;
  unchanged?: true;
}

export interface BotItemsChange {
  uids: string[];
  conversationIds: string[];
}

interface ItemRow {
  uid: string;
  number: number;
  owner_bot_id: string;
  conversation_id: string;
  made_by: string | null;
  title: string;
  description: string | null;
  done_means: string | null;
  status: BotItemStatus;
  question_event: number | null;
  wait_event: number | null;
  close_note: string | null;
  snoozed_until: number | null;
  version: number;
  last_event_id: number;
  others_last_event_id: number;
  last_activity_at: number;
  created_at: number;
  updated_at: number;
  closed_at: number | null;
}

interface EventRow {
  id: number;
  item_uid: string;
  kind: BotItemEventKind;
  actor: string;
  data: string;
  created_at: number;
}

const CLOSED_IN_LIST = 100;

const TEXT_LIMITS = {
  title: BOT_ITEM_LIMITS.title,
  description: BOT_ITEM_LIMITS.description,
  doneMeans: BOT_ITEM_LIMITS.doneMeans,
  note: BOT_ITEM_LIMITS.text,
  text: BOT_ITEM_LIMITS.text,
} as const;

/** Longer text is refused, never cut: details belong in a linked file. */
function assertText(field: keyof typeof TEXT_LIMITS, value: string | undefined): void {
  const limit = TEXT_LIMITS[field];
  if (value !== undefined && value.length > limit) {
    throw new BotItemError("invalid_argument", `${field} is ${value.length} characters; the limit is ${limit}. Put the details in a file and link it.`);
  }
}

/** What a Waiting item waits on: one line, refused when missing or longer. */
function waitText(note: string | undefined, words: { missing: string; tooLong: string }): string {
  const text = note?.trim() ?? "";
  if (!text) throw new BotItemError("invalid_argument", words.missing);
  if (text.length > BOT_ITEM_LIMITS.wait || /[\r\n]/u.test(text)) throw new BotItemError("invalid_argument", words.tooLong);
  return text;
}

const BOT_WAIT_WORDS = {
  missing: "status waiting needs note: one line saying what it waits on (and waitReason: ci, review, deploy or other).",
  tooLong: `Keep the wait to one line (up to ${BOT_ITEM_LIMITS.wait} characters); put details in a comment.`,
};
const OWNER_WAIT_WORDS = { missing: "说一下在等什么。", tooLong: `在等什么写成一行，最多 ${BOT_ITEM_LIMITS.wait} 个字。` };

function workerState(state: ExecutionState | undefined): BotItemWorkerState {
  switch (state) {
    case undefined: return "missing";
    case "done": return "completed";
    case "failed": return "failed";
    case "cancelled": return "stopped";
    case "waiting_user":
    case "waiting_approval": return "waiting";
    default: return "working";
  }
}

/** Moshi's own actor for usage-limit waits. */
const USAGE_LIMIT_WHY = "usage_limit";
const USAGE_LIMIT_ACTOR: BotItemActor = { kind: "moshi", why: USAGE_LIMIT_WHY };

export class BotItemStore {
  private readonly listeners = new Set<(change: BotItemsChange) => void>();

  constructor(
    private readonly core: CoreDatabase,
    private readonly context: BotItemContext,
    private readonly now: () => number = () => Date.now(),
  ) {}

  onChange(listener: (change: BotItemsChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  // ---- Reads ---------------------------------------------------------------------------------

  get(uid: string): BotItem | undefined {
    const row = this.row(uid);
    return row ? this.view(row) : undefined;
  }

  /** An item a Bot names: `#12`, `12`, or its uid. */
  resolve(ref: { number: number } | { uid: string }): BotItem | undefined {
    const row = "uid" in ref
      ? this.row(ref.uid)
      : this.core.db.prepare("SELECT * FROM bot_items WHERE number = ?").get(ref.number) as ItemRow | undefined;
    return row ? this.view(row) : undefined;
  }

  /** These Bots' open items and their latest closed ones, with where the user last looked at each Bot's. */
  list(botIds: readonly string[]): BotItemsListRead {
    if (botIds.length === 0) return { items: [], seen: {} };
    const ids = JSON.stringify(botIds);
    const open = this.core.db.prepare(`SELECT * FROM bot_items WHERE owner_bot_id IN (SELECT value FROM json_each(?))
      AND status IN ('planned', 'working', 'waiting', 'needs_you') ORDER BY last_activity_at DESC`).all(ids) as unknown as ItemRow[];
    const closed = this.core.db.prepare(`SELECT * FROM bot_items WHERE owner_bot_id IN (SELECT value FROM json_each(?))
      AND status IN ('done', 'canceled') ORDER BY closed_at DESC, number DESC LIMIT ?`).all(ids, CLOSED_IN_LIST) as unknown as ItemRow[];
    const read = this.core.db.prepare("SELECT bot_id, event_id FROM bot_item_seen WHERE bot_id IN (SELECT value FROM json_each(?))").all(ids);
    const events = new Map(read.map((row) => [row.bot_id, row.event_id as number]));
    const seen = Object.fromEntries(botIds.map((botId) => [botId, botItemEventId(events.get(botId) ?? 0)]));
    return { items: this.views([...open, ...closed]), seen,
      boardCompletions: this.boardCompletions().filter((prompt) => prompt.source === "inline" && botIds.includes(prompt.botId)) };
  }

  /** Only the latest completion of a still-done item can ask about a live, unfinished board task. */
  boardCompletions(): BotItemBoardCompletion[] {
    const rows = this.core.db.prepare(`SELECT c.completion_event, c.task_id, i.uid, i.owner_bot_id, i.conversation_id,
      i.number, e.actor, e.created_at FROM bot_item_board_completions c
      JOIN bot_item_events e ON e.id = c.completion_event JOIN bot_items i ON i.uid = e.item_uid
      WHERE c.decision IS NULL AND i.status = 'done'
        AND e.id = (SELECT MAX(s.id) FROM bot_item_events s WHERE s.item_uid = i.uid AND s.kind = 'status')
      ORDER BY e.id DESC`).all() as Array<{ completion_event: number; task_id: string; uid: string; owner_bot_id: string;
        conversation_id: string; number: number; actor: string; created_at: number }>;
    return rows.flatMap((row) => {
      const task = this.context.task(row.task_id);
      if (!task || task.completed) return [];
      const actor = JSON.parse(row.actor) as BotItemActor;
      return [{ eventId: botItemEventId(row.completion_event), uid: row.uid, taskId: row.task_id, title: task.title,
        botId: row.owner_bot_id, conversationId: row.conversation_id, number: row.number, at: row.created_at,
        source: actor.kind === "owner" && actor.device === "desktop" ? "inline" as const : "activity" as const }];
    });
  }

  answerBoardCompletion(prompt: BotItemBoardCompletion, markDone: boolean): void {
    this.write([prompt.conversationId], () => {
      this.core.db.prepare(`UPDATE bot_item_board_completions SET decision = ?
        WHERE completion_event = ? AND task_id = ? AND decision IS NULL`)
        .run(markDone ? "mark_done" : "not_now", parseBotItemEventId(prompt.eventId)!, prompt.taskId);
      this.pendingUids.add(prompt.uid);
    });
  }

  /** Every Bot's open items: what Needs you reads. */
  openItems(): BotItem[] {
    return this.views(this.core.db.prepare("SELECT * FROM bot_items WHERE status IN ('planned', 'working', 'waiting', 'needs_you') ORDER BY last_activity_at DESC")
      .all() as unknown as ItemRow[]);
  }

  /** One Bot's items for its own tool: open ones, then the latest closed when asked for. */
  botItems(botId: string, options: { closed?: boolean; limit?: number } = {}): BotItem[] {
    const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
    const rows = this.core.db.prepare(`SELECT * FROM bot_items WHERE owner_bot_id = ? ${options.closed ? "" : "AND status IN ('planned', 'working', 'waiting', 'needs_you')"}
      ORDER BY CASE WHEN status IN ('done', 'canceled') THEN 1 ELSE 0 END, last_activity_at DESC LIMIT ?`).all(botId, limit) as unknown as ItemRow[];
    return this.views(rows);
  }

  /** The item and a page of its events, oldest first: the newest page, or the one before `before`. */
  show(uid: string, before?: string): BotItemShowRead {
    const row = this.requireRow(uid);
    const beforeId = parseBotItemEventId(before) ?? 0;
    const limit = BOT_ITEM_LIMITS.eventsPage;
    const rows = (this.core.db.prepare("SELECT * FROM bot_item_events WHERE item_uid = ? AND (? = 0 OR id < ?) ORDER BY id DESC LIMIT ?")
      .all(uid, beforeId, beforeId, limit + 1) as unknown as EventRow[]);
    const more = rows.length > limit;
    const events = rows.slice(0, limit).reverse().map(eventOf);
    return { item: this.view(row), events, ...(more && events[0] ? { earlierCursor: events[0].id } : {}) };
  }

  /** When the soonest snooze of an open item ends, after `now`; null when nothing is snoozed. */
  nextSnoozeEnd(now: number): number | null {
    const row = this.core.db.prepare(`SELECT MIN(snoozed_until) AS until FROM bot_items
      WHERE status IN ('planned', 'working', 'waiting', 'needs_you') AND snoozed_until > ?`).get(now) as { until: number | null } | undefined;
    return row?.until ?? null;
  }

  /**
   * Tells listeners about the open items whose snooze ended in (`after`, `upTo`]: nothing is written
   * (a snooze past its time is simply over), but lists and Needs you must read them again.
   */
  announceSnoozesEnded(after: number, upTo: number): void {
    const rows = this.core.db.prepare(`SELECT uid, conversation_id FROM bot_items
      WHERE status IN ('planned', 'working', 'waiting', 'needs_you') AND snoozed_until > ? AND snoozed_until <= ?`).all(after, upTo) as Array<{ uid: string; conversation_id: string }>;
    if (rows.length === 0) return;
    const change = { uids: rows.map((row) => row.uid), conversationIds: [...new Set(rows.map((row) => row.conversation_id))] };
    for (const listener of this.listeners) listener(change);
  }

  /** The user saw this Bot's items: changes up to now are no longer marked new. */
  markSeen(botId: string): void {
    const row = this.core.db.prepare("SELECT COALESCE(MAX(last_event_id), 0) AS id FROM bot_items WHERE owner_bot_id = ?").get(botId) as { id: number };
    this.core.db.prepare("INSERT INTO bot_item_seen (bot_id, event_id) VALUES (?, ?) ON CONFLICT (bot_id) DO UPDATE SET event_id = MAX(event_id, excluded.event_id)").run(botId, row.id);
  }

  // ---- A Bot's writes ------------------------------------------------------------------------

  add(input: BotItemAddInput, actor: BotItemBotActor): BotItemWriteOutcome {
    const title = input.title?.trim() ?? "";
    if (!title) throw new BotItemError("invalid_argument", "An item needs a title.");
    assertText("title", title);
    assertText("description", input.description);
    assertText("doneMeans", input.doneMeans);
    const links = uniqueLinks(input.links ?? []);
    if (links.length > BOT_ITEM_LIMITS.links) throw new BotItemError("invalid_argument", `An item takes up to ${BOT_ITEM_LIMITS.links} links.`);
    const status = input.status ?? "planned";
    if (status !== "planned" && status !== "working") throw new BotItemError("invalid_argument", "A new item starts planned or working.");
    return this.write([input.conversationId], () => {
      const uid = randomUUID();
      const now = this.now();
      const next = (this.core.db.prepare("SELECT COALESCE(MAX(number), 0) + 1 AS next FROM bot_items").get() as { next: number }).next;
      this.core.db.prepare(`INSERT INTO bot_items (uid, number, owner_bot_id, conversation_id, made_by, title, description, done_means, status,
        last_activity_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        uid, next, input.ownerBotId, input.conversationId, input.madeBy ? JSON.stringify(input.madeBy) : null, title,
        input.description?.trim() || null, input.doneMeans?.trim() || null, status, now, now, now,
      );
      const eventId = this.appendEvent(uid, "made", actor, {
        title, status,
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(input.doneMeans?.trim() ? { doneMeans: input.doneMeans.trim() } : {}),
        ...(links.length ? { links: links.map(botItemLinkKey) } : {}),
      }, now);
      this.insertLinks(uid, links, eventId);
      return { uid, number: next, eventId: botItemEventId(eventId), created: true as const };
    });
  }

  set(uid: string, changes: BotItemSetInput, actor: BotItemBotActor): BotItemWriteOutcome {
    assertSetInput(changes);
    // The comment sent with an ask is the ask's own words around its questions.
    const ask = changes.ask ? this.parseAsk({ ...changes.ask, context: changes.ask.context ?? changes.comment }) : undefined;
    return this.write([], () => {
      const item = this.requireRow(uid);
      this.requireOwnerWrite(item, actor, changes.status);
      const now = this.now();
      const waitNote = changes.status === "waiting" ? waitText(changes.note, BOT_WAIT_WORDS) : undefined;
      const waitReason = changes.waitReason ?? "other";
      // The user's open question never hides behind a quieter status.
      if (waitNote !== undefined && item.status === "needs_you") {
        throw new BotItemError("invalid_argument", `Item ${item.number} waits on the user's answer. It stays Needs you; put the wait in a comment.`);
      }
      const fields: Partial<Record<"title" | "description" | "doneMeans", { from: string | null; to: string | null }>> = {};
      for (const field of ["title", "description", "doneMeans"] as const) {
        const value = changes[field];
        const current = field === "title" ? item.title : field === "description" ? item.description : item.done_means;
        // An empty description or done-means clears it; a title is never empty.
        const to = value === undefined ? undefined : value.trim() === "" && field !== "title" ? null : value.trim();
        if (to !== undefined && to !== current) fields[field] = { from: current, to };
      }
      const edited = Object.keys(fields).length > 0;
      const commentText = changes.comment?.trim() ? changes.comment.trim() : undefined;
      const commentData = commentText !== undefined || ask
        ? (ask ? { text: botItemAskText(ask), ask } : { text: commentText! })
        : undefined;
      if (changes.status === "needs_you" && !commentData) {
        throw new BotItemError("invalid_argument", "status needs_you is a question: give comment (what you need from the user) or ask (questions with quick replies).");
      }
      // Asking again while Needs you is a new question, and Waiting on something new a new wait.
      const status = changes.status !== undefined && (
        changes.status !== item.status
        || (changes.status === "needs_you" && commentData !== undefined)
        || (waitNote !== undefined && (waitNote !== this.waitOf(item)?.text || waitReason !== this.waitOf(item)?.reason))
      ) ? changes.status : undefined;
      if (!edited && status === undefined && commentData === undefined) return { uid, number: item.number, eventId: null, unchanged: true as const };
      const closing = status === "done" || status === "canceled";
      const closeNote = (status === "canceled" ? changes.reason?.trim() : changes.note?.trim()) || null;
      const move = (question: number | null): number => {
        if (waitNote !== undefined) return this.moveToWait(item, waitReason, waitNote, actor, now);
        this.writeStatus(uid, status!, question, actor, now, closing ? closeNote : null);
        const note = closing ? closeNote : edited ? null : changes.note?.trim() || null;
        return this.appendEvent(uid, "status", actor, { from: item.status, to: status, ...(note ? { note } : {}) }, now);
      };
      // A reopen comes first, so the edits it allows read after it.
      const reopening = status !== undefined && !isOpenBotItemStatus(item.status);
      let eventId: number | null = reopening ? move(null) : null;
      if (edited) {
        const value = (field: "title" | "description" | "doneMeans", current: string | null): string | null => fields[field] ? fields[field]!.to : current;
        this.core.db.prepare("UPDATE bot_items SET title = ?, description = ?, done_means = ? WHERE uid = ?")
          .run(value("title", item.title) ?? item.title, value("description", item.description), value("doneMeans", item.done_means), uid);
        eventId = this.appendEvent(uid, "edited", actor, { fields }, now);
      }
      const comment = commentData === undefined ? null : this.appendEvent(uid, "commented", actor, commentData, now);
      eventId = comment ?? eventId;
      if (status !== undefined && !reopening) eventId = move(comment);
      this.touchConversation(item.conversation_id);
      return { uid, number: item.number, eventId: eventId === null ? null : botItemEventId(eventId) };
    });
  }

  /** The owning Bot's comment, or the Bot that made it for another one. Comments go on closed items too. */
  comment(uid: string, text: string, actor: BotItemBotActor): BotItemWriteOutcome {
    assertText("text", text);
    if (!text.trim()) throw new BotItemError("invalid_argument", "A comment needs its text.");
    return this.write([], () => {
      const item = this.requireRow(uid);
      const maker = this.madeBy(item)?.botId === actor.botId;
      if (actor.botId !== item.owner_bot_id && !maker) throw new BotItemError("not_owner", `Item ${item.number} belongs to another Bot. Read it, or ask its Bot.`);
      this.touchConversation(item.conversation_id);
      return { uid, number: item.number, eventId: botItemEventId(this.appendEvent(uid, "commented", actor, { text: text.trim() }, this.now())) };
    });
  }

  /** Links on an open item of the Bot's own. An execution its own Bot links picks a Waiting item back up. */
  link(uid: string, links: readonly BotItemLinkInput[], actor: BotItemBotActor): BotItemWriteOutcome {
    return this.write([], () => {
      const item = this.requireRow(uid);
      this.requireOwnerWrite(item, actor);
      const held = new Set(this.links(uid).map(botItemLinkKey));
      const fresh = uniqueLinks(links).filter((link) => !held.has(botItemLinkKey(link)));
      if (fresh.length === 0) return { uid, number: item.number, eventId: null, unchanged: true as const };
      if (held.size + fresh.length > BOT_ITEM_LIMITS.links) throw new BotItemError("invalid_argument", `An item takes up to ${BOT_ITEM_LIMITS.links} links.`);
      const now = this.now();
      let eventId = this.appendEvent(uid, "linked", actor, { links: fresh.map(botItemLinkKey) }, now);
      this.insertLinks(uid, fresh, eventId);
      if (item.status === "waiting" && fresh.some((link) => link.kind === "execution")) {
        this.writeStatus(uid, "working", null, actor, now);
        eventId = this.appendEvent(uid, "status", actor, { from: item.status, to: "working" }, now);
      }
      this.touchConversation(item.conversation_id);
      return { uid, number: item.number, eventId: botItemEventId(eventId) };
    });
  }

  // ---- Moshi's own notes (connectors) --------------------------------------------------------

  /**
   * Moshi's line on an item's activity, e.g. a comment or a failed check on its linked PR (`why`:
   * "github", "gitlab"). Goes on closed items too; refused when the item is gone.
   */
  noteFromMoshi(uid: string, why: string, text: string): string | null {
    const words = text.trim().slice(0, BOT_ITEM_LIMITS.text);
    if (!words) return null;
    return this.write([], () => {
      const item = this.row(uid);
      if (!item) return null;
      this.touchConversation(item.conversation_id);
      return botItemEventId(this.appendEvent(uid, "commented", { kind: "moshi", why: why.slice(0, 40) }, { text: words }, this.now()));
    });
  }

  // ---- The user's writes ---------------------------------------------------------------------

  /**
   * The user's comment. While the Bot asks, one not sent as plain is the answer and hands the item
   * back to the Bot (In progress). A comment brings a snoozed item back.
   */
  ownerComment(input: BotItemOwnerCommentInput, actor: BotItemOwnerActor): BotItemWriteOutcome & { answered: boolean } {
    const text = typeof input.text === "string" ? input.text.trim() : "";
    const attachments = input.attachments ?? [];
    assertText("text", text);
    if (!text && attachments.length === 0) throw new BotItemError("invalid_argument", "留言不能为空。");
    if (attachments.length > BOT_ITEM_LIMITS.attachments) throw new BotItemError("invalid_argument", `一条留言最多 ${BOT_ITEM_LIMITS.attachments} 个附件。`);
    return this.write([], () => {
      const item = this.requireRow(input.uid);
      if (input.requestId) {
        const made = this.core.db.prepare("SELECT id FROM bot_item_events WHERE item_uid = ? AND kind = 'commented' AND json_extract(data, '$.requestId') = ? LIMIT 1")
          .get(item.uid, input.requestId) as { id: number } | undefined;
        if (made) return { uid: item.uid, number: item.number, eventId: botItemEventId(made.id), answered: false };
      }
      const question = item.status === "needs_you" && item.question_event !== null ? this.botQuestion(item.question_event) : null;
      const answers = parseBotItemEventId(input.answers);
      if (question && answers !== null && answers !== question.id) {
        throw new BotItemError("item_changed", `事项 ${formatBotItemNumber(item.number)} 有了新的问题，请先看一下再回复。`);
      }
      const answering = question && !input.plain ? question : null;
      const now = this.now();
      const eventId = this.appendEvent(item.uid, "commented", actor, {
        text,
        ...(attachments.length ? { attachments: stripContext(attachments) } : {}),
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(answering ? { answers: botItemEventId(answering.id) } : {}),
        ...(input.plain ? { plain: true } : {}),
      }, now);
      this.endSnooze(item, actor, now);
      // A reply hands the item back to the Bot; a plain one leaves its question waiting.
      if (item.status === "needs_you" && !(question && input.plain)) {
        this.writeStatus(item.uid, "working", null, actor, now);
        this.appendEvent(item.uid, "status", actor, { from: item.status, to: "working", ...(answering ? { cause: "answer" } : {}) }, now);
      }
      this.touchConversation(item.conversation_id);
      return { uid: item.uid, number: item.number, eventId: botItemEventId(eventId), answered: answering !== null };
    });
  }

  /** One status for every item named, each its own event, in one transaction. A move brings a snoozed item back. */
  ownerStatus(input: BotItemOwnerStatusInput, actor: BotItemOwnerActor): { items: Array<{ uid: string; number: number; eventId: string | null; from: BotItemStatus }> } {
    assertText("note", input.reason);
    if (input.to === "canceled" && !input.reason?.trim()) throw new BotItemError("invalid_argument", "取消需要写原因。");
    const wait = input.to === "waiting" ? waitText(input.note, OWNER_WAIT_WORDS) : null;
    const reason = input.waitReason ?? "other";
    if (!Array.isArray(input.uids) || input.uids.length === 0 || input.uids.length > 200) throw new BotItemError("invalid_argument", "没有选中事项。");
    return this.write([], () => ({
      items: input.uids.map((uid) => {
        const item = this.requireRow(uid);
        const now = this.now();
        const current = this.waitOf(item);
        if (item.status === input.to && (wait === null || (wait === current?.text && reason === current.reason))) {
          return { uid, number: item.number, eventId: null, from: item.status };
        }
        this.endSnooze(item, actor, now);
        this.touchConversation(item.conversation_id);
        if (wait !== null) return { uid, number: item.number, eventId: botItemEventId(this.moveToWait(item, reason, wait, actor, now)), from: item.status };
        const closing = input.to === "done" || input.to === "canceled";
        const note = closing && input.reason?.trim() ? input.reason.trim() : null;
        this.writeStatus(uid, input.to, null, actor, now, note);
        const eventId = this.appendEvent(uid, "status", actor, { from: item.status, to: input.to, ...(note ? { note } : {}) }, now);
        return { uid, number: item.number, eventId: botItemEventId(eventId), from: item.status };
      }),
    }));
  }

  /**
   * Snoozes the items until a time, or brings them back; the Bot is not told. Refused when the Bot moved
   * an item after the user's view read it, so a new question is never hidden unseen.
   */
  ownerSnooze(input: BotItemOwnerSnoozeInput, actor: BotItemOwnerActor): { items: Array<{ uid: string; eventId: string | null }> } {
    const now = this.now();
    const { until } = input;
    if (until !== null && (typeof until !== "number" || !Number.isFinite(until) || until <= now || until > now + BOT_ITEM_SNOOZE_MAX_MS)) {
      throw new BotItemError("invalid_argument", "只能推迟到一年以内的将来某个时间。");
    }
    if (!Array.isArray(input.items) || input.items.length === 0 || input.items.length > 200) throw new BotItemError("invalid_argument", "没有选中事项。");
    return this.write([], () => ({
      items: input.items.map(({ uid, othersLastEventId }) => {
        const item = this.requireRow(uid);
        if (!isOpenBotItemStatus(item.status)) throw new BotItemError("item_closed", `事项 ${formatBotItemNumber(item.number)} 已经关闭。`);
        const seen = parseBotItemEventId(othersLastEventId) ?? 0;
        if (until !== null && this.core.db.prepare(`SELECT 1 FROM bot_item_events WHERE item_uid = ? AND id > ? AND kind = 'status'
          AND json_extract(actor, '$.kind') != 'owner' LIMIT 1`).get(uid, seen) !== undefined) {
          throw new BotItemError("item_changed", `事项 ${formatBotItemNumber(item.number)} 在你看过之后有了变化，请先看一下再推迟。`);
        }
        if (until === null && (item.snoozed_until === null || item.snoozed_until <= now)) return { uid, eventId: null };
        this.core.db.prepare("UPDATE bot_items SET snoozed_until = ? WHERE uid = ?").run(until, uid);
        const eventId = until === null ? this.appendEvent(uid, "unsnoozed", actor, {}, now) : this.appendEvent(uid, "snoozed", actor, { until }, now);
        this.touchConversation(item.conversation_id);
        return { uid, eventId: botItemEventId(eventId) };
      }),
    }));
  }

  // ---- Moshi's own usage-limit waits (bot-item-usage-limit-wait.ts) ----------------------------

  /** Open In progress or Waiting items with linked executions, by item. */
  executionLinkedItems(): Array<{ uid: string; executions: string[] }> {
    const rows = this.core.db.prepare(`SELECT i.uid AS uid, l.ref AS ref FROM bot_items i JOIN bot_item_links l ON l.item_uid = i.uid
      WHERE i.status IN ('working', 'waiting') AND l.kind = 'execution' ORDER BY i.uid, l.added_event`).all() as Array<{ uid: string; ref: string }>;
    const byItem = new Map<string, string[]>();
    for (const row of rows) byItem.set(row.uid, [...(byItem.get(row.uid) ?? []), row.ref]);
    return [...byItem].map(([uid, executions]) => ({ uid, executions }));
  }

  /** Items Waiting on Moshi's own usage-limit wait. */
  usageLimitWaitUids(): string[] {
    return (this.core.db.prepare(`SELECT i.uid AS uid FROM bot_items i JOIN bot_item_events e ON e.id = i.wait_event
      WHERE i.status = 'waiting' AND json_extract(e.actor, '$.kind') = 'moshi' AND json_extract(e.actor, '$.why') = ?`).all(USAGE_LIMIT_WHY) as Array<{ uid: string }>).map((row) => row.uid);
  }

  /**
   * Moshi's usage-limit wait: with `text`, an In progress item goes Waiting (reason other, the text
   * saying until when), or its wait's text follows; with null, an item on that wait goes back to In
   * progress. A wait the Bot or the user set is never touched. Returns the event written, if any.
   */
  usageLimitWait(uid: string, text: string | null): string | null {
    const item = this.row(uid);
    if (!item) return null;
    const ours = item.status === "waiting" && this.usageLimitWaitUids().includes(uid);
    if (text !== null && text.length > BOT_ITEM_LIMITS.wait) text = `${text.slice(0, BOT_ITEM_LIMITS.wait - 1)}…`;
    if (text !== null && (item.status === "working" || (ours && this.waitOf(item)?.text !== text))) {
      return this.write([item.conversation_id], () => botItemEventId(this.moveToWait(item, "other", text, USAGE_LIMIT_ACTOR, this.now())));
    }
    if (text === null && ours) {
      return this.write([item.conversation_id], () => {
        const now = this.now();
        this.writeStatus(uid, "working", null, USAGE_LIMIT_ACTOR, now);
        return botItemEventId(this.appendEvent(uid, "status", USAGE_LIMIT_ACTOR, { from: "waiting", to: "working", cause: "usage_limit_ended" }, now));
      });
    }
    return null;
  }

  // ---- Rows and events ----------------------------------------------------------------------

  private pendingConversations = new Set<string>();
  private pendingUids = new Set<string>();

  /** One transaction; listeners hear of it once it committed. */
  private write<T>(conversationIds: readonly string[], work: () => T): T {
    this.pendingConversations = new Set(conversationIds);
    this.pendingUids = new Set();
    const result = this.core.transaction(work);
    const change = { uids: [...this.pendingUids], conversationIds: [...this.pendingConversations] };
    if (change.uids.length || change.conversationIds.length) for (const listener of this.listeners) listener(change);
    return result;
  }

  private touchConversation(conversationId: string): void {
    this.pendingConversations.add(conversationId);
  }

  private row(uid: string): ItemRow | undefined {
    return this.core.db.prepare("SELECT * FROM bot_items WHERE uid = ?").get(uid) as ItemRow | undefined;
  }

  private requireRow(uid: string): ItemRow {
    const row = typeof uid === "string" ? this.row(uid) : undefined;
    if (!row) throw new BotItemError("not_found", "No such item.");
    return row;
  }

  private links(uid: string): BotItemLinkInput[] {
    return (this.core.db.prepare("SELECT kind, ref FROM bot_item_links WHERE item_uid = ? ORDER BY added_event, rowid").all(uid) as unknown as BotItemLinkInput[]);
  }

  private insertLinks(uid: string, links: readonly BotItemLinkInput[], eventId: number): void {
    const insert = this.core.db.prepare("INSERT INTO bot_item_links (item_uid, kind, ref, added_event) VALUES (?, ?, ?, ?) ON CONFLICT (item_uid, kind, ref) DO NOTHING");
    for (const link of links) insert.run(uid, link.kind, link.ref, eventId);
  }

  private appendEvent(uid: string, kind: BotItemEventKind, actor: BotItemActor, data: Record<string, unknown>, now: number): number {
    const result = this.core.db.prepare("INSERT INTO bot_item_events (item_uid, kind, actor, data, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(uid, kind, JSON.stringify(actor), JSON.stringify(data), now);
    const id = Number(result.lastInsertRowid);
    this.core.db.prepare(`UPDATE bot_items SET version = version + 1, last_event_id = ?, last_activity_at = ?, updated_at = ?,
      others_last_event_id = CASE WHEN ? THEN ? ELSE others_last_event_id END WHERE uid = ?`)
      .run(id, now, now, actor.kind !== "owner" ? 1 : 0, id, uid);
    this.pendingUids.add(uid);
    if (kind === "status" && data.to === "done") {
      const insert = this.core.db.prepare("INSERT OR IGNORE INTO bot_item_board_completions (completion_event, task_id) VALUES (?, ?)");
      for (const link of this.links(uid)) {
        if (link.kind !== "task") continue;
        const task = this.context.task(link.ref);
        if (task && !task.completed) insert.run(id, link.ref);
      }
    }
    return id;
  }

  private event(id: number): BotItemEvent | undefined {
    const row = this.core.db.prepare("SELECT * FROM bot_item_events WHERE id = ?").get(id) as EventRow | undefined;
    return row ? eventOf(row) : undefined;
  }

  /** The Bot's question event; the user's own Needs you move is no question to answer. */
  private botQuestion(eventId: number): { id: number; data: Record<string, unknown> } | null {
    const event = this.event(eventId);
    return event && event.actor.kind === "bot" ? { id: eventId, data: event.data } : null;
  }

  private madeBy(item: ItemRow): { botId: string; conversationId: string } | null {
    if (!item.made_by) return null;
    try {
      const value = JSON.parse(item.made_by) as { botId?: unknown; conversationId?: unknown };
      return typeof value.botId === "string" && typeof value.conversationId === "string" ? { botId: value.botId, conversationId: value.conversationId } : null;
    } catch {
      return null;
    }
  }

  private waitOf(item: ItemRow, events?: Map<number, BotItemEvent>): { reason: BotItemWaitReason; text: string; at: number } | null {
    if (item.status !== "waiting" || item.wait_event === null) return null;
    const event = events ? events.get(item.wait_event) : this.event(item.wait_event);
    const note = event?.data.note;
    if (!event || typeof note !== "string") return null;
    const reason = event.data.reason;
    return { reason: reason === "ci" || reason === "review" || reason === "deploy" ? reason : "other", text: note, at: event.at };
  }

  /** The owning Bot only, on an open item: every field and status write. `reopenTo` lets the Bot reopen its own closed item, unless the user canceled it. */
  private requireOwnerWrite(item: ItemRow, actor: BotItemBotActor, reopenTo?: BotItemStatus): void {
    if (actor.botId !== item.owner_bot_id) throw new BotItemError("not_owner", `Item ${item.number} belongs to another Bot. Read it, or ask its Bot.`);
    if (isOpenBotItemStatus(item.status)) return;
    if (reopenTo !== "planned" && reopenTo !== "working") {
      throw new BotItemError("item_closed", `Item ${item.number} is ${item.status === "done" ? "done" : "canceled"}; reopen it with status planned or working, or comment on it.`);
    }
    const last = this.core.db.prepare("SELECT actor FROM bot_item_events WHERE item_uid = ? AND kind = 'status' ORDER BY id DESC LIMIT 1").get(item.uid) as { actor: string } | undefined;
    if (item.status === "canceled" && last && (JSON.parse(last.actor) as BotItemActor).kind === "owner") {
      throw new BotItemError("item_closed", `The user canceled item ${item.number}; ask them on the item (item_comment) before reopening it.`);
    }
  }

  /** Status, keeping the question only while Needs you and the close note only while closed; any move ends a wait. A question or a close brings a snoozed item back. */
  private writeStatus(uid: string, status: BotItemStatus, question: number | null, actor: BotItemActor, now: number, closeNote: string | null = null): void {
    const closed = !isOpenBotItemStatus(status);
    if (closed || status === "needs_you") {
      const row = this.row(uid);
      if (row) this.endSnooze(row, actor, now);
    }
    this.core.db.prepare("UPDATE bot_items SET status = ?, question_event = ?, close_note = ?, closed_at = ?, wait_event = NULL WHERE uid = ?")
      .run(status, status === "needs_you" ? question : null, closed ? closeNote : null, closed ? now : null, uid);
  }

  private moveToWait(item: ItemRow, reason: BotItemWaitReason, note: string, actor: BotItemActor, now: number): number {
    this.writeStatus(item.uid, "waiting", null, actor, now);
    const eventId = this.appendEvent(item.uid, "status", actor, { from: item.status, to: "waiting", reason, note }, now);
    this.core.db.prepare("UPDATE bot_items SET wait_event = ? WHERE uid = ?").run(eventId, item.uid);
    return eventId;
  }

  /** Brings the item back from a snooze; one still running says in its activity that it ended early. */
  private endSnooze(item: Pick<ItemRow, "uid">, actor: BotItemActor, now: number): void {
    const row = this.core.db.prepare("SELECT snoozed_until FROM bot_items WHERE uid = ?").get(item.uid) as { snoozed_until: number | null } | undefined;
    const until = row?.snoozed_until ?? null;
    if (until === null) return;
    this.core.db.prepare("UPDATE bot_items SET snoozed_until = NULL WHERE uid = ?").run(item.uid);
    if (until > now) this.appendEvent(item.uid, "unsnoozed", actor, { early: true }, now);
  }

  private parseAsk(ask: BotItemAsk): BotItemAsk {
    try {
      return parseBotItemAsk(ask);
    } catch (error) {
      throw new BotItemError("invalid_argument", error instanceof Error ? error.message : String(error));
    }
  }

  private views(rows: ItemRow[]): BotItem[] {
    if (!rows.length) return [];
    const links = new Map<string, BotItemLinkInput[]>();
    const refs: ItemReferences = { botIds: [], conversationIds: [], executionIds: [], taskIds: [] };
    const linkRows = this.core.db.prepare(`SELECT item_uid, kind, ref FROM bot_item_links
      WHERE item_uid IN (SELECT value FROM json_each(?)) ORDER BY item_uid, added_event, rowid`)
      .all(JSON.stringify(rows.map((row) => row.uid))) as unknown as (BotItemLinkInput & { item_uid: string })[];
    for (const { item_uid, kind, ref } of linkRows) {
      const list = links.get(item_uid) ?? [];
      list.push({ kind, ref });
      links.set(item_uid, list);
      if (kind === "execution") refs.executionIds.push(ref);
      if (kind === "task") refs.taskIds.push(ref);
    }
    const ids: number[] = [];
    for (const row of rows) {
      refs.botIds.push(row.owner_bot_id);
      const maker = this.madeBy(row);
      if (maker) refs.botIds.push(maker.botId);
      refs.conversationIds.push(row.conversation_id);
      if (row.question_event !== null) ids.push(row.question_event);
      if (row.wait_event !== null) ids.push(row.wait_event);
    }
    const events = new Map<number, BotItemEvent>();
    if (ids.length) {
      const result = this.core.db.prepare("SELECT * FROM bot_item_events WHERE id IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(ids)) as unknown as EventRow[];
      for (const row of result) events.set(row.id, eventOf(row));
    }
    const context = this.context.batch?.(refs) ?? this.context;
    return rows.map((row) => this.view(row, context, links.get(row.uid) ?? [], events));
  }

  private view(row: ItemRow, context = this.context, links = this.links(row.uid), events?: Map<number, BotItemEvent>): BotItem {
    const conversation = context.conversation(row.conversation_id);
    const madeBy = this.madeBy(row);
    const questionEvent = row.status === "needs_you" && row.question_event !== null ? (events ? events.get(row.question_event) : this.event(row.question_event)) : undefined;
    return {
      uid: row.uid,
      number: row.number,
      owner: { botId: row.owner_bot_id, name: context.botName(row.owner_bot_id) },
      title: row.title,
      description: row.description,
      doneMeans: row.done_means,
      status: row.status,
      chat: conversation
        ? { id: row.conversation_id, kind: conversation.kind, title: conversation.title }
        : { id: row.conversation_id, kind: "direct", title: null, gone: true },
      madeBy: madeBy ? { ...madeBy, name: context.botName(madeBy.botId) } : null,
      question: questionEvent ? botItemQuestionView(questionEvent.id, questionEvent.data) : null,
      closeNote: row.close_note,
      wait: this.waitOf(row, events),
      links: links.map((link) => this.linkView(link, context)),
      version: row.version,
      lastEventId: botItemEventId(row.last_event_id),
      othersLastEventId: botItemEventId(row.others_last_event_id),
      snoozedUntil: row.snoozed_until,
      lastActivityAt: row.last_activity_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      closedAt: row.closed_at,
    };
  }

  private linkView(link: BotItemLinkInput, context: BotItemContext): BotItemLinkView {
    switch (link.kind) {
      case "execution": {
        const execution = context.execution(link.ref);
        return { kind: "execution", ref: link.ref, title: execution ? clip(execution.goal, 120) : null, state: workerState(execution?.state) };
      }
      case "task": {
        const task = context.task(link.ref);
        return { kind: "task", ref: link.ref, title: task?.title ?? null, completed: task?.completed ?? false };
      }
      case "pr": {
        const pr = parsePullRequestRef(link.ref);
        return pr ? { kind: "pr", ref: `${pr.repo}#${pr.number}`, url: pr.url, repo: pr.repo, number: pr.number } : { kind: "url", ref: link.ref };
      }
      case "mr": {
        const mr = parseMergeRequestRef(link.ref);
        return mr ? { kind: "mr", ref: `${mr.project}!${mr.number}`, url: mr.url, project: mr.project, number: mr.number } : { kind: "url", ref: link.ref };
      }
      case "url": return { kind: "url", ref: link.ref };
      case "file": return { kind: "file", ref: link.ref };
    }
  }
}

function eventOf(row: EventRow): BotItemEvent {
  return { id: botItemEventId(row.id), kind: row.kind, actor: JSON.parse(row.actor) as BotItemActor, data: JSON.parse(row.data) as Record<string, unknown>, at: row.created_at };
}

function uniqueLinks(links: readonly BotItemLinkInput[]): BotItemLinkInput[] {
  const seen = new Set<string>();
  return links.filter((link) => {
    const key = botItemLinkKey(link);
    return seen.has(key) ? false : (seen.add(key), true);
  });
}

/** What a comment keeps of its attachments: a file's text stays (the Bot reads it), capped as messages are. */
function stripContext(attachments: readonly MessageAttachment[]): MessageAttachment[] {
  return attachments.map((attachment) => ({
    kind: attachment.kind,
    id: attachment.id,
    label: attachment.label,
    ...(attachment.context ? { context: attachment.context.slice(0, 64_000) } : {}),
  }));
}

function clip(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** What `set` refuses from its input alone, before reading the item. */
function assertSetInput(changes: BotItemSetInput): void {
  assertText("title", changes.title);
  assertText("description", changes.description);
  assertText("doneMeans", changes.doneMeans);
  assertText("note", changes.note);
  assertText("note", changes.reason);
  assertText("text", changes.comment);
  if (changes.status === "canceled" && !changes.reason?.trim()) throw new BotItemError("invalid_argument", "Canceling needs a reason.");
  if (changes.reason !== undefined && changes.status !== "canceled") throw new BotItemError("invalid_argument", "reason goes with status canceled.");
  if (changes.status === "waiting") waitText(changes.note, BOT_WAIT_WORDS);
  if (changes.waitReason !== undefined && changes.status !== "waiting") throw new BotItemError("invalid_argument", "waitReason goes with status waiting.");
  if (changes.ask !== undefined && changes.status !== "needs_you") throw new BotItemError("invalid_argument", "ask goes with status needs_you.");
  if (changes.comment !== undefined && changes.status === undefined) throw new BotItemError("invalid_argument", "comment goes with status; otherwise use item_comment.");
  if (changes.title !== undefined && !changes.title.trim()) throw new BotItemError("invalid_argument", "An item needs a title.");
}
