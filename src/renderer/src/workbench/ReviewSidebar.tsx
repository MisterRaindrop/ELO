import { useMemo, useState } from "react";

import type {
  Language,
  WorkbenchReviewComment,
} from "../../../shared/contracts";

export interface ReviewTarget {
  repositoryPath: string;
  path: string;
  revision?: string;
}

interface ReviewSidebarProps {
  comments: WorkbenchReviewComment[];
  target?: ReviewTarget;
  sessionName?: string;
  sessionConnected: boolean;
  language: Language;
  onAddGeneralComment(body: string): void;
  onDeleteComment(commentId: string): void;
  onToggleResolved(commentId: string): void;
  onSend(commentIds: string[], prompt: string): Promise<void>;
}

const labels = {
  "zh-CN": {
    currentDiff: "当前 Diff",
    workingTree: "工作区更改",
    noTarget: "先打开一个 Git Diff，再添加 Review 评论。",
    overallReview: "整体意见",
    generalPlaceholder: "留下针对当前文件的整体意见…",
    add: "添加到 Review",
    shortcut: "⌘ Enter 添加",
    empty: "还没有评论。可在 Diff 行号旁点击 + 添加行级意见。",
    drafts: "待发送",
    filled: "已填入输入框",
    submitted: "已确认送出",
    resolved: "已手动解决",
    before: "修改前",
    after: "修改后",
    general: "整体",
    delete: "删除",
    resolve: "标记已解决",
    reopen: "重新打开",
    send: "填入 Session 输入框",
    sending: "正在填入…",
    noSession: "当前工作区没有关联 Session。",
    disconnected: "关联的 Session 尚未连接。",
    noDrafts: "当前审查没有待发送的评论。",
    sentHint: "已放入 Session 输入框，检查后按 Enter。",
  },
  en: {
    currentDiff: "Current diff",
    workingTree: "Working tree changes",
    noTarget: "Open a Git diff before adding review comments.",
    overallReview: "Overall review",
    generalPlaceholder: "Leave an overall note for this file…",
    add: "Add to review",
    shortcut: "⌘ Enter to add",
    empty: "No comments yet. Use + beside a diff line to add one.",
    drafts: "Draft",
    filled: "Filled into input",
    submitted: "Submission confirmed",
    resolved: "Manually resolved",
    before: "Before",
    after: "After",
    general: "Overall",
    delete: "Delete",
    resolve: "Mark resolved",
    reopen: "Reopen",
    send: "Fill Session input",
    sending: "Filling…",
    noSession: "This workbench is not linked to a Session.",
    disconnected: "The linked Session is not connected.",
    noDrafts: "This review has no draft comments to send.",
    sentHint: "Added to the Session input. Check it, then press Enter.",
  },
} as const;

interface ReviewComposerProps {
  title: string;
  placeholder: string;
  value: string;
  submitLabel: string;
  shortcutLabel: string;
  cancelLabel?: string;
  autoFocus?: boolean;
  onChange(value: string): void;
  onSubmit(): void;
  onCancel?(): void;
}

export function ReviewComposer({
  title,
  placeholder,
  value,
  submitLabel,
  shortcutLabel,
  cancelLabel,
  autoFocus,
  onChange,
  onSubmit,
  onCancel,
}: ReviewComposerProps): React.JSX.Element {
  return (
    <form
      className="review-composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <header className="review-composer__header">
        <ReviewCommentIcon />
        <strong>{title}</strong>
      </header>
      <div className="review-composer__body">
        <textarea
          autoFocus={autoFocus}
          aria-label={placeholder}
          placeholder={placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if ((event.metaKey || event.ctrlKey) && event.key === "Enter") onSubmit();
            if (event.key === "Escape") onCancel?.();
          }}
        />
        <footer>
          <small>{shortcutLabel}</small>
          {onCancel && cancelLabel ? (
            <button className="review-composer__cancel" type="button" onClick={onCancel}>{cancelLabel}</button>
          ) : null}
          <button className="review-composer__submit" type="submit" disabled={!value.trim()}>{submitLabel}</button>
        </footer>
      </div>
    </form>
  );
}

export function ReviewSidebar({
  comments,
  target,
  sessionName,
  sessionConnected,
  language,
  onAddGeneralComment,
  onDeleteComment,
  onToggleResolved,
  onSend,
}: ReviewSidebarProps): React.JSX.Element {
  const t = labels[language];
  const [generalBody, setGeneralBody] = useState("");
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<{ kind: "error" | "success"; text: string }>();
  const targetComments = useMemo(
    () => target
      ? comments.filter((comment) => sameReviewTarget(comment, target))
      : [],
    [comments, target],
  );
  const draftComments = targetComments.filter((comment) => comment.status === "draft");

  const addGeneral = (): void => {
    const body = generalBody.trim();
    if (!body || !target) return;
    onAddGeneralComment(body);
    setGeneralBody("");
    setMessage(undefined);
  };

  const send = async (): Promise<void> => {
    if (!target) return setMessage({ kind: "error", text: t.noTarget });
    if (!sessionName) return setMessage({ kind: "error", text: t.noSession });
    if (!sessionConnected) return setMessage({ kind: "error", text: t.disconnected });
    if (!draftComments.length) return setMessage({ kind: "error", text: t.noDrafts });
    setSending(true);
    setMessage(undefined);
    try {
      await onSend(
        draftComments.map((comment) => comment.id),
        buildReviewPrompt(draftComments, language),
      );
      setMessage({ kind: "success", text: t.sentHint });
    } catch (error) {
      setMessage({ kind: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="review-sidebar">
      <div className="review-sidebar__target">
        <span>{t.currentDiff}</span>
        {target ? (
          <>
            <strong title={target.path}>{target.path}</strong>
            <small>{target.revision ? target.revision.slice(0, 12) : t.workingTree}</small>
          </>
        ) : <p>{t.noTarget}</p>}
      </div>

      {target ? (
        <div className="review-sidebar__composer">
          <ReviewComposer
            title={t.overallReview}
            placeholder={t.generalPlaceholder}
            value={generalBody}
            submitLabel={t.add}
            shortcutLabel={t.shortcut}
            onChange={setGeneralBody}
            onSubmit={addGeneral}
          />
        </div>
      ) : null}

      <div className="review-sidebar__comments">
        {!targetComments.length ? <p className="review-sidebar__empty">{t.empty}</p> : null}
        {targetComments.map((comment) => (
          <article className={`review-comment review-comment--${comment.status}`} key={comment.id}>
            <header>
              <strong>
                {comment.line && comment.side
                  ? `${comment.side === "before" ? t.before : t.after} · ${comment.line}`
                  : t.general}
              </strong>
              <span>{comment.status === "draft" ? t.drafts : t[comment.status]}</span>
            </header>
            {comment.context ? <code>{comment.context}</code> : null}
            <p>{comment.body}</p>
            <footer>
              <button type="button" onClick={() => onToggleResolved(comment.id)}>
                {comment.status === "resolved" ? t.reopen : t.resolve}
              </button>
              <button type="button" onClick={() => onDeleteComment(comment.id)}>{t.delete}</button>
            </footer>
          </article>
        ))}
      </div>

      <div className="review-sidebar__send">
        {message ? <p className={`review-sidebar__message review-sidebar__message--${message.kind}`} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p> : null}
        <button
          type="button"
          aria-label={t.send}
          disabled={sending || !draftComments.length}
          onClick={() => void send()}
        >
          <ReviewSendIcon />
          <span>{sending ? t.sending : sessionName ? `${language === "zh-CN" ? "发送给" : "Send to"} ${sessionName}` : t.send}</span>
          {draftComments.length ? <b>{draftComments.length}</b> : null}
        </button>
      </div>
    </div>
  );
}

export function sameReviewTarget(
  comment: Pick<WorkbenchReviewComment, "repositoryPath" | "revision">,
  target: Pick<ReviewTarget, "repositoryPath" | "revision">,
): boolean {
  return comment.repositoryPath === target.repositoryPath
    && (comment.revision ?? "") === (target.revision ?? "");
}

export function buildReviewPrompt(
  comments: WorkbenchReviewComment[],
  language: Language,
): string {
  if (!comments.length) return "";
  const repositoryPath = comments[0].repositoryPath;
  const revision = comments[0].revision;
  const zh = language === "zh-CN";
  const lines = zh ? [
    "请处理下面这组代码审查意见。",
    `仓库：${repositoryPath}`,
    `审查目标：${revision ? `提交 ${revision}` : "当前工作区未提交更改"}`,
    "要求：逐项检查并修改；不要自动提交或推送；完成后说明每条意见的处理结果以及运行过的验证。",
    "",
    "审查意见：",
  ] : [
    "Please address the following code review comments.",
    `Repository: ${repositoryPath}`,
    `Review target: ${revision ? `commit ${revision}` : "current uncommitted working tree changes"}`,
    "Requirements: inspect and address each item; do not commit or push automatically; report each resolution and the validation you ran.",
    "",
    "Review comments:",
  ];
  comments.forEach((comment, index) => {
    const location = comment.line && comment.side
      ? `${comment.path}:${comment.line} (${zh ? (comment.side === "before" ? "修改前" : "修改后") : comment.side})`
      : comment.path;
    lines.push(`${index + 1}. ${location}`);
    if (comment.context) lines.push(`   ${zh ? "代码" : "Code"}: ${comment.context}`);
    lines.push(`   ${zh ? "意见" : "Comment"}: ${comment.body}`);
  });
  return lines.join("\n");
}

function ReviewSendIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M4 4l16 8-16 8 3-8z" />
      <path d="M7 12h13" />
    </svg>
  );
}

function ReviewCommentIcon(): React.JSX.Element {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M2.5 2.5h11v8h-6l-3.5 3v-3H2.5z" />
    </svg>
  );
}
