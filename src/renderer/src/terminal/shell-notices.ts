import type { Language, TerminalShellEvent } from "../../../shared/contracts";

/**
 * The notification a shell event deserves, if any: a bell when asked for, and a command that ran
 * at least `commandSeconds` (0: never) ending — only for a terminal the user is not looking at.
 */
export function shellEventNotice(
  event: TerminalShellEvent,
  context: { unseen: boolean; title: string; language: Language; commandSeconds: number; bell: boolean },
): { title: string; body: string } | undefined {
  if (!context.unseen) return undefined;
  const zh = context.language === "zh-CN";
  if (event.kind === "bell") {
    return context.bell ? { title: context.title, body: zh ? "终端响铃" : "The terminal rang its bell" } : undefined;
  }
  if (event.kind !== "command-end") return undefined;
  const durationMs = event.durationMs ?? 0;
  if (context.commandSeconds <= 0 || durationMs < context.commandSeconds * 1000) return undefined;
  const seconds = Math.round(durationMs / 1000);
  const status = event.exitCode === undefined ? "" : event.exitCode === 0
    ? (zh ? "成功" : "succeeded") : (zh ? `失败（退出码 ${event.exitCode}）` : `failed (exit ${event.exitCode})`);
  return {
    title: context.title,
    body: zh ? `命令结束${status ? `：${status}` : ""}，用时 ${seconds} 秒` : `Command ended${status ? `: ${status}` : ""} after ${seconds} s`,
  };
}
