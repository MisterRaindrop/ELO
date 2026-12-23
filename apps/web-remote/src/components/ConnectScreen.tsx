import { useCallback, useEffect, useState, type FormEvent } from "react";
import { EloApiError, EloRemoteClient, normalizeServerUrl } from "../api";
import type { SavedSession } from "../types";
import { LockIcon, RefreshIcon, ServerIcon } from "./Icons";

interface ConnectScreenProps {
  initialServerUrl: string;
  initialPairingCode?: string;
  savedSession: SavedSession | null;
  authNotice?: string | null;
  onPaired: (session: SavedSession) => void;
  onQuickReconnect: (session: SavedSession) => void;
  onForgetSavedSession: () => void;
}

type HealthState =
  | { status: "checking" }
  | { status: "ok"; protocol: number }
  | { status: "error"; message: string };

export function ConnectScreen({
  initialServerUrl,
  initialPairingCode = "",
  savedSession,
  authNotice,
  onPaired,
  onQuickReconnect,
  onForgetSavedSession,
}: ConnectScreenProps) {
  const [serverUrl, setServerUrl] = useState(initialServerUrl);
  const [pairingCode, setPairingCode] = useState(initialPairingCode);
  const [deviceName, setDeviceName] = useState("ELO Web Remote");
  const [health, setHealth] = useState<HealthState>({ status: "checking" });
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const probeHealth = useCallback(async (rawUrl: string) => {
    let normalized: string;
    try {
      normalized = normalizeServerUrl(rawUrl);
    } catch (err) {
      setHealth({
        status: "error",
        message: err instanceof Error ? err.message : "Invalid server URL",
      });
      return;
    }

    setHealth({ status: "checking" });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const client = new EloRemoteClient(normalized);
      const res = await client.getHealth(controller.signal);
      setHealth({ status: "ok", protocol: res.protocol });
    } catch (err) {
      setHealth({
        status: "error",
        message:
          err instanceof Error && err.name !== "AbortError"
            ? err.message
            : "Server unreachable",
      });
    } finally {
      clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    void probeHealth(serverUrl);
  }, [probeHealth, serverUrl]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    setError(null);

    const trimmedCode = pairingCode.trim();
    if (!trimmedCode) {
      setError("Enter a one-time pairing code from elo-core serve.");
      return;
    }

    let normalized: string;
    try {
      normalized = normalizeServerUrl(serverUrl);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Invalid server URL");
      return;
    }

    setSubmitting(true);
    try {
      const client = new EloRemoteClient(normalized);
      const paired = await client.pair(trimmedCode, deviceName);
      setPairingCode("");
      onPaired({
        serverUrl: normalized,
        token: paired.token,
        deviceId: paired.deviceId,
        deviceName: paired.name || deviceName.trim() || "ELO Web Remote",
        protocol: paired.protocol,
        expiresAt: paired.expiresAt,
      });
    } catch (err) {
      if (err instanceof EloApiError) {
        setError(err.message);
      } else {
        setError(err instanceof Error ? err.message : "Pairing failed");
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="connect-screen">
      <section className="card connect-card" aria-label="Connect to ELO Gateway">
        <div className="connect-header">
          <div className="row-between">
            <div className="row">
              <span className="brand-mark">ELO</span>
              <span className="pill pill-mono">Web Remote</span>
            </div>
            {health.status === "ok" && (
              <span className="pill pill-accent" data-testid="health-badge">
                <span className="status-dot running" />
                Gateway Ready · v{health.protocol}
              </span>
            )}
            {health.status === "checking" && (
              <span className="pill" data-testid="health-badge">
                Checking…
              </span>
            )}
            {health.status === "error" && (
              <span className="pill pill-danger" data-testid="health-badge">
                Offline
              </span>
            )}
          </div>
          <h1 className="connect-title">Connect to ELO Core</h1>
          <p className="connect-subtitle">
            Pair with your running <code>elo-core serve</code> gateway to triage inbox
            items, inspect live sessions, approve tool runs, and fulfill private secret
            requests.
          </p>
        </div>

        {authNotice && (
          <div className="alert-banner alert-amber" role="status" style={{ marginBottom: 14 }}>
            {authNotice}
          </div>
        )}

        {savedSession && (
          <div
            className="card card-compact stack"
            style={{ marginBottom: 16, background: "var(--bg-input)" }}
            data-testid="saved-session-card"
          >
            <div className="row-between">
              <div className="row">
                <ServerIcon size={16} />
                <div>
                  <div style={{ fontSize: 13, fontWeight: 600 }}>{savedSession.deviceName}</div>
                  <div className="item-meta">{savedSession.serverUrl}</div>
                </div>
              </div>
              <span className="pill pill-accent">Saved</span>
            </div>
            <div className="row">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ flex: 1 }}
                onClick={() => onQuickReconnect(savedSession)}
              >
                Reconnect Saved Session
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={onForgetSavedSession}
              >
                Forget
              </button>
            </div>
          </div>
        )}

        <form className="stack" onSubmit={handleSubmit}>
          <label className="field">
            <span className="field-label">Server URL</span>
            <div className="row" style={{ flexWrap: "nowrap" }}>
              <input
                type="url"
                className="input input-mono"
                value={serverUrl}
                onChange={(e) => setServerUrl(e.target.value)}
                placeholder="http://127.0.0.1:7420"
                autoComplete="url"
                spellCheck={false}
                required
              />
              <button
                type="button"
                className="btn btn-icon"
                onClick={() => void probeHealth(serverUrl)}
                title="Check server health"
                aria-label="Check server health"
              >
                <RefreshIcon size={16} />
              </button>
            </div>
            {health.status === "error" && (
              <span className="item-meta" style={{ color: "var(--danger-text)" }}>
                {health.message}
              </span>
            )}
          </label>

          <label className="field">
            <span className="field-label">One-Time Pairing Code</span>
            <input
              type="text"
              className="input input-mono"
              value={pairingCode}
              onChange={(e) => setPairingCode(e.target.value)}
              placeholder="Paste pairing code from --print-pairing"
              autoComplete="off"
              spellCheck={false}
              required
            />
          </label>

          <label className="field">
            <span className="field-label">Device Name</span>
            <input
              type="text"
              className="input"
              value={deviceName}
              onChange={(e) => setDeviceName(e.target.value)}
              placeholder="ELO Web Remote"
              maxLength={64}
            />
          </label>

          {error && (
            <div className="alert-banner alert-danger" role="alert">
              {error}
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary"
            disabled={submitting}
            style={{ width: "100%", height: 42 }}
          >
            <LockIcon size={15} />
            {submitting ? "Pairing…" : "Pair & Connect"}
          </button>
        </form>
      </section>
    </main>
  );
}
