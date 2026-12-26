import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import { isUpdateDelayDays, type UpdateDelayDays, type UpdatePhase, type UpdateState } from "../../../shared/updater-contracts";
import { formatBytes } from "./UpdateDialog";
import "./updater.css";

export interface UpdateSettingsPanelProps {
  language: Language;
  state: UpdateState | null;
  onCheck(): void;
  onDownload(): void;
  onPause(): void;
  onResume(): void;
  onCancel(): void;
  onOpenInstallDialog(): void;
  onChangeAutoDownload(enabled: boolean): void;
  onChangeUpdateDelayDays?(days: UpdateDelayDays): void;
  onScheduleInstallOnQuit?(): void;
  onCancelInstallOnQuit?(): void;
  onSavePrivateToken?(token: string): Promise<void>;
  onClearPrivateToken?(): Promise<void>;
  onOpenReleases(): void;
}

const copy = {
  "zh-CN": {
    lastChecked: "上次检查",
    neverChecked: "尚未检查",
    checkNow: "检查更新",
    retry: "重试",
    checking: "正在检查…",
    downloadNow: "立即下载",
    pause: "暂停",
    resume: "继续下载",
    stop: "停止",
    pausedHint: "网络传输已暂停。继续时将从头下载并重新校验，进度会从 0 开始。",
    restartNow: "重启并升级",
    installOnQuit: "退出时安装",
    cancelInstallOnQuit: "取消退出时安装",
    scheduled: "更新已就绪，计划在退出时安装。",
    releasesTitle: "发行说明与历史版本",
    releasesHint: "在 GitHub Releases 查看更新日志或手动下载安装包。",
    openReleases: "打开 GitHub Releases",
    behaviorSection: "更新方式",
    autoDownload: "后台自动下载更新",
    autoDownloadHint: "后台静默下载更新，下载完成后在状态栏提示。",
    updateDelay: "更新延迟",
    updateDelayOptions: { 0: "立即接收", 3: "延迟 3 天", 7: "延迟 7 天", never: "不自动更新" },
    delayedChip: "已暂缓",
    delayed: (version: string, date: string) => `新版本 v${version} 已暂缓至 ${date} 接收，点击“检查更新”可立即获取。`,
    privateTokenSection: "私有仓库访问",
    privateToken: "私有仓库 GitHub Token（自用可选）",
    privateTokenHint: "仓库尚未开源时，填入你自己的 GitHub Token（仅保存在本机 macOS 钥匙串，不写入代码或配置文件）即可直接从私有仓库拉取更新；以后开源后清除即可。",
    privateTokenSaved: "已保存到本机钥匙串",
    privateTokenEmpty: "未配置（公开仓库模式）",
    privateTokenPlaceholder: "github_pat_... 或 ghp_...",
    privateTokenSave: "保存并检查",
    privateTokenClear: "清除",
    chip: {
      disabled: "开发模式",
      unsupported: "暂不可用",
      idle: "未检查",
      checking: "检查中",
      up_to_date: "已是最新",
      available: "有新版本",
      downloading: "下载中",
      paused: "已暂停",
      downloaded: "待安装",
      installing: "正在安装",
      error: "检查失败",
    },
    status: {
      disabled: "开发模式下已关闭自动更新。",
      unsupported: "当前安装路径不支持自动更新。",
      idle: "点击“检查更新”查看是否有新版本。",
      checking: "正在连接更新源…",
      up_to_date: "当前已是最新版本。",
      available: (v: string) => `发现新版本 v${v}，等待下载。`,
      downloading: (v: string, pct: number) => `正在后台下载 v${v}（${pct}%）…`,
      paused: (v: string, pct: number) => `v${v} 下载已暂停（${pct}%）。`,
      downloaded: (v: string) => `新版本 v${v} 已下载就绪，可一键重启升级。`,
      installing: "正在保存状态并安装更新…",
      error: "检查或下载更新失败。",
    },
  },
  en: {
    lastChecked: "Last checked",
    neverChecked: "Never",
    checkNow: "Check for updates",
    retry: "Retry",
    checking: "Checking…",
    downloadNow: "Download",
    pause: "Pause",
    resume: "Resume download",
    stop: "Stop",
    pausedHint: "Network transfer is paused. Resuming downloads and verifies the update from the beginning; progress will restart at 0.",
    restartNow: "Restart & update",
    installOnQuit: "Install on quit",
    cancelInstallOnQuit: "Cancel install on quit",
    scheduled: "The update is ready and scheduled to install on quit.",
    releasesTitle: "Release notes & downloads",
    releasesHint: "Browse release notes or download installers manually on GitHub Releases.",
    openReleases: "Open GitHub Releases",
    behaviorSection: "Update behavior",
    autoDownload: "Download updates in background",
    autoDownloadHint: "Downloads updates in the background. Ready updates appear in the status bar.",
    updateDelay: "Update delay",
    updateDelayOptions: { 0: "Receive immediately", 3: "Delay by 3 days", 7: "Delay by 7 days", never: "Do not auto-update" },
    delayedChip: "Deferred",
    delayed: (version: string, date: string) => `Version v${version} is deferred until ${date}. Check for updates to get it now.`,
    privateTokenSection: "Private repository access",
    privateToken: "Private repo GitHub Token (optional)",
    privateTokenHint: "While the repository is private, save your personal GitHub Token in macOS Keychain to fetch private Releases. Clear it once the repo is public.",
    privateTokenSaved: "Saved in Keychain",
    privateTokenEmpty: "Not configured (public repo mode)",
    privateTokenPlaceholder: "github_pat_... or ghp_...",
    privateTokenSave: "Save & check",
    privateTokenClear: "Clear",
    chip: {
      disabled: "Development",
      unsupported: "Unavailable",
      idle: "Not checked",
      checking: "Checking",
      up_to_date: "Up to date",
      available: "Available",
      downloading: "Downloading",
      paused: "Paused",
      downloaded: "Ready",
      installing: "Installing",
      error: "Failed",
    },
    status: {
      disabled: "Auto-update is disabled in development mode.",
      unsupported: "Auto-update is unavailable from this install location.",
      idle: "Click Check for updates to look for a new release.",
      checking: "Contacting update server…",
      up_to_date: "You are on the latest version.",
      available: (v: string) => `Version v${v} is available to download.`,
      downloading: (v: string, pct: number) => `Downloading v${v} (${pct}%)…`,
      paused: (v: string, pct: number) => `Download v${v} paused (${pct}%).`,
      downloaded: (v: string) => `Version v${v} is ready. Restart to install.`,
      installing: "Saving state and installing the update…",
      error: "Update check failed.",
    },
  },
} as const;

function formatTime(iso: string | undefined, language: Language): string {
  if (!iso) return copy[language].neverChecked;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return copy[language].neverChecked;
  return date.toLocaleString(language === "zh-CN" ? "zh-CN" : "en-US", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function statusChipVariant(phase: UpdatePhase): { chip: string; dot: string } {
  switch (phase) {
    case "up_to_date":
    case "downloaded":
      return { chip: "settings-chip--ok", dot: "settings-dot--ok" };
    case "checking":
    case "available":
    case "downloading":
    case "installing":
      return { chip: "settings-chip--blue", dot: "settings-dot--busy" };
    case "error":
      return { chip: "settings-chip--error", dot: "settings-dot--error" };
    default:
      return { chip: "", dot: "settings-dot--off" };
  }
}

export function UpdateSettingsPanel({
  language,
  state,
  onCheck,
  onDownload,
  onPause,
  onResume,
  onCancel,
  onOpenInstallDialog,
  onChangeAutoDownload,
  onChangeUpdateDelayDays,
  onScheduleInstallOnQuit,
  onCancelInstallOnQuit,
  onSavePrivateToken,
  onClearPrivateToken,
  onOpenReleases,
}: UpdateSettingsPanelProps): React.JSX.Element {
  const [tokenDraft, setTokenDraft] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [tokenError, setTokenError] = useState<string | null>(null);
  const t = copy[language];
  const phase: UpdatePhase = state?.phase ?? "idle";
  const version = state?.currentVersion ?? "—";
  const nextVersion = state?.available?.version ?? "";
  const percent = Math.round(state?.progress?.percent ?? 0);
  const busy = phase === "installing" || (phase === "checking" && state?.manualCheck);
  const enabled = phase !== "disabled" && phase !== "unsupported";
  const delayed = phase === "up_to_date" ? state?.delayedRelease : undefined;
  const chipStyle = statusChipVariant(delayed ? "idle" : phase);
  const toggleInstallOnQuit = state?.installOnQuitPending ? onCancelInstallOnQuit : onScheduleInstallOnQuit;

  const statusText = (() => {
    if (!state) return t.status.idle;
    switch (state.phase) {
      case "disabled":
      case "unsupported":
        return state.reason ?? t.status[state.phase];
      case "available":
        return t.status.available(nextVersion);
      case "downloading":
        return t.status.downloading(nextVersion, percent);
      case "paused":
        return t.status.paused(nextVersion, percent);
      case "downloaded":
        return state.installOnQuitPending ? t.scheduled : t.status.downloaded(nextVersion);
      case "up_to_date":
        if (!delayed) return t.status.up_to_date;
        return t.delayed(delayed.version.replace(/^v/u, ""), new Date(delayed.availableAt).toLocaleDateString(language, {
          month: "2-digit", day: "2-digit",
        }));
      case "error":
        return state.error ?? t.status.error;
      default:
        return t.status[state.phase];
    }
  })();

  const separator = language === "zh-CN" ? "：" : ": ";

  return (
    <div className="update-settings">
      <div className="settings-box">
        <div className="settings-row">
          <span>
            <span className="update-settings__title-line">
              <strong>ELO v{version}</strong>
              <span className={`settings-chip${chipStyle.chip ? ` ${chipStyle.chip}` : ""}`}>
                <i className={`settings-dot ${chipStyle.dot}`} />
                {delayed ? t.delayedChip : t.chip[phase]}
              </span>
            </span>
            <small className={phase === "error" ? "settings-list__error" : undefined} role="status">
              {statusText}
            </small>
            <small className="update-settings__meta">
              {t.lastChecked}{separator}{formatTime(state?.lastCheckedAt, language)}
            </small>
          </span>
          <div className="update-settings__actions">
            {phase === "downloaded" ? (
              <>
                <button type="button" className="settings-button" disabled={!toggleInstallOnQuit} onClick={toggleInstallOnQuit}>
                  {state?.installOnQuitPending ? t.cancelInstallOnQuit : t.installOnQuit}
                </button>
                <button type="button" className="settings-button settings-button--primary" onClick={onOpenInstallDialog}>
                  {t.restartNow}
                </button>
              </>
            ) : phase === "downloading" || phase === "paused" ? (
              <>
                <button type="button" className="settings-button settings-button--danger" onClick={onCancel}>{t.stop}</button>
                <button type="button" className="settings-button settings-button--primary" onClick={phase === "paused" ? onResume : onPause}>
                  {phase === "paused" ? t.resume : t.pause}
                </button>
              </>
            ) : phase === "available" ? (
              <button type="button" className="settings-button settings-button--primary" onClick={onDownload}>
                {t.downloadNow}
              </button>
            ) : (
              <button type="button" className="settings-button settings-button--primary" disabled={!enabled || busy} onClick={onCheck}>
                {phase === "checking" && busy ? t.checking : phase === "error" ? t.retry : t.checkNow}
              </button>
            )}
          </div>
        </div>

        {(phase === "downloading" || phase === "paused") && state?.progress ? (
          <div className="settings-row settings-row--stack">
            <div className={`update-progress${phase === "paused" ? " update-progress--paused" : ""}`} role="progressbar" aria-label={t.chip[phase]} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
              <div className="update-progress__track">
                <div className="update-progress__fill" style={{ width: `${percent}%` }} />
              </div>
              <div className="update-progress__meta">
                <span>{percent}%</span>
                {state.progress.total > 0 ? (
                  <span>
                    {formatBytes(state.progress.transferred)} / {formatBytes(state.progress.total)}
                    {phase === "downloading" && state.progress.bytesPerSecond > 0 ? ` · ${formatBytes(state.progress.bytesPerSecond)}/s` : ""}
                  </span>
                ) : null}
              </div>
            </div>
            {phase === "paused" ? <small>{t.pausedHint}</small> : null}
          </div>
        ) : null}

        <div className="settings-row">
          <span>
            <strong>{t.releasesTitle}</strong>
            <small>{t.releasesHint}</small>
          </span>
          <button type="button" className="settings-button settings-button--small" onClick={onOpenReleases}>
            {t.openReleases}
          </button>
        </div>
      </div>

      <h3 className="settings-section-title">{t.behaviorSection}</h3>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.autoDownload}</strong>
            <small>{t.autoDownloadHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.autoDownload}
            checked={state?.autoDownload ?? true}
            disabled={!state || state.updateDelayDays === "never"}
            onChange={(event) => onChangeAutoDownload(event.target.checked)}
          />
        </label>
        <label className="settings-row">
          <strong>{t.updateDelay}</strong>
          <select
            value={state?.updateDelayDays ?? 0}
            disabled={!state || !onChangeUpdateDelayDays}
            onChange={(event) => {
              const raw = event.currentTarget.value;
              const days = raw === "never" ? "never" : Number(raw);
              if (isUpdateDelayDays(days)) onChangeUpdateDelayDays?.(days);
            }}
          >
            <option value={0}>{t.updateDelayOptions[0]}</option>
            <option value={3}>{t.updateDelayOptions[3]}</option>
            <option value={7}>{t.updateDelayOptions[7]}</option>
            <option value="never">{t.updateDelayOptions.never}</option>
          </select>
        </label>
      </div>

      {onSavePrivateToken && onClearPrivateToken ? (
        <>
          <h3 className="settings-section-title">{t.privateTokenSection}</h3>
          <div className="settings-box">
            <div className="settings-row">
              <span>
                <strong>{t.privateToken}</strong>
                <small>{t.privateTokenHint}</small>
              </span>
              <span className={`settings-chip${state?.hasPrivateToken ? " settings-chip--ok" : ""}`}>
                <i className={`settings-dot settings-dot--${state?.hasPrivateToken ? "ok" : "off"}`} />
                {state?.hasPrivateToken ? t.privateTokenSaved : t.privateTokenEmpty}
              </span>
            </div>
            <div className="settings-row settings-row--stack">
              <div className="update-settings__token-row">
                <input
                  type="password"
                  aria-label={t.privateToken}
                  placeholder={t.privateTokenPlaceholder}
                  value={tokenDraft}
                  disabled={tokenBusy}
                  onChange={(event) => {
                    setTokenDraft(event.currentTarget.value);
                    setTokenError(null);
                  }}
                />
                <button
                  type="button"
                  className="settings-button settings-button--primary"
                  disabled={tokenBusy || !tokenDraft.trim()}
                  onClick={() => {
                    setTokenBusy(true);
                    setTokenError(null);
                    void onSavePrivateToken(tokenDraft)
                      .then(() => setTokenDraft(""))
                      .catch((error: unknown) => {
                        setTokenError(error instanceof Error ? error.message : String(error));
                      })
                      .finally(() => setTokenBusy(false));
                  }}
                >
                  {t.privateTokenSave}
                </button>
                {state?.hasPrivateToken ? (
                  <button
                    type="button"
                    className="settings-button settings-button--danger"
                    disabled={tokenBusy}
                    onClick={() => {
                      setTokenBusy(true);
                      setTokenError(null);
                      void onClearPrivateToken()
                        .catch((error: unknown) => {
                          setTokenError(error instanceof Error ? error.message : String(error));
                        })
                        .finally(() => setTokenBusy(false));
                    }}
                  >
                    {t.privateTokenClear}
                  </button>
                ) : null}
              </div>
              {tokenError ? <p className="settings-list__error" role="alert">{tokenError}</p> : null}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
}
