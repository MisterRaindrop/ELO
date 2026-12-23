// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Language, SessionRecord } from "../contracts";
import type { ProgramStatusKind } from "./protocol";

export const programStatusCopy = {
  "zh-CN": { source: "程序报告（OSC 7501）", hook: "钩子报告", permission: "需要批准", question: "需要回答", auth: "需要登录", blocked: "需要你", done: "可以查看结果。", failed: "Agent 报告出错，请查看终端。" },
  en: { source: "Reported by program (OSC 7501)", hook: "Reported by hook", permission: "Needs approval", question: "Needs an answer", auth: "Sign-in required", blocked: "Needs you", done: "Review the result.", failed: "The Agent reported an error. Check the terminal." },
} as const;

export function programStatusAttentionLabel(kind: ProgramStatusKind | undefined, language: Language): string {
  return programStatusCopy[language][kind ?? "blocked"];
}

export function resolveProgramStatusPresentation(session: Pick<SessionRecord, "programStatus" | "runtimeState" | "pendingTool" | "turnStateSource">): { progress?: number; message?: string; attention?: ProgramStatusKind | "blocked" } {
  const report = session.programStatus;
  if (!report) return {};
  const rowLive = session.runtimeState === "working" || session.runtimeState === "waiting";
  const bothLive = rowLive && (report.state === "working" || report.state === "blocked");
  const turnBlock = report.kind === "permission" || report.kind === "question";
  const attention = report.state === "blocked" && (session.runtimeState === "working"
    || (session.turnStateSource === "program-status" && session.runtimeState === "waiting")
    || (!rowLive && !turnBlock));
  return {
    ...(bothLive && report.progress !== undefined ? { progress: report.progress } : {}),
    ...(bothLive && !session.pendingTool?.trim() && report.message ? { message: report.message } : {}),
    ...(attention ? { attention: report.kind ?? "blocked" } : {}),
  };
}

/** Facets describe the program alongside the owner; they never override the row's state. */
export function programStatusTooltip(session: Pick<SessionRecord, "programStatus" | "turnStateSource" | "runtimeState" | "pendingTool">, language: Language): string | undefined {
  const report = session.programStatus;
  if (!report) return undefined;
  const source = session.turnStateSource === "program-status" ? programStatusCopy[language].source : programStatusCopy[language].hook;
  const presentation = resolveProgramStatusPresentation(session);
  return [source, presentation.attention ? programStatusCopy[language][presentation.attention] : undefined,
    presentation.progress !== undefined ? `${presentation.progress}%` : undefined, presentation.message].filter(Boolean).join(" · ");
}
