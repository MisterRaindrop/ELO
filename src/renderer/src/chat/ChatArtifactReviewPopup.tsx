import { useEffect, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatArtifact } from "./chat-feed";

export interface ArtifactReviewComment {
  id: string;
  quote?: string;
  text: string;
}

export interface ChatArtifactReviewPopupProps {
  artifact: ChatArtifact;
  language: Language;
  comments: readonly ArtifactReviewComment[];
  boundRevision: string;
  busy?: boolean;
  onAddComment(comment: { quote?: string; text: string }): void;
  onEditComment(id: string, text: string): void;
  onDeleteComment(id: string): void;
  onClearComments(): void;
  onAdoptNewRevision(): void;
  onSubmit(formattedFeedback: string): Promise<void>;
  onClose(): void;
}

const copy = {
  "zh-CN": {
    dialog: "文档批注反馈",
    title: "批注反馈",
    revisionTag: (rev: string) => `版本 ${rev}`,
    modeNote: "修订建议将作为对话消息发送（与正式审批按钮分开）。",
    staleWarning: (from: string, to: string) =>
      `文档已更新至新版本（${from} → ${to}），已阻止将旧版批注直接提交。请核对后清空旧批注或确认适用于新版。`,
    clearStale: "清空旧批注",
    adoptNew: "确认适用于新版",
    quotePlaceholder: "可选：引用段落 / 定位说明",
    grabSelection: "引用当前选中文本",
    commentPlaceholder: "输入修改意见…",
    addComment: "添加批注",
    edit: "编辑",
    save: "保存",
    cancel: "取消",
    remove: "删除",
    previewLabel: "将发送的汇总预览",
    sendFeedback: (count: number) => `发送修订意见 (${count})`,
    sending: "发送中…",
    close: "关闭",
    submitFailed: "发送修订意见失败，请重试。",
    emptyHint: "可添加多条批注后统一汇总发送。",
  },
  en: {
    dialog: "Artifact review comments",
    title: "Review comments",
    revisionTag: (rev: string) => `rev ${rev}`,
    modeNote: "Revision comments are sent as a chat message (separate from formal approval).",
    staleWarning: (from: string, to: string) =>
      `Artifact updated (${from} → ${to}). Submitting stale comments is blocked until you clear them or adopt for the new revision.`,
    clearStale: "Clear stale comments",
    adoptNew: "Adopt for new revision",
    quotePlaceholder: "Optional quote or section reference",
    grabSelection: "Use selected text",
    commentPlaceholder: "Write revision comment…",
    addComment: "Add comment",
    edit: "Edit",
    save: "Save",
    cancel: "Cancel",
    remove: "Delete",
    previewLabel: "Summary preview to send",
    sendFeedback: (count: number) => `Send feedback (${count})`,
    sending: "Sending…",
    close: "Close",
    submitFailed: "Failed to send feedback. Please try again.",
    emptyHint: "Add one or more comments, then send them together.",
  },
} as const;

export function formatShortRevision(revision: string): string {
  const trimmed = revision.trim();
  return /^[0-9a-f]{16,}$/iu.test(trimmed) ? trimmed.slice(0, 8) : trimmed;
}

export function formatArtifactReviewFeedback(
  artifact: Pick<ChatArtifact, "id" | "title" | "revision" | "fileName">,
  comments: readonly ArtifactReviewComment[],
  language: Language,
): string {
  const zh = language === "zh-CN";
  const revLabel = formatShortRevision(artifact.revision);
  const header = zh
    ? `对「${artifact.title}」（版本 ${revLabel}）的修改意见：`
    : `Revision feedback for "${artifact.title}" (revision ${revLabel}):`;
  const lines = comments.map((comment, index) => {
    const quote = comment.quote?.trim();
    if (quote) {
      const quotedLines = quote.split("\n").map((line) => `  > ${line}`).join("\n");
      return `${index + 1}.\n${quotedLines}\n  ${comment.text.trim()}`;
    }
    return `${index + 1}. ${comment.text.trim()}`;
  });
  return `${header}\n\n${lines.join("\n\n")}`;
}

export function ChatArtifactReviewPopup({
  artifact,
  language,
  comments,
  boundRevision,
  busy = false,
  onAddComment,
  onEditComment,
  onDeleteComment,
  onClearComments,
  onAdoptNewRevision,
  onSubmit,
  onClose,
}: ChatArtifactReviewPopupProps): React.JSX.Element {
  const t = copy[language] ?? copy["zh-CN"];
  const [quoteDraft, setQuoteDraft] = useState("");
  const [commentDraft, setCommentDraft] = useState("");
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingText, setEditingText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const isStale = comments.length > 0 && boundRevision !== artifact.revision;
  const shortRevision = formatShortRevision(artifact.revision);
  const shortBoundRevision = formatShortRevision(boundRevision);
  const staleFrom = shortBoundRevision === shortRevision ? boundRevision : shortBoundRevision;
  const staleTo = shortBoundRevision === shortRevision ? artifact.revision : shortRevision;
  const formattedPreview = comments.length > 0
    ? formatArtifactReviewFeedback(artifact, comments, language)
    : "";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const grabCurrentSelection = (): void => {
    const selected = window.getSelection?.()?.toString().trim();
    if (selected) setQuoteDraft(selected.slice(0, 400));
  };

  const handleAdd = (): void => {
    const text = commentDraft.trim();
    if (!text) return;
    onAddComment({ ...(quoteDraft.trim() ? { quote: quoteDraft.trim() } : {}), text });
    setQuoteDraft("");
    setCommentDraft("");
    setError("");
  };

  const handleSubmit = async (): Promise<void> => {
    if (submitting || busy || comments.length === 0 || isStale) return;
    setSubmitting(true);
    setError("");
    try {
      await onSubmit(formattedPreview);
    } catch (reason) {
      setError(reason instanceof Error && reason.message ? reason.message : t.submitFailed);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      ref={rootRef}
      className="chat-artifact-review"
      data-testid="artifact-review-popup"
      role="dialog"
      aria-label={`${t.dialog}: ${artifact.title}`}
    >
      <header className="chat-artifact-review__head">
        <div className="chat-artifact-review__title-wrap">
          <strong>{t.title}</strong>
          <span className="chat-artifact-review__rev" title={artifact.revision}>
            {t.revisionTag(shortRevision)}
          </span>
        </div>
        <button
          type="button"
          className="chat-artifact-review__close"
          aria-label={t.close}
          title={t.close}
          onClick={onClose}
        >
          ×
        </button>
      </header>

      <p className="chat-artifact-review__note">{t.modeNote}</p>

      {isStale ? (
        <div className="chat-artifact-review__stale" role="alert">
          <p>{t.staleWarning(staleFrom, staleTo)}</p>
          <div className="chat-artifact-review__stale-actions">
            <button type="button" className="chat-artifact-review__btn" onClick={onClearComments}>
              {t.clearStale}
            </button>
            <button type="button" className="chat-artifact-review__btn chat-artifact-review__btn--accent" onClick={onAdoptNewRevision}>
              {t.adoptNew}
            </button>
          </div>
        </div>
      ) : null}

      <div className="chat-artifact-review__composer">
        <div className="chat-artifact-review__quote-row">
          <input
            type="text"
            className="chat-artifact-review__input"
            value={quoteDraft}
            disabled={submitting || busy}
            placeholder={t.quotePlaceholder}
            aria-label={t.quotePlaceholder}
            onChange={(event) => setQuoteDraft(event.target.value)}
          />
          <button
            type="button"
            className="chat-artifact-review__btn"
            disabled={submitting || busy}
            onClick={grabCurrentSelection}
          >
            {t.grabSelection}
          </button>
        </div>
        <textarea
          className="chat-artifact-review__textarea"
          rows={2}
          value={commentDraft}
          disabled={submitting || busy}
          placeholder={t.commentPlaceholder}
          aria-label={t.commentPlaceholder}
          onChange={(event) => setCommentDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
              event.preventDefault();
              handleAdd();
            }
          }}
        />
        <div className="chat-artifact-review__composer-actions">
          <button
            type="button"
            className="chat-artifact-review__btn"
            disabled={!commentDraft.trim() || submitting || busy}
            onClick={handleAdd}
          >
            {t.addComment}
          </button>
        </div>
      </div>

      {comments.length === 0 ? (
        <p className="chat-artifact-review__empty">{t.emptyHint}</p>
      ) : (
        <>
          <ol className="chat-artifact-review__list">
            {comments.map((comment) => {
              const isEditing = editingId === comment.id;
              return (
                <li key={comment.id} className="chat-artifact-review__item">
                  {comment.quote ? <blockquote className="chat-artifact-review__quote">{comment.quote}</blockquote> : null}
                  {isEditing ? (
                    <div className="chat-artifact-review__edit">
                      <textarea
                        className="chat-artifact-review__textarea"
                        rows={2}
                        value={editingText}
                        aria-label={t.edit}
                        onChange={(event) => setEditingText(event.target.value)}
                      />
                      <div className="chat-artifact-review__item-actions">
                        <button
                          type="button"
                          className="chat-artifact-review__btn chat-artifact-review__btn--accent"
                          disabled={!editingText.trim()}
                          onClick={() => {
                            onEditComment(comment.id, editingText.trim());
                            setEditingId(null);
                            setEditingText("");
                          }}
                        >
                          {t.save}
                        </button>
                        <button
                          type="button"
                          className="chat-artifact-review__btn"
                          onClick={() => {
                            setEditingId(null);
                            setEditingText("");
                          }}
                        >
                          {t.cancel}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className="chat-artifact-review__item-row">
                      <span className="chat-artifact-review__item-text">{comment.text}</span>
                      <div className="chat-artifact-review__item-actions">
                        <button
                          type="button"
                          className="chat-artifact-review__btn"
                          disabled={submitting || busy}
                          onClick={() => {
                            setEditingId(comment.id);
                            setEditingText(comment.text);
                          }}
                        >
                          {t.edit}
                        </button>
                        <button
                          type="button"
                          className="chat-artifact-review__btn chat-artifact-review__btn--danger"
                          disabled={submitting || busy}
                          onClick={() => onDeleteComment(comment.id)}
                        >
                          {t.remove}
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              );
            })}
          </ol>

          <div className="chat-artifact-review__preview" data-testid="artifact-review-preview">
            <small>{t.previewLabel}</small>
            <pre className="chat-code">{formattedPreview}</pre>
          </div>
        </>
      )}

      {error ? <p className="chat-artifact-review__error" role="alert">{error}</p> : null}

      <footer className="chat-artifact-review__foot">
        <button
          type="button"
          className="chat-artifact-review__btn"
          disabled={submitting}
          onClick={onClose}
        >
          {t.close}
        </button>
        <button
          type="button"
          className="chat-artifact-review__btn chat-artifact-review__btn--primary"
          data-testid="artifact-review-submit"
          disabled={comments.length === 0 || isStale || submitting || busy}
          onClick={() => void handleSubmit()}
        >
          {submitting ? t.sending : t.sendFeedback(comments.length)}
        </button>
      </footer>
    </div>
  );
}
