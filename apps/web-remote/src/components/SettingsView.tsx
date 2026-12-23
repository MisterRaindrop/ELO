import type { SavedSession, ServerInfo, StreamState, ThemeMode } from "../types";
import { formatDurationMs } from "../utils";
import { LogOutIcon, MoonIcon, RefreshIcon, ServerIcon, SunIcon } from "./Icons";

interface SettingsViewProps {
  session: SavedSession;
  serverInfo: ServerInfo | null;
  streamState: StreamState;
  theme: ThemeMode;
  syncing: boolean;
  onSyncNow: () => void;
  onToggleTheme: () => void;
  onDisconnect: () => void;
  onForgetDevice: () => void;
}

export function SettingsView({
  session,
  serverInfo,
  streamState,
  theme,
  syncing,
  onSyncNow,
  onToggleTheme,
  onDisconnect,
  onForgetDevice,
}: SettingsViewProps) {
  const streamTone =
    streamState === "live"
      ? "pill-accent"
      : streamState === "reconnecting" || streamState === "connecting"
        ? "pill-amber"
        : "pill-danger";

  return (
    <section className="stack" aria-label="Server Status and Settings">
      <div className="card stack">
        <div className="row-between">
          <div className="row">
            <ServerIcon size={18} />
            <h2 style={{ margin: 0, fontSize: 16 }}>Gateway Status</h2>
          </div>
          <span className={`pill ${streamTone}`} data-testid="stream-status-pill">
            {streamState === "live"
              ? "Live Events Connected"
              : streamState === "connecting"
                ? "Connecting…"
                : streamState === "reconnecting"
                  ? "Reconnecting…"
                  : "Offline"}
          </span>
        </div>

        <div className="meta-grid" data-testid="server-info-grid">
          <div className="meta-tile">
            <span className="meta-tile-label">Mode</span>
            <span className="meta-tile-value">{serverInfo?.mode ?? "unknown"}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Version</span>
            <span className="meta-tile-value">{serverInfo?.version ?? "—"}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Uptime</span>
            <span className="meta-tile-value">
              {serverInfo ? formatDurationMs(serverInfo.uptimeMs) : "—"}
            </span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Protocol</span>
            <span className="meta-tile-value">v{session.protocol}</span>
          </div>
        </div>

        {serverInfo?.domains && serverInfo.domains.length > 0 && (
          <div className="stack" style={{ gap: 6 }}>
            <span className="field-label">Active Core Domains ({serverInfo.domains.length})</span>
            <div className="row" data-testid="server-domains-list">
              {serverInfo.domains.map((domain) => (
                <span key={domain} className="pill pill-mono">
                  {domain}
                </span>
              ))}
            </div>
          </div>
        )}

        <div className="row">
          <button
            type="button"
            className="btn btn-sm"
            onClick={onSyncNow}
            disabled={syncing}
          >
            <RefreshIcon size={14} />
            {syncing ? "Syncing…" : "Refresh Status"}
          </button>
        </div>
      </div>

      <div className="card stack">
        <h3 style={{ margin: 0, fontSize: 15 }}>Connection &amp; Appearance</h3>
        <div className="meta-grid">
          <div className="meta-tile">
            <span className="meta-tile-label">Server URL</span>
            <span className="meta-tile-value">{session.serverUrl}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Device</span>
            <span className="meta-tile-value">{session.deviceName}</span>
          </div>
          <div className="meta-tile">
            <span className="meta-tile-label">Device ID</span>
            <span className="meta-tile-value">{session.deviceId}</span>
          </div>
        </div>

        <div className="row-between" style={{ paddingTop: 4 }}>
          <div>
            <div style={{ fontSize: 14, fontWeight: 600 }}>Theme</div>
            <div className="item-meta">
              Switch between ELO Liquid Frosted Dark and Light appearance.
            </div>
          </div>
          <button
            type="button"
            className="btn"
            onClick={onToggleTheme}
            data-testid="theme-toggle-btn"
          >
            {theme === "dark" ? <SunIcon size={15} /> : <MoonIcon size={15} />}
            {theme === "dark" ? "Switch to Light" : "Switch to Dark"}
          </button>
        </div>
      </div>

      <div className="card stack">
        <h3 style={{ margin: 0, fontSize: 15 }}>Session Controls</h3>
        <p className="item-detail">
          Disconnect returns to the pairing screen while keeping your saved device token for
          quick reconnect. Sign Out removes the device token from this browser.
        </p>
        <div className="row">
          <button type="button" className="btn" onClick={onDisconnect}>
            Disconnect
          </button>
          <button
            type="button"
            className="btn btn-danger"
            onClick={onForgetDevice}
            data-testid="sign-out-btn"
          >
            <LogOutIcon size={15} />
            Sign Out &amp; Forget Device
          </button>
        </div>
      </div>
    </section>
  );
}
