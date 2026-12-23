// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// What a look around reads, and what changed since the last one. Each thing the Bot keeps an eye on
// (an open item, a linked board task, a linked Agent session) is one fact with a small state; the
// next look compares facts and words each change as one line. Only changes the Bot would not hear
// about otherwise count: a snooze ending, an item gone quiet, a linked execution settling, a task moved
// on the board, a session waiting for the user or gone. What the Bot did itself, or the user did on
// an item (which already tells the Bot), is not repeated.
import {
  BOT_ITEM_DEFAULT_STALE_DAYS,
  formatBotItemNumber,
  isBotItemSnoozed,
  isBotItemStale,
  isOpenBotItemStatus,
  type BotItem,
  type BotItemWorkerState,
} from "../../shared/bot-items";
import type { Language, SessionRecord } from "../../shared/contracts";
import { hasUnknownTurnState } from "../../shared/session-turn-state";

export type LookFact =
  | { kind: "item"; label: string; open: boolean; snoozed: boolean; stale: boolean; workers: Record<string, { title: string; state: BotItemWorkerState }> }
  | { kind: "task"; label: string; title?: string; stage: string; stageName: string; stageNameEn?: string; completed: boolean }
  | { kind: "session"; label: string; state: LookSessionState };

export type LookSessionState = "working" | "idle" | "waiting" | "unknown" | "offline" | "gone";

/** Facts by key: `item:<uid>`, `task:<id>`, `session:<hostId>/<sessionId>`. */
export type LookFacts = Record<string, LookFact>;

export type LookInput = {
  items: readonly BotItem[];
  tasks: ReadonlyArray<{ id: string; title: string; stage: string; stageName: string; stageNameEn?: string; completed: boolean }>;
  sessions: ReadonlyArray<{ hostId: string; sessionId: string; label: string; session: SessionRecord | undefined; hostOnline: boolean }>;
  now: number;
};

export function sessionLookState(session: SessionRecord | undefined, hostOnline: boolean): LookSessionState {
  if (!session) return "gone";
  if (!hostOnline || session.runtimeState === "disconnected" || session.runtimeState === "unavailable") return "offline";
  if (hasUnknownTurnState(session)) return "unknown";
  const hook = session.hookState?.state;
  if (hook === "waiting_permission" || (!hook && (session.attentionType || session.runtimeState === "waiting"))) return "waiting";
  if (hook === "working" || (!hook && session.runtimeState === "working")) return "working";
  return "idle";
}

export function lookAroundFacts(input: LookInput, language?: Language): LookFacts {
  const english = language === "en";
  const facts: LookFacts = {};
  for (const item of input.items) {
    facts[`item:${item.uid}`] = {
      kind: "item",
      label: english ? `Item ${formatBotItemNumber(item.number)} "${item.title}"` : `事项 ${formatBotItemNumber(item.number)}「${item.title}」`,
      open: isOpenBotItemStatus(item.status),
      snoozed: isBotItemSnoozed(item, input.now),
      stale: isBotItemStale(item, BOT_ITEM_DEFAULT_STALE_DAYS, input.now),
      workers: Object.fromEntries(item.links.flatMap((link) => link.kind === "execution"
        ? [[link.ref, { title: link.title ?? link.ref, state: link.state }]] : [])),
    };
  }
  for (const task of input.tasks) {
    facts[`task:${task.id}`] = {
      kind: "task", label: english ? `Board task "${task.title}"` : `看板任务「${task.title}」`, title: task.title,
      stage: task.stage, stageName: task.stageName, stageNameEn: task.stageNameEn, completed: task.completed,
    };
  }
  for (const entry of input.sessions) {
    facts[`session:${entry.hostId}/${entry.sessionId}`] = {
      kind: "session", label: english ? `Session "${entry.label}"` : `会话「${entry.label}」`, state: sessionLookState(entry.session, entry.hostOnline),
    };
  }
  return facts;
}

const workerEnd: Partial<Record<BotItemWorkerState, string>> = {
  completed: "已结束",
  failed: "失败了",
  stopped: "被停止了",
  missing: "的记录已不在",
};

const sessionLine: Partial<Record<LookSessionState, string>> = {
  waiting: "在等你批准或回答",
  idle: "的 Agent 停下来了，现在空闲",
  offline: "已断开连接",
  gone: "已不在了",
};

const workerEndEn: typeof workerEnd = { completed: "finished", failed: "failed", stopped: "was stopped", missing: "is no longer recorded" };
const sessionLineEn: typeof sessionLine = { waiting: "is waiting for your approval or answer", idle: "is now idle", offline: "disconnected", gone: "is no longer available" };

/** What changed from `previous` to `current`, one line each; a fact seen for the first time is not a change. */
export function lookAroundChanges(previous: LookFacts, current: LookFacts, language?: Language): string[] {
  const english = language === "en";
  const lines: string[] = [];
  for (const [key, now] of Object.entries(current)) {
    const before = previous[key];
    if (!before || before.kind !== now.kind) continue;
    if (now.kind === "item" && before.kind === "item") {
      if (!now.open) continue;
      if (before.snoozed && !now.snoozed) lines.push(english ? `${now.label} returned to the list after snoozing` : `${now.label} 到了提醒时间，回到列表里了`);
      if (!before.stale && now.stale) lines.push(english ? `${now.label} has been inactive for over ${BOT_ITEM_DEFAULT_STALE_DAYS} days` : `${now.label} 已经 ${BOT_ITEM_DEFAULT_STALE_DAYS} 天以上没有动静`);
      for (const [id, worker] of Object.entries(now.workers)) {
        const was = before.workers[id];
        const end = (english ? workerEndEn : workerEnd)[worker.state];
        if (was && was.state !== worker.state && end) lines.push(english
          ? `The agent run "${worker.title}" linked to ${now.label} ${end}` : `${now.label} 关联的 Agent 执行「${worker.title}」${end}`);
      }
    } else if (now.kind === "task" && before.kind === "task") {
      if (!before.completed && now.completed) lines.push(english ? `${now.label} was marked done` : `${now.label} 已勾选完成`);
      else if (before.completed && !now.completed) lines.push(english ? `${now.label} reopened` : `${now.label} 重新打开了`);
      if (before.stage !== now.stage) lines.push(english
        ? `${now.label} moved from "${before.stageNameEn ?? before.stage}" to "${now.stageNameEn ?? now.stage}"`
        : `${now.label} 从「${before.stageName}」移到了「${now.stageName}」`);
    } else if (now.kind === "session" && before.kind === "session" && before.state !== now.state) {
      const text = (english ? sessionLineEn : sessionLine)[now.state];
      // Coming back to work, or back online, is not news; going quiet or waiting is.
      if (text && !(now.state === "idle" && (before.state === "offline" || before.state === "gone"))) lines.push(`${now.label}${english ? " " : ""}${text}`);
    }
  }
  for (const [key, before] of Object.entries(previous)) {
    if (current[key]) continue;
    // An item never disappears; a task deleted from the board does.
    if (before.kind === "task") {
      // Older snapshots stored the title inside the Chinese label.
      const title = before.title ?? before.label.replace(/^看板任务「([\s\S]*)」$/u, "$1");
      const label = before.title === undefined ? before.label : `看板任务「${title}」`;
      lines.push(english ? `Board task "${title}" was deleted` : `${label} 已从看板删除`);
    }
  }
  return lines;
}

/** How a look's facts read when there was nothing to compare with yet. */
export function lookAroundBaseline(facts: LookFacts, language?: Language): string {
  const count = (kind: LookFact["kind"]): number => Object.values(facts).filter((fact) => fact.kind === kind).length;
  return language === "en"
    ? `First check: recorded the state of ${count("item")} items, ${count("task")} board tasks, and ${count("session")} sessions. Future checks will report changes.`
    : `第一次查看：记下了 ${count("item")} 个事项、${count("task")} 个看板任务和 ${count("session")} 个会话现在的样子，之后有变化才会说。`;
}
