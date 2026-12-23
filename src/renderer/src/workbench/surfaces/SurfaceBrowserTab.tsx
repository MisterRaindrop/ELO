import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  formatBrowserDiagnosticsForPrompt,
  formatCaptureForPrompt,
  isValidBrowserProfileId,
  type BrowserAgentPayload,
  type BrowserCookieImportItem,
  type BrowserDiagnosticsSnapshot,
  type BrowserDiagnosticsSummary,
  type BrowserElementCapture,
  type BrowserImportCookiesResult,
  type BrowserProfileInfo,
  type BrowserScreenshotResult,
} from "../../../../shared/browser-agent-loop";
import type { Language } from "../../../../shared/contracts";
import { surfaceWorkbenchChannels as ch } from "../../../../shared/surface-workbench";
const LazyScreenshotAnnotator = lazy(() =>
  import("./ScreenshotAnnotator").then(({ ScreenshotAnnotator }) => ({ default: ScreenshotAnnotator })),
);

export type BrowserViewportPreset = "desktop" | "tablet" | "mobile";

export interface BrowserWebRuntimeState {
  url: string;
  title: string;
  back: boolean;
  forward: boolean;
  loading: boolean;
  failed?: boolean;
}

export interface SurfaceBrowserTabProps {
  tabId: string;
  displayUrl?: string;
  targetUrl?: string;
  tunneled?: boolean;
  hostName?: string;
  fileHostId?: string;
  filePath?: string;
  isHtmlPreview: boolean;
  profileId: string;
  onProfileChange(profileId: string): void;
  addressDraft: string;
  onAddressDraftChange(value: string): void;
  onNavigate(url: string, context?: { filePath?: string; hostId?: string }): Promise<void>;
  webState?: BrowserWebRuntimeState;
  poppedOut: boolean;
  browserError: string | null;
  draggingDock: boolean;
  resizing: boolean;
  language: Language;
  diagnosticsSummary?: BrowserDiagnosticsSummary;
  pickedCapture: BrowserElementCapture | null;
  onClearPickedCapture(): void;
  onOpenInExternalBrowser(url: string): void;
  onSendToAgent?(payload: BrowserAgentPayload): Promise<void>;
}

const VIEWPORT_WIDTHS: Record<BrowserViewportPreset, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px",
};

const copy = {
  "zh-CN": {
    back: "后退",
    forward: "前进",
    reload: "刷新",
    openExternal: "系统浏览器打开",
    tunneledBadge: "SSH 穿透",
    previewReclaim: "预览闲置回收后，重新打开会重置滚动位置。",
    poppedOutTitle: "当前视图已在独立小窗口中打开",
    poppedOutHint: "你可以自由拖动到其他显示器查看，关闭独立窗口或点击下方按钮即可无缝停靠回侧栏。",
    dock: "停靠回侧栏",
    draggingDock: "拖动到窗口边缘停靠，或松手保持独立小窗口…",
    resizingWidth: "正在调整尺寸…",
    inspect: "拾取元素",
    inspectActive: "拾取中…",
    screenshot: "截图并标注",
    devTools: "DevTools",
    diagnostics: "诊断",
    consoleTab: "控制台",
    networkTab: "网络错误",
    clear: "清空",
    refresh: "刷新诊断",
    sendErrors: "发送错误给 Agent",
    noConsole: "暂无控制台日志",
    noNetwork: "暂无网络错误（HTTP ≥ 400 或连接失败）",
    profile: "配置文件",
    cookies: "Cookies",
    cookieModalTitle: "Profile 与 Cookie 管理",
    cookieInputLabel: "粘贴 JSON Cookie 数组或 Netscape cookies.txt",
    cookieInputPlaceholder:
      '[{"name":"session","value":"...","domain":"localhost","path":"/"}] 或 Netscape cookies.txt 文本',
    importCookies: "导入 Cookies",
    clearCookies: "清空当前 Profile Cookies",
    newProfilePlaceholder: "新建 Profile（字母/数字/._-）",
    addProfile: "添加 Profile",
    invalidProfile: "Profile 名称仅支持 1-48 位字母、数字、点、下划线或连字符。",
    close: "关闭",
    capturedTitle: "已捕获元素",
    captureNotePlaceholder: "补充修改说明（可选，例如：调整间距和颜色）…",
    annotate: "标注",
    sendToAgent: "发送给 Agent",
    sending: "发送中…",
    dismiss: "收起",
    sentNotice: "已发送到当前 Agent。",
    desktop: "Desktop",
    tablet: "Tablet",
    mobile: "Mobile",
  },
  en: {
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    openExternal: "Open externally",
    tunneledBadge: "SSH Tunnel",
    previewReclaim: "Reopening a reclaimed preview resets its scroll position.",
    poppedOutTitle: "Open in a standalone window",
    poppedOutHint: "Move it freely across displays. Close the window or click below to dock it right back.",
    dock: "Dock back to sidebar",
    draggingDock: "Drag to a window edge to dock, or release to float…",
    resizingWidth: "Resizing…",
    inspect: "Pick Element",
    inspectActive: "Picking…",
    screenshot: "Screenshot",
    devTools: "DevTools",
    diagnostics: "Diagnostics",
    consoleTab: "Console",
    networkTab: "Network",
    clear: "Clear",
    refresh: "Refresh",
    sendErrors: "Send Errors to Agent",
    noConsole: "No console messages captured yet.",
    noNetwork: "No network errors (HTTP >= 400 or transport failures) captured yet.",
    profile: "Profile",
    cookies: "Cookies",
    cookieModalTitle: "Profile & Cookie Manager",
    cookieInputLabel: "Paste JSON cookie array or Netscape cookies.txt",
    cookieInputPlaceholder:
      '[{"name":"session","value":"...","domain":"localhost","path":"/"}] or Netscape cookies.txt text',
    importCookies: "Import Cookies",
    clearCookies: "Clear Profile Cookies",
    newProfilePlaceholder: "New profile (letters/digits/._-)",
    addProfile: "Add Profile",
    invalidProfile: "Profile ID must be 1-48 characters using letters, numbers, '.', '_', or '-'.",
    close: "Close",
    capturedTitle: "Captured Element",
    captureNotePlaceholder: "Optional instructions (e.g. increase spacing and update color)…",
    annotate: "Annotate",
    sendToAgent: "Send to Agent",
    sending: "Sending…",
    dismiss: "Dismiss",
    sentNotice: "Sent to active Agent.",
    desktop: "Desktop",
    tablet: "Tablet",
    mobile: "Mobile",
  },
} as const;

export function SurfaceBrowserTab({
  tabId,
  displayUrl,
  targetUrl,
  tunneled,
  hostName,
  fileHostId,
  filePath,
  isHtmlPreview,
  profileId,
  onProfileChange,
  addressDraft,
  onAddressDraftChange,
  onNavigate,
  webState,
  poppedOut,
  browserError,
  draggingDock,
  resizing,
  language,
  diagnosticsSummary,
  pickedCapture,
  onClearPickedCapture,
  onOpenInExternalBrowser,
  onSendToAgent,
}: SurfaceBrowserTabProps): React.JSX.Element {
  const t = copy[language];
  const [viewport, setViewport] = useState<BrowserViewportPreset>("desktop");
  const [inspecting, setInspecting] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsTab, setDiagnosticsTab] = useState<"console" | "network">("console");
  const [diagnostics, setDiagnostics] = useState<BrowserDiagnosticsSnapshot | null>(null);
  const [annotatorImage, setAnnotatorImage] = useState<string | null>(null);
  const [captureNote, setCaptureNote] = useState("");
  const [sending, setSending] = useState(false);
  const [actionStatus, setActionStatus] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  // Profiles & Cookie import modal
  const [profiles, setProfiles] = useState<BrowserProfileInfo[]>([
    {
      id: DEFAULT_BROWSER_PROFILE_ID,
      label: "Default",
      partition: `persist:moshi-surface-profile-${DEFAULT_BROWSER_PROFILE_ID}`,
      isDefault: true,
    },
  ]);
  const [cookieModalOpen, setCookieModalOpen] = useState(false);
  const [cookieText, setCookieText] = useState("");
  const [newProfileName, setNewProfileName] = useState("");
  const [cookieStatus, setCookieStatus] = useState<{ kind: "info" | "error"; text: string } | null>(null);

  const canInteractWithGuest = Boolean(targetUrl && !poppedOut);

  const loadProfiles = useCallback(async (): Promise<void> => {
    try {
      const list = await window.moshi?.invoke<BrowserProfileInfo[]>(ch.webProfileList);
      if (Array.isArray(list) && list.length > 0) {
        setProfiles(list);
      }
    } catch {
      // Ignore profile list failures in test environments without handler
    }
  }, []);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  // Turn off inspecting indicator once an element is picked
  useEffect(() => {
    if (pickedCapture) {
      setInspecting(false);
    }
  }, [pickedCapture]);

  // Reset inspect state if tab changes
  useEffect(() => {
    setInspecting(false);
    setActionStatus(null);
  }, [tabId]);

  const loadDiagnostics = useCallback(async (): Promise<BrowserDiagnosticsSnapshot | null> => {
    try {
      const snapshot = await window.moshi?.invoke<BrowserDiagnosticsSnapshot | null>(ch.webDiagnosticsGet, {
        id: tabId,
        limit: 200,
      });
      setDiagnostics(snapshot ?? null);
      return snapshot ?? null;
    } catch {
      return null;
    }
  }, [tabId]);

  useEffect(() => {
    if (!diagnosticsOpen) return;
    void loadDiagnostics();
  }, [
    diagnosticsOpen,
    diagnosticsSummary?.consoleErrorCount,
    diagnosticsSummary?.consoleWarningCount,
    diagnosticsSummary?.networkErrorCount,
    loadDiagnostics,
  ]);

  const consoleErrorCount = diagnosticsSummary?.consoleErrorCount ?? diagnostics?.consoleErrorCount ?? 0;
  const networkErrorCount = diagnosticsSummary?.networkErrorCount ?? diagnostics?.networkErrorCount ?? 0;
  const totalErrorCount = consoleErrorCount + networkErrorCount;

  const profileOptions = useMemo(() => {
    const map = new Map<string, BrowserProfileInfo>();
    for (const info of profiles) map.set(info.id, info);
    if (!map.has(profileId)) {
      map.set(profileId, {
        id: profileId,
        label: profileId === DEFAULT_BROWSER_PROFILE_ID ? "Default" : profileId,
        partition: `persist:moshi-surface-profile-${profileId}`,
        isDefault: profileId === DEFAULT_BROWSER_PROFILE_ID,
      });
    }
    return [...map.values()];
  }, [profileId, profiles]);

  const handleToggleInspect = async (): Promise<void> => {
    if (!canInteractWithGuest) return;
    const next = !inspecting;
    setActionStatus(null);
    try {
      const res = await window.moshi?.invoke<{ enabled: boolean }>(ch.webInspectMode, {
        id: tabId,
        enabled: next,
      });
      setInspecting(res?.enabled ?? next);
    } catch (error) {
      setInspecting(false);
      setActionStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleScreenshotClick = async (): Promise<void> => {
    if (!canInteractWithGuest) return;
    setActionStatus(null);
    try {
      const shot = await window.moshi?.invoke<BrowserScreenshotResult>(ch.webCaptureScreenshot, {
        id: tabId,
      });
      if (shot?.dataUrl) {
        setAnnotatorImage(shot.dataUrl);
      }
    } catch (error) {
      setActionStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleToggleDevTools = async (): Promise<void> => {
    if (!canInteractWithGuest) return;
    try {
      await window.moshi?.invoke(ch.webToggleDevTools, { id: tabId });
    } catch (error) {
      setActionStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleClearDiagnostics = async (): Promise<void> => {
    try {
      await window.moshi?.invoke(ch.webDiagnosticsClear, { id: tabId });
      setDiagnostics((prev) =>
        prev
          ? {
              ...prev,
              consoleEntries: [],
              networkErrors: [],
              consoleErrorCount: 0,
              consoleWarningCount: 0,
              networkErrorCount: 0,
            }
          : null,
      );
    } catch {
      // ignore
    }
  };

  const deliverToAgent = async (payload: BrowserAgentPayload): Promise<void> => {
    if (!onSendToAgent) return;
    setSending(true);
    setActionStatus(null);
    try {
      await onSendToAgent(payload);
      setActionStatus({ kind: "info", text: t.sentNotice });
    } catch (error) {
      setActionStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
      throw error;
    } finally {
      setSending(false);
    }
  };

  const handleSendDiagnosticsToAgent = async (): Promise<void> => {
    const latest = (await loadDiagnostics()) ?? diagnostics;
    if (!latest) return;
    const errorEntries = latest.consoleEntries.filter((e) => e.level === "error" || e.level === "warning");
    const prompt = formatBrowserDiagnosticsForPrompt({
      url: latest.url || displayUrl || targetUrl,
      consoleEntries: errorEntries.length > 0 ? errorEntries : latest.consoleEntries,
      networkErrors: latest.networkErrors,
    });
    await deliverToAgent({ prompt }).catch(() => undefined);
  };

  const handleSendCapture = async (): Promise<void> => {
    if (!pickedCapture) return;
    const prompt = formatCaptureForPrompt(pickedCapture, captureNote);
    await deliverToAgent({
      prompt,
      ...(pickedCapture.screenshotDataUrl
        ? { imageDataUrl: pickedCapture.screenshotDataUrl, imageName: `element-${pickedCapture.tagName}.png` }
        : {}),
    })
      .then(() => {
        setCaptureNote("");
      })
      .catch(() => undefined);
  };

  const handleImportCookies = async (): Promise<void> => {
    const raw = cookieText.trim();
    if (!raw) return;
    setCookieStatus(null);
    let cookies: BrowserCookieImportItem[] | undefined;
    let netscapeText: string | undefined;
    if (raw.startsWith("[") || raw.startsWith("{")) {
      try {
        const parsed = JSON.parse(raw) as BrowserCookieImportItem | BrowserCookieImportItem[];
        cookies = Array.isArray(parsed) ? parsed : [parsed];
      } catch (error) {
        setCookieStatus({
          kind: "error",
          text: error instanceof Error ? error.message : String(error),
        });
        return;
      }
    } else {
      netscapeText = raw;
    }
    try {
      const result = await window.moshi?.invoke<BrowserImportCookiesResult>(ch.webImportCookies, {
        profileId,
        ...(cookies ? { cookies } : {}),
        ...(netscapeText ? { netscapeText } : {}),
      });
      setCookieStatus({
        kind: result && result.failed > 0 && result.imported === 0 ? "error" : "info",
        text:
          language === "zh-CN"
            ? `已导入 ${result?.imported ?? 0} 条 Cookie${result?.failed ? `（失败 ${result.failed} 条）` : ""}`
            : `Imported ${result?.imported ?? 0} cookies${result?.failed ? ` (${result.failed} failed)` : ""}`,
      });
      if ((result?.imported ?? 0) > 0) {
        setCookieText("");
        void loadProfiles();
      }
    } catch (error) {
      setCookieStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleClearCookies = async (): Promise<void> => {
    setCookieStatus(null);
    try {
      const res = await window.moshi?.invoke<{ cleared: number }>(ch.webClearProfileCookies, {
        profileId,
      });
      setCookieStatus({
        kind: "info",
        text:
          language === "zh-CN"
            ? `已清除 Profile「${profileId}」的 ${res?.cleared ?? 0} 条 Cookie`
            : `Cleared ${res?.cleared ?? 0} cookies from profile "${profileId}"`,
      });
    } catch (error) {
      setCookieStatus({
        kind: "error",
        text: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const handleAddProfile = (): void => {
    const trimmed = newProfileName.trim();
    if (!isValidBrowserProfileId(trimmed)) {
      setCookieStatus({ kind: "error", text: t.invalidProfile });
      return;
    }
    setCookieStatus(null);
    setProfiles((prev) =>
      prev.some((item) => item.id === trimmed)
        ? prev
        : [
            ...prev,
            {
              id: trimmed,
              label: trimmed,
              partition: `persist:moshi-surface-profile-${trimmed}`,
              isDefault: false,
            },
          ],
    );
    onProfileChange(trimmed);
    setNewProfileName("");
  };

  return (
    <>
      <div className="right-surface-subbar">
        <button
          type="button"
          className="right-surface-icon-btn"
          disabled={!webState?.back}
          title={t.back}
          aria-label={t.back}
          onClick={() => void window.moshi.invoke(ch.webAction, { id: tabId, action: "back" })}
        >
          ←
        </button>
        <button
          type="button"
          className="right-surface-icon-btn"
          disabled={!webState?.forward}
          title={t.forward}
          aria-label={t.forward}
          onClick={() => void window.moshi.invoke(ch.webAction, { id: tabId, action: "forward" })}
        >
          →
        </button>
        <button
          type="button"
          className="right-surface-icon-btn"
          onClick={() => void window.moshi.invoke(ch.webAction, { id: tabId, action: "reload" })}
          title={t.reload}
          aria-label={t.reload}
        >
          ↻
        </button>
        {tunneled ? (
          <span className="right-surface-pill">
            {t.tunneledBadge}
            {hostName ? ` · ${hostName}` : ""}
          </span>
        ) : null}
        <form
          className="right-surface-url-form"
          onSubmit={(event) => {
            event.preventDefault();
            void onNavigate(addressDraft, {
              hostId: fileHostId,
              filePath: addressDraft === filePath ? filePath : undefined,
            });
          }}
        >
          <input
            className="right-surface-url-input"
            value={addressDraft}
            placeholder="http://127.0.0.1:5173"
            onChange={(event) => onAddressDraftChange(event.target.value)}
          />
          <button type="submit" className="right-surface-btn">
            Go
          </button>
        </form>
        {displayUrl ? (
          <button
            type="button"
            className="right-surface-btn"
            title={t.openExternal}
            data-tooltip={language === "zh-CN" ? "外部浏览器打开" : "Open in browser"}
            aria-label={t.openExternal}
            onClick={() => onOpenInExternalBrowser(targetUrl ?? displayUrl)}
          >
            ↗
          </button>
        ) : null}
      </div>

      <div className="right-surface-subbar browser-agent-toolbar">
        <div className="browser-agent-toolbar__group">
          <button
            type="button"
            className={`right-surface-btn${inspecting ? " right-surface-btn--primary" : ""}`}
            aria-pressed={inspecting}
            disabled={!canInteractWithGuest}
            onClick={() => void handleToggleInspect()}
          >
            {inspecting ? t.inspectActive : t.inspect}
          </button>
          <button
            type="button"
            className="right-surface-btn"
            disabled={!canInteractWithGuest}
            onClick={() => void handleScreenshotClick()}
          >
            {t.screenshot}
          </button>
          <button
            type="button"
            className="right-surface-btn"
            disabled={!canInteractWithGuest}
            onClick={() => void handleToggleDevTools()}
          >
            {t.devTools}
          </button>
          <button
            type="button"
            className={`right-surface-btn${diagnosticsOpen ? " right-surface-btn--primary" : ""}${
              totalErrorCount > 0 ? " browser-diag-badge--has-errors" : ""
            }`}
            aria-expanded={diagnosticsOpen}
            onClick={() => setDiagnosticsOpen((prev) => !prev)}
          >
            <span>{t.diagnostics}</span>
            <span className="browser-diag-counts" data-testid="browser-diagnostics-badge">
              {consoleErrorCount}/{networkErrorCount}
            </span>
          </button>
        </div>

        <div className="browser-agent-toolbar__group">
          <div className="right-surface-seg" role="group" aria-label="Viewport">
            {(["desktop", "tablet", "mobile"] as const).map((preset) => (
              <button
                key={preset}
                type="button"
                className={viewport === preset ? "active" : ""}
                aria-pressed={viewport === preset}
                onClick={() => setViewport(preset)}
              >
                {t[preset]}
              </button>
            ))}
          </div>

          {!isHtmlPreview ? (
            <>
              <select
                className="browser-profile-select"
                aria-label={t.profile}
                value={profileId}
                onChange={(event) => onProfileChange(event.target.value)}
              >
                {profileOptions.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                className="right-surface-btn"
                onClick={() => {
                  setCookieStatus(null);
                  setCookieModalOpen(true);
                }}
              >
                {t.cookies}
              </button>
            </>
          ) : null}
        </div>
      </div>

      {isHtmlPreview ? <div className="right-surface-subbar">{t.previewReclaim}</div> : null}

      {actionStatus ? (
        <div
          className={`browser-action-notice browser-action-notice--${actionStatus.kind}`}
          role={actionStatus.kind === "error" ? "alert" : "status"}
        >
          <span>{actionStatus.text}</span>
          <button
            type="button"
            className="right-surface-tab__close"
            aria-label={t.close}
            onClick={() => setActionStatus(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      {browserError ? (
        <div className="right-surface-placeholder">
          <p>{browserError}</p>
        </div>
      ) : poppedOut ? (
        <div className="right-surface-placeholder">
          <strong>{t.poppedOutTitle}</strong>
          <p>{t.poppedOutHint}</p>
          <button
            type="button"
            className="right-surface-btn right-surface-btn--primary"
            onClick={() => void window.moshi.invoke(ch.webDock, { id: tabId })}
          >
            {t.dock}
          </button>
        </div>
      ) : targetUrl ? (
        <div className="browser-viewport-stage">
          <div
            className={`right-surface-web-slot browser-viewport-slot browser-viewport-slot--${viewport}`}
            style={{ width: VIEWPORT_WIDTHS[viewport] }}
            data-surface-web-id={tabId}
            data-surface-web-kind="browser"
            data-surface-web-url={targetUrl}
            data-surface-web-reclaim-policy={isHtmlPreview ? "ephemeral-preview" : "stateful-interactive"}
            data-surface-web-profile-id={!isHtmlPreview ? profileId : undefined}
          >
            {draggingDock ? t.draggingDock : resizing ? t.resizingWidth : webState?.loading ? "Loading…" : ""}
          </div>
        </div>
      ) : null}

      {diagnosticsOpen ? (
        <section className="browser-diagnostics-drawer" aria-label={t.diagnostics}>
          <div className="browser-diagnostics-drawer__head">
            <div className="right-surface-seg">
              <button
                type="button"
                className={diagnosticsTab === "console" ? "active" : ""}
                onClick={() => setDiagnosticsTab("console")}
              >
                {t.consoleTab} ({diagnostics?.consoleEntries.length ?? 0})
              </button>
              <button
                type="button"
                className={diagnosticsTab === "network" ? "active" : ""}
                onClick={() => setDiagnosticsTab("network")}
              >
                {t.networkTab} ({diagnostics?.networkErrors.length ?? 0})
              </button>
            </div>
            <div className="browser-diagnostics-drawer__actions">
              <button type="button" className="right-surface-btn" onClick={() => void loadDiagnostics()}>
                {t.refresh}
              </button>
              <button type="button" className="right-surface-btn" onClick={() => void handleClearDiagnostics()}>
                {t.clear}
              </button>
              <button
                type="button"
                className="right-surface-btn right-surface-btn--primary"
                disabled={
                  sending ||
                  !onSendToAgent ||
                  ((diagnostics?.consoleEntries.length ?? 0) === 0 && (diagnostics?.networkErrors.length ?? 0) === 0)
                }
                onClick={() => void handleSendDiagnosticsToAgent()}
              >
                {t.sendErrors}
              </button>
            </div>
          </div>

          <div className="browser-diagnostics-drawer__list">
            {diagnosticsTab === "console" ? (
              diagnostics && diagnostics.consoleEntries.length > 0 ? (
                diagnostics.consoleEntries.map((entry) => (
                  <div key={entry.id} className={`browser-diag-row browser-diag-row--${entry.level}`}>
                    <span className="browser-diag-level">{entry.level.toUpperCase()}</span>
                    <span className="browser-diag-msg">{entry.message}</span>
                    {entry.sourceId ? (
                      <span className="browser-diag-loc">
                        {entry.sourceId}
                        {entry.lineNumber !== undefined ? `:${entry.lineNumber}` : ""}
                      </span>
                    ) : null}
                  </div>
                ))
              ) : (
                <div className="browser-diag-empty">{t.noConsole}</div>
              )
            ) : diagnostics && diagnostics.networkErrors.length > 0 ? (
              diagnostics.networkErrors.map((entry) => (
                <div key={entry.id} className="browser-diag-row browser-diag-row--error">
                  <span className="browser-diag-level">
                    {entry.statusCode !== undefined ? entry.statusCode : "ERR"}
                  </span>
                  <span className="browser-diag-method">{entry.method}</span>
                  <span className="browser-diag-msg">{entry.url}</span>
                  {entry.error ? <span className="browser-diag-loc">{entry.error}</span> : null}
                </div>
              ))
            ) : (
              <div className="browser-diag-empty">{t.noNetwork}</div>
            )}
          </div>
        </section>
      ) : null}

      {pickedCapture ? (
        <section className="browser-capture-tray" aria-label={t.capturedTitle}>
          <div className="browser-capture-tray__head">
            <div className="browser-capture-tray__meta">
              <strong>{t.capturedTitle}</strong>
              <code className="right-surface-pill">{pickedCapture.selector}</code>
              <span className="browser-capture-tray__dim">
                &lt;{pickedCapture.tagName}&gt; · {pickedCapture.boundingBox.width}×{pickedCapture.boundingBox.height}
              </span>
            </div>
            <div className="browser-capture-tray__head-actions">
              {pickedCapture.screenshotDataUrl ? (
                <button
                  type="button"
                  className="right-surface-btn"
                  onClick={() => setAnnotatorImage(pickedCapture.screenshotDataUrl ?? null)}
                >
                  {t.annotate}
                </button>
              ) : null}
              <button type="button" className="right-surface-btn" onClick={onClearPickedCapture}>
                {t.dismiss}
              </button>
            </div>
          </div>

          <div className="browser-capture-tray__body">
            {pickedCapture.screenshotDataUrl ? (
              <img
                src={pickedCapture.screenshotDataUrl}
                alt={`Captured ${pickedCapture.selector}`}
                className="browser-capture-tray__thumb"
              />
            ) : null}
            <div className="browser-capture-tray__details">
              {pickedCapture.textSnippet ? (
                <div className="browser-capture-tray__snippet">{pickedCapture.textSnippet}</div>
              ) : null}
              <div className="browser-capture-tray__compose">
                <textarea
                  className="browser-capture-tray__note"
                  rows={2}
                  placeholder={t.captureNotePlaceholder}
                  value={captureNote}
                  onChange={(event) => setCaptureNote(event.target.value)}
                />
                <button
                  type="button"
                  className="right-surface-btn right-surface-btn--primary"
                  disabled={sending || !onSendToAgent}
                  onClick={() => void handleSendCapture()}
                >
                  {sending ? t.sending : t.sendToAgent}
                </button>
              </div>
            </div>
          </div>
        </section>
      ) : null}

      {annotatorImage ? (
        <Suspense
          fallback={
            <div className="browser-annotator-backdrop" role="status" aria-busy="true">
              <div className="right-surface-spinner" />
            </div>
          }
        >
          <LazyScreenshotAnnotator
            screenshotDataUrl={annotatorImage}
            pageUrl={displayUrl ?? targetUrl}
            language={language}
            onCancel={() => setAnnotatorImage(null)}
            onSendToAgent={async ({ prompt, imageDataUrl }) => {
              await deliverToAgent({
                prompt,
                imageDataUrl,
                imageName: "annotated-screenshot.png",
              });
              setAnnotatorImage(null);
            }}
          />
        </Suspense>
      ) : null}

      {cookieModalOpen ? (
        <div className="browser-annotator-backdrop" role="dialog" aria-modal="true" aria-label={t.cookieModalTitle}>
          <div className="browser-cookie-modal">
            <header className="browser-annotator-header">
              <strong className="browser-annotator-title">
                {t.cookieModalTitle} ({profileId})
              </strong>
              <button type="button" className="right-surface-btn" onClick={() => setCookieModalOpen(false)}>
                {t.close}
              </button>
            </header>

            <div className="browser-cookie-modal__body">
              <div className="browser-cookie-modal__profile-row">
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
              </div>

              <label className="browser-annotator-label" htmlFor="browser-cookie-import-text">
                {t.cookieInputLabel}
              </label>
              <textarea
                id="browser-cookie-import-text"
                className="browser-annotator-textarea"
                rows={6}
                placeholder={t.cookieInputPlaceholder}
                value={cookieText}
                onChange={(event) => setCookieText(event.target.value)}
              />

              {cookieStatus ? (
                <div
                  className={`browser-action-notice browser-action-notice--${cookieStatus.kind}`}
                  role={cookieStatus.kind === "error" ? "alert" : "status"}
                >
                  {cookieStatus.text}
                </div>
              ) : null}

              <div className="browser-cookie-modal__actions">
                <button type="button" className="right-surface-btn" onClick={() => void handleClearCookies()}>
                  {t.clearCookies}
                </button>
                <button
                  type="button"
                  className="right-surface-btn right-surface-btn--primary"
                  disabled={!cookieText.trim()}
                  onClick={() => void handleImportCookies()}
                >
                  {t.importCookies}
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}
