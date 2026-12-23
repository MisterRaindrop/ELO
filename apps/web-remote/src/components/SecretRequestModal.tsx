import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import type { SecretRequestItem } from "../types";
import { formatCountdown } from "../utils";
import { LockIcon } from "./Icons";

interface SecretRequestModalProps {
  requests: SecretRequestItem[];
  onSubmit: (id: string, value: string) => Promise<void>;
  onDecline: (id: string, reason?: string) => Promise<void>;
}

/**
 * Private Secret Request Modal.
 * Security contract:
 * - Secret value is NEVER persisted to localStorage, sessionStorage, URL, or parent state.
 * - Secret value is immediately cleared from React state and the DOM input on submit, decline,
 *   request switch, and component unmount.
 */
export function SecretRequestModal({
  requests,
  onSubmit,
  onDecline,
}: SecretRequestModalProps) {
  const active = requests[0] ?? null;
  const [secretValue, setSecretValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const inputRef = useRef<HTMLInputElement | null>(null);

  const wipeSecretState = useCallback(() => {
    setSecretValue("");
    setRevealed(false);
    if (inputRef.current) {
      inputRef.current.value = "";
    }
  }, []);

  // Wipe secret state and DOM input value whenever the active request changes or component unmounts.
  useEffect(() => {
    const inputEl = inputRef.current;
    wipeSecretState();
    setError(null);
    return () => {
      if (inputEl) {
        inputEl.value = "";
      }
      wipeSecretState();
    };
  }, [active?.id, wipeSecretState]);

  // Live TTL countdown ticker.
  useEffect(() => {
    if (!active) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);

  if (!active) {
    return null;
  }

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    const payload = secretValue;
    if (!payload) {
      setError("Enter a secret value before submitting.");
      return;
    }

    // Immediately clear React state and DOM input value before awaiting network I/O.
    wipeSecretState();
    setError(null);
    setBusy(true);
    try {
      await onSubmit(active.id, payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit secret");
    } finally {
      setBusy(false);
    }
  };

  const handleDecline = async () => {
    wipeSecretState();
    setError(null);
    setBusy(true);
    try {
      await onDecline(active.id, "Declined by user.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to decline request");
    } finally {
      setBusy(false);
    }
  };

  const remainingCountdown = formatCountdown(active.expiresAt, nowMs);

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="secret-modal-title"
      data-testid="secret-request-modal"
    >
      <div className="modal-sheet">
        <div className="row-between">
          <div className="row" style={{ gap: 12 }}>
            <span className="secret-icon-badge">
              <LockIcon size={18} />
            </span>
            <div>
              <h2 id="secret-modal-title" style={{ margin: 0, fontSize: 16.5 }}>
                Private Secret Request
              </h2>
              <div className="item-meta">
                {active.label || active.name}
                {requests.length > 1 ? ` · 1 of ${requests.length} pending` : ""}
              </div>
            </div>
          </div>

          <span className="pill pill-amber pill-mono" data-testid="secret-ttl-countdown">
            TTL {remainingCountdown}
          </span>
        </div>

        <div className="row" data-testid="secret-metadata-chips">
          <span className="pill pill-blue">{active.callerLabel}</span>
          {active.envVar && <span className="pill pill-mono">{active.envVar}</span>}
          <span className="pill pill-mono">delivery: {active.delivery}</span>
          <span className="pill pill-mono">file TTL: {active.ttlSeconds}s</span>
        </div>

        {active.reason && (
          <p className="item-detail" style={{ margin: 0 }}>
            {active.reason}
          </p>
        )}

        <form className="stack" onSubmit={handleSubmit} autoComplete="off">
          <label className="field">
            <span className="field-label">Secret Value for {active.name}</span>
            <div className="secret-input-row">
              <input
                ref={inputRef}
                type={revealed ? "text" : "password"}
                className="input input-mono"
                value={secretValue}
                onChange={(e) => setSecretValue(e.target.value)}
                placeholder="Enter secret value (never stored)"
                autoComplete="off"
                spellCheck={false}
                autoCorrect="off"
                autoCapitalize="off"
                data-1p-ignore="true"
                data-lpignore="true"
                aria-label="Secret value"
                disabled={busy}
                autoFocus
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setRevealed((prev) => !prev)}
                disabled={busy}
              >
                {revealed ? "Hide" : "Show"}
              </button>
            </div>
          </label>

          <p className="item-meta" style={{ margin: 0 }}>
            Delivered directly to the ephemeral 0600 file broker and wiped after{" "}
            {active.ttlSeconds}s. Never saved in browser storage or history.
          </p>

          {error && (
            <div className="alert-banner alert-danger" role="alert">
              {error}
            </div>
          )}

          <div className="row-between">
            <button
              type="button"
              className="btn btn-danger"
              disabled={busy}
              onClick={() => void handleDecline()}
            >
              Decline
            </button>
            <button
              type="submit"
              className="btn btn-accent"
              disabled={busy || secretValue.length === 0}
            >
              <LockIcon size={14} />
              {busy ? "Delivering…" : "Submit Securely"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
