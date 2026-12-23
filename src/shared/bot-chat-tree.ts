// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// A Bot's chats with the Agent executions (workers) each one started nested under it: the chats
// panel's one list, the same on the Mac and the phone. Core builds it at read time from the Bot's
// conversations and executions; nothing here is stored.

/** What a chat row stands for: the Bot's single chat, a group it is in, or a task's own thread. */
export type BotChatOrigin = "direct" | "group" | "thread";

export type BotChatWorkerState =
  /** Working, or queued to. */
  | "running"
  /** Waiting on the user: an approval, a plan, a question or a choice. */
  | "needs-you"
  /** Its host is out of contact; Moshi keeps trying. */
  | "unreachable"
  | "done"
  | "failed"
  /** The user (or Moshi) stopped it before it finished. */
  | "stopped";

export type BotChatTreeWorker = {
  /** The execution id. */
  key: string;
  title: string;
  state: BotChatWorkerState;
  /** ms. */
  startedAt: number;
  /** ms; set once it finished. */
  settledAt?: number;
  /** Queued behind other work: not started yet. */
  queued?: true;
  /** What it waits on while it needs the user. */
  waitingFor?: "approval" | "plan" | "question" | "choice" | "paused";
  agent?: string;
  hostId: string;
  /** tmux session name of a taken-over terminal session; absent for an Agent Moshi runs itself. */
  target?: string;
  /** The Moshi session it runs in, which opens its terminal. */
  sessionId?: string;
  transport: "tmux" | "native";
  /** Its own branch, when it works in a worktree. */
  branch?: string;
  /** Started by an automation (自动推进), named here. */
  automation?: string;
  /** Chat-mode turn with a linked Agent session, rather than supervised work. */
  chat?: true;
  /** The failure, or the last thing the Agent said, one line. */
  summary?: string;
};

export type BotChatTreeChat = {
  chatId: string;
  title: string;
  origin: BotChatOrigin;
  /** A thread's conversation, by id and name. */
  parentId?: string;
  parentTitle?: string;
  taskId?: string;
  /** The Bot replying here now, or something here waiting on the user. */
  live: "replying" | "needs-you" | "idle";
  /** ms; 0 when nothing happened yet. */
  lastActiveAt: number;
  /** A thread the user closed (收尾). */
  closed: boolean;
  /** Line 2: the last thing said. */
  preview?: string;
  /** Needs-you first, then newest; up to the page Core was asked for. */
  running: BotChatTreeWorker[];
  runningTotal: number;
  /** Newest settled first. */
  finished: BotChatTreeWorker[];
  finishedTotal: number;
  /** Of `finishedTotal`, how many failed. */
  failedTotal: number;
};

export type BotChatTreeRead = {
  chats: BotChatTreeChat[];
  /** A search's matches: each chat once, with the workers that matched when the chat itself didn't. */
  matches?: Array<{ chatId: string; workerKeys: string[] | null }>;
};

export const CHAT_TREE_CAPS = {
  runningShown: 5,
  finishedShown: 2,
  step: 8,
} as const;

/** A chat or one of its workers waits on the user. */
function waitsOnUser(chat: BotChatTreeChat): boolean {
  return chat.live === "needs-you" || chat.running.some((worker) => worker.state === "needs-you");
}

function orderRank(chat: BotChatTreeChat): number {
  if (chat.origin === "direct" && !chat.closed) return 0;
  if (chat.closed) return 4;
  if (waitsOnUser(chat)) return 1;
  if (chat.live === "replying") return 2;
  return 3;
}

/** The single chat pinned, then chats waiting on the user, then replying, then newest; closed last. */
export function orderBotChats(chats: readonly BotChatTreeChat[]): BotChatTreeChat[] {
  return [...chats].sort((a, b) => orderRank(a) - orderRank(b) || b.lastActiveAt - a.lastActiveAt);
}

/** Something in it runs, replies or waits on the user. */
export function chatIsGoing(chat: BotChatTreeChat): boolean {
  return chat.live !== "idle" || chat.runningTotal > 0;
}

/** The chats panel's one list: chats with something going first, then the rest; newest first in each. */
export function orderChatsTab(chats: readonly BotChatTreeChat[]): BotChatTreeChat[] {
  return [...chats].sort((a, b) => Number(chatIsGoing(b)) - Number(chatIsGoing(a)) || b.lastActiveAt - a.lastActiveAt);
}

export function chatWaitingCount(chat: BotChatTreeChat): number {
  return chat.running.filter((worker) => worker.state === "needs-you").length;
}

/** Workers still running, not counting those waiting on the user or out of contact. */
export function chatRunningCount(chat: BotChatTreeChat): number {
  const notRunning = chat.running.filter((worker) => worker.state === "needs-you" || worker.state === "unreachable").length;
  return chat.runningTotal - notRunning;
}

export type ChatFoldCounts = { waiting: number; running: number };

/** A folded chat's live counts; null when nothing runs, so the row shows its time. */
export function chatFoldCounts(chat: BotChatTreeChat): ChatFoldCounts | null {
  const waiting = chatWaitingCount(chat);
  const running = chatRunningCount(chat);
  return waiting > 0 || running > 0 ? { waiting, running } : null;
}

/** An unfolded chat's workers before 显示更多. */
export const CHATS_TAB_FIRST_WORKERS = 5;

/**
 * An unfolded chat's workers: live ones (waiting on the user first), then finished, `limit` at most.
 * `read` says Core must be asked for more finished ones to fill the limit.
 */
export function chatsTabWorkers(chat: BotChatTreeChat, limit: number): { workers: BotChatTreeWorker[]; more: number; read: boolean } {
  const running = [...chat.running].sort((a, b) => Number(b.state === "needs-you") - Number(a.state === "needs-you"));
  const workers = [...running, ...chat.finished].slice(0, limit);
  const total = chat.runningTotal + chat.finishedTotal;
  return {
    workers,
    more: Math.max(0, total - workers.length),
    read: workers.length < Math.min(limit, total) && chat.finished.length < chat.finishedTotal,
  };
}

/** Where a chat's finished list resumes: just past the last worker shown. */
export type BotChatTreeCursor = { at: number; key: string };

export function botChatTreeCursor(worker: BotChatTreeWorker): BotChatTreeCursor {
  return { at: worker.settledAt ?? worker.startedAt, key: worker.key };
}

/** Newest first; the key breaks ties, so a cursor names one place in the list. */
export function finishedOrder(a: BotChatTreeCursor, b: BotChatTreeCursor): number {
  return b.at - a.at || (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
}

/**
 * A chat's finished list as a surface shows it: Core's newest plus the pages it read, each once, in
 * list order. Rows read earlier stay, so one finishing between pages never opens a gap; one running
 * again shows only as running.
 */
export function mergeShownFinished(newest: readonly BotChatTreeWorker[], loaded: readonly BotChatTreeWorker[], runningKeys?: ReadonlySet<string>): BotChatTreeWorker[] {
  const retained = runningKeys ? loaded.filter((worker) => !runningKeys.has(worker.key)) : loaded;
  const byKey = new Map([...retained, ...newest].map((worker) => [worker.key, worker]));
  return [...byKey.values()].sort((a, b) => finishedOrder(botChatTreeCursor(a), botChatTreeCursor(b)));
}

/** Still open: its row stays bright and it can be stopped. */
export function botChatWorkerOpen(worker: Pick<BotChatTreeWorker, "state">): boolean {
  return worker.state === "running" || worker.state === "needs-you" || worker.state === "unreachable";
}

/** The chat a row names in a worker's line: a thread names its conversation too. */
export function botChatLabel(chat: Pick<BotChatTreeChat, "title" | "parentTitle">): string {
  return chat.parentTitle ? `${chat.parentTitle} › ${chat.title}` : chat.title;
}
