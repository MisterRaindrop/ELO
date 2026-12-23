// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// "Needs you" (等你处理): one list of everything waiting on the user — Agent permission requests,
// questions, choices and plans a Bot's work stopped on, items a Bot flagged for them, and terminal
// sessions waiting for an answer. The window's bell and the phone read the same rows.
import type { BotRecord } from "./bot-contracts";
import type { SessionRecord } from "./contracts";
import { hasReportedTurnState, hasUnknownTurnState } from "./session-turn-state";
import { programStatusAttentionLabel } from "./program-status/presentation";
import type { ApprovalRecord, ExecutionRecord } from "./execution-contracts";
import { BOT_ITEM_DEFAULT_STALE_DAYS, botItemGroupOf, formatBotItemNumber, type BotItem, type BotItemBoardCompletion } from "./bot-items";

export type NeedsYouKind = "approval" | "question" | "plan" | "choice" | "item" | "session";

export interface NeedsYouRow {
  key: string;
  kind: NeedsYouKind;
  /** Permission requests lead and are never folded away. */
  approval: boolean;
  /** What it is about: the item's title, the task's goal, the session's name. */
  title: string;
  /** What it asks, in one line. */
  detail: string;
  /** When it started waiting (ms). */
  at: number;
  botId?: string;
  botName?: string;
  conversationId?: string;
  executionId?: string;
  approvalId?: string;
  itemUid?: string;
  itemNumber?: number;
  boardCompletion?: BotItemBoardCompletion;
  hostId?: string;
  sessionId?: string;
  /** The hover card's lines: the whole question, its options, the command. */
  lines?: string[];
}

const clip = (text: string, max: number): string => {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

const time = (value: string | undefined): number => (value ? Date.parse(value) || 0 : 0);

export interface NeedsYouSources {
  language?: import("./contracts").Language;
  executions: readonly ExecutionRecord[];
  approvals: readonly ApprovalRecord[];
  bots: readonly Pick<BotRecord, "id" | "name">[];
  /** Open items of every Bot; only Needs you ones that are neither snoozed nor stale count. */
  items: readonly BotItem[];
  /** Terminal sessions; only those waiting for the user count. Left out by the window, which has its own. */
  sessions?: readonly SessionRecord[];
  now: number;
}

/** Every row, newest wait first within each kind; `needsYouFold` puts approvals first. */
export function buildNeedsYou(sources: NeedsYouSources): NeedsYouRow[] {
  const botNames = new Map<string, string>();
  for (const bot of sources.bots) if (!botNames.has(bot.id)) botNames.set(bot.id, bot.name);
  const pending = new Map<string, ApprovalRecord>();
  for (const approval of sources.approvals) {
    if (!approval.decision && !pending.has(approval.executionId)) pending.set(approval.executionId, approval);
  }
  const itemByExecution = new Map<string, BotItem>();
  for (const item of sources.items) {
    for (const link of item.links) if (link.kind === "execution") itemByExecution.set(link.ref, item);
  }
  const rows: NeedsYouRow[] = [];
  const busySessions = new Set<string>();
  for (const execution of sources.executions) {
    const waiting = execution.state === "waiting_approval" || (execution.state === "waiting_user" && execution.waitingFor !== "paused");
    if (!waiting) continue;
    if (execution.sessionId) busySessions.add(`${execution.hostId}\u0000${execution.sessionId}`);
    const item = itemByExecution.get(execution.id);
    const botName = botNames.get(execution.botId);
    const base = {
      botId: execution.botId,
      ...(botName ? { botName } : {}),
      conversationId: execution.conversationId,
      executionId: execution.id,
      // A worker's ask takes its item's title and number, so the user sees what it is for.
      title: item ? item.title : clip(execution.goal, 120),
      ...(item ? { itemUid: item.uid, itemNumber: item.number } : {}),
      ...(execution.sessionId ? { hostId: execution.hostId, sessionId: execution.sessionId } : {}),
    };
    if (execution.state === "waiting_approval") {
      const approval = pending.get(execution.id);
      rows.push({
        ...base,
        key: `approval:${approval?.id ?? execution.id}`,
        kind: "approval",
        approval: true,
        detail: approval ? clip(approval.command, 160) : "等待批准",
        at: time(approval?.requestedAt ?? execution.updatedAt),
        ...(approval ? { approvalId: approval.id, lines: [approval.command] } : {}),
      });
      continue;
    }
    const kind = execution.waitingFor === "plan" ? "plan" : execution.waitingFor === "choice" ? "choice" : "question";
    const asked = execution.waitingFor === "plan" ? execution.plan : execution.question ?? execution.lastReply;
    rows.push({
      ...base,
      key: `${kind}:${execution.id}`,
      kind,
      approval: false,
      detail: clip(asked ?? (kind === "plan" ? "方案等你确认" : kind === "choice" ? "等你选择" : "等你回答"), 160),
      at: time(execution.updatedAt),
      ...(asked ? { lines: [asked.slice(0, 2_000)] } : {}),
    });
  }
  for (const item of sources.items) {
    if (item.status !== "needs_you" || botItemGroupOf(item, BOT_ITEM_DEFAULT_STALE_DAYS, sources.now) !== "needs_you") continue;
    const question = item.question;
    const botName = item.owner.name ?? botNames.get(item.owner.botId);
    rows.push({
      key: `item:${item.uid}`,
      kind: "item",
      approval: false,
      title: item.title,
      detail: question?.gist || clip(question?.text ?? "等你回复", 160),
      at: item.lastActivityAt,
      botId: item.owner.botId,
      ...(botName ? { botName } : {}),
      conversationId: item.chat.id,
      itemUid: item.uid,
      itemNumber: item.number,
      lines: [
        `${formatBotItemNumber(item.number)} ${item.title}`,
        ...(question?.decisions?.length
          ? question.decisions.map((decision) => `${botItemLine(decision.question)}：${decision.replies.map((reply) => reply.label).join(" / ")}`)
          : question?.text ? [question.text.slice(0, 2_000)] : []),
      ],
    });
  }
  for (const session of sources.sessions ?? []) {
    if (hasUnknownTurnState(session)) continue;
    if (session.runtimeState !== "waiting" || busySessions.has(`${session.hostId}\u0000${session.id}`)) continue;
    const approval = session.attentionType === "permission";
    rows.push({
      key: `session:${session.hostId}:${session.id}`,
      kind: "session",
      approval,
      title: session.displayName || session.remoteSessionId,
      detail: hasReportedTurnState(session) ? programStatusAttentionLabel(session.programStatus?.kind, sources.language ?? "zh-CN")
        : approval ? `等批准${session.pendingTool ? `：${clip(session.pendingTool, 120)}` : ""}` : session.attentionType === "plan" ? "等确认" : "等回答",
      at: time(session.lastActivityAt),
      hostId: session.hostId,
      sessionId: session.id,
    });
  }
  return rows.sort((left, right) => Number(right.approval) - Number(left.approval) || right.at - left.at);
}

function botItemLine(question: string): string {
  return clip(question.split("\n")[0] ?? question, 80);
}

/** Which rows show: approvals first and never hidden, then the first five, then a footer. */
export const NEEDS_YOU_CAP = 5;

export interface NeedsYouFold<Row> {
  /** Every row, approvals first, else in the order given. */
  ordered: Row[];
  /** Keys of the rows shown, in order. */
  visible: string[];
  /** Rows behind the footer; 0 shows no footer. */
  hidden: number;
  /** More rows than the cap would hide, so a footer can fold them, open or not. */
  folds: boolean;
}

export function needsYouFold<Row extends { key: string; approval: boolean }>(rows: readonly Row[], { expanded, focusedKey = null }: { expanded: boolean; focusedKey?: string | null }): NeedsYouFold<Row> {
  const approvals = rows.filter((row) => row.approval);
  const ordered = [...approvals, ...rows.filter((row) => !row.approval)];
  const shown = Math.max(NEEDS_YOU_CAP, approvals.length);
  // One hidden row isn't worth a footer.
  const folds = ordered.length - shown >= 2;
  // A row holding keyboard focus stays, so a row sorting above it never hides the control in use.
  const visible = ordered.filter((row, index) => !folds || expanded || index < shown || row.key === focusedKey).map((row) => row.key);
  return { ordered, visible, hidden: ordered.length - visible.length, folds };
}

/** "2 个批准 · 1 个问题 · 3 个事项", for the bell's hover summary. */
export function needsYouSummary(rows: readonly Pick<NeedsYouRow, "kind" | "approval">[], language: "zh-CN" | "en"): string {
  const counts = { approval: 0, question: 0, item: 0 };
  for (const row of rows) {
    if (row.approval) counts.approval += 1;
    else if (row.kind === "item") counts.item += 1;
    else counts.question += 1;
  }
  const zh = language === "zh-CN";
  const parts = [
    counts.approval ? (zh ? `${counts.approval} 个批准` : `${counts.approval} approval${counts.approval > 1 ? "s" : ""}`) : "",
    counts.question ? (zh ? `${counts.question} 个问题` : `${counts.question} question${counts.question > 1 ? "s" : ""}`) : "",
    counts.item ? (zh ? `${counts.item} 个事项` : `${counts.item} item${counts.item > 1 ? "s" : ""}`) : "",
  ].filter(Boolean);
  return parts.join(" · ");
}
