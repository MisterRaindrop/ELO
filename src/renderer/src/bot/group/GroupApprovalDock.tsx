// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The room's approval dock: every member's pending permission requests in one place above the
// composer. One request shows at a time, the member's oldest; with several members waiting, a picker
// says who, as Orca's dock does. Allow and Deny answer it here; 查看 jumps to its card in the room.
import { useState } from "react";
import type { Language } from "../../../../shared/contracts";
import type { ApprovalRecord } from "../../../../shared/execution-contracts";
import { activeLanguage } from "../../locale";
import type { DockEntry } from "./group-room";

const riskLabelZh: Record<ApprovalRecord["risk"], string> = { low: "低风险", high: "高风险", hard_floor: "必须由你决定" };
const riskLabelEn: Record<ApprovalRecord["risk"], string> = { low: "Low risk", high: "High risk", hard_floor: "Your approval required" };

export function GroupApprovalDock({ entries, busy, language, onDecide, onShow }: {
  entries: readonly DockEntry[];
  /** Executions with an answer on its way: their buttons wait. */
  busy: ReadonlySet<string>;
  language?: Language;
  onDecide(approval: ApprovalRecord, approve: boolean): void;
  /** Jumps to the request's card in the room. */
  onShow?(approval: ApprovalRecord): void;
}): React.JSX.Element | null {
  const en = activeLanguage(language) === "en";
  const riskLabel = en ? riskLabelEn : riskLabelZh;
  const [selected, setSelected] = useState<string>();
  const entry = entries.find((candidate) => candidate.botId === selected) ?? entries[0];
  if (!entry) return null;
  const memberFallback = en ? "Member" : "成员";
  const name = entry.bot?.name ?? memberFallback;
  const waiting = busy.has(entry.execution.id);
  const memberLabel = (candidate: DockEntry): string => {
    const who = candidate.bot?.name ?? memberFallback;
    return en
      ? `${who} · Needs approval${candidate.more ? ` (${candidate.more + 1})` : ""}`
      : `${who} · 等你批准${candidate.more ? `（${candidate.more + 1}）` : ""}`;
  };
  return (
    <section className="bot-group-dock" aria-label={en ? "Needs your approval" : "等你批准"}>
      <div className="bot-group-dock__who">
        {entries.length > 1 ? (
          <select aria-label={en ? "Members waiting for approval" : "等你批准的成员"} value={entry.botId} onChange={(event) => setSelected(event.target.value)}>
            {entries.map((candidate) => (
              <option key={candidate.botId} value={candidate.botId}>{memberLabel(candidate)}</option>
            ))}
          </select>
        ) : <span>{en ? `${name} · Needs approval${entry.more ? ` (${entry.more + 1})` : ""}` : `${name} · 等你批准${entry.more ? `（${entry.more + 1}）` : ""}`}</span>}
        <small>{entry.execution.target}</small>
      </div>
      <div className="bot-group-dock__request">
        <code title={entry.approval.command}>{entry.approval.command}</code>
        <small className={`bot-group-dock__risk bot-group-dock__risk--${entry.approval.risk}`}>{riskLabel[entry.approval.risk]}</small>
      </div>
      <div className="bot-group-dock__actions">
        {onShow ? <button type="button" onClick={() => onShow(entry.approval)}>{en ? "View" : "查看"}</button> : null}
        <button type="button" className="danger" disabled={waiting} onClick={() => onDecide(entry.approval, false)}>{en ? "Deny" : "拒绝"}</button>
        <button type="button" className="primary" disabled={waiting} onClick={() => onDecide(entry.approval, true)}>{en ? "Allow" : "允许"}</button>
      </div>
    </section>
  );
}
