import { useMemo, useState } from "react";
import type { InboxActionInput, InboxBucket, InboxItem } from "../types";
import { formatRelativeTime, normalizeStateTone } from "../utils";

interface InboxViewProps {
  items: InboxItem[];
  badgeCount: number;
  busyKey: string | null;
  onAction: (input: InboxActionInput) => Promise<void>;
  onOpenSession: (sessionId: string) => void;
}

const SHELVES: Array<{ id: InboxBucket; label: string }> = [
  { id: "inbox", label: "Inbox" },
  { id: "working", label: "Working" },
  { id: "settled", label: "Settled" },
];

export function InboxView({
  items,
  badgeCount,
  busyKey,
  onAction,
  onOpenSession,
}: InboxViewProps) {
  const [shelf, setShelf] = useState<InboxBucket>("inbox");

  const counts = useMemo(() => {
    const map: Record<InboxBucket, number> = { inbox: 0, working: 0, settled: 0 };
    for (const item of items) {
      if (item.bucket === "inbox" || item.bucket === "working" || item.bucket === "settled") {
        map[item.bucket] += 1;
      } else {
        map.settled += 1;
      }
    }
    return map;
  }, [items]);

  const visibleItems = useMemo(
    () => items.filter((item) => item.bucket === shelf),
    [items, shelf],
  );

  const hasUnread = useMemo(
    () => items.some((item) => item.unread && !item.archived),
    [items],
  );

  return (
    <section className="stack" aria-label="Inbox Triage">
      <div className="row-between">
        <div className="segmented" role="tablist" aria-label="Inbox shelves">
          {SHELVES.map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={shelf === tab.id}
              className={`segmented-btn ${shelf === tab.id ? "active" : ""}`}
              onClick={() => setShelf(tab.id)}
            >
              <span>{tab.label}</span>
              <span className="segmented-count">{counts[tab.id]}</span>
            </button>
          ))}
        </div>

        <div className="row">
          {badgeCount > 0 && (
            <span className="pill pill-accent" data-testid="inbox-unread-pill">
              {badgeCount} attention
            </span>
          )}
          {hasUnread && (
            <button
              type="button"
              className="btn btn-sm"
              disabled={busyKey !== null}
              onClick={() => void onAction({ action: "markAllRead" })}
            >
              Mark All Read
            </button>
          )}
        </div>
      </div>

      {visibleItems.length === 0 ? (
        <div className="card empty-state">
          <p className="empty-state-title">No items in {shelf}</p>
          <p className="empty-state-sub">
            {shelf === "inbox"
              ? "Everything requiring attention is cleared."
              : shelf === "working"
                ? "Active bot and session runs will appear here."
                : "Settled and archived threads appear here."}
          </p>
        </div>
      ) : (
        <div className="stack">
          {visibleItems.map((item) => {
            const tone = normalizeStateTone(item.state);
            const itemBusy = busyKey === item.threadKey;
            return (
              <article
                key={item.threadKey}
                className={`item-card ${item.unread ? "unread" : ""}`}
                data-testid={`inbox-item-${item.threadKey}`}
              >
                <div className="row-between">
                  <div className="row" style={{ gap: 8 }}>
                    <span className={`status-dot ${tone}`} />
                    <h3 className="item-title">{item.title || item.threadKey}</h3>
                    {item.unread && <span className="pill pill-accent">Unread</span>}
                  </div>
                  <span className="item-meta">{formatRelativeTime(item.timestamp)}</span>
                </div>

                {item.detail && <p className="item-detail">{item.detail}</p>}

                <div className="row">
                  <span className="pill pill-mono">{item.source}</span>
                  <span className="pill">{item.state}</span>
                  {item.agentType && <span className="pill pill-blue">{item.agentType}</span>}
                  {item.directory && (
                    <span className="pill pill-mono" title={item.directory}>
                      {item.directory}
                    </span>
                  )}
                </div>

                <div className="row">
                  {item.sessionId && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => onOpenSession(item.sessionId!)}
                    >
                      Open Session
                    </button>
                  )}

                  {item.unread ? (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={itemBusy}
                      onClick={() =>
                        void onAction({
                          action: "markRead",
                          threadKey: item.threadKey,
                          eventId: item.eventId,
                        })
                      }
                    >
                      Mark Read
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={itemBusy}
                      onClick={() =>
                        void onAction({
                          action: "markUnread",
                          threadKey: item.threadKey,
                          eventId: item.eventId,
                        })
                      }
                    >
                      Mark Unread
                    </button>
                  )}

                  {!item.archived ? (
                    <>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={itemBusy}
                        onClick={() =>
                          void onAction({
                            action: "archive",
                            threadKey: item.threadKey,
                            eventId: item.eventId,
                          })
                        }
                      >
                        Settle
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={itemBusy}
                        onClick={() =>
                          void onAction({
                            action: "archive",
                            threadKey: item.threadKey,
                            eventId: item.eventId,
                          })
                        }
                      >
                        Archive
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={itemBusy}
                      onClick={() =>
                        void onAction({
                          action: "unarchive",
                          threadKey: item.threadKey,
                          eventId: item.eventId,
                        })
                      }
                    >
                      Restore
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
