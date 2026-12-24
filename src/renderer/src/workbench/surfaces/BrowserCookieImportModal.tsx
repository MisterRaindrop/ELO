// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  isValidBrowserProfileId,
  type BrowserCookieImportItem,
  type BrowserImportCookiesResult,
  type BrowserProfileInfo,
} from "../../../../shared/browser-agent-loop";
import type { Language } from "../../../../shared/contracts";
import { extractEligibleHttpsHost } from "../../../../shared/browser-cookies/sites";
import type {
  AllSitesConfirmationResult,
  BrowserClearCookiesResult,
  BrowserCookieRefreshSource,
  BrowserCookieTarget,
  CookieImportScope,
  DetectedExternalBrowser,
  ExternalBrowserFamily,
  ExternalCookieImportResult,
} from "../../../../shared/browser-cookies/types";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
import { BrowserBrandIcon } from "./BrowserBrandIcon";
import { BrowserCookieSitePicker, type PickerScopeState } from "./BrowserCookieSitePicker";
import {
  browserCookieCopy,
  formatCookieFailureMessage,
  formatImportSummaryText,
  formatRefreshSummaryText,
} from "./browser-cookie-copy";

const LAST_SOURCE_STORAGE_KEY = "moshi:browser-cookie-import:last-source";

function readLastUsedSource(): { family: ExternalBrowserFamily; profile: string } | null {
  try {
    const raw = window.localStorage?.getItem(LAST_SOURCE_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { family?: unknown; profile?: unknown };
    if (typeof parsed.family === "string" && typeof parsed.profile === "string") {
      return { family: parsed.family as ExternalBrowserFamily, profile: parsed.profile };
    }
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeLastUsedSource(family: ExternalBrowserFamily, profile: string): void {
  try {
    window.localStorage?.setItem(LAST_SOURCE_STORAGE_KEY, JSON.stringify({ family, profile }));
  } catch {
    // ignore storage errors
  }
}

export interface BrowserCookieImportModalProps {
  open: boolean;
  onClose: () => void;
  language: Language;
  target: BrowserCookieTarget;
  tabId?: string;
  currentUrl?: string;
  tunneled?: boolean;
  profiles?: BrowserProfileInfo[];
  onProfileChange?: (profileId: string) => void;
  onProfilesChanged?: () => void;
  onReloadPage?: () => void;
}

export function BrowserCookieImportModal({
  open,
  onClose,
  language,
  target,
  tabId,
  currentUrl,
  tunneled = false,
  profiles = [],
  onProfileChange,
  onProfilesChanged,
  onReloadPage,
}: BrowserCookieImportModalProps): React.JSX.Element | null {
  const t = browserCookieCopy[language];
  const isSurface = target.kind === "surface";
  const activeProfileId = isSurface ? target.profileId : DEFAULT_BROWSER_PROFILE_ID;
  const currentHost = useMemo(
    () => (tunneled ? null : extractEligibleHttpsHost(currentUrl)),
    [currentUrl, tunneled],
  );

  const [activeTab, setActiveTab] = useState<"external" | "manual">("manual");
  const [userChoseTab, setUserChoseTab] = useState(false);
  const [browsers, setBrowsers] = useState<DetectedExternalBrowser[]>([]);
  const [detecting, setDetecting] = useState(false);
  const [selectedFamily, setSelectedFamily] = useState<ExternalBrowserFamily | "">("");
  const [selectedBrowserProfile, setSelectedBrowserProfile] = useState<string>("");
  const [scope, setScope] = useState<PickerScopeState>(() =>
    currentHost
      ? { mode: "host", host: currentHost, includeDomainCookies: true }
      : { mode: "selected", hosts: [] },
  );

  const [refreshSource, setRefreshSource] = useState<BrowserCookieRefreshSource | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [showOverrideChanged, setShowOverrideChanged] = useState(false);
  const [importing, setImporting] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [status, setStatus] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  // Manual tab & profile creation
  const [newProfileName, setNewProfileName] = useState("");
  const [manualCookieText, setManualCookieText] = useState("");

  // Inform Main when modal opens/closes so aria-modal occlusion does not discard active sign-in offers.
  useEffect(() => {
    if (!open || !tabId) return;
    void window.moshi?.invoke(ch.webSignInOfferSetOccluded, { tabId, occluded: true }).catch(() => undefined);
    return () => {
      void window.moshi?.invoke(ch.webSignInOfferSetOccluded, { tabId, occluded: false }).catch(() => undefined);
    };
  }, [open, tabId]);

  const loadRefreshSource = useCallback(async (): Promise<void> => {
    try {
      const res = await window.moshi?.invoke<{ source: BrowserCookieRefreshSource | null }>(
        ch.webCookieRefreshSource,
        { target },
      );
      setRefreshSource(res?.source ?? null);
    } catch {
      setRefreshSource(null);
    }
  }, [target]);

  useEffect(() => {
    if (!open) return;
    setStatus(null);
    setShowOverrideChanged(false);
    setUserChoseTab(false);
    setScope(
      currentHost
        ? { mode: "host", host: currentHost, includeDomainCookies: true }
        : { mode: "selected", hosts: [] },
    );

    let alive = true;
    setDetecting(true);
    void loadRefreshSource();
    void window.moshi
      ?.invoke<DetectedExternalBrowser[]>(ch.webCookieDetectBrowsers)
      .then((list) => {
        if (!alive) return;
        const detected = Array.isArray(list) ? list : [];
        setBrowsers(detected);
        if (detected.length > 0) {
          const last = readLastUsedSource();
          const preferred =
            (last && detected.find((b) => b.family === last.family)) ?? detected[0];
          const preferredProfile =
            last &&
            preferred.family === last.family &&
            preferred.profiles.some((p) => p.directory === last.profile)
              ? last.profile
              : preferred.selectedProfile;
          setSelectedFamily(preferred.family);
          setSelectedBrowserProfile(preferredProfile);
          setActiveTab((prev) => (prev === "manual" && !userChoseTab ? "external" : prev));
        } else {
          setSelectedFamily("");
          setSelectedBrowserProfile("");
        }
      })
      .catch(() => {
        if (alive) {
          setBrowsers([]);
        }
      })
      .finally(() => {
        if (alive) setDetecting(false);
      });

    return () => {
      alive = false;
    };
  }, [open, currentHost, loadRefreshSource]);

  const selectedBrowser = useMemo(
    () => browsers.find((b) => b.family === selectedFamily) ?? null,
    [browsers, selectedFamily],
  );

  if (!open) return null;

  const canImportExternal =
    Boolean(selectedBrowser && selectedBrowserProfile) &&
    !importing &&
    !refreshing &&
    !clearing &&
    ((scope.mode === "host" && Boolean(scope.host)) ||
      (scope.mode === "selected" && scope.hosts.length > 0) ||
      (scope.mode === "all" && scope.confirmed));

  const handleBrowserChange = (family: ExternalBrowserFamily): void => {
    const next = browsers.find((b) => b.family === family);
    if (!next) return;
    setSelectedFamily(next.family);
    setSelectedBrowserProfile(next.selectedProfile);
    setStatus(null);
  };

  const handleExternalImport = async (): Promise<void> => {
    if (!selectedBrowser || !selectedBrowserProfile) return;
    setImporting(true);
    setStatus(null);
    setShowOverrideChanged(false);
    setUserChoseTab(false);

    try {
      let wireScope: CookieImportScope;
      if (scope.mode === "host") {
        wireScope = {
          mode: "host",
          host: scope.host,
          includeDomainCookies: scope.includeDomainCookies,
        };
      } else if (scope.mode === "selected") {
        wireScope = { mode: "selected", hosts: scope.hosts };
      } else {
        const confirmation = await window.moshi?.invoke<AllSitesConfirmationResult>(
          ch.webCookieConfirmAllSites,
          {
            target,
            browserFamily: selectedBrowser.family,
            browserProfile: selectedBrowserProfile,
          },
        );
        if (!confirmation?.confirmationId) {
          setStatus({
            kind: "error",
            text: formatCookieFailureMessage(
              { reason: "Missing confirmation", reasonCode: "invalidConfirmation" },
              language,
            ),
          });
          return;
        }
        wireScope = { mode: "all", confirmationId: confirmation.confirmationId };
      }

      writeLastUsedSource(selectedBrowser.family, selectedBrowserProfile);
      const result = await window.moshi?.invoke<ExternalCookieImportResult>(
        ch.webCookieImportFromBrowser,
        {
          target,
          browserFamily: selectedBrowser.family,
          browserProfile: selectedBrowserProfile,
          scope: wireScope,
          ...(tabId ? { tabId } : {}),
        },
      );
      if (!result) {
        setStatus({
          kind: "error",
          text: language === "zh-CN" ? "导入失败，请重试。" : "Import failed. Please try again.",
        });
        return;
      }
      if (!result.ok) {
        setStatus({
          kind: "error",
          text: formatCookieFailureMessage(result, language),
        });
        return;
      }

      const hasWarning =
        Boolean(result.summary.warning) ||
        result.summary.writeRejectedCookies > 0 ||
        result.summary.unknownOutcomeCookies > 0;
      setStatus({
        kind: hasWarning && result.summary.importedCookies === 0 ? "error" : "info",
        text: formatImportSummaryText(result.summary, selectedBrowser.label, language),
      });
      void loadRefreshSource();
      onProfilesChanged?.();
      if (result.shouldReloadPage && result.summary.importedCookies > 0) {
        onReloadPage?.();
      }
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setImporting(false);
    }
  };

  const handleRefresh = async (includeChanged: boolean): Promise<void> => {
    if (!refreshSource) return;
    setRefreshing(true);
    setStatus(null);
    setShowOverrideChanged(false);
    setUserChoseTab(false);
    try {
      const result = await window.moshi?.invoke<ExternalCookieImportResult>(ch.webCookieRefresh, {
        target,
        includeChanged,
      });
      if (!result) return;
      if (!result.ok) {
        setStatus({ kind: "error", text: formatCookieFailureMessage(result, language) });
        return;
      }
      if (result.summary.refresh) {
        setStatus({
          kind: result.summary.refresh.failedSites.length > 0 ? "error" : "info",
          text: formatRefreshSummaryText(
            result.summary.refresh,
            refreshSource.browserLabel,
            language,
          ),
        });
        setShowOverrideChanged(!includeChanged && result.summary.refresh.keptChangedSites.length > 0);
      } else {
        setStatus({
          kind: "info",
          text: formatImportSummaryText(result.summary, refreshSource.browserLabel, language),
        });
      }
      void loadRefreshSource();
      onProfilesChanged?.();
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setRefreshing(false);
    }
  };

  const handleManualImport = async (): Promise<void> => {
    const raw = manualCookieText.trim();
    if (!raw) return;
    setImporting(true);
    setStatus(null);
    let cookies: BrowserCookieImportItem[] | undefined;
    let netscapeText: string | undefined;
    if (raw.startsWith("[") || raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw) as BrowserCookieImportItem | BrowserCookieImportItem[];
        cookies = Array.isArray(parsed) ? parsed : [parsed];
      } catch (error) {
        setStatus({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
        setImporting(false);
        return;
      }
    } else {
      netscapeText = raw;
    }
    try {
      const result = await window.moshi?.invoke<BrowserImportCookiesResult>(ch.webImportCookies, {
        profileId: activeProfileId,
        ...(cookies ? { cookies } : {}),
        ...(netscapeText ? { netscapeText } : {}),
      });
      setStatus({
        kind: result && result.failed > 0 && result.imported === 0 ? "error" : "info",
        text:
          language === "zh-CN"
            ? `已导入 ${result?.imported ?? 0} 条 Cookie${result?.failed ? `（失败 ${result.failed} 条）` : ""}`
            : `Imported ${result?.imported ?? 0} cookies${result?.failed ? ` (${result.failed} failed)` : ""}`,
      });
      if ((result?.imported ?? 0) > 0) {
        setManualCookieText("");
        onProfilesChanged?.();
      }
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setImporting(false);
    }
  };

  const handleClearCookies = async (): Promise<void> => {
    setClearing(true);
    setStatus(null);
    setShowOverrideChanged(false);
    setUserChoseTab(false);
    try {
      const payload = isSurface ? { profileId: activeProfileId } : { target };
      const res = await window.moshi?.invoke<BrowserClearCookiesResult>(ch.webClearProfileCookies, payload);
      if (res && res.ok === false) {
        setStatus({
          kind: "error",
          text: res.error || formatCookieFailureMessage({ reason: "Clear failed", reasonCode: "clearFailed" }, language),
        });
      } else {
        setStatus({
          kind: "info",
          text:
            language === "zh-CN"
              ? `已清除 ${res?.cleared ?? 0} 条 Cookie 并清理已保存的会话快照`
              : `Cleared ${res?.cleared ?? 0} cookies and removed saved session snapshots`,
        });
        setRefreshSource(null);
        onProfilesChanged?.();
      }
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setClearing(false);
    }
  };

  const handleAddProfile = (): void => {
    const trimmed = newProfileName.trim();
    if (!isValidBrowserProfileId(trimmed)) {
      setStatus({ kind: "error", text: t.invalidProfile });
      return;
    }
    setStatus(null);
    onProfileChange?.(trimmed);
    setNewProfileName("");
    void window.moshi
      ?.invoke(ch.webProfileCreate, { id: trimmed, label: trimmed })
      .then(() => onProfilesChanged?.())
      .catch((error: unknown) => {
        setStatus({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const handleDeleteProfile = async (): Promise<void> => {
    if (!isSurface || activeProfileId === DEFAULT_BROWSER_PROFILE_ID) return;
    setStatus(null);
    try {
      await window.moshi?.invoke(ch.webProfileDelete, { id: activeProfileId });
      onProfilesChanged?.();
      onProfileChange?.(DEFAULT_BROWSER_PROFILE_ID);
    } catch (error) {
      setStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <div
      className="browser-annotator-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={isSurface ? t.modalTitle : t.floatingModalTitle}
    >
      <div className="browser-cookie-modal browser-cookie-modal--wide">
        <header className="browser-annotator-header">
          <strong className="browser-annotator-title">
            {isSurface ? `${t.modalTitle} (${activeProfileId})` : t.floatingModalTitle}
          </strong>
          <button type="button" className="right-surface-btn" onClick={onClose}>
            {t.close}
          </button>
        </header>

        <div className="browser-cookie-modal__body">
          {isSurface ? (
            <div className="browser-cookie-modal__profile-row">
              {profiles.length > 0 && onProfileChange ? (
                <select
                  className="browser-profile-select"
                  aria-label={t.profileLabel}
                  value={activeProfileId}
                  onChange={(event) => onProfileChange(event.target.value)}
                >
                  {profiles.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.label}
                    </option>
                  ))}
                </select>
              ) : null}
              <input
                type="text"
                className="right-surface-url-input"
                placeholder={t.newProfilePlaceholder}
                value={newProfileName}
                onChange={(event) => setNewProfileName(event.target.value)}
              />
              <button type="button" className="right-surface-btn" onClick={handleAddProfile}>
                {t.addProfile}
              </button>
              {activeProfileId !== DEFAULT_BROWSER_PROFILE_ID ? (
                <button
                  type="button"
                  className="right-surface-btn"
                  onClick={() => void handleDeleteProfile()}
                >
                  {t.deleteProfile}
                </button>
              ) : null}
            </div>
          ) : null}

          {refreshSource ? (
            <div className="browser-cookie-refresh-bar">
              <div className="browser-cookie-refresh-bar__info">
                <BrowserBrandIcon family={refreshSource.browserFamily} size={16} />
                <span>
                  {t.sourceBadgePrefix}
                  <strong>{refreshSource.browserLabel}</strong> · {refreshSource.profileName} ·{" "}
                  {refreshSource.allSites
                    ? t.sourceBadgeAllSites
                    : t.sourceBadgeSites(refreshSource.siteCount)}
                </span>
              </div>
              <button
                type="button"
                className="right-surface-btn"
                disabled={refreshing || importing || clearing}
                onClick={() => void handleRefresh(false)}
              >
                {refreshing ? t.refreshing : t.refreshCookies}
              </button>
            </div>
          ) : null}

          <div className="right-surface-seg browser-cookie-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "external"}
              className={activeTab === "external" ? "active" : ""}
              onClick={() => {
                setUserChoseTab(true);
                setActiveTab("external");
              }}
            >
              {t.tabExternal}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "manual"}
              className={activeTab === "manual" ? "active" : ""}
              onClick={() => {
                setUserChoseTab(true);
                setActiveTab("manual");
              }}
            >
              {t.tabManual}
            </button>
          </div>

          {activeTab === "external" ? (
            <div className="browser-cookie-external">
              {detecting ? (
                <p className="browser-cookie-hint" role="status">
                  {t.detectingBrowsers}
                </p>
              ) : browsers.length === 0 ? (
                <p className="browser-cookie-hint">{t.noBrowsersFound}</p>
              ) : (
                <>
                  <div className="browser-cookie-source-grid">
                    <label className="browser-cookie-field">
                      <span className="browser-annotator-label">{t.sourceBrowserLabel}</span>
                      <div className="browser-cookie-select-wrap">
                        {selectedBrowser ? <BrowserBrandIcon family={selectedBrowser.family} size={16} /> : null}
                        <select
                          className="browser-profile-select browser-cookie-select"
                          aria-label={t.sourceBrowserLabel}
                          value={selectedFamily}
                          disabled={importing || refreshing}
                          onChange={(event) => handleBrowserChange(event.target.value as ExternalBrowserFamily)}
                        >
                          {browsers.map((browser) => (
                            <option key={browser.family} value={browser.family}>
                              {browser.label}
                              {browser.experimental ? ` (${t.experimentalBadge})` : ""}
                            </option>
                          ))}
                        </select>
                      </div>
                    </label>

                    {selectedBrowser && selectedBrowser.profiles.length > 0 ? (
                      <label className="browser-cookie-field">
                        <span className="browser-annotator-label">{t.sourceProfileLabel}</span>
                        <select
                          className="browser-profile-select browser-cookie-select"
                          aria-label={t.sourceProfileLabel}
                          value={selectedBrowserProfile}
                          disabled={importing || refreshing}
                          onChange={(event) => setSelectedBrowserProfile(event.target.value)}
                        >
                          {selectedBrowser.profiles.map((prof) => (
                            <option key={prof.directory} value={prof.directory}>
                              {prof.account ? `${prof.name} (${prof.account})` : prof.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : null}
                  </div>

                  {selectedBrowser && selectedBrowserProfile ? (
                    <BrowserCookieSitePicker
                      language={language}
                      browserFamily={selectedBrowser.family}
                      browserLabel={selectedBrowser.label}
                      browserProfile={selectedBrowserProfile}
                      currentHost={currentHost}
                      scope={scope}
                      onScopeChange={setScope}
                      disabled={importing || refreshing}
                    />
                  ) : null}

                  <p className="browser-cookie-hint">{t.keychainHint}</p>
                  <p className="browser-cookie-hint">{t.sessionPersistenceHint}</p>
                </>
              )}
            </div>
          ) : (
            <div className="browser-cookie-manual">
              <label className="browser-annotator-label" htmlFor="browser-cookie-import-text">
                {t.manualInputLabel}
              </label>
              <textarea
                id="browser-cookie-import-text"
                className="browser-annotator-textarea"
                rows={6}
                placeholder={t.manualInputPlaceholder}
                value={manualCookieText}
                onChange={(event) => setManualCookieText(event.target.value)}
              />
            </div>
          )}

          {status ? (
            <div
              className={`browser-action-notice browser-action-notice--${status.kind}`}
              role={status.kind === "error" ? "alert" : "status"}
            >
              <span>{status.text}</span>
              {showOverrideChanged ? (
                <button
                  type="button"
                  className="right-surface-btn"
                  disabled={refreshing}
                  onClick={() => void handleRefresh(true)}
                >
                  {t.overrideChanged}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="browser-cookie-modal__actions">
            <button
              type="button"
              className="right-surface-btn"
              disabled={clearing || importing || refreshing}
              onClick={() => void handleClearCookies()}
            >
              {clearing ? t.clearing : t.clearCookies}
            </button>
            {activeTab === "external" ? (
              <button
                type="button"
                className="right-surface-btn right-surface-btn--primary"
                disabled={!canImportExternal}
                onClick={() => void handleExternalImport()}
              >
                {importing
                  ? t.importing
                  : selectedBrowser
                    ? t.importFromBrowser(selectedBrowser.label)
                    : t.tabExternal}
              </button>
            ) : (
              <button
                type="button"
                className="right-surface-btn right-surface-btn--primary"
                disabled={!manualCookieText.trim() || importing}
                onClick={() => void handleManualImport()}
              >
                {importing ? t.importing : t.manualImportBtn}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
