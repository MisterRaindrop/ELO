import { terminalAgent } from "./agent-catalog";
import type { Language, SessionRecord } from "./contracts";

/** Catalogue capability, independent of stale pane options or a saved runtime state. */
export function isHooklessAgentSession(session: Pick<SessionRecord, "agentType">): boolean {
  const agent = terminalAgent(session.agentType?.toLowerCase());
  return Boolean(agent && !agent.hooks);
}

export function hasReportedTurnState(session: Pick<SessionRecord, "turnStateSource" | "programStatus">): boolean {
  return session.turnStateSource === "program-status" && session.programStatus !== undefined;
}

export function hasUnknownTurnState(session: Pick<SessionRecord, "agentType" | "turnStateSource" | "programStatus">): boolean {
  return isHooklessAgentSession(session) && !hasReportedTurnState(session);
}

export const unknownTurnCopy: Record<Language, { label: string; explanation: string }> = {
  "zh-CN": { label: "状态未知", explanation: "这个 Agent 不向 Moshi 报告状态。" },
  en: { label: "Status unknown", explanation: "This Agent does not report its state to Moshi." },
};

/** Connection facts survive; terminal silence and another Agent's old hooks do not name a turn. */
export function withoutGuessedTurnState(session: SessionRecord): SessionRecord {
  if (!hasUnknownTurnState(session)) return session;
  const { hookState: _hook, attentionType: _attention, pendingTool: _tool, ...facts } = session;
  const runtimeState = ["connecting", "disconnected", "unavailable"].includes(session.runtimeState)
    ? session.runtimeState : "unknown";
  return { ...facts, runtimeState };
}

export function canInferTerminalActivity(session: SessionRecord): boolean {
  return session.runtimeState !== "unknown" && !session.hookState
    && !hasReportedTurnState(session) && !isHooklessAgentSession(session);
}

export function withTerminalActivity(session: SessionRecord, state?: SessionRecord["runtimeState"]): SessionRecord {
  return withoutGuessedTurnState(state && state !== "unknown" && canInferTerminalActivity(session)
    ? { ...session, runtimeState: state } : session);
}
