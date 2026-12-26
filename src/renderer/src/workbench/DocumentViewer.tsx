import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PageFailure, PageSkeleton } from "../app/PageBoundary";
import { RefreshSymbol } from "./symbols";

import type {
  Language,
  RemoteFileContent,
  RemoteGitCommitContent,
  RemoteGitDiff,
  WorkbenchItemRecord,
  WorkbenchReviewComment,
  WorkbenchReviewCommentSide,
} from "../../../shared/contracts";
import { ReviewComposer } from "./ReviewSidebar";

export interface WorkbenchDocumentState {
  loading: boolean;
  error?: string;
  file?: RemoteFileContent;
  diff?: RemoteGitDiff;
  commit?: RemoteGitCommitContent;
}

interface DocumentViewerProps {
  item: WorkbenchItemRecord;
  state?: WorkbenchDocumentState;
  language: Language;
  onRefresh(): void;
  reviewComments?: WorkbenchReviewComment[];
  onAddReviewComment?(value: {
    side: WorkbenchReviewCommentSide;
    line: number;
    body: string;
    context: string;
  }): void;
  onDeleteReviewComment?(commentId: string): void;
  onToggleReviewComment?(commentId: string): void;
}

const labels = {
  "zh-CN": {
    loading: "正在从远端读取…",
    refresh: "重新读取",
    binary: "这是二进制文件，当前版本不直接预览。",
    tooLarge: "文件超过首版直接预览上限。",
    unsupported: "这种文件类型的预览将在后续增量接入。",
    readOnly: "远端只读",
    preview: "预览",
    source: "源码",
    markdownTooLarge: "Markdown 内容较大，已切换为源码视图。",
    diff: "Git diff · 只读",
    commit: "Git 提交 · 只读",
    truncated: "内容过大，已只显示前半部分。",
    before: "修改前",
    after: "修改后",
    addComment: "添加 Review 评论",
    commentPlaceholder: "写下这行代码需要修改或确认的地方…",
    add: "添加到 Review",
    shortcut: "⌘ Enter 添加",
    cancel: "取消",
    resolve: "标记已解决",
    reopen: "重新打开",
    delete: "删除",
    noCommitDetails: "没有提交详情",
    noTextDiff: "没有文本差异",
  },
  en: {
    loading: "Reading from the remote host…",
    refresh: "Read again",
    binary: "This is a binary file and cannot be previewed in this version.",
    tooLarge: "The file exceeds the direct preview limit for this version.",
    unsupported: "Preview for this file type arrives in a later increment.",
    readOnly: "Remote · read only",
    preview: "Preview",
    source: "Source",
    markdownTooLarge: "This Markdown file is large, so its source is shown instead.",
    diff: "Git diff · read only",
    commit: "Git commit · read only",
    truncated: "This content is large, so only its first part is shown.",
    before: "Before",
    after: "After",
    addComment: "Add review comment",
    commentPlaceholder: "Describe what should change or be checked on this line…",
    add: "Add to review",
    shortcut: "⌘ Enter to add",
    cancel: "Cancel",
    resolve: "Mark resolved",
    reopen: "Reopen",
    delete: "Delete",
    noCommitDetails: "No commit details",
    noTextDiff: "No textual diff",
  },
} as const;

export function DocumentViewer({
  item,
  state,
  language,
  onRefresh,
  reviewComments = [],
  onAddReviewComment,
  onDeleteReviewComment,
  onToggleReviewComment,
}: DocumentViewerProps): React.JSX.Element {
  const t = labels[language];
  const content = state?.file?.content ?? "";
  const isMarkdown = (item.kind === "file" || item.kind === "markdown-preview")
    && (item.kind === "markdown-preview" || /\.(?:md|markdown)$/iu.test(item.path ?? item.title));
  const [sourcePath, setSourcePath] = useState<string>();
  const documentPath = item.path ?? item.id;
  // A file opened at a line shows its source, where the line is.
  const showSource = sourcePath === documentPath || (item.line !== undefined && sourcePath !== `${documentPath}#preview`);
  const largeMarkdown = content.length > 200_000;
  return (
    <div className="workbench-document">
      <header>
        <div>
          <strong>{item.title}</strong>
          <small>{item.path}</small>
        </div>
        <span>{item.kind === "git-diff" ? t.diff : item.kind === "git-commit" ? t.commit : t.readOnly}</span>
        {isMarkdown && state?.file?.kind === "text" && !largeMarkdown ? (
          <div className="workbench-document__view-switch" role="group" aria-label={item.title}>
            <button type="button" aria-pressed={!showSource} onClick={() => setSourcePath(item.line !== undefined ? `${documentPath}#preview` : undefined)}>{t.preview}</button>
            <button type="button" aria-pressed={showSource} onClick={() => setSourcePath(documentPath)}>{t.source}</button>
          </div>
        ) : null}
        <button type="button" onClick={onRefresh} title={t.refresh} aria-label={`${t.refresh} ${item.title}`}><RefreshSymbol /></button>
      </header>
      <div className="workbench-document__body">
        {state?.error ? (
          <PageFailure language={language} label={item.title} error={state.error} retry={onRefresh} />
        ) : state?.loading && !state.file && !state.diff && !state.commit ? (
          item.kind === "git-diff" ? <PageSkeleton language={language} label="Diff" />
            : <div className="workbench-document__message">{t.loading}</div>
        ) : item.kind === "git-commit" && state?.commit ? (
          <>
            {state.commit.truncated ? <div className="workbench-document__notice">{t.truncated}</div> : null}
            <pre className="workbench-code workbench-code--diff">{state.commit.content || t.noCommitDetails}</pre>
          </>
        ) : item.kind === "git-diff" && state?.diff ? (
          <>
            {state.diff.truncated ? <div className="workbench-document__notice">{t.truncated}</div> : null}
            {/* Per tab: an unfinished line comment belongs to its own diff, not to the next one shown here. */}
            <SideBySideDiff
              key={item.id}
              content={state.diff.content}
              beforeLabel={t.before}
              afterLabel={t.after}
              language={language}
              comments={reviewComments}
              onAddComment={onAddReviewComment}
              onDeleteComment={onDeleteReviewComment}
              onToggleComment={onToggleReviewComment}
            />
          </>
        ) : state?.file?.kind === "binary" ? (
          <div className="workbench-document__message">{t.binary}</div>
        ) : state?.file?.kind === "too-large" ? (
          <div className="workbench-document__message">{t.tooLarge} ({formatBytes(state.file.limitBytes)})</div>
        ) : state?.file?.kind === "text" && isMarkdown && !showSource && !largeMarkdown ? (
          <article className="workbench-markdown"><MarkdownDocument content={content} /></article>
        ) : state?.file?.kind === "text" ? (
          <>
            {isMarkdown && largeMarkdown ? <div className="workbench-document__notice">{t.markdownTooLarge}</div> : null}
            {item.line !== undefined ? <CodeAtLine content={content} line={item.line} /> : <pre className="workbench-code">{content}</pre>}
          </>
        ) : item.kind === "pdf" || item.kind === "image" ? (
          <div className="workbench-document__message">{t.unsupported}</div>
        ) : null}
      </div>
    </div>
  );
}

/** Source with one line marked and scrolled to the middle. */
function CodeAtLine({ content, line }: { content: string; line: number }): React.JSX.Element {
  const target = useRef<HTMLElement>(null);
  const lines = content.split("\n");
  const index = Math.min(Math.max(line, 1), Math.max(lines.length, 1)) - 1;
  useEffect(() => {
    target.current?.scrollIntoView?.({ block: "center" });
  }, [content, index]);
  const before = lines.slice(0, index).join("\n");
  const after = lines.slice(index + 1).join("\n");
  return (
    <pre className="workbench-code">
      {index > 0 ? `${before}\n` : ""}
      <mark ref={target} className="workbench-code__target" data-line={index + 1}>{lines[index] || " "}</mark>
      {index < lines.length - 1 ? `\n${after}` : ""}
    </pre>
  );
}

const remarkPlugins = [remarkGfm];

/** Up to 200 KB of Markdown, parsed again only when its text changes. */
const MarkdownDocument = memo(function MarkdownDocument({ content }: { content: string }): React.JSX.Element {
  return <ReactMarkdown remarkPlugins={remarkPlugins} components={markdownComponents}>{content}</ReactMarkdown>;
});

interface DiffLine {
  kind: "context" | "change" | "hunk";
  oldNumber?: number;
  oldText?: string;
  newNumber?: number;
  newText?: string;
  header?: string;
}

function SideBySideDiff({
  content,
  beforeLabel,
  afterLabel,
  language,
  comments,
  onAddComment,
  onDeleteComment,
  onToggleComment,
}: {
  content: string;
  beforeLabel: string;
  afterLabel: string;
  language: Language;
  comments: WorkbenchReviewComment[];
  onAddComment?: DocumentViewerProps["onAddReviewComment"];
  onDeleteComment?: DocumentViewerProps["onDeleteReviewComment"];
  onToggleComment?: DocumentViewerProps["onToggleReviewComment"];
}): React.JSX.Element {
  // Up to 4 MB of patch: parsed when it changes, not on every render of the workbench around it.
  const parsed = useMemo(() => parseSideBySideDiff(content), [content]);
  if (!parsed.lines.length) {
    return <pre className="workbench-code workbench-code--diff">{content || labels[language].noTextDiff}</pre>;
  }
  return (
    <div className="workbench-side-diff">
      {parsed.header.length ? <pre className="workbench-side-diff__meta">{parsed.header.join("\n")}</pre> : null}
      <div className="workbench-side-diff__columns"><span>{beforeLabel}</span><span>{afterLabel}</span></div>
      <div className="workbench-side-diff__rows">
        {parsed.lines.map((line, index) => line.kind === "hunk" ? (
          <div className="workbench-side-diff__hunk" key={`${line.header}-${index}`}>{line.header}</div>
        ) : (
          <DiffRow
            key={index}
            line={line}
            comments={comments}
            language={language}
            onAddComment={onAddComment}
            onDeleteComment={onDeleteComment}
            onToggleComment={onToggleComment}
          />
        ))}
      </div>
    </div>
  );
}

function DiffRow({
  line,
  comments,
  language,
  onAddComment,
  onDeleteComment,
  onToggleComment,
}: {
  line: Exclude<DiffLine, { kind: "hunk" }>;
  comments: WorkbenchReviewComment[];
  language: Language;
  onAddComment?: DocumentViewerProps["onAddReviewComment"];
  onDeleteComment?: DocumentViewerProps["onDeleteReviewComment"];
  onToggleComment?: DocumentViewerProps["onToggleReviewComment"];
}): React.JSX.Element {
  const t = labels[language];
  const [composer, setComposer] = useState<{
    side: WorkbenchReviewCommentSide;
    line: number;
    context: string;
  }>();
  const [body, setBody] = useState("");
  const rowComments = comments.filter((comment) => comment.line && comment.side && (
    (comment.side === "before" && comment.line === line.oldNumber)
    || (comment.side === "after" && comment.line === line.newNumber)
  ));

  const startComment = (side: WorkbenchReviewCommentSide, lineNumber: number, context: string): void => {
    setComposer({ side, line: lineNumber, context });
    setBody("");
  };
  const addComment = (): void => {
    if (!composer || !body.trim() || !onAddComment) return;
    onAddComment({ ...composer, body: body.trim() });
    setComposer(undefined);
    setBody("");
  };

  return (
    <Fragment>
      <div className={`workbench-side-diff__row workbench-side-diff__row--${line.kind}`}>
        <DiffLineNumber
          number={line.oldNumber}
          label={`${t.before} ${line.oldNumber ?? ""} · ${t.addComment}`}
          enabled={Boolean(onAddComment && line.oldNumber)}
          onAdd={() => line.oldNumber && startComment("before", line.oldNumber, line.oldText ?? "")}
        />
        <code className={line.oldText === undefined ? "empty" : line.kind === "change" ? "removed" : ""}>{line.oldText ?? ""}</code>
        <DiffLineNumber
          number={line.newNumber}
          label={`${t.after} ${line.newNumber ?? ""} · ${t.addComment}`}
          enabled={Boolean(onAddComment && line.newNumber)}
          onAdd={() => line.newNumber && startComment("after", line.newNumber, line.newText ?? "")}
        />
        <code className={line.newText === undefined ? "empty" : line.kind === "change" ? "added" : ""}>{line.newText ?? ""}</code>
      </div>
      {rowComments.map((comment) => (
        <div className={`workbench-side-diff__comment workbench-side-diff__comment--${comment.side}`} key={comment.id}>
          <div>
            <header>
              <strong>{comment.side === "before" ? t.before : t.after} · {comment.line}</strong>
              <small>{comment.status === "draft" ? (language === "zh-CN" ? "待发送" : "Draft") : comment.status === "filled" ? (language === "zh-CN" ? "已填入输入框" : "Filled into input") : comment.status === "submitted" ? (language === "zh-CN" ? "已确认送出" : "Submission confirmed") : (language === "zh-CN" ? "已手动解决" : "Manually resolved")}</small>
            </header>
            <p>{comment.body}</p>
            <footer>
              <button type="button" onClick={() => onToggleComment?.(comment.id)}>
                {comment.status === "resolved" ? t.reopen : t.resolve}
              </button>
              <button type="button" onClick={() => onDeleteComment?.(comment.id)}>{t.delete}</button>
            </footer>
          </div>
        </div>
      ))}
      {composer ? (
        <div className={`workbench-side-diff__composer workbench-side-diff__composer--${composer.side}`}>
          <ReviewComposer
            autoFocus
            title={`${t.addComment} · ${composer.side === "before" ? t.before : t.after} ${composer.line}`}
            placeholder={t.commentPlaceholder}
            value={body}
            submitLabel={t.add}
            shortcutLabel={t.shortcut}
            cancelLabel={t.cancel}
            onChange={setBody}
            onSubmit={addComment}
            onCancel={() => setComposer(undefined)}
          />
        </div>
      ) : null}
    </Fragment>
  );
}

function DiffLineNumber({
  number,
  label,
  enabled,
  onAdd,
}: {
  number?: number;
  label: string;
  enabled: boolean;
  onAdd(): void;
}): React.JSX.Element {
  return (
    <span className="workbench-side-diff__number">
      <span>{number ?? ""}</span>
      {number && enabled ? (
        <button type="button" aria-label={label} title={label} onClick={onAdd}>+</button>
      ) : null}
    </span>
  );
}

export function parseSideBySideDiff(content: string): { header: string[]; lines: DiffLine[] } {
  const header: string[] = [];
  const lines: DiffLine[] = [];
  const removed: Array<{ number: number; text: string }> = [];
  const added: Array<{ number: number; text: string }> = [];
  let oldNumber = 0;
  let newNumber = 0;
  let inHunk = false;

  const flushChanges = (): void => {
    const count = Math.max(removed.length, added.length);
    for (let index = 0; index < count; index += 1) {
      lines.push({
        kind: "change",
        ...(removed[index] ? { oldNumber: removed[index].number, oldText: removed[index].text } : {}),
        ...(added[index] ? { newNumber: added[index].number, newText: added[index].text } : {}),
      });
    }
    removed.length = 0;
    added.length = 0;
  };

  const rawLines = content.replace(/\r\n?/gu, "\n").split("\n");
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex += 1) {
    const rawLine = rawLines[lineIndex];
    if (lineIndex === rawLines.length - 1 && rawLine === "") break;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@.*$/u.exec(rawLine);
    if (hunk) {
      flushChanges();
      oldNumber = Number(hunk[1]);
      newNumber = Number(hunk[2]);
      inHunk = true;
      lines.push({ kind: "hunk", header: rawLine });
      continue;
    }
    if (!inHunk) {
      if (rawLine) header.push(rawLine);
      continue;
    }
    if (rawLine.startsWith("-") && !rawLine.startsWith("---")) {
      removed.push({ number: oldNumber++, text: rawLine.slice(1) });
      continue;
    }
    if (rawLine.startsWith("+") && !rawLine.startsWith("+++")) {
      added.push({ number: newNumber++, text: rawLine.slice(1) });
      continue;
    }
    if (rawLine.startsWith("\\ No newline")) continue;
    flushChanges();
    const text = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
    lines.push({ kind: "context", oldNumber: oldNumber++, oldText: text, newNumber: newNumber++, newText: text });
  }
  flushChanges();
  return { header, lines };
}

const markdownComponents = {
  a: ({ href, children }: { href?: string; children?: ReactNode }) => /^https?:\/\//iu.test(href ?? "")
    ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    : <span title={href}>{children}</span>,
  img: ({ alt, src }: { alt?: string; src?: string }) => <span className="workbench-markdown__image" title={src}>{alt || src || "Image"}</span>,
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${Math.round(bytes / 1024 / 1024)} MiB`;
}
