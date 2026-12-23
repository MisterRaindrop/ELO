// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Picking up a structured chat's turn that was cut short, as Orca's chat recovery does: a turn a
// quit, crash or update cut continues by itself when Moshi opens again (重启后继续工作), a turn a
// usage limit stopped continues once the limit resets (用量上限重置后自动继续), and a failed turn
// offers 重试. Each cut is continued automatically at most once, and the chat says when it was.
import type { ChatRecovery } from "../../shared/structured-chat";

/** What Moshi sends to pick up a cut turn. */
export const CHAT_CONTINUE_TEXT = "从中断的地方继续。";
/** A minute after the reported reset, so the vendor's own clock has passed it. */
export const USAGE_LIMIT_MARGIN_MS = 60_000;
/** A cut whose reset is longer ago than this is left to the user (as Orca's day-old cuts are). */
export const USAGE_LIMIT_MAX_OVERDUE_MS = 24 * 60 * 60_000;

export interface ChatRecoverySettings {
  resumeWorkOnRestart: boolean;
  autoContinueAfterUsageLimit: boolean;
}

/** When Moshi may continue a usage-limit cut by itself: a known reset at most a day ago; undefined otherwise. */
export function usageLimitContinueAt(resetsAt: number | undefined, now: number): number | undefined {
  if (resetsAt === undefined || !Number.isFinite(resetsAt) || now - resetsAt > USAGE_LIMIT_MAX_OVERDUE_MS) return undefined;
  return Math.max(resetsAt + USAGE_LIMIT_MARGIN_MS, now);
}

/** `MM-DD HH:mm`, local time. */
export function clock(time: number): string {
  const date = new Date(time);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

export function usageLimitRecovery(agent: string, resetsAt: number | undefined, continueAt: number | undefined, autoOn: boolean, how: { cancelled?: boolean; spent?: boolean } = {}): ChatRecovery {
  const who = agent === "codex" ? "Codex" : "Claude";
  const reset = resetsAt !== undefined ? `，预计 ${clock(resetsAt)} 重置` : "，没有给出重置时间";
  const next = continueAt !== undefined ? `${clock(continueAt)} 自动接着做（这次中断只自动继续一次）`
    : how.spent ? "自动接着做的这一轮又被用量上限拦下，不再自动继续；到时点“继续”接着做"
    : how.cancelled ? "已取消自动继续，到时点“继续”接着做"
      : autoOn ? "到时点“继续”接着做" : "设置里关掉了自动继续，到时点“继续”接着做";
  return { kind: "usage_limit", action: "continue", text: `${who} 用量已达上限${reset}。${next}。`, ...(continueAt !== undefined ? { continueAt: new Date(continueAt).toISOString() } : {}) };
}

export function restartRecovery(wasAutomatic: boolean): ChatRecovery {
  return {
    kind: "restart",
    action: "continue",
    text: wasAutomatic
      ? "这一轮是 Moshi 自动接着做的，又在 Moshi 退出时被打断；为免重复花费，不再自动继续。"
      : "Moshi 上次退出时这一轮还没做完。",
  };
}

export const RESTART_CONTINUED_NOTICE = "Moshi 上次退出时这一轮还没做完，已自动接着做（每次中断只自动继续一次）。";
export const USAGE_LIMIT_CONTINUED_NOTICE = "用量上限应已重置，已自动接着做（这次中断只自动继续一次）。";
