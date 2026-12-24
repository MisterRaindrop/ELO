// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { FloatingSnapshot } from "../../../shared/floating-workspace";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { BrowserCookieSettingsSection } from "../workbench/surfaces/BrowserCookieSettingsSection";
import { announceFloatingSettings, invokeFloating } from "./client";
import { floatingCopy } from "./copy";
import "./floating-workspace.css";

/** Integration entry point for 工作流 / Workflows; this component owns its desktop-only settings. */
export function FloatingWorkspaceSettingsPage({ language, invoke = invokeFloating }: { language: Language; invoke?: typeof invokeFloating }): React.JSX.Element {
  const t = floatingCopy[language];
  const [snapshot, setSnapshot] = useState<FloatingSnapshot>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    void invoke<FloatingSnapshot>(ch.get).then((value) => {
      if (alive.current && value?.settings) setSnapshot(value);
    }).catch(() => {
      if (alive.current) setError(true);
    });
    return () => { alive.current = false; };
  }, [invoke]);

  const update = async (channel: string, value?: unknown): Promise<void> => {
    setBusy(true);
    setError(false);
    try {
      const next = await invoke<FloatingSnapshot>(channel, value);
      if (alive.current) {
        setSnapshot(next);
        announceFloatingSettings(next.settings);
      }
    } catch {
      if (alive.current) setError(true);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <div className="floating-settings">
      {error && <p className="dialog-error" role="alert">{t.error}</p>}
      {snapshot ? (
        <div className="settings-box">
          <label className="settings-row settings-row--switch">
            <span>
              <strong>{t.enable}</strong>
              <small>{t.hint}</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label={t.enable}
              checked={snapshot.settings.enabled}
              disabled={busy}
              onChange={(e) => void update(ch.settings, { enabled: e.target.checked })}
            />
          </label>
          <div className="settings-row settings-row--stack">
            <label className="floating-settings__field">
              <strong>{t.directory}</strong>
              <small>{t.directoryHint}</small>
              <input
                aria-label={t.directory}
                className="mono"
                readOnly
                value={snapshot.settings.directory || snapshot.notesDirectory}
              />
            </label>
            <div className="floating-settings__buttons">
              <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => void update(ch.pickDirectory)}>
                {t.choose}
              </button>
              <button type="button" className="settings-button settings-button--small" disabled={busy} onClick={() => void update(ch.settings, { directory: "" })}>
                {t.defaultDirectory}
              </button>
            </div>
          </div>
          <label className="settings-row">
            <span>
              <strong>{t.location}</strong>
              <small>{t.shortcut}</small>
            </span>
            <select
              aria-label={t.location}
              value={snapshot.settings.triggerLocation}
              disabled={busy}
              onChange={(e) => void update(ch.settings, { triggerLocation: e.target.value })}
            >
              <option value="floating-button">{t.floating}</option>
              <option value="status-bar">{t.status}</option>
            </select>
          </label>
        </div>
      ) : (
        <p className="settings-hint">{t.loading}</p>
      )}
      <BrowserCookieSettingsSection language={language} invoke={invoke} />
    </div>
  );
}
