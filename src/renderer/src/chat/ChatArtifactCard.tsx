import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import type { ChatArtifact } from "./chat-feed";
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
}

const lineIcon = {
  width: 16, height: 16, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor",
  strokeWidth: 1.4, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true,
} as const;

const documentPath = "M9.6 1.9H4.7a1.4 1.4 0 0 0-1.4 1.4v9.4a1.4 1.4 0 0 0 1.4 1.4h6.6a1.4 1.4 0 0 0 1.4-1.4V5zM9.6 1.9V4a1 1 0 0 0 1 1h2.1M5.8 8.3h4.4M5.8 11h4.4";
const codePath = "M5 4.9 1.9 8 5 11.1M11 4.9 14.1 8 11 11.1M9.3 3.2 6.7 12.8";

export function ChatArtifactCard(props: ChatArtifactCardProps) {
  const { id, revision } = props.artifact;
  return <ArtifactRevision key={JSON.stringify([id, revision])} {...props} />;
}

function ArtifactRevision({ artifact, language, canProceed, busy, onOpenFile, onProceed }: ChatArtifactCardProps) {
  const [submission, setSubmission] = useState<"idle" | "sending" | "done" | "failed">("idle");
  const zh = language === "zh-CN";
  const { path, inlineContent, reviewState } = artifact;
  const file = artifact.fileName || path?.split(/[\\/]/).pop();
  const approved = reviewState === "approved" || submission === "done";
  // Sending starts the turn, which withdraws canProceed before the send returns. Keep the button until it does.
  const reviewable = submission === "sending"
    || (artifact.requestFeedback && reviewState !== "superseded" && canProceed);
  // An embedded page brings its own titled card, so only the file name stays outside it.
  const embedded = artifact.kind === "html" && Boolean(inlineContent);
  const action = zh ? "继续" : "Proceed";

  const canShortcut = Boolean(!approved && reviewable && onProceed && !busy && submission !== "sending");

  async function proceed() {
    if (!onProceed || busy || submission === "sending" || approved) return;
    setSubmission("sending");
    try {
      await onProceed(artifact);
      setSubmission("done");
    } catch {
      setSubmission("failed");
    }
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
          {!embedded && <strong>{artifact.title}</strong>}
          {file && (path && onOpenFile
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
      ) : reviewable && (
        <footer>
          <button type="button" disabled={!onProceed || busy || submission === "sending"} onClick={proceed}>
            {submission === "sending" ? <span>{zh ? "提交中…" : "Submitting…"}</span> : (
              <>
                {/* The name, in one string. It takes no room, and the two parts below draw it. */}
                {`${action} ⌘↵`}
                <span aria-hidden="true">{action}</span>
                <kbd aria-hidden="true">⌘↵</kbd>
              </>
            )}
          </button>
          {submission === "failed" && <span role="alert">{zh ? "提交失败，请重试" : "Couldn’t proceed. Try again."}</span>}
        </footer>
      )}
    </article>
  );
}
