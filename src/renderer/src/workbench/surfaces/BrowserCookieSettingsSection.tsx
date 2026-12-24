import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../../shared/contracts";
import type {
  BrowserCookieSettings,
  BrowserCookieSettingsUpdate,
} from "../../../../shared/browser-cookies/types";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { browserCookieCopy } from "./browser-cookie-copy";

export interface BrowserCookieSettingsSectionProps {
  language: Language;
  invoke?: <T>(channel: string, payload?: unknown) => Promise<T>;
}

const defaultInvoke = <T,>(channel: string, payload?: unknown): Promise<T> =>
  window.moshi.invoke<T>(channel, payload);

export function BrowserCookieSettingsSection({
  language,
  invoke = defaultInvoke,
}: BrowserCookieSettingsSectionProps): React.JSX.Element {
  const t = browserCookieCopy[language];
  const [settings, setSettings] = useState<BrowserCookieSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "info" | "error"; text: string } | null>(null);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    void invoke<BrowserCookieSettings>(ch.webCookieSettingsGet)
      .then((res) => {
        if (aliveRef.current && res) setSettings(res);
      })
      .catch(() => {
        // Ignore in stripped environments without browser cookie handlers
      });
    return () => {
      aliveRef.current = false;
    };
  }, [invoke]);

  const update = async (patch: BrowserCookieSettingsUpdate): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const next = await invoke<BrowserCookieSettings>(ch.webCookieSettingsSet, patch);
      if (aliveRef.current && next) setSettings(next);
    } catch (error) {
      if (aliveRef.current) {
        setNotice({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  const clearDeclined = async (): Promise<void> => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await invoke<{ cleared: number }>(ch.webSignInOfferClearDeclined);
      if (aliveRef.current) {
        setSettings((prev) => (prev ? { ...prev, declinedSiteCount: 0 } : prev));
        setNotice({ kind: "info", text: t.settingsClearedDeclined(res?.cleared ?? 0) });
      }
    } catch (error) {
      if (aliveRef.current) {
        setNotice({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      if (aliveRef.current) setBusy(false);
    }
  };

  if (!settings) return <></>;

  return (
    <div className="settings-box" data-testid="browser-cookie-settings-section">
      <div className="settings-row">
        <strong>{t.settingsTitle}</strong>
      </div>

      <label className="settings-row settings-row--switch">
        <span>
          <strong>{t.settingsSuggestLabel}</strong>
          <small>{t.settingsSuggestHint}</small>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label={t.settingsSuggestLabel}
          checked={settings.browserSuggestSignInImport}
          disabled={busy}
          onChange={(event) => void update({ browserSuggestSignInImport: event.target.checked })}
        />
      </label>

      <label className="settings-row settings-row--switch">
        <span>
          <strong>{t.settingsKeepSessionLabel}</strong>
          <small>
            {settings.secureStorageAvailable
              ? t.settingsKeepSessionHint
              : t.settingsInsecureStorage(settings.secureStorageReason)}
          </small>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label={t.settingsKeepSessionLabel}
          checked={settings.secureStorageAvailable && settings.browserKeepSessionCookies}
          disabled={busy || !settings.secureStorageAvailable}
          onChange={(event) => void update({ browserKeepSessionCookies: event.target.checked })}
        />
      </label>

      <div className="settings-row">
        <span>
          <small>{t.settingsDeclinedCount(settings.declinedSiteCount)}</small>
        </span>
        <button
          type="button"
          className="settings-button settings-button--small"
          disabled={busy || settings.declinedSiteCount === 0}
          onClick={() => void clearDeclined()}
        >
          {t.settingsClearDeclined}
        </button>
      </div>

      {notice ? (
        <p
          className={notice.kind === "error" ? "dialog-error" : "settings-hint"}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          {notice.text}
        </p>
      ) : null}
    </div>
  );
}
