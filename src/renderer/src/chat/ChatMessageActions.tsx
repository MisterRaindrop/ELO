import { useState } from "react";
import {
  checkpointChannels,
  type CheckpointDiffResult,
  type CheckpointRestoreResult,
} from "../../../shared/checkpoints";
import type { Language } from "../../../shared/contracts";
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
  /** When true, offers conversation-history rewind alongside optional workspace file restore. */
  canRewindConversation?: boolean;
  onEditFromHere?(event: ChatEvent, outcome?: RewindOutcome): void | Promise<void>;
  onForkFromHere?(event: ChatEvent): void | Promise<void>;
  fetchCheckpointDiff?(checkpointId: string): Promise<CheckpointDiffResult>;
  restoreCheckpoint?(checkpointId: string): Promise<CheckpointRestoreResult>;
}

const copy = {
  "zh-CN": {
    editFromHere: "从这里编辑",
    forkSideChat: "分叉侧聊",
    forking: "正在分叉…",
    rewindTitle: "从这条消息重新编辑",
    loadingDiff: "正在检查工作区变更…",
    noFileChanges: "工作区文件与当时快照一致，无需还原文件。",
    diffStats: (files: number, add: number, del: number) => `之后变更了 ${files} 个文件（+${add} / -${del}）`,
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
  },
  en: {
    editFromHere: "Edit from here",
    forkSideChat: "Fork side chat",
    forking: "Forking…",
    rewindTitle: "Rewind & edit from this message",
    loadingDiff: "Checking workspace changes…",
    noFileChanges: "Workspace matches this turn's snapshot; no file changes to restore.",
    diffStats: (files: number, add: number, del: number) => `${files} file${files === 1 ? "" : "s"} changed since then (+${add} / -${del})`,
    showDiff: "Show diff preview",
    hideDiff: "Hide diff preview",
    restoreToggle: "Also restore workspace files",
    restoreHint: "A safety backup snapshot is automatically saved before restoring.",
    rewindConversationToggle: "Also rewind conversation from here",
    rewindConversationHint: "Truncates turns from this message onward and resets agent context with prior background preserved.",
    confirmRewind: "Restore & edit",
    confirmRewindConversation: "Rewind & edit",
    confirmEditOnly: "Put in composer",
    restoring: "Restoring…",
    cancel: "Cancel",
    restoredFeedback: (label: string) => `Workspace restored (safety backup: ${label})`,
  },
} as const;

function defaultFetchDiff(checkpointId: string): Promise<CheckpointDiffResult> {
  const invoke = (globalThis as { window?: { moshi?: { invoke<T>(ch: string, payload?: unknown): Promise<T> } } }).window?.moshi?.invoke;
  if (!invoke) return Promise.reject(new Error("ELO window bridge is unavailable"));
  return invoke<CheckpointDiffResult>(checkpointChannels.diff, { checkpointId });
}

function defaultRestore(checkpointId: string): Promise<CheckpointRestoreResult> {
  const invoke = (globalThis as { window?: { moshi?: { invoke<T>(ch: string, payload?: unknown): Promise<T> } } }).window?.moshi?.invoke;
  if (!invoke) return Promise.reject(new Error("ELO window bridge is unavailable"));
  return invoke<CheckpointRestoreResult>(checkpointChannels.restore, { checkpointId });
}

export function ChatMessageActions({
  event,
  language,
  canRewindConversation = false,
  onEditFromHere,
  onForkFromHere,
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

  if ((!isUser && !isAssistant) || event.pending) return null;
  const canEdit = isUser && Boolean(onEditFromHere);
  const canFork = Boolean(onForkFromHere);
  if (!canEdit && !canFork) return null;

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
      setRestoreFiles(preview.filesChanged > 0);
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
      try {
        const result = await restoreCheckpoint(event.checkpointId);
        const label = result.safetyBackup.label || result.safetyBackup.id.slice(0, 8);
        setFeedback(t.restoredFeedback(label));
        await onEditFromHere?.(event, {
          restoredFiles: true,
          ...convoPatch,
          safetyBackupId: result.safetyBackup.id,
          safetyBackupLabel: label,
        });
        setRewindOpen(false);
      } catch (reason) {
        setError(reason instanceof Error ? reason.message : String(reason));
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
    <div className="chat-row-actions-wrap">
      <div className="chat-row-actions" role="toolbar" aria-label={isUser ? t.editFromHere : t.forkSideChat}>
        {canEdit ? (
          <button
            type="button"
            className="chat-row-actions__btn"
            disabled={restoring || loadingDiff}
            onClick={() => void openRewind()}
          >
            {t.editFromHere}
          </button>
        ) : null}
        {canFork ? (
          <button
            type="button"
            className="chat-row-actions__btn"
            disabled={forking}
            onClick={() => void triggerFork()}
          >
            {forking ? t.forking : t.forkSideChat}
          </button>
        ) : null}
      </div>

      {feedback ? <p className="chat-row-actions__feedback" role="status">{feedback}</p> : null}
      {!rewindOpen && error ? <p className="chat-row-actions__error" role="alert">{error}</p> : null}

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

          {event.checkpointId ? (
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

          {error ? <p className="chat-row-actions__error" role="alert">{error}</p> : null}

          <div className="chat-rewind-panel__actions">
            <button
              type="button"
              className="chat-button"
              disabled={restoring}
              onClick={() => setRewindOpen(false)}
            >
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
