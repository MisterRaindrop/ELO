import { useEffect, useState } from "react";
import type { ApprovalRequest } from "../types";
import { formatCountdown } from "../utils";
import { CheckIcon, CloseIcon, ShieldCheckIcon } from "./Icons";

interface ApprovalsViewProps {
  approvals: ApprovalRequest[];
  resolvingId: string | null;
  onResolve: (id: string, allowed: boolean) => Promise<void>;
}

function formatDetails(details: unknown): string {
  if (details === null || details === undefined) return "";
  if (typeof details === "string") return details;
  try {
    return JSON.stringify(details, null, 2);
  } catch {
    return String(details);
  }
}

export function ApprovalsView({ approvals, resolvingId, onResolve }: ApprovalsViewProps) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (approvals.length === 0) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [approvals.length]);

  return (
    <section className="stack" aria-label="Pending Approvals">
      <div className="row-between">
        <div className="row">
          <ShieldCheckIcon size={18} />
          <h2 style={{ margin: 0, fontSize: 16 }}>Pending Approvals</h2>
          {approvals.length > 0 && (
            <span className="pill pill-danger" data-testid="approvals-urgent-count">
              {approvals.length} urgent
            </span>
          )}
        </div>
      </div>

      {approvals.length === 0 ? (
        <div className="card empty-state">
          <p className="empty-state-title">All clear</p>
          <p className="empty-state-sub">
            No pending agent tool or command approvals waiting right now.
          </p>
        </div>
      ) : (
        <div className="stack">
          {approvals.map((approval) => {
            const isBusy = resolvingId === approval.id;
            const detailText = formatDetails(approval.details);
            return (
              <article
                key={approval.id}
                className="item-card unread"
                data-testid={`approval-card-${approval.id}`}
              >
                <div className="row-between">
                  <div className="row">
                    <span className="status-dot waiting" />
                    <h3 className="item-title">{approval.method}</h3>
                  </div>
                  <span className="pill pill-amber pill-mono">
                    Expires {formatCountdown(approval.expiresAtMs, nowMs)}
                  </span>
                </div>

                <div className="row">
                  <span className="pill pill-mono">Thread: {approval.threadId}</span>
                  <span className="pill pill-mono">Turn: {approval.turnId}</span>
                </div>

                {detailText && <pre className="code-block">{detailText}</pre>}

                <div className="row">
                  <button
                    type="button"
                    className="btn btn-accent"
                    disabled={isBusy}
                    onClick={() => void onResolve(approval.id, true)}
                  >
                    <CheckIcon size={15} />
                    {isBusy ? "Submitting…" : "Allow"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-danger"
                    disabled={isBusy}
                    onClick={() => void onResolve(approval.id, false)}
                  >
                    <CloseIcon size={15} />
                    Deny
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
