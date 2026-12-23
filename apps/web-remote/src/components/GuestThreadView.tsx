import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { EloApiError, fetchGuestThread, submitGuestMessage } from "../api";
import type { GuestPendingMessageResponse, GuestThreadResponse } from "../types";
import { LockIcon, RefreshIcon, SendIcon } from "./Icons";

export const GUEST_MESSAGE_MAX_CHARS = 8_000;

export interface GuestThreadViewProps {
  token: string;
  baseUrl?: string;
  pollIntervalMs?: number;
}

function defaultGuestOrigin(): string {
  if (typeof window !== "undefined" && /^https?:/.test(window.location.origin)) {
    return window.location.origin;
  }
  return "";
}

function formatExpiryBadge(expiresAt: number, now: number): string {
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return "Expired";
  const totalMinutes = Math.floor(remainingMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours > 0) return `Expires in ${hours}h ${minutes}m`;
  if (minutes > 0) return `Expires in ${minutes}m`;
  return "Expires in <1m";
}

function formatMessageTimestamp(ts: number | null | undefined): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  // Support both seconds and milliseconds timestamps defensively.
  const ms = ts < 10_000_000_000 ? ts * 1000 : ts;
  return new Date(ms).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatAuthorLabel(author: string): string {
  if (author === "user") return "Owner";
  if (author === "assistant" || author === "bot") return "Assistant";
  return author;
}

export function GuestThreadView({
  token,
  baseUrl,
  pollIntervalMs = 5_000,
}: GuestThreadViewProps) {
  const origin = baseUrl ?? defaultGuestOrigin();

  const [thread, setThread] = useState<GuestThreadResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [expiredOrRevoked, setExpiredOrRevoked] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [authorName, setAuthorName] = useState("");
  const [messageText, setMessageText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submittedMessages, setSubmittedMessages] = useState<GuestPendingMessageResponse[]>([]);
  const [now, setNow] = useState(() => Date.now());

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadThread = useCallback(
    async (opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (!opts?.silent) {
        setRefreshing(true);
      }
      try {
        const data = await fetchGuestThread(origin, token, opts?.signal);
        if (!mountedRef.current) return;
        setThread(data);
        setExpiredOrRevoked(false);
        setLoadError(null);
        setNow(Date.now());
      } catch (err) {
        if (!mountedRef.current) return;
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (err instanceof EloApiError && (err.status === 410 || err.status === 404)) {
          setExpiredOrRevoked(true);
          setThread(null);
          setLoadError(null);
          return;
        }
        setLoadError(err instanceof Error ? err.message : "Failed to load shared conversation.");
      } finally {
        if (mountedRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [origin, token],
  );

  // Initial load + lightweight polling
  useEffect(() => {
    setLoading(true);
    setExpiredOrRevoked(false);
    setLoadError(null);
    setSubmittedMessages([]);

    const controller = new AbortController();
    void loadThread({ silent: false, signal: controller.signal });

    return () => {
      controller.abort();
    };
  }, [loadThread]);

  useEffect(() => {
    if (expiredOrRevoked || pollIntervalMs <= 0) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.hidden) return;
      void loadThread({ silent: true });
    }, pollIntervalMs);
    return () => clearInterval(timer);
  }, [expiredOrRevoked, loadThread, pollIntervalMs]);

  // Countdown tick
  useEffect(() => {
    if (expiredOrRevoked || !thread) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [expiredOrRevoked, thread]);

  const charCount = Array.from(messageText).length;
  const overLimit = charCount > GUEST_MESSAGE_MAX_CHARS;
  const canSubmit = !submitting && !overLimit && messageText.trim().length > 0;

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const pending = await submitGuestMessage(origin, token, {
        authorName: authorName.trim() || undefined,
        text: messageText,
      });
      if (!mountedRef.current) return;
      setMessageText("");
      setSubmittedMessages((prev) => [pending, ...prev]);
      setThread((prev) => (prev ? { ...prev, pendingCount: prev.pendingCount + 1 } : prev));
    } catch (err) {
      if (!mountedRef.current) return;
      if (err instanceof EloApiError && (err.status === 410 || err.status === 404)) {
        setExpiredOrRevoked(true);
        setThread(null);
        return;
      }
      setSubmitError(err instanceof Error ? err.message : "Could not submit message.");
    } finally {
      if (mountedRef.current) {
        setSubmitting(false);
      }
    }
  };

  if (expiredOrRevoked) {
    return (
      <div className="guest-shell" data-testid="guest-thread-view">
        <div className="guest-expired-wrap">
          <section className="card guest-expired-card" data-testid="guest-expired-state" role="status">
            <div className="guest-expired-icon">
              <LockIcon size={22} />
            </div>
            <h1 className="guest-expired-title">This guest link has expired or been revoked</h1>
            <p className="guest-expired-sub">
              Guest links automatically expire after 24 hours and can be revoked at any time by the
              thread owner. Ask the owner to share a new link if you still need access.
            </p>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div className="guest-shell" data-testid="guest-thread-view">
      <header className="topbar guest-header">
        <div className="topbar-title-group">
          <span className="brand-mark">ELO</span>
          <div className="guest-title-stack">
            <h1 className="topbar-title" data-testid="guest-thread-title">
              {thread?.title || "Shared Conversation"}
            </h1>
            <span className="guest-header-sub">
              Guest View · Read-only transcript (diffs, files, and credentials hidden)
            </span>
          </div>
        </div>
        <div className="topbar-actions">
          {thread ? (
            <span className="pill pill-amber" data-testid="guest-expiry-badge">
              {formatExpiryBadge(thread.expiresAt, now)}
            </span>
          ) : null}
          {thread && thread.pendingCount > 0 ? (
            <span className="pill pill-blue" data-testid="guest-pending-count">
              {thread.pendingCount} pending approval
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-sm"
            disabled={refreshing || loading}
            onClick={() => void loadThread({ silent: false })}
            aria-label="Refresh thread"
          >
            <RefreshIcon size={14} />
            <span>{refreshing ? "Refreshing" : "Refresh"}</span>
          </button>
        </div>
      </header>

      <main className="guest-main">
        {loadError ? (
          <div className="alert-banner alert-danger" role="alert">
            {loadError}
          </div>
        ) : null}

        {loading && !thread ? (
          <div className="card empty-state" role="status">
            <p className="empty-state-title">Loading shared conversation…</p>
          </div>
        ) : (
          <>
            <section
              className="guest-transcript"
              aria-label="Conversation transcript"
              data-testid="guest-transcript"
            >
              {thread && thread.messages.length === 0 ? (
                <div className="card empty-state">
                  <p className="empty-state-title">No messages yet</p>
                  <p className="empty-state-sub">
                    Messages in this shared conversation will appear here live.
                  </p>
                </div>
              ) : (
                thread?.messages.map((msg) => {
                  const isUser = msg.author === "user";
                  const time = formatMessageTimestamp(msg.createdAt);
                  return (
                    <article
                      key={msg.id}
                      className={`guest-message ${isUser ? "guest-message--user" : "guest-message--assistant"}`}
                      data-testid={`guest-msg-${msg.id}`}
                    >
                      <div className="guest-message__meta">
                        <span className="guest-message__author">{formatAuthorLabel(msg.author)}</span>
                        {time ? <time className="guest-message__time">{time}</time> : null}
                      </div>
                      <div className="guest-message__text">{msg.text}</div>
                    </article>
                  );
                })
              )}
            </section>

            {submittedMessages.length > 0 ? (
              <section
                className="card guest-pending-panel"
                role="status"
                aria-live="polite"
                data-testid="guest-pending-confirmation"
              >
                <div className="row-between">
                  <strong className="guest-pending-title">Pending owner approval</strong>
                  <span className="pill pill-amber">Awaiting review</span>
                </div>
                <p className="item-detail">
                  Your message was submitted and is waiting for the thread owner to review and
                  approve before it is sent to the agent.
                </p>
                <ul className="guest-pending-list">
                  {submittedMessages.map((item) => (
                    <li key={item.id} className="guest-pending-item">
                      <span className="guest-pending-item__author">
                        {item.authorName || "Guest"}
                      </span>
                      <span className="guest-pending-item__text">{item.text}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}

            <form
              className="card guest-composer"
              onSubmit={(event) => void handleSubmit(event)}
              data-testid="guest-composer"
            >
              <div className="row-between">
                <strong className="guest-composer__title">Suggest a message</strong>
                <span className="item-meta">Requires owner approval before sending</span>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="guest-author-input">
                  Your name (optional)
                </label>
                <input
                  id="guest-author-input"
                  type="text"
                  className="input"
                  maxLength={200}
                  placeholder="Guest"
                  value={authorName}
                  disabled={submitting}
                  onChange={(event) => setAuthorName(event.target.value)}
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="guest-message-input">
                  Message
                </label>
                <textarea
                  id="guest-message-input"
                  className="guest-textarea"
                  rows={3}
                  placeholder="Write a message for the thread owner to review…"
                  value={messageText}
                  disabled={submitting}
                  onChange={(event) => setMessageText(event.target.value)}
                />
              </div>

              {submitError ? (
                <div className="alert-banner alert-danger" role="alert">
                  {submitError}
                </div>
              ) : null}

              <div className="row-between">
                <span
                  className={`guest-char-counter${overLimit ? " guest-char-counter--over" : ""}`}
                  data-testid="guest-char-count"
                >
                  {charCount.toLocaleString()} / {GUEST_MESSAGE_MAX_CHARS.toLocaleString()}
                </span>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={!canSubmit}
                  data-testid="guest-submit-btn"
                >
                  <SendIcon size={14} />
                  <span>{submitting ? "Submitting…" : "Submit for Approval"}</span>
                </button>
              </div>
            </form>
          </>
        )}
      </main>
    </div>
  );
}
