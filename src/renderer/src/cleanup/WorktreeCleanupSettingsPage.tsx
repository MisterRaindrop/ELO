import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import { worktreeCleanupChannels, type WorktreeCleanupIgnoreEntry } from "../../../shared/worktree-cleanup";
import { WorktreeCleanupDialog } from "./WorktreeCleanupDialog";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = async (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

type Ignored = WorktreeCleanupIgnoreEntry & { hostName: string };

const copy = {
  "zh-CN": {
    modeTitle: "Worktree 驱动模式",
    modeLabel: "默认通过 Worktree 启动新会话",
    modeHint: "开启后，在 Git 仓库项目里新建会话默认创建独立分支与 worktree（类似 Orca）；关闭时默认直接在当前目录启动。每个项目也可以在侧栏文件夹右键单独设置。",
    scanTitle: "检查 worktree",
    scanHint: "列出侧栏里各项目所在仓库的 git worktree（各主机上都查，主 checkout 除外），说明删除每一个会丢失什么，再删除你勾选的。",
    open: "打开 Worktree 清理…",
    ignoredTitle: "已忽略的建议",
    ignoredHint: "忽略的 worktree 在批量删除时会跳过；它有了新的改动或提交后，建议会重新出现。",
    noIgnored: "没有忽略的 worktree。",
    restore: "取消忽略",
    reading: "正在读取…",
    failed: "读取失败",
  },
  en: {
    modeTitle: "Worktree-driven mode",
    modeLabel: "Start new sessions in a worktree by default",
    modeHint: "When on, new sessions in Git repositories create an isolated branch and worktree by default (like Orca); when off, they start directly in the current directory. You can also override this per project from the sidebar folder's context menu.",
    scanTitle: "Check worktrees",
    scanHint: "Lists the git worktrees (main checkouts aside) of the repositories your sidebar's projects are in, on every host, says what deleting each would lose, and deletes the ones you tick.",
    open: "Open worktree cleanup…",
    ignoredTitle: "Ignored suggestions",
    ignoredHint: "Ignored worktrees are skipped in bulk delete; a suggestion returns once the worktree changes.",
    noIgnored: "No ignored worktrees.",
    restore: "Stop ignoring",
    reading: "Reading…",
    failed: "Could not read",
  },
} as const;

/**
 * 设置 › Worktree 清理: toggles default worktree-driven mode, opens the cleanup dialog, and lists
 * the suggestions the user ignored. With `onOpen` the app's own dialog opens (it knows where the
 * window's shells are); it resolves when that dialog closes, and the list is read again.
 */
export function WorktreeCleanupSettingsPage({
  language,
  invoke = bridgeInvoke,
  onOpen,
  sessionCwds,
  onOpenDirectory,
  onRemoved,
  onBusyChange,
  worktreeDrivenMode = false,
  onWorktreeDrivenModeChange,
}: {
  language: Language;
  invoke?: Invoke;
  onOpen?(): Promise<void>;
  sessionCwds?: Record<string, string>;
  onOpenDirectory?(hostId: string, path: string): void;
  onRemoved?(removed: Array<{ hostId: string; path: string }>): void;
  onBusyChange?(busy: boolean): void;
  worktreeDrivenMode?: boolean;
  onWorktreeDrivenModeChange?(enabled: boolean): void;
}): React.JSX.Element {
  const t = copy[language];
  const [open, setOpen] = useState(false);
  const [externalOpen, setExternalOpen] = useState(false);
  const [inlineRevision, setInlineRevision] = useState(0);
  const expandButton = useRef<HTMLButtonElement>(null);
  // Opening the modal unmounts the inline scan and its button. Restore focus
  // to the replacement button when the scan is mounted again.
  useLayoutEffect(() => {
    if (inlineRevision > 0) expandButton.current?.focus({ preventScroll: true });
  }, [inlineRevision]);
  const [restoredEntry, setRestoredEntry] = useState<{ hostId: string; path: string; nonce: number }>();
  const [ignored, setIgnored] = useState<Ignored[]>();
  const [error, setError] = useState<string>();
  const load = useCallback(() => {
    setError(undefined);
    void invoke<Ignored[]>(worktreeCleanupChannels.ignored).then(setIgnored, (reason: unknown) => setError(`${t.failed}：${errorText(reason)}`));
  }, [invoke, t.failed]);
  useEffect(load, [load]);

  const openDialog = (): void => {
    if (onOpen) {
      setExternalOpen(true);
      void onOpen().finally(() => {
        setExternalOpen(false);
        setInlineRevision((current) => current + 1);
        load();
      });
    } else {
      setOpen(true);
    }
  };
  const modalActive = open || externalOpen;

  return (
    <>
      <h3 className="settings-section-title">{t.modeTitle}</h3>
      <div className="settings-box">
        <label className="settings-row settings-row--switch">
          <span>
            <strong>{t.modeLabel}</strong>
            <small>{t.modeHint}</small>
          </span>
          <input
            type="checkbox"
            role="switch"
            aria-label={t.modeLabel}
            checked={worktreeDrivenMode}
            onChange={(event) => onWorktreeDrivenModeChange?.(event.target.checked)}
          />
        </label>
      </div>
      <h3 className="settings-section-title">{t.scanTitle}</h3>
      <p className="settings-hint">{t.scanHint}</p>
      {!modalActive ? (
        <WorktreeCleanupDialog
          key={inlineRevision}
          inline
          language={language}
          invoke={invoke}
          sessionCwds={sessionCwds}
          onOpenDirectory={onOpenDirectory}
          onRemoved={onRemoved}
          onIgnoredChange={load}
          onBusyChange={onBusyChange}
          restoredEntry={restoredEntry}
          onExpandDialog={openDialog}
          expandDialogLabel={t.open}
          expandButtonRef={expandButton}
        />
      ) : null}
      <h3 className="settings-section-title">{t.ignoredTitle}</h3>
      <p className="settings-hint">{t.ignoredHint}</p>
      <div className="settings-box">
          {error ? <div className="settings-row"><span><small role="alert">{error}</small></span></div>
            : ignored === undefined ? <div className="settings-row"><span><small>{t.reading}</small></span></div>
              : ignored.length === 0 ? <div className="settings-row"><span><small>{t.noIgnored}</small></span></div>
                : ignored.map((entry) => (
                  <div key={`${entry.hostId}\u0000${entry.path}`} className="settings-row">
                    <span>
                      <strong className="mono">{entry.path}</strong>
                      <small>{entry.hostName}</small>
                    </span>
                    <button type="button" className="settings-button" onClick={() => void invoke<Ignored[]>(worktreeCleanupChannels.restore, { hostId: entry.hostId, path: entry.path })
                      .then((next) => {
                        setIgnored(next);
                        setRestoredEntry((previous) => ({ hostId: entry.hostId, path: entry.path, nonce: (previous?.nonce ?? 0) + 1 }));
                      }, (reason: unknown) => setError(`${t.failed}：${errorText(reason)}`))}>{t.restore}</button>
                  </div>
                ))}
      </div>
      {open ? (
        <WorktreeCleanupDialog
          language={language}
          invoke={invoke}
          sessionCwds={sessionCwds}
          onOpenDirectory={onOpenDirectory}
          onRemoved={onRemoved}
          onClose={() => {
            setOpen(false);
            setInlineRevision((current) => current + 1);
            load();
          }}
        />
      ) : null}
    </>
  );
}
