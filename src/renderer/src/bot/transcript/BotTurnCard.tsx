import { useId, useState, type ReactNode } from "react";
import type { Language } from "../../../../shared/contracts";
import { activeLanguage } from "../../locale";
import type { ProjectedBotTurn, ProjectedToolRow } from "./bot-turn-projector";
import "./bot-transcript.css";

export interface BotTurnCardProps {
  turn: ProjectedBotTurn;
  avatar?: ReactNode;
  stopAction?: ReactNode;
  onDecideApproval?(approvalId: string, decision: "allow" | "always" | "deny"): void;
  defaultCollapsed?: boolean;
  language?: Language;
}

function StatusIcon({ status }: { status: string }): ReactNode {
  return <span aria-hidden="true" className={`bot-turn-card__icon bot-turn-card__icon--${status}`}>
    {status === "running" ? "" : status === "pending_approval" ? "●" : status === "done" ? "✓" : status === "failed" ? "✗" : status === "cancelled" ? "−" : "·"}
  </span>;
}

function ReasoningDisclosure({ reasoning, en }: { reasoning: NonNullable<ProjectedBotTurn["reasoning"]>; en: boolean }): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return <div className="bot-turn-card__reasoning">
    <button type="button" className="bot-turn-card__disclosure" aria-expanded={expanded} aria-controls={id} onClick={() => setExpanded(!expanded)}>
      <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
      {reasoning.active ? (en ? "Thinking…" : "思考中…") : (en ? "Thought summary" : "思考摘要")}
    </button>
    {expanded ? <div id={id} className="bot-turn-card__thinking-text">{reasoning.text || (reasoning.active ? (en ? "Thinking…" : "正在思考…") : (en ? "No thought summary yet" : "暂无思考摘要"))}</div> : null}
  </div>;
}

const approvalLabelsZh = {
  approved_once: "✓ 已允许",
  approved_always: "✓ 已允许（总是）",
  denied: "✕ 已拒绝",
  auto_approved: "自动允许",
} as const;

const approvalLabelsEn = {
  approved_once: "✓ Allowed",
  approved_always: "✓ Allowed (always)",
  denied: "✕ Denied",
  auto_approved: "Auto-allowed",
} as const;

function ToolRow({ row, active, en, onDecideApproval }: {
  row: ProjectedToolRow;
  active: boolean;
  en: boolean;
  onDecideApproval?: BotTurnCardProps["onDecideApproval"];
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const hasDetail = Boolean(row.rawDetail || row.output);
  const approval = row.approval;
  const pending = active && row.status === "pending_approval" && approval && !approval.decision;
  const approvalLabels = en ? approvalLabelsEn : approvalLabelsZh;
  return <li className="bot-turn-card__tool" data-status={row.status}>
    <button type="button" className="bot-turn-card__tool-row" aria-label={row.summary} disabled={!hasDetail}
      aria-expanded={expanded} aria-controls={hasDetail ? id : undefined} onClick={() => setExpanded(!expanded)}>
      <StatusIcon status={row.status} />
      <span className="bot-turn-card__tool-summary">{row.summary}</span>
      {approval?.decision ? <span className={`bot-turn-card__approval-pill${approval.decision === "denied" ? " bot-turn-card__approval-pill--denied" : ""}`}>
        {approvalLabels[approval.decision]}
      </span> : null}
      {hasDetail ? <span aria-hidden="true" className="bot-turn-card__chevron">{expanded ? "▾" : "▸"}</span> : null}
    </button>
    {pending && onDecideApproval ? <div className="bot-turn-card__approval-actions" role="group" aria-label={en ? `Approve: ${row.summary}` : `批准：${row.summary}`}>
      <button type="button" className="bot-turn-card__allow" onClick={() => onDecideApproval(approval.id, "allow")}>{en ? "Allow once" : "允许一次"}</button>
      {approval.canAlwaysAllow ? <button type="button" onClick={() => onDecideApproval(approval.id, "always")}>{en ? "Always allow" : "总是允许"}</button> : null}
      <button type="button" className="bot-turn-card__deny" onClick={() => onDecideApproval(approval.id, "deny")}>{en ? "Deny" : "拒绝"}</button>
    </div> : null}
    {expanded && hasDetail ? <div id={id} className="bot-turn-card__detail" role="region" aria-label={en ? `${row.summary} details` : `${row.summary}详情`}>
      {row.rawDetail ? <pre aria-label={en ? "Call details" : "调用详情"}><code>{row.rawDetail}</code></pre> : null}
      {row.output ? <pre aria-label={en ? "Tool output" : "工具输出"}><code>{row.output}</code></pre> : null}
    </div> : null}
  </li>;
}

const LIVE_VISIBLE_TOOLS = 3;

function TurnProcess({ turn, onDecideApproval, defaultCollapsed = true, en }: Pick<BotTurnCardProps, "turn" | "onDecideApproval" | "defaultCollapsed"> & { en: boolean }): ReactNode {
  const [terminalExpanded, setTerminalExpanded] = useState<boolean | undefined>();
  const [liveExpanded, setLiveExpanded] = useState(true);
  const [showAllLiveTools, setShowAllLiveTools] = useState(false);
  const id = useId();
  const terminal = ["done", "failed", "cancelled"].includes(turn.state);
  const hasProcess = Boolean(turn.reasoning || turn.tools.length);
  const processExpanded = turn.isWaitingApproval || (terminal ? (terminalExpanded ?? !defaultCollapsed) : liveExpanded);
  const status = turn.isWaitingApproval ? "pending_approval" : turn.isRunning ? "running" : terminal ? turn.state : "idle";
  const processSummary = terminal
    ? (turn.state === "done"
      ? turn.statusText
      : en
        ? `${turn.statusText} · Completed ${turn.completedCount} ${turn.completedCount === 1 ? "action" : "actions"}${turn.approvalCount ? ` · ${turn.approvalCount} ${turn.approvalCount === 1 ? "approval" : "approvals"}` : ""}`
        : `${turn.statusText} · 已完成 ${turn.completedCount} 项操作${turn.approvalCount ? ` · ${turn.approvalCount} 次批准` : ""}`)
    : (turn.tools.length > 0 && !turn.isWaitingApproval
      ? (en
        ? `${turn.statusText} · ${turn.tools.length} ${turn.tools.length === 1 ? "action" : "actions"}`
        : `${turn.statusText} · ${turn.tools.length} 项操作`)
      : turn.statusText);
  const canToggleProcess = hasProcess && !turn.isWaitingApproval;
  const toggleProcess = (): void => {
    if (terminal) setTerminalExpanded(!processExpanded);
    else setLiveExpanded(!processExpanded);
  };
  const tailStart = Math.max(0, turn.tools.length - LIVE_VISIBLE_TOOLS);
  const visibleTools = terminal || showAllLiveTools || turn.tools.length <= LIVE_VISIBLE_TOOLS
    ? turn.tools
    : turn.tools.filter((row, index) => index >= tailStart || row.status === "pending_approval" || row.status === "running");
  const hiddenLiveTools = turn.tools.length - visibleTools.length;
  const canFoldLiveTools = !terminal && turn.tools.length > LIVE_VISIBLE_TOOLS && (hiddenLiveTools > 0 || showAllLiveTools);

  return <>
    <div className="bot-turn-card__status" role="status" aria-live="polite">
      <StatusIcon status={status} />
      {canToggleProcess ? <button type="button" className="bot-turn-card__disclosure" aria-expanded={processExpanded} aria-controls={id} onClick={toggleProcess}>
        <span aria-hidden="true">{processExpanded ? "▾" : "▸"}</span>{processSummary}
      </button> : <span>{processSummary}</span>}
    </div>
    {hasProcess && processExpanded ? <div id={id} className="bot-turn-card__process">
      {turn.reasoning ? <ReasoningDisclosure reasoning={turn.reasoning} en={en} /> : null}
      {canFoldLiveTools ? <button type="button" className="bot-turn-card__disclosure bot-turn-card__more" aria-expanded={showAllLiveTools} onClick={() => setShowAllLiveTools(!showAllLiveTools)}>
        <span aria-hidden="true">{showAllLiveTools ? "▾" : "▸"}</span>
        {showAllLiveTools
          ? (en ? `Hide earlier actions (${turn.tools.length} total)` : `收起先前操作（共 ${turn.tools.length} 项）`)
          : (en ? `Show ${hiddenLiveTools} earlier ${hiddenLiveTools === 1 ? "action" : "actions"}` : `展开更早的 ${hiddenLiveTools} 项操作`)}
      </button> : null}
      {visibleTools.length ? <ul className="bot-turn-card__tools" aria-label={en ? "Tool calls" : "工具调用"}>
        {visibleTools.map((row) => <ToolRow key={row.id} row={row} active={!terminal} en={en} onDecideApproval={onDecideApproval} />)}
      </ul> : null}
    </div> : null}
  </>;
}

export function BotTurnCard({ turn, avatar, stopAction, onDecideApproval, defaultCollapsed, language }: BotTurnCardProps): ReactNode {
  const id = useId();
  const en = activeLanguage(language) === "en";
  return <article className="bot-turn-card" aria-labelledby={id}>
    <header className="bot-turn-card__header">
      {avatar ? <span className="bot-turn-card__avatar">{avatar}</span> : null}
      <span id={id} className="bot-turn-card__title">{turn.header}</span>
      {stopAction ? <span className="bot-turn-card__stop">{stopAction}</span> : null}
    </header>
    <TurnProcess key={turn.id} turn={turn} onDecideApproval={onDecideApproval} defaultCollapsed={defaultCollapsed} en={en} />
  </article>;
}
