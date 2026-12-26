import { useRef } from "react";
import type { Language } from "../../../shared/contracts";
import type { UpdateState } from "../../../shared/updater-contracts";
import { useFocusScope } from "../focus-scope";
import { CloseSymbol } from "../workbench/symbols";
import type { UpdateConfirmationState } from "./useAppUpdater";
import "./updater.css";

export interface UpdateDialogProps {
  open: boolean;
  language: Language;
  state: UpdateState;
  confirmInfo: UpdateConfirmationState | null;
  installError: string | null;
  onDismiss(): void;
  onCheck(): void;
  onDownload(): void;
  onPause(): void;
  onResume(): void;
  onCancel(): void;
  onInstall(force?: boolean): void;
  onOpenReleases(): void;
}

const copy = {
  "zh-CN": {
    eyebrow: "软件更新",
    close: "关闭",
    later: "稍后",
    background: "后台继续",
    retry: "重试",
    downloadNow: "立即下载",
    pause: "暂停",
    resume: "继续下载",
    stop: "停止",
    restartNow: "立即重启并升级",
    saveAndRestart: "保存进度并重启",
    cancelRestart: "暂不重启",
    installing: "正在保存并重启…",
    openReleases: "前往 Releases",
    titles: {
      disabled: "当前为开发模式",
      unsupported: "暂无法自动更新",
      idle: "检查更新",
      checking: "正在检查更新…",
      up_to_date: "已是最新版本",
      available: "发现新版本",
      downloading: "正在后台下载更新…",
      paused: "更新下载已暂停",
      downloaded: "新版本已准备就绪",
      installing: "正在重启并安装更新…",
      error: "检查更新失败",
    },
    upToDateBody: (version: string) => `当前使用的 ELO v${version} 已经是最新可用版本。`,
    checkingBody: "正在从更新源获取最新版本信息…",
    downloadedHint: "更新包已在后台下载并校验完成。点击升级后会短暂重启几秒并自动重新打开；远端 tmux 会话不受影响，本地进度会自动保存并在新版恢复。",
    availableHint: "发现可安装的新版本，点击下方按钮开始后台下载。",
    downloadingHint: "你可以继续使用 ELO，下载完成后会提示你一键重启升级。",
    pausedHint: "网络传输已暂停。继续下载时将从头下载并重新校验更新包，进度会从 0 开始。",
    installingHint: "正在保存 Bot 与工作台状态并启动更新安装程序，新版将自动重新打开。",
    confirmTitle: "当前有正在推进的工作",
    confirmBody: "重启前会自动保存当前步骤并在新版恢复；远端 tmux 会话不会中断。",
    releaseNotes: "更新内容",
  },
  en: {
    eyebrow: "Software Update",
    close: "Close",
    later: "Later",
    background: "Continue in background",
    retry: "Retry",
    downloadNow: "Download now",
    pause: "Pause",
    resume: "Resume download",
    stop: "Stop",
    restartNow: "Restart & update",
    saveAndRestart: "Save & restart now",
    cancelRestart: "Not now",
    installing: "Saving & restarting…",
    openReleases: "Open Releases",
    titles: {
      disabled: "Development build",
      unsupported: "Auto-update unavailable",
      idle: "Check for updates",
      checking: "Checking for updates…",
      up_to_date: "You're up to date",
      available: "Update available",
      downloading: "Downloading update…",
      paused: "Update download paused",
      downloaded: "Update ready to install",
      installing: "Restarting to install…",
      error: "Update check failed",
    },
    upToDateBody: (version: string) => `ELO v${version} is currently the latest available version.`,
    checkingBody: "Contacting the update feed for the latest release…",
    downloadedHint: "The update has been downloaded and verified in the background. Restarting takes a few seconds and reopens automatically; remote tmux sessions keep running and local state is preserved.",
    availableHint: "A new version is available. Start downloading in the background whenever you are ready.",
    downloadingHint: "You can keep working while the update downloads in the background.",
    pausedHint: "Network transfer is paused. Resuming downloads and verifies the update again from the beginning; progress will restart at 0.",
    installingHint: "Saving Bot and workspace state before launching the installer. ELO will reopen automatically.",
    confirmTitle: "Active work is still running",
    confirmBody: "Current steps will be saved before restarting and resumed in the new version. Remote tmux sessions are unaffected.",
    releaseNotes: "What's new",
  },
} as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function UpdateDialog({
  open,
  language,
  state,
  confirmInfo,
  installError,
  onDismiss,
  onCheck,
  onDownload,
  onPause,
  onResume,
  onCancel,
  onInstall,
  onOpenReleases,
}: UpdateDialogProps): React.JSX.Element | null {
  const dialogRef = useRef<HTMLElement>(null);

  const deferRestart = useRef<HTMLButtonElement>(null);
  const isInstalling = state.phase === "installing";
  const confirming = state.phase === "downloaded" && Boolean(confirmInfo);
  // The restart button changes into a force-install action. Never leave focus on it
  // across confirmation or a second Enter could accept without reviewing active work.
  useFocusScope(dialogRef, {
    kind: "modal",
    enabled: open,
    initialFocus: confirming ? deferRestart : "root",
    focusKey: isInstalling ? "installing" : confirming ? "confirm" : "update",
    onEscape: () => { if (!isInstalling) onDismiss(); },
  });

  if (!open) return null;
  const t = copy[language];
  const percent = Math.round(state.progress?.percent ?? 0);

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (!isInstalling && event.target === event.currentTarget) onDismiss();
      }}
    >
      <section
        className="dialog-card update-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="update-dialog-title"
        tabIndex={-1}
        ref={dialogRef}
      >
        <header>
          <div>
            <span className="update-dialog__eyebrow">{t.eyebrow}</span>
            <h2 id="update-dialog-title">{t.titles[state.phase]}</h2>
          </div>
          {!isInstalling ? (
            <button type="button" aria-label={t.close} onClick={onDismiss}>
              <CloseSymbol size={11} />
            </button>
          ) : null}
        </header>

        <div className="update-dialog__body">
          {state.available ? (
            <div className="update-dialog__versions">
              <span>v{state.currentVersion}</span>
              <span aria-hidden="true">→</span>
              <strong>v{state.available.version}</strong>
            </div>
          ) : null}

          {state.phase === "checking" ? <p className="update-dialog__copy">{t.checkingBody}</p> : null}
          {state.phase === "up_to_date" ? <p className="update-dialog__copy">{t.upToDateBody(state.currentVersion)}</p> : null}
          {state.phase === "available" ? <p className="update-dialog__copy">{t.availableHint}</p> : null}
          {state.phase === "downloading" || state.phase === "paused" ? (
            <>
              <p className="update-dialog__copy">{state.phase === "paused" ? t.pausedHint : t.downloadingHint}</p>
              <div className={`update-progress${state.phase === "paused" ? " update-progress--paused" : ""}`} role="progressbar" aria-label={t.titles[state.phase]} aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
                <div className="update-progress__track">
                  <div className="update-progress__fill" style={{ width: `${percent}%` }} />
                </div>
                <div className="update-progress__meta">
                  <span>{percent}%</span>
                  {state.progress && state.progress.total > 0 ? (
                    <span>
                      {formatBytes(state.progress.transferred)} / {formatBytes(state.progress.total)}
                      {state.phase === "downloading" && state.progress.bytesPerSecond > 0 ? ` · ${formatBytes(state.progress.bytesPerSecond)}/s` : ""}
                    </span>
                  ) : null}
                </div>
              </div>
            </>
          ) : null}
          {state.phase === "downloaded" ? <p className="update-dialog__copy">{t.downloadedHint}</p> : null}
          {state.phase === "installing" ? <p className="update-dialog__copy">{t.installingHint}</p> : null}
          {(state.phase === "disabled" || state.phase === "unsupported") && state.reason ? (
            <p className="update-dialog__copy">{state.reason}</p>
          ) : null}
          {state.phase === "error" && state.error ? (
            <p className="update-dialog__error" role="alert">{state.error}</p>
          ) : null}
          {installError ? (
            <p className="update-dialog__error" role="alert">{installError}</p>
          ) : null}

          {state.available?.releaseNotes && (state.phase === "available" || state.phase === "downloading" || state.phase === "paused" || state.phase === "downloaded") ? (
            <div className="update-dialog__notes">
              <strong>{t.releaseNotes}</strong>
              <pre>{state.available.releaseNotes}</pre>
            </div>
          ) : null}

          {confirmInfo ? (
            <div className="update-dialog__confirm" role="alert">
              <strong>{t.confirmTitle}</strong>
              {confirmInfo.activeReasons.length > 0 ? (
                <ul>
                  {confirmInfo.activeReasons.map((reason) => (
                    <li key={reason}>{reason}</li>
                  ))}
                </ul>
              ) : null}
              <p>{t.confirmBody}</p>
            </div>
          ) : null}
        </div>

        <footer className="update-dialog__footer">
          {state.phase === "downloaded" ? (
            confirmInfo ? (
              <>
                <button ref={deferRestart} type="button" className="button-secondary" onClick={onDismiss}>{t.cancelRestart}</button>
                <button type="button" className="button-primary" onClick={() => onInstall(true)}>{t.saveAndRestart}</button>
              </>
            ) : (
              <>
                <button type="button" className="button-secondary" onClick={onDismiss}>{t.later}</button>
                <button type="button" className="button-primary" onClick={() => onInstall(false)}>{t.restartNow}</button>
              </>
            )
          ) : state.phase === "available" ? (
            <>
              <button type="button" className="button-secondary" onClick={onDismiss}>{t.later}</button>
              <button type="button" className="button-primary" onClick={onDownload}>{t.downloadNow}</button>
            </>
          ) : state.phase === "downloading" || state.phase === "paused" ? (
            <>
              <button type="button" className="button-secondary update-button--stop" onClick={onCancel}>{t.stop}</button>
              <button type="button" className="button-secondary" onClick={onDismiss}>{state.phase === "paused" ? t.later : t.background}</button>
              <button type="button" className={state.phase === "paused" ? "button-primary" : "button-secondary"} onClick={state.phase === "paused" ? onResume : onPause}>
                {state.phase === "paused" ? t.resume : t.pause}
              </button>
            </>
          ) : state.phase === "checking" ? (
            <button type="button" className="button-secondary" onClick={onDismiss}>{t.background}</button>
          ) : state.phase === "installing" ? (
            <button type="button" className="button-primary" disabled>{t.installing}</button>
          ) : state.phase === "error" ? (
            <>
              <button type="button" className="button-secondary" onClick={onOpenReleases}>{t.openReleases}</button>
              <button type="button" className="button-primary" onClick={onCheck}>{t.retry}</button>
            </>
          ) : (
            <>
              {state.phase === "unsupported" ? (
                <button type="button" className="button-secondary" onClick={onOpenReleases}>{t.openReleases}</button>
              ) : <span />}
              <button type="button" className="button-primary" onClick={onDismiss}>{t.close}</button>
            </>
          )}
        </footer>
      </section>
    </div>
  );
}
