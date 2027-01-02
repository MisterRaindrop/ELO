import { useEffect, useRef, useState } from "react";
import {
  checkpointChannels,
  type CheckpointDiffResult,
  type CheckpointRestoreResult,
} from "../../../shared/checkpoints";
import { ipcChannels, type Language } from "../../../shared/contracts";
import type { ChatEvent } from "./chat-feed";

export interface RewindOutcome {
  restoredFiles: boolean;
  rewindConversation?: boolean;
  safetyBackupId?: string;
  safetyBackupLabel?: string;
}

export interface ChatMessageActionsProps {
  event: ChatEvent;
  language: Language;
  /** True while the assistant message is actively streaming; hides actions until complete. */
  streaming?: boolean;
  /** Only the final assistant chunk in a turn needs a timestamp. */
  variant?: "turn-end" | "inline";
  /** When true, offers conversation-history rewind alongside optional workspace file restore. */
  canRewindConversation?: boolean;
  onEditFromHere?(event: ChatEvent, outcome?: RewindOutcome): void | Promise<void>;
  onForkFromHere?(event: ChatEvent): void | Promise<void>;
  /** Inserts an assistant reply into the parent conversation's draft without auto-sending. */
  onInsertToParentDraft?(event: ChatEvent): void;
  fetchCheckpointDiff?(checkpointId: string): Promise<CheckpointDiffResult>;
  restoreCheckpoint?(checkpointId: string): Promise<CheckpointRestoreResult>;
}

const copy = {
  "zh-CN": {
    userActions: "消息操作",
    replyActions: "回复操作",
    copyMessage: "复制消息",
    copyReply: "复制回复",
    copied: "已复制",
    copyFailed: "复制失败",
    undoToHere: "撤销到此处",
    forkSideChat: "分叉侧聊",
    forking: "正在分叉…",
    insertToParentDraft: "填入原会话草稿",
    insertedToParentDraft: "已填入原会话草稿（未自动发送）",
    rewindTitle: "撤销到这条消息并重新编辑",
    loadingDiff: "正在检查工作区变更…",
    noFileChanges: "工作区文件与当时快照一致，无需还原文件。",
    diffStats: (files: number, add: number, del: number) => `之后变更了 ${files} 个文件（+${add} / -${del}）`,
    diffTruncatedWarning: "变更预览已截断，完整文件变动未全部列出，还原前请谨慎核对。",
    showDiff: "查看变更预览",
    hideDiff: "收起变更预览",
    restoreToggle: "同时还原工作区文件",
    restoreHint: "还原前会自动创建安全备份快照，可随时恢复。",
    rewindConversationToggle: "同时回溯此消息之后的对话上下文",
    rewindConversationHint: "将截断此消息之后的对话并重置 Agent 上下文，保留之前的前文背景。",
    confirmRewind: "还原并编辑",
    confirmRewindConversation: "回溯并编辑",
    confirmEditOnly: "仅放回输入框",
    restoring: "正在还原…",
    cancel: "取消",
    restoredFeedback: (label: string) => `已还原工作区文件（安全备份：${label}）`,
    partialFailure: (backupId: string, detail: string) =>
      `工作区文件已还原成功，但对话回退失败（${detail}）。如需恢复还原前的文件，请使用安全备份 ID：${backupId}`,
  },
  en: {
    userActions: "Message actions",
    replyActions: "Reply actions",
    copyMessage: "Copy message",
    copyReply: "Copy reply",
    copied: "Copied",
    copyFailed: "Copy failed",
    undoToHere: "Undo to here",
    forkSideChat: "Fork side chat",
    forking: "Forking…",
    insertToParentDraft: "Insert into parent draft",
    insertedToParentDraft: "Inserted into parent draft (not sent)",
    rewindTitle: "Undo to this message & edit",
    loadingDiff: "Checking workspace changes…",
    noFileChanges: "Workspace matches this turn's snapshot; no file changes to restore.",
    diffStats: (files: number, add: number, del: number) =>
      `${files} file${files === 1 ? "" : "s"} changed since then (+${add} / -${del})`,
    diffTruncatedWarning: "Diff preview is truncated; not all file changes are shown. Verify before restoring.",
    showDiff: "Show diff preview",
    hideDiff: "Hide diff preview",
    restoreToggle: "Also restore workspace files",
    restoreHint: "A safety backup snapshot is automatically saved before restoring.",
    rewindConversationToggle: "Also rewind conversation from here",
    rewindConversationHint:
      "Truncates turns from this message onward and resets agent context with prior background preserved.",
    confirmRewind: "Restore & edit",
    confirmRewindConversation: "Rewind & edit",
    confirmEditOnly: "Put in composer",
    restoring: "Restoring…",
    cancel: "Cancel",
    restoredFeedback: (label: string) => `Workspace restored (safety backup: ${label})`,
    partialFailure: (backupId: string, detail: string) =>
      `Workspace files were restored, but conversation rewind failed (${detail}). To recover prior files, use safety backup ID: ${backupId}`,
  },
} as const;

function defaultFetchDiff(checkpointId: string): Promise<CheckpointDiffResult> {
  const invoke = (globalThis as { window?: { moshi?: { invoke<T>(ch: string, payload?: unknown): Promise<T> } } })
    .window?.moshi?.invoke;
  if (!invoke) return Promise.reject(new Error("ELO window bridge is unavailable"));
  return invoke<CheckpointDiffResult>(checkpointChannels.diff, { checkpointId });
}

function defaultRestore(checkpointId: string): Promise<CheckpointRestoreResult> {
  const invoke = (globalThis as { window?: { moshi?: { invoke<T>(ch: string, payload?: unknown): Promise<T> } } })
    .window?.moshi?.invoke;
  if (!invoke) return Promise.reject(new Error("ELO window bridge is unavailable"));
  return invoke<CheckpointRestoreResult>(checkpointChannels.restore, { checkpointId });
}

async function writeClipboardText(text: string): Promise<void> {
  const browserWrite = (globalThis as { navigator?: { clipboard?: { writeText?(value: string): Promise<void> } } })
    .navigator?.clipboard?.writeText;
  if (typeof browserWrite === "function") {
    try {
      await browserWrite.call(navigator.clipboard, text);
      return;
    } catch {
      // Unfocused Electron windows reject navigator.clipboard.writeText; fall back to Electron's native clipboard IPC.
    }
  }
  const invoke = (globalThis as { window?: { moshi?: { invoke<T>(ch: string, payload?: unknown): Promise<T> } } })
    .window?.moshi?.invoke;
  if (!invoke) throw new Error("Clipboard unavailable");
  await invoke(ipcChannels.clipboardWriteText, { text });
}

function relativeTime(at: string, language: Language): string | null {
  const elapsed = Date.now() - Date.parse(at);
  if (!Number.isFinite(elapsed)) return null;
  const zh = language === "zh-CN";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return zh ? "刚刚" : "just now";
  if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return zh ? `${hours} 小时前` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return zh ? `${days} 天前` : `${days}d ago`;
}

export function ChatMessageActions({
  event,
  language,
  streaming,
  variant = "turn-end",
  canRewindConversation = false,
  onEditFromHere,
  onForkFromHere,
  onInsertToParentDraft,
  fetchCheckpointDiff = defaultFetchDiff,
  restoreCheckpoint = defaultRestore,
}: ChatMessageActionsProps): React.JSX.Element | null {
  const t = copy[language] ?? copy["zh-CN"];
  const isUser = event.kind === "user";
  const isAssistant = event.kind === "assistant";

  const [rewindOpen, setRewindOpen] = useState(false);
  const [loadingDiff, setLoadingDiff] = useState(false);
  const [diffResult, setDiffResult] = useState<CheckpointDiffResult | null>(null);
  const [diffExpanded, setDiffExpanded] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState(false);
  const [rewindConversation, setRewindConversation] = useState(canRewindConversation);
  const [restoring, setRestoring] = useState(false);
  const [forking, setForking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [error, setError] = useState("");

  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(copyTimer.current), []);

  if (streaming || (!isUser && !isAssistant) || event.pending) return null;
  const canEdit = isUser && Boolean(onEditFromHere);
  const canFork = isAssistant && Boolean(onForkFromHere);
  const canInsertToParent = isAssistant && Boolean(onInsertToParentDraft);
  const time = isAssistant && variant === "turn-end" && event.at ? relativeTime(event.at, language) : null;
  const copyLabel = isUser ? t.copyMessage : t.copyReply;

  const copyReply = async (): Promise<void> => {
    setError("");
    try {
      await writeClipboardText(event.text);
      clearTimeout(copyTimer.current);
      setCopied(true);
      copyTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
      setError(t.copyFailed);
    }
  };

  const openRewind = async (): Promise<void> => {
    setError("");
    setFeedback("");
    if (!event.checkpointId && !canRewindConversation) {
      await onEditFromHere?.(event, { restoredFiles: false });
      return;
    }
    setRewindOpen(true);
    setDiffResult(null);
    setDiffExpanded(false);
    setRewindConversation(canRewindConversation);
    if (!event.checkpointId) {
      setRestoreFiles(false);
      setLoadingDiff(false);
      return;
    }
    setLoadingDiff(true);
    try {
      const preview = await fetchCheckpointDiff(event.checkpointId);
      setDiffResult(preview);
      // Conservative default: only pre-select file restore when changes exist and diff preview is not truncated.
      setRestoreFiles(preview.filesChanged > 0 && !preview.truncated);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
      setRestoreFiles(false);
    } finally {
      setLoadingDiff(false);
    }
  };

  const confirmRewind = async (): Promise<void> => {
    setError("");
    const convoPatch = canRewindConversation ? { rewindConversation } : {};
    if (restoreFiles && event.checkpointId) {
      setRestoring(true);
      let safetyBackup: { id: string; label: string } | undefined;
      try {
        const result = await restoreCheckpoint(event.checkpointId);
        const label = result.safetyBackup.label || result.safetyBackup.id.slice(0, 8);
        safetyBackup = { id: result.safetyBackup.id, label };
        setFeedback(t.restoredFeedback(label));
        await onEditFromHere?.(event, {
          restoredFiles: true,
          ...convoPatch,
          safetyBackupId: result.safetyBackup.id,
          safetyBackupLabel: label,
        });
        setRewindOpen(false);
      } catch (reason) {
        const detail = reason instanceof Error ? reason.message : String(reason);
        if (safetyBackup) {
          // Files already restored; uncheck restoreFiles so a retry does not restore twice.
          setRestoreFiles(false);
          setError(t.partialFailure(safetyBackup.id, detail));
        } else {
          setError(detail);
        }
      } finally {
        setRestoring(false);
      }
      return;
    }
    setRestoring(true);
    try {
      await onEditFromHere?.(event, { restoredFiles: false, ...convoPatch });
      setRewindOpen(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setRestoring(false);
    }
  };

  const triggerFork = async (): Promise<void> => {
    if (!onForkFromHere) return;
    setForking(true);
    setError("");
    try {
      await onForkFromHere(event);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      setForking(false);
    }
  };

  return (
    <div className="chat-row-actions-wrap" data-variant={isAssistant ? variant : undefined}>
      <div
        className="chat-row-actions"
        data-chat={isAssistant && variant === "turn-end" ? "actions" : undefined}
        role="toolbar"
        aria-label={isUser ? t.userActions : t.replyActions}
      >
        <button
          type="button"
          className="chat-row-actions__btn"
          onClick={() => void copyReply()}
          aria-label={copied ? t.copied : copyLabel}
          title={copied ? t.copied : copyLabel}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.34"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            {copied ? (
              <path d="M2.5 8.5 6 12l7.5-8.5" />
            ) : (
              <>
                <rect x="5.45" y="5.5" width="8.5" height="8.8" rx="2" />
                <path d="M10.25 3.65Q10.25 1.6 8.2 1.6H3.8Q1.65 1.6 1.65 3.75V8.1Q1.65 10.3 3.8 10.3" />
              </>
            )}
          </svg>
        </button>
        {canEdit ? (
          <button
            type="button"
            className="chat-row-actions__btn"
            disabled={restoring || loadingDiff}
            aria-label={t.undoToHere}
            title={t.undoToHere}
            onClick={() => void openRewind()}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.36"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5.65 3.6 2.5 6.75 5.65 9.9M2.7 6.75H9.35C14.4 6.75 14.4 14.1 9.35 14.1H7.25" />
            </svg>
          </button>
        ) : null}
        {canFork ? (
          <button
            type="button"
            className="chat-row-actions__btn"
            disabled={forking}
            aria-label={forking ? t.forking : t.forkSideChat}
            title={forking ? t.forking : t.forkSideChat}
            onClick={() => void triggerFork()}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.34"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M10.6 13.45V3M8.25 5.4 10.6 3l2.35 2.4M10.6 10.9H8.5Q4.4 10.9 4.4 6.8V5.6M2.4 7.6 4.4 5.6l2 2" />
            </svg>
          </button>
        ) : null}
        {canInsertToParent ? (
          <button
            type="button"
            className="chat-row-actions__btn"
            aria-label={t.insertToParentDraft}
            title={t.insertToParentDraft}
            onClick={() => {
              onInsertToParentDraft?.(event);
              setFeedback(t.insertedToParentDraft);
            }}
          >
            <svg
              width="14"
              height="14"
              viewBox="0 0 16 16"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M6.5 4.5 3 8l3.5 3.5" />
              <path d="M3 8h7a3 3 0 0 1 3 3v1.5" />
            </svg>
          </button>
        ) : null}
        {time ? (
          <span className="chat-row-actions__time" title={event.at}>
            {time}
          </span>
        ) : null}
      </div>

      {feedback ? (
        <p className="chat-row-actions__feedback" role="status">
          {feedback}
        </p>
      ) : null}
      {!rewindOpen && error ? (
        <p className="chat-row-actions__error" role="alert">
          {error}
        </p>
      ) : null}

      {rewindOpen ? (
        <div className="chat-rewind-panel" role="dialog" aria-label={t.rewindTitle}>
          <div className="chat-rewind-panel__head">
            <strong>{t.rewindTitle}</strong>
          </div>
          {loadingDiff ? (
            <p className="chat-rewind-panel__note">{t.loadingDiff}</p>
          ) : diffResult ? (
            <div className="chat-rewind-panel__summary">
              <p className="chat-rewind-panel__note">
                {diffResult.filesChanged > 0
                  ? t.diffStats(diffResult.filesChanged, diffResult.insertions, diffResult.deletions)
                  : t.noFileChanges}
              </p>
              {diffResult.truncated ? (
                <p className="chat-rewind-panel__warning" role="note" data-testid="rewind-diff-truncated">
                  {t.diffTruncatedWarning}
                </p>
              ) : null}
              {diffResult.diff ? (
                <button
                  type="button"
                  className="chat-rewind-panel__diff-toggle"
                  onClick={() => setDiffExpanded((open) => !open)}
                >
                  {diffExpanded ? t.hideDiff : t.showDiff}
                </button>
              ) : null}
              {diffExpanded && diffResult.diff ? (
                <pre className="chat-code chat-rewind-panel__diff">{diffResult.diff}</pre>
              ) : null}
            </div>
          ) : null}

          {event.checkpointId && diffResult && diffResult.filesChanged > 0 ? (
            <label className="chat-rewind-panel__toggle">
              <input
                type="checkbox"
                checked={restoreFiles}
                disabled={loadingDiff || restoring}
                onChange={(changeEvent) => setRestoreFiles(changeEvent.target.checked)}
              />
              <span>
                <b>{t.restoreToggle}</b>
                <small>{t.restoreHint}</small>
              </span>
            </label>
          ) : null}

          {canRewindConversation ? (
            <label className="chat-rewind-panel__toggle">
              <input
                type="checkbox"
                checked={rewindConversation}
                disabled={loadingDiff || restoring}
                onChange={(changeEvent) => setRewindConversation(changeEvent.target.checked)}
              />
              <span>
                <b>{t.rewindConversationToggle}</b>
                <small>{t.rewindConversationHint}</small>
              </span>
            </label>
          ) : null}

          {error ? (
            <p className="chat-row-actions__error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="chat-rewind-panel__actions">
            <button type="button" className="chat-button" disabled={restoring} onClick={() => setRewindOpen(false)}>
              {t.cancel}
            </button>
            <button
              type="button"
              className="chat-button chat-button--primary"
              disabled={loadingDiff || restoring}
              onClick={() => void confirmRewind()}
            >
              {restoring
                ? t.restoring
                : restoreFiles
                  ? t.confirmRewind
                  : canRewindConversation && rewindConversation
                    ? t.confirmRewindConversation
                    : t.confirmEditOnly}
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
