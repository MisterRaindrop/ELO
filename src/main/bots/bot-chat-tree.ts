// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Builds a Bot's chats with their workers (`bot:chat-tree`): its single chat, the groups it is in and
// the task threads under them, each with the Agent executions the Bot started there. Read at request
// time from the conversations and executions; finished workers come a page at a time.
import type { BotConversationRecord, BotMessageRecord, BotRecord } from "../../shared/bot-contracts";
import {
  CHAT_TREE_CAPS,
  mergeShownFinished,
  orderBotChats,
  type BotChatTreeChat,
  type BotChatTreeCursor,
  type BotChatTreeRead,
  type BotChatTreeWorker,
} from "../../shared/bot-chat-tree";
import { terminalExecutionStates, type ExecutionRecord } from "../../shared/execution-contracts";
import type { CoreDatabase } from "../core/database";

export interface BotChatTreeDeps {
  core: CoreDatabase;
  bots: {
    getBot(id: string): BotRecord | undefined;
    snapshot(): { conversations: BotConversationRecord[] };
    threads(parentId: string): Array<{ id: string; taskId: string; title: string; reviewState?: "queued" | "closed"; updatedAt: string }>;
    messages(conversationId: string, options?: { limit?: number }): BotMessageRecord[];
  };
  executions: { get(id: string): ExecutionRecord | undefined };
  /** Bots writing a chat reply right now. */
  replying(): ReadonlyArray<{ conversationId: string; botId: string }>;
}

export type BotChatTreeRequest = {
  botId: string;
  /** Only this chat, with the next page of its finished workers after `finishedAfter`. */
  chatId?: string;
  finishedAfter?: BotChatTreeCursor;
  /** Chats whose name or last message, and workers whose goal, contain this. */
  query?: string;
};

/** Running workers read per chat; a Bot rarely has more at once. */
const RUNNING_READ = 50;
/** Matching workers a search lists per chat. */
const SEARCH_WORKERS = 20;
const TITLE_MAX = 120;
const LINE_MAX = 160;

type ChatFacts = Omit<BotChatTreeChat, "running" | "runningTotal" | "finished" | "finishedTotal" | "failedTotal">;

function ms(value: string | undefined): number {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : 0;
}

function line(text: string | undefined, max: number): string | undefined {
  const first = (text ?? "").split("\n").map((part) => part.trim()).find(Boolean);
  if (!first) return undefined;
  return first.length > max ? `${first.slice(0, max - 1)}…` : first;
}

/** One execution as a worker row. */
export function workerOf(execution: ExecutionRecord, automation?: string): BotChatTreeWorker {
  const state = ((): Pick<BotChatTreeWorker, "state" | "queued" | "waitingFor"> => {
    switch (execution.state) {
      case "queued": return { state: "running", queued: true };
      case "understanding":
      case "running":
      case "verifying": return { state: "running" };
      case "reconnecting": return { state: "unreachable" };
      case "waiting_approval": return { state: "needs-you", waitingFor: "approval" };
      case "waiting_user": return { state: "needs-you", waitingFor: execution.waitingFor ?? "question" };
      case "done": return { state: "done" };
      case "failed": return { state: "failed" };
      case "cancelled": return { state: "stopped" };
    }
  })();
  const summary = execution.state === "failed" || execution.state === "cancelled"
    ? line(execution.failure, LINE_MAX) ?? line(execution.lastReply, LINE_MAX)
    : line(execution.lastReply, LINE_MAX);
  const settledAt = ms(execution.finishedAt);
  return {
    key: execution.id,
    title: line(execution.goal, TITLE_MAX) ?? "Agent 任务",
    ...state,
    startedAt: ms(execution.startedAt) || ms(execution.createdAt),
    ...(settledAt ? { settledAt } : {}),
    ...(execution.agent ? { agent: execution.agent } : {}),
    hostId: execution.hostId,
    ...(execution.transport !== "native" && execution.target ? { target: execution.target } : {}),
    ...(execution.sessionId ? { sessionId: execution.sessionId } : {}),
    transport: execution.transport === "native" ? "native" : "tmux",
    ...(execution.worktree?.branch ? { branch: execution.worktree.branch } : {}),
    ...(automation ? { automation } : {}),
    ...(execution.mode === "chat" ? { chat: true as const } : {}),
    ...(summary ? { summary } : {}),
  };
}

const TERMINAL = terminalExecutionStates.map((state) => `'${state}'`).join(", ");

export class BotChatTree {
  constructor(private readonly deps: BotChatTreeDeps) {}

  read(request: BotChatTreeRequest): BotChatTreeRead {
    const bot = this.deps.bots.getBot(request.botId);
    if (!bot) throw new Error("Bot 不存在");
    const query = request.query?.trim() ?? "";
    let chats = this.chatFacts(bot.id);
    if (request.chatId) chats = chats.filter((chat) => chat.chatId === request.chatId);
    if (!query) {
      return {
        chats: orderBotChats(chats.map((chat) => this.withWorkers(bot.id, chat, request.chatId ? request.finishedAfter : undefined))),
      };
    }
    // A search: chats by their own words, and workers by their goal.
    const folded = query.toLocaleLowerCase();
    const found: BotChatTreeChat[] = [];
    const matches: NonNullable<BotChatTreeRead["matches"]> = [];
    for (const facts of chats) {
      const own = [facts.title, facts.parentTitle, facts.preview].some((text) => text?.toLocaleLowerCase().includes(folded));
      const workers = this.searchWorkers(bot.id, facts.chatId, query);
      if (!own && workers.length === 0) continue;
      const chat = this.withWorkers(bot.id, facts);
      const shownRunning = new Set(chat.running.map((worker) => worker.key));
      const additionalRunning = workers.filter((worker) => worker.settledAt === undefined && !shownRunning.has(worker.key));
      const matchingFinished = workers.filter((worker) => worker.settledAt !== undefined);
      if (own) {
        found.push({
          ...chat,
          running: [...chat.running, ...additionalRunning],
          finished: mergeShownFinished(chat.finished, matchingFinished),
        });
        matches.push({ chatId: chat.chatId, workerKeys: null });
        continue;
      }
      const keys = new Set(workers.map((worker) => worker.key));
      found.push({
        ...chat,
        running: [...chat.running.filter((worker) => keys.has(worker.key)), ...additionalRunning],
        finished: matchingFinished,
      });
      matches.push({ chatId: chat.chatId, workerKeys: [...keys] });
    }
    const ordered = orderBotChats(found);
    const rank = new Map(ordered.map((chat, index) => [chat.chatId, index]));
    return { chats: ordered, matches: matches.sort((a, b) => (rank.get(a.chatId) ?? 0) - (rank.get(b.chatId) ?? 0)) };
  }

  /** The Bot's chats before their workers are placed. */
  private chatFacts(botId: string): ChatFacts[] {
    const replying = new Set(this.deps.replying().filter((entry) => entry.botId === botId).map((entry) => entry.conversationId));
    const asking = this.needsYouChats(botId);
    const live = (id: string): ChatFacts["live"] => (replying.has(id) ? "replying" : asking.has(id) ? "needs-you" : "idle");
    const own = this.deps.bots.snapshot().conversations.filter((conversation) => !conversation.parentId && conversation.memberIds.includes(botId));
    const chats: ChatFacts[] = [];
    for (const conversation of own) {
      const preview = line(conversation.lastMessage?.text, LINE_MAX);
      chats.push({
        chatId: conversation.id,
        title: conversation.name,
        origin: conversation.kind === "group" ? "group" : "direct",
        live: live(conversation.id),
        lastActiveAt: Math.max(ms(conversation.lastMessage?.createdAt), ms(conversation.updatedAt)),
        closed: false,
        ...(preview ? { preview } : {}),
      });
      for (const thread of this.deps.bots.threads(conversation.id)) {
        const last = this.deps.bots.messages(thread.id, { limit: 1 }).at(-1);
        const threadPreview = line(last?.text, LINE_MAX);
        chats.push({
          chatId: thread.id,
          title: thread.title,
          origin: "thread",
          parentId: conversation.id,
          parentTitle: conversation.name,
          ...(thread.taskId ? { taskId: thread.taskId } : {}),
          live: live(thread.id),
          lastActiveAt: Math.max(ms(last?.createdAt), ms(thread.updatedAt)),
          closed: thread.reviewState === "closed",
          ...(threadPreview ? { preview: threadPreview } : {}),
        });
      }
    }
    return chats;
  }

  /** Chats where the Bot has an open item waiting on the user. */
  private needsYouChats(botId: string): Set<string> {
    const rows = this.deps.core.db.prepare("SELECT DISTINCT conversation_id FROM bot_items WHERE owner_bot_id = ? AND status = 'needs_you'")
      .all(botId) as Array<{ conversation_id: string }>;
    return new Set(rows.map((row) => row.conversation_id));
  }

  private withWorkers(botId: string, facts: ChatFacts, finishedAfter?: BotChatTreeCursor): BotChatTreeChat {
    const { db } = this.deps.core;
    const runningIds = db.prepare(`SELECT id FROM executions WHERE bot_id = ? AND conversation_id = ? AND state NOT IN (${TERMINAL})
      ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(botId, facts.chatId, RUNNING_READ) as Array<{ id: string }>;
    const runningTotal = (db.prepare(`SELECT COUNT(*) AS n FROM executions WHERE bot_id = ? AND conversation_id = ? AND state NOT IN (${TERMINAL})`)
      .get(botId, facts.chatId) as { n: number }).n;
    // A chat turn with a linked session is history once it ends; supervised work stays listed.
    const settled = "COALESCE(finished_at, updated_at)";
    const after = finishedAfter ? new Date(finishedAfter.at).toISOString() : undefined;
    const finishedIds = db.prepare(`SELECT id FROM executions WHERE bot_id = ? AND conversation_id = ? AND state IN (${TERMINAL}) AND mode != 'chat'
      ${after ? `AND (${settled} < ? OR (${settled} = ? AND id < ?))` : ""} ORDER BY ${settled} DESC, id DESC LIMIT ?`)
      .all(botId, facts.chatId, ...(after ? [after, after, finishedAfter!.key] : []), CHAT_TREE_CAPS.step) as Array<{ id: string }>;
    const totals = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(CASE WHEN state = 'failed' THEN 1 ELSE 0 END), 0) AS failed FROM executions
      WHERE bot_id = ? AND conversation_id = ? AND state IN (${TERMINAL}) AND mode != 'chat'`).get(botId, facts.chatId) as { n: number; failed: number };
    const ids = [...runningIds, ...finishedIds].map((row) => row.id);
    const automations = this.automationNames(ids);
    const workers = ids.map((id) => this.deps.executions.get(id)).filter((execution): execution is ExecutionRecord => execution !== undefined)
      .map((execution) => workerOf(execution, automations.get(execution.id)));
    const running = workers.filter((worker) => worker.settledAt === undefined)
      .sort((a, b) => Number(b.state === "needs-you") - Number(a.state === "needs-you") || b.startedAt - a.startedAt);
    const finished = workers.filter((worker) => worker.settledAt !== undefined);
    const latest = Math.max(0, ...workers.map((worker) => worker.settledAt ?? worker.startedAt));
    return {
      ...facts,
      lastActiveAt: Math.max(facts.lastActiveAt, latest),
      live: facts.live === "idle" && running.some((worker) => worker.state === "needs-you") ? "needs-you" : facts.live,
      running,
      runningTotal,
      finished,
      finishedTotal: totals.n,
      failedTotal: totals.failed,
    };
  }

  private searchWorkers(botId: string, chatId: string, query: string): BotChatTreeWorker[] {
    const pattern = `%${query.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`;
    const rows = this.deps.core.db.prepare(`SELECT id FROM executions WHERE bot_id = ? AND conversation_id = ? AND goal LIKE ? ESCAPE '\\'
      AND (mode != 'chat' OR state NOT IN (${TERMINAL})) ORDER BY COALESCE(finished_at, updated_at) DESC LIMIT ?`)
      .all(botId, chatId, pattern, SEARCH_WORKERS) as Array<{ id: string }>;
    const automations = this.automationNames(rows.map((row) => row.id));
    return rows.map((row) => this.deps.executions.get(row.id)).filter((execution): execution is ExecutionRecord => execution !== undefined)
      .map((execution) => workerOf(execution, automations.get(execution.id)));
  }

  /** The automation that started each of these executions, by its name. */
  private automationNames(ids: readonly string[]): Map<string, string> {
    if (ids.length === 0) return new Map();
    const rows = this.deps.core.db.prepare(`SELECT s.name AS name, j.value AS execution_id FROM bot_schedule_runs r
      JOIN bot_schedules s ON s.id = r.schedule_id, json_each(r.execution_ids_json) j
      WHERE j.value IN (SELECT value FROM json_each(?))`).all(JSON.stringify(ids)) as Array<{ name: string; execution_id: string }>;
    return new Map(rows.map((row) => [row.execution_id, row.name]));
  }
}
