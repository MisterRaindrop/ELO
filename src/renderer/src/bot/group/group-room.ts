// What a group room shows besides its messages: every member's pending approvals in one place, what
// is running there (for Stop), and the quick replies a waiting question offers in the composer.
import type { BotMessageRecord, BotMessageReplyTo, BotRecord, ThreadSummary } from "../../../../shared/bot-contracts";
import type { Language } from "../../../../shared/contracts";
import { isActiveExecution, type ApprovalRecord, type ExecutionRecord } from "../../../../shared/execution-contracts";
import { activeLanguage } from "../../locale";

/** One member waiting on the user's approval: its oldest request first. */
export interface DockEntry {
  bot: BotRecord | undefined;
  botId: string;
  execution: ExecutionRecord;
  approval: ApprovalRecord;
  /** More requests of the same member behind this one. */
  more: number;
}

/** The room's pending approvals, one entry per member (oldest request first), members in order of who asked first. */
export function dockEntries(room: readonly string[], executions: readonly ExecutionRecord[], approvals: readonly ApprovalRecord[], bots: readonly BotRecord[]): DockEntry[] {
  const byBot = new Map<string, { execution: ExecutionRecord; approvals: ApprovalRecord[] }>();
  const pending = approvals.filter((approval) => !approval.decision).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
  for (const approval of pending) {
    const execution = executions.find((candidate) => candidate.id === approval.executionId);
    if (!execution || !room.includes(execution.conversationId) || execution.state !== "waiting_approval") continue;
    const held = byBot.get(execution.botId);
    if (held) held.approvals.push(approval);
    else byBot.set(execution.botId, { execution, approvals: [approval] });
  }
  return [...byBot.entries()].map(([botId, { execution, approvals: asked }]) => ({
    bot: bots.find((bot) => bot.id === botId), botId, execution: executions.find((candidate) => candidate.id === asked[0].executionId) ?? execution, approval: asked[0], more: asked.length - 1,
  }));
}

/**
 * The conversation ids one room spans: the group and its task threads. Threads are not in the
 * workspace snapshot (it holds top-level conversations only); the window loads them on their own.
 */
export function roomIds(roomId: string, threads: readonly Pick<ThreadSummary, "id">[]): string[] {
  return roomId ? [roomId, ...threads.map((thread) => thread.id)] : [];
}

/** Work running in the room now: executions and replies being written, by member. */
export function roomWork(room: readonly string[], executions: readonly ExecutionRecord[], replying: readonly { conversationId: string; botId: string }[]): { count: number; botIds: string[] } {
  const running = executions.filter((execution) => room.includes(execution.conversationId) && isActiveExecution(execution));
  const writing = replying.filter((entry) => room.includes(entry.conversationId));
  return { count: running.length + writing.length, botIds: [...new Set([...running.map((execution) => execution.botId), ...writing.map((entry) => entry.botId)])] };
}

/** What the composer quotes when replying to a message. */
export function replyQuote(message: BotMessageRecord): BotMessageReplyTo {
  const line = message.text.replace(/\s+/gu, " ").trim();
  return {
    messageId: message.id,
    sender: message.sender,
    ...(message.senderBotId ? { botId: message.senderBotId } : {}),
    excerpt: line.length > 280 ? `${line.slice(0, 279)}…` : line,
  };
}

/** A quick reply bound to one question: the question's message and its execution, and what pressing it does. */
export type QuickReply =
  | { kind: "confirm_plan"; label: string; executionId: string }
  | { kind: "confirm_done"; label: string; executionId: string }
  | { kind: "native"; label: string; executionId: string; questionId: string }
  | { kind: "choice"; label: string; executionId: string; choiceId: string; optionId: string };

/**
 * The quick replies a waiting card offers: confirming a plan or a finished task, one option of a
 * single-choice question, or a terminal choice. Only while that very card waits; none otherwise.
 */
export function quickReplies(message: BotMessageRecord | undefined, execution: ExecutionRecord | undefined, language?: Language): QuickReply[] {
  const en = activeLanguage(language) === "en";
  const meta = message?.meta;
  if (!meta || !("executionId" in meta) || !execution || execution.id !== meta.executionId || execution.state !== "waiting_user") return [];
  if (meta.kind === "plan" && execution.waitingFor === "plan") return [{ kind: "confirm_plan", label: en ? "Confirm plan" : "确认执行", executionId: execution.id }];
  if (meta.kind === "question" && execution.waitingFor === "question") {
    if (meta.confirmDone) return [{ kind: "confirm_done", label: en ? "Confirm done" : "确认完成", executionId: execution.id }];
    const only = meta.native?.length === 1 ? meta.native[0] : undefined;
    if (only && !only.multiSelect && !only.secret) {
      return only.options.slice(0, 6).map((option) => ({ kind: "native", label: option.label, executionId: execution.id, questionId: only.id }));
    }
    return [];
  }
  if (meta.kind === "choice" && execution.waitingFor === "choice" && !meta.multiple) {
    return meta.options.slice(0, 6).map((option) => ({ kind: "choice", label: option.label, executionId: execution.id, choiceId: meta.choiceId, optionId: option.id }));
  }
  return [];
}
