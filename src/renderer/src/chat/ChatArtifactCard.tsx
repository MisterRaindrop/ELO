import { useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatArtifact } from "./chat-feed";
import { ChatArtifactReviewPopup, type ArtifactReviewComment } from "./ChatArtifactReviewPopup";
import { ChatDiffView } from "./ChatDiffView";
import { VisualReplyCard } from "./VisualReplyCard";
import "./chat-artifact-card.css";

export interface ChatArtifactCardProps {
  artifact: ChatArtifact;
  language: Language;
  canProceed?: boolean;
  busy?: boolean;
  onOpenFile?(filePath: string, line?: number): void;
  onProceed?(artifact: ChatArtifact): void | Promise<void>;
  /** Sends structured revision comments as a chat message (distinct from formal approval). */
  onSubmitArtifactFeedback?(
    artifact: ChatArtifact,
    formattedFeedback: string,
    comments: readonly ArtifactReviewComment[],
  ): void | Promise<void>;
}

const lineIcon = {
  width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
} as const;

const documentPath = "M9.6 1.9H4.7a1.4 1.4 0 0 0-1.4 1.4v9.4a1.4 1.4 0 0 0 1.4 1.4h6.6a1.4 1.4 0 0 0 1.4-1.4V5zM9.6 1.9V4a1 1 0 0 0 1 1h2.1M5.8 8.3h4.4M5.8 11h4.4";
const codePath = "M5 4.9 1.9 8 5 11.1M11 4.9 14.1 8 11 11.1M9.3 3.2 6.7 12.8";

export function ChatArtifactCard(props: ChatArtifactCardProps) {
  // Key by artifact.id so revision updates preserve open review comments long enough to show a stale-revision warning.
  return <ArtifactCardBody key={props.artifact.id} {...props} />;
}

function ArtifactCardBody({
  artifact,
  language,
  canProceed,
  busy,
  onOpenFile,
  onProceed,
  onSubmitArtifactFeedback,
}: ChatArtifactCardProps) {
  const [proceedState, setProceedState] = useState<{ revision: string; status: "idle" | "sending" | "done" | "failed" }>({
    revision: artifact.revision,
    status: "idle",
  });
  const [reviewOpen, setReviewOpen] = useState(false);
  const [comments, setComments] = useState<ArtifactReviewComment[]>([]);
  const [boundRevision, setBoundRevision] = useState(artifact.revision);
  const [feedbackSentRevision, setFeedbackSentRevision] = useState<string | null>(null);
  const commentSeq = useRef(0);

  const submission = proceedState.revision === artifact.revision ? proceedState.status : "idle";
  const zh = language === "zh-CN";
  const { path, inlineContent, reviewState } = artifact;
  const file = artifact.fileName || path?.split(/[\\/]/).pop();
  const titleText = artifact.title.trim();
  const titleMatchesFile = Boolean(file && titleText && file.trim() === titleText);
  const approved = reviewState === "approved" || submission === "done";
  // Sending starts the turn, which withdraws canProceed before the send returns. Keep the button until it does.
  const reviewable = submission === "sending"
    || (artifact.requestFeedback && reviewState !== "superseded" && canProceed);
  const canAnnotate = Boolean(onSubmitArtifactFeedback)
    && !approved
    && reviewState !== "superseded"
    && (Boolean(canProceed) || reviewOpen || comments.length > 0);
  // An embedded page brings its own titled card, so only the file name stays outside it.
  const embedded = artifact.kind === "html" && Boolean(inlineContent);
  const showFileBadge = Boolean(file && (embedded || !titleMatchesFile));
  const action = zh ? "继续" : "Proceed";
  const reviewLabel = zh ? "批注反馈" : "Review";

  const canShortcut = Boolean(!approved && reviewable && onProceed && !busy && submission !== "sending");

  async function proceed() {
    if (!onProceed || busy || submission === "sending" || approved) return;
    const targetRevision = artifact.revision;
    setProceedState({ revision: targetRevision, status: "sending" });
    try {
      await onProceed(artifact);
      setProceedState({ revision: targetRevision, status: "done" });
    } catch {
      setProceedState({ revision: targetRevision, status: "failed" });
    }
  }

  function handleAddComment(input: { quote?: string; text: string }) {
    const id = `c-${++commentSeq.current}`;
    setComments((current) => {
      if (current.length === 0) setBoundRevision(artifact.revision);
      return [...current, { id, ...input }];
    });
    setFeedbackSentRevision(null);
  }

  function handleEditComment(id: string, text: string) {
    setComments((current) => current.map((item) => (item.id === id ? { ...item, text } : item)));
  }

  function handleDeleteComment(id: string) {
    setComments((current) => {
      const next = current.filter((item) => item.id !== id);
      if (next.length === 0) setBoundRevision(artifact.revision);
      return next;
    });
  }

  function handleClearComments() {
    setComments([]);
    setBoundRevision(artifact.revision);
  }

  async function handleSubmitFeedback(formatted: string) {
    if (!onSubmitArtifactFeedback) return;
    await onSubmitArtifactFeedback(artifact, formatted, comments);
    setComments([]);
    setBoundRevision(artifact.revision);
    setReviewOpen(false);
    setFeedbackSentRevision(artifact.revision);
  }

  return (
    <article
      className={`chat-artifact${embedded ? " chat-artifact--embed" : ""}`}
      tabIndex={canShortcut ? -1 : undefined}
      onKeyDown={(event) => {
        if (
          !canShortcut
          || event.defaultPrevented
          || event.key !== "Enter"
          || !(event.metaKey || event.ctrlKey)
          || event.altKey
          || event.shiftKey
          || event.nativeEvent.isComposing
          || event.keyCode === 229
        ) {
          return;
        }
        const target = event.target instanceof HTMLElement ? event.target : null;
        if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) void proceed();
      }}
    >
      {(!embedded || file) && (
        <header>
          <svg {...lineIcon}><path d={artifact.kind === "html" ? codePath : documentPath} /></svg>
          {!embedded && (
            titleMatchesFile && path && onOpenFile
              ? <button type="button" className="chat-artifact__title-btn" title={path} onClick={() => onOpenFile(path)}>{artifact.title}</button>
              : <strong>{artifact.title}</strong>
          )}
          {showFileBadge && file && (path && onOpenFile
            ? <button type="button" className="chat-artifact__file" title={path} onClick={() => onOpenFile(path)}>{file}</button>
            : <span className="chat-artifact__file">{file}</span>)}
        </header>
      )}
      {artifact.summary && <p>{artifact.summary}</p>}
      {inlineContent && (embedded ? (
        <VisualReplyCard language={language} segment={{
          kind: "visual", id: artifact.id, html: inlineContent, title: artifact.title,
          initialHeight: 340, warnings: [],
        }} />
      ) : (
        <details>
          <summary>
            <svg {...lineIcon}><path d="m6.2 4.2 3.8 3.8-3.8 3.8" /></svg>
            {zh ? "预览" : "Preview"}
          </summary>
          {artifact.kind === "diff"
            ? <ChatDiffView diff={{ patch: inlineContent }} />
            : <pre className="chat-code">{inlineContent}</pre>}
        </details>
      ))}
      {approved ? (
        <span role="status">
          <svg {...lineIcon}><path d="m3.6 8.5 2.9 2.9 5.9-6.6" /></svg>
          {zh ? "已继续" : "Proceeded"}
        </span>
      ) : (reviewable || canAnnotate) && (
        <footer>
          {reviewable ? (
            <button type="button" className="chat-artifact__proceed" disabled={!onProceed || busy || submission === "sending"} onClick={proceed}>
              {submission === "sending" ? <span>{zh ? "提交中…" : "Submitting…"}</span> : (
                <>
                  {/* The name, in one string. It takes no room, and the two parts below draw it. */}
                  {`${action} ⌘↵`}
                  <span aria-hidden="true">{action}</span>
                  <kbd aria-hidden="true">⌘↵</kbd>
                </>
              )}
            </button>
          ) : null}
          {canAnnotate ? (
            <button
              type="button"
              className={`chat-artifact__review-btn${reviewOpen ? " chat-artifact__review-btn--open" : ""}`}
              data-testid="artifact-review-btn"
              aria-expanded={reviewOpen}
              disabled={busy || submission === "sending"}
              onClick={() => {
                if (!reviewOpen && comments.length === 0) setBoundRevision(artifact.revision);
                setReviewOpen((open) => !open);
              }}
            >
              {comments.length > 0 ? `${reviewLabel} (${comments.length})` : reviewLabel}
            </button>
          ) : null}
          {feedbackSentRevision === artifact.revision && !reviewOpen ? (
            <span className="chat-artifact__feedback-sent" role="status">
              {zh ? "已发送修订意见" : "Feedback sent"}
            </span>
          ) : null}
          {submission === "failed" && <span role="alert">{zh ? "提交失败，请重试" : "Couldn’t proceed. Try again."}</span>}
        </footer>
      )}
      {reviewOpen && onSubmitArtifactFeedback ? (
        <ChatArtifactReviewPopup
          artifact={artifact}
          language={language}
          comments={comments}
          boundRevision={boundRevision}
          busy={busy || submission === "sending"}
          onAddComment={handleAddComment}
          onEditComment={handleEditComment}
          onDeleteComment={handleDeleteComment}
          onClearComments={handleClearComments}
          onAdoptNewRevision={() => setBoundRevision(artifact.revision)}
          onSubmit={handleSubmitFeedback}
          onClose={() => setReviewOpen(false)}
        />
      ) : null}
    </article>
  );
}
