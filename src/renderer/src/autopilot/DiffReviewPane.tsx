import { Fragment, useEffect, useMemo, useState } from "react";
import type {
  DiffFileSummary,
  InlineReviewComment,
  RunDiffSnapshot,
} from "../../../shared/autopilot-contracts";
import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";

export interface SideBySideCell {
  line?: number;
  text: string;
  kind: "context" | "add" | "del" | "empty";
}

export interface SideBySideRow {
  key: string;
  kind: "hunk" | "pair";
  hunkHeader?: string;
  oldCell?: SideBySideCell;
  newCell?: SideBySideCell;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/u;

const DIFF_META_PREFIXES = [
  "diff --git ",
  "index ",
  "--- ",
  "+++ ",
  "new file mode ",
  "deleted file mode ",
  "old mode ",
  "new mode ",
  "rename from ",
  "rename to ",
  "similarity index ",
  "dissimilarity index ",
  "copy from ",
  "copy to ",
];

/**
 * Parses a unified diff patch into side-by-side (old / new) rows suitable for
 * fast rendering and line-anchored inline comments.
 */
export function parseUnifiedDiff(patch: string): SideBySideRow[] {
  if (!patch || !patch.trim()) return [];

  const rawLines = patch.replace(/\r\n/gu, "\n").split("\n");
  // Drop trailing empty string produced by a terminal newline.
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  const rows: SideBySideRow[] = [];
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;
  let rowIndex = 0;

  let pendingDels: SideBySideCell[] = [];
  let pendingAdds: SideBySideCell[] = [];

  const flushChanges = (): void => {
    const maxLen = Math.max(pendingDels.length, pendingAdds.length);
    for (let i = 0; i < maxLen; i += 1) {
      const oldCell = pendingDels[i] ?? { kind: "empty", text: "" };
      const newCell = pendingAdds[i] ?? { kind: "empty", text: "" };
      rows.push({
        key: `pair-${rowIndex++}`,
        kind: "pair",
        oldCell,
        newCell,
      });
    }
    pendingDels = [];
    pendingAdds = [];
  };

  for (const rawLine of rawLines) {
    if (rawLine.startsWith("\\ No newline at end of file")) {
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(rawLine);
    if (hunkMatch) {
      flushChanges();
      inHunk = true;
      oldLine = Number(hunkMatch[1]);
      newLine = Number(hunkMatch[2]);
      rows.push({
        key: `hunk-${rowIndex++}`,
        kind: "hunk",
        hunkHeader: rawLine,
      });
      continue;
    }

    if (!inHunk) {
      if (rawLine.startsWith("Binary files ")) {
        rows.push({
          key: `hunk-${rowIndex++}`,
          kind: "hunk",
          hunkHeader: rawLine,
        });
        continue;
      }
      if (DIFF_META_PREFIXES.some((prefix) => rawLine.startsWith(prefix))) {
        continue;
      }
      // Fallback: patch without a @@ header (e.g. synthetic added content).
      if (rawLine.startsWith("+")) {
        newLine += 1;
        pendingAdds.push({ kind: "add", line: newLine, text: rawLine.slice(1) });
      } else if (rawLine.startsWith("-")) {
        oldLine += 1;
        pendingDels.push({ kind: "del", line: oldLine, text: rawLine.slice(1) });
      }
      continue;
    }

    if (rawLine.startsWith("-")) {
      pendingDels.push({ kind: "del", line: oldLine, text: rawLine.slice(1) });
      oldLine += 1;
    } else if (rawLine.startsWith("+")) {
      pendingAdds.push({ kind: "add", line: newLine, text: rawLine.slice(1) });
      newLine += 1;
    } else {
      flushChanges();
      const content = rawLine.startsWith(" ") ? rawLine.slice(1) : rawLine;
      rows.push({
        key: `pair-${rowIndex++}`,
        kind: "pair",
        oldCell: { kind: "context", line: oldLine, text: content },
        newCell: { kind: "context", line: newLine, text: content },
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  flushChanges();
  return rows;
}

export function statusBadgeLetter(status: DiffFileSummary["status"]): string {
  switch (status) {
    case "added":
      return "A";
    case "modified":
      return "M";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "untracked":
      return "?";
  }
}

export function commentStatusLabel(
  status: InlineReviewComment["status"],
  language?: Language,
): string {
  const en = activeLanguage(language) === "en";
  switch (status) {
    case "draft":
      return en ? "Draft" : "草稿";
    case "sent":
      return en ? "Sent" : "已发送";
    case "resolved":
      return en ? "Resolved" : "已解决";
  }
}

export interface DiffReviewPaneProps {
  diff: RunDiffSnapshot | null;
  comments: InlineReviewComment[];
  loading?: boolean;
  error?: string;
  sendingBatch?: boolean;
  language?: Language;
  onRefresh: () => void | Promise<void>;
  onAddComment: (input: {
    filePath: string;
    line: number;
    side: "old" | "new";
    body: string;
  }) => void | Promise<void>;
  onDeleteComment: (commentId: string) => void | Promise<void>;
  onSendBatch: () => void | Promise<void>;
}

interface ComposerTarget {
  filePath: string;
  line: number;
  side: "old" | "new";
  rowKey: string;
}

export function DiffReviewPane({
  diff,
  comments,
  loading = false,
  error,
  sendingBatch = false,
  language,
  onRefresh,
  onAddComment,
  onDeleteComment,
  onSendBatch,
}: DiffReviewPaneProps) {
  const lang = activeLanguage(language);
  const en = lang === "en";
  const files = diff?.files ?? [];
  const [selectedPath, setSelectedPath] = useState<string>(files[0]?.path ?? "");
  const [composer, setComposer] = useState<ComposerTarget | null>(null);
  const [draftBody, setDraftBody] = useState("");
  const [submittingComment, setSubmittingComment] = useState(false);

  useEffect(() => {
    if (files.length === 0) {
      setSelectedPath("");
      return;
    }
    if (!files.some((file) => file.path === selectedPath)) {
      setSelectedPath(files[0].path);
      setComposer(null);
    }
  }, [files, selectedPath]);

  const draftCountByFile = useMemo(() => {
    const counts = new Map<string, number>();
    for (const comment of comments) {
      if (comment.status === "draft") {
        counts.set(comment.filePath, (counts.get(comment.filePath) ?? 0) + 1);
      }
    }
    return counts;
  }, [comments]);

  const totalDraftCount = useMemo(
    () => comments.filter((comment) => comment.status === "draft").length,
    [comments],
  );

  const totalStats = useMemo(() => {
    let additions = 0;
    let deletions = 0;
    for (const file of files) {
      additions += file.additions;
      deletions += file.deletions;
    }
    return { additions, deletions };
  }, [files]);

  const selectedFile = useMemo(
    () => files.find((file) => file.path === selectedPath) ?? null,
    [files, selectedPath],
  );

  const rows = useMemo(() => {
    if (!diff || !selectedPath) return [];
    const patch = diff.patches[selectedPath] ?? "";
    return parseUnifiedDiff(patch);
  }, [diff, selectedPath]);

  const fileComments = useMemo(
    () => comments.filter((comment) => comment.filePath === selectedPath),
    [comments, selectedPath],
  );

  const commentsByAnchor = useMemo(() => {
    const map = new Map<string, InlineReviewComment[]>();
    for (const comment of fileComments) {
      const key = `${comment.side}:${comment.line}`;
      const existing = map.get(key);
      if (existing) {
        existing.push(comment);
      } else {
        map.set(key, [comment]);
      }
    }
    return map;
  }, [fileComments]);

  const openComposer = (rowKey: string, side: "old" | "new", line: number | undefined): void => {
    if (!selectedPath || line === undefined) return;
    setComposer({ filePath: selectedPath, line, side, rowKey });
    setDraftBody("");
  };

  const handleSaveComment = async (): Promise<void> => {
    if (!composer) return;
    const trimmed = draftBody.trim();
    if (!trimmed) return;
    setSubmittingComment(true);
    try {
      await onAddComment({
        filePath: composer.filePath,
        line: composer.line,
        side: composer.side,
        body: trimmed,
      });
      setDraftBody("");
      setComposer(null);
    } finally {
      setSubmittingComment(false);
    }
  };

  return (
    <div className="ap-diff-pane" data-testid="diff-review-pane">
      <div className="ap-diff-toolbar">
        <div className="ap-diff-toolbar__stats">
          <span className="ap-diff-stat-files">
            {en
              ? `${files.length} ${files.length === 1 ? "file" : "files"} changed`
              : `${files.length} 个文件变更`}
          </span>
          <span className="ap-diff-stat-add">+{totalStats.additions}</span>
          <span className="ap-diff-stat-del">-{totalStats.deletions}</span>
          {diff?.branch && <span className="ap-pill ap-pill--mono">{diff.branch}</span>}
          {diff?.truncated && (
            <span className="ap-pill ap-pill--warn">{en ? "Diff truncated" : "Diff 已截断"}</span>
          )}
        </div>

        <div className="ap-diff-toolbar__actions">
          <button
            type="button"
            className="ap-btn ap-btn--ghost"
            onClick={() => void onRefresh()}
            disabled={loading}
          >
            {loading ? (en ? "Refreshing..." : "刷新中...") : en ? "Refresh Diff" : "刷新 Diff"}
          </button>
          <button
            type="button"
            className="ap-btn ap-btn--primary"
            disabled={totalDraftCount === 0 || sendingBatch}
            onClick={() => void onSendBatch()}
          >
            {sendingBatch
              ? en
                ? "Sending comments..."
                : "正在发送批注..."
              : en
                ? `Send ${totalDraftCount} ${totalDraftCount === 1 ? "comment" : "comments"} to Agent`
                : `发送 ${totalDraftCount} 条批注给 Agent 重修`}
          </button>
        </div>
      </div>

      {error && (
        <div className="ap-banner ap-banner--danger" role="alert">
          {error}
        </div>
      )}

      {files.length === 0 ? (
        <div className="ap-empty-state">
          <p>
            {loading
              ? en
                ? "Loading diff..."
                : "正在加载代码变更..."
              : en
                ? "No code changes"
                : "暂无代码变更"}
          </p>
        </div>
      ) : (
        <div className="ap-diff-split">
          <aside className="ap-diff-files" aria-label={en ? "Changed files" : "变更文件列表"}>
            {files.map((file) => {
              const draftCount = draftCountByFile.get(file.path) ?? 0;
              const isSelected = file.path === selectedPath;
              const badge = statusBadgeLetter(file.status);
              return (
                <button
                  key={file.path}
                  type="button"
                  className={`ap-diff-file-item ${isSelected ? "is-selected" : ""}`}
                  onClick={() => {
                    setSelectedPath(file.path);
                    setComposer(null);
                  }}
                  title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
                >
                  <span className={`ap-diff-status ap-diff-status--${file.status}`}>
                    {badge}
                  </span>
                  <span className="ap-diff-file-path">{file.path}</span>
                  <span className="ap-diff-file-counts">
                    <span className="ap-diff-stat-add">+{file.additions}</span>
                    <span className="ap-diff-stat-del">-{file.deletions}</span>
                  </span>
                  {draftCount > 0 && (
                    <span
                      className="ap-badge ap-badge--accent"
                      title={
                        en
                          ? `${draftCount} draft ${draftCount === 1 ? "comment" : "comments"}`
                          : `${draftCount} 条草稿批注`
                      }
                    >
                      {draftCount}
                    </span>
                  )}
                </button>
              );
            })}
          </aside>

          <section className="ap-diff-viewer" aria-label={en ? "Side-by-side diff view" : "并排 Diff 视图"}>
            {selectedFile && (
              <div className="ap-diff-viewer__header">
                <span className={`ap-diff-status ap-diff-status--${selectedFile.status}`}>
                  {statusBadgeLetter(selectedFile.status)}
                </span>
                <code className="ap-diff-viewer__path">
                  {selectedFile.oldPath
                    ? `${selectedFile.oldPath} → ${selectedFile.path}`
                    : selectedFile.path}
                </code>
                <span className="ap-diff-viewer__hint">
                  {en
                    ? "Click any code line to add an inline comment"
                    : "点击任意代码行添加行内批注"}
                </span>
              </div>
            )}

            {rows.length === 0 ? (
              <div className="ap-empty-state">
                <p>{en ? "No text diff available for this file" : "该文件无文本 diff 内容"}</p>
              </div>
            ) : (
              <div className="ap-diff-table-wrap">
                <table className="ap-diff-table">
                  <colgroup>
                    <col className="ap-diff-col-num" />
                    <col className="ap-diff-col-code" />
                    <col className="ap-diff-col-num" />
                    <col className="ap-diff-col-code" />
                  </colgroup>
                  <tbody>
                    {rows.map((row) => {
                      if (row.kind === "hunk") {
                        return (
                          <tr key={row.key} className="ap-diff-hunk-row">
                            <td colSpan={4}>{row.hunkHeader}</td>
                          </tr>
                        );
                      }

                      const oldCell = row.oldCell ?? { kind: "empty" as const, text: "" };
                      const newCell = row.newCell ?? { kind: "empty" as const, text: "" };
                      const oldRowComments =
                        oldCell.line !== undefined
                          ? commentsByAnchor.get(`old:${oldCell.line}`) ?? []
                          : [];
                      const newRowComments =
                        newCell.line !== undefined
                          ? commentsByAnchor.get(`new:${newCell.line}`) ?? []
                          : [];
                      const rowComments = [...oldRowComments, ...newRowComments];
                      const showComposer =
                        composer !== null &&
                        composer.filePath === selectedPath &&
                        composer.rowKey === row.key;

                      return (
                        <Fragment key={row.key}>
                          <tr className="ap-diff-row">
                            <td
                              className={`ap-diff-num ap-diff-cell--${oldCell.kind} ${
                                oldCell.line !== undefined ? "is-clickable" : ""
                              }`}
                              onClick={() => openComposer(row.key, "old", oldCell.line)}
                              title={
                                oldCell.line !== undefined
                                  ? en
                                    ? `Add comment on old line #${oldCell.line}`
                                    : `在旧行 #${oldCell.line} 添加批注`
                                  : undefined
                              }
                            >
                              {oldCell.line ?? ""}
                            </td>
                            <td
                              className={`ap-diff-code ap-diff-cell--${oldCell.kind} ${
                                oldCell.line !== undefined ? "is-clickable" : ""
                              }`}
                              onClick={() => openComposer(row.key, "old", oldCell.line)}
                              data-side="old"
                              data-line={oldCell.line ?? ""}
                            >
                              <code>{oldCell.text}</code>
                            </td>
                            <td
                              className={`ap-diff-num ap-diff-cell--${newCell.kind} ${
                                newCell.line !== undefined ? "is-clickable" : ""
                              }`}
                              onClick={() => openComposer(row.key, "new", newCell.line)}
                              title={
                                newCell.line !== undefined
                                  ? en
                                    ? `Add comment on new line #${newCell.line}`
                                    : `在新行 #${newCell.line} 添加批注`
                                  : undefined
                              }
                            >
                              {newCell.line ?? ""}
                            </td>
                            <td
                              className={`ap-diff-code ap-diff-cell--${newCell.kind} ${
                                newCell.line !== undefined ? "is-clickable" : ""
                              }`}
                              onClick={() => openComposer(row.key, "new", newCell.line)}
                              data-side="new"
                              data-line={newCell.line ?? ""}
                            >
                              <code>{newCell.text}</code>
                            </td>
                          </tr>

                          {rowComments.length > 0 && (
                            <tr className="ap-diff-comment-row">
                              <td colSpan={4}>
                                <div className="ap-diff-comments-stack">
                                  {rowComments.map((comment) => (
                                    <div
                                      key={comment.id}
                                      className={`ap-inline-comment ap-inline-comment--${comment.status}`}
                                    >
                                      <div className="ap-inline-comment__meta">
                                        <span className="ap-pill ap-pill--mono">
                                          {comment.side === "old"
                                            ? en
                                              ? "Old"
                                              : "旧"
                                            : en
                                              ? "New"
                                              : "新"}{" "}
                                          #{comment.line}
                                        </span>
                                        <span className={`ap-pill ap-pill--status-${comment.status}`}>
                                          {commentStatusLabel(comment.status, lang)}
                                        </span>
                                        {comment.status === "draft" && (
                                          <button
                                            type="button"
                                            className="ap-btn ap-btn--text ap-btn--danger-text"
                                            onClick={() => void onDeleteComment(comment.id)}
                                          >
                                            {en ? "Delete" : "删除"}
                                          </button>
                                        )}
                                      </div>
                                      <div className="ap-inline-comment__body">{comment.body}</div>
                                    </div>
                                  ))}
                                </div>
                              </td>
                            </tr>
                          )}

                          {showComposer && composer && (
                            <tr className="ap-diff-composer-row">
                              <td colSpan={4}>
                                <div className="ap-inline-composer">
                                  <div className="ap-inline-composer__head">
                                    <span>
                                      {en ? (
                                        <>
                                          Add Markdown comment on <code>{composer.filePath}</code> (
                                          {composer.side === "old" ? "old" : "new"} line #
                                          {composer.line})
                                        </>
                                      ) : (
                                        <>
                                          在 <code>{composer.filePath}</code>{" "}
                                          {composer.side === "old" ? "旧行" : "新行"} #{composer.line}{" "}
                                          添加 Markdown 批注
                                        </>
                                      )}
                                    </span>
                                  </div>
                                  <textarea
                                    className="ap-textarea"
                                    rows={3}
                                    aria-label={en ? "Inline comment" : "行内批注内容"}
                                    placeholder={
                                      en
                                        ? "Enter review feedback (Markdown supported, ⌘/Ctrl + Enter to submit)"
                                        : "输入修改建议（支持 Markdown，⌘/Ctrl + Enter 提交）"
                                    }
                                    value={draftBody}
                                    onChange={(e) => setDraftBody(e.target.value)}
                                    onKeyDown={(e) => {
                                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                                        e.preventDefault();
                                        void handleSaveComment();
                                      } else if (e.key === "Escape") {
                                        setComposer(null);
                                      }
                                    }}
                                    autoFocus
                                  />
                                  <div className="ap-inline-composer__actions">
                                    <button
                                      type="button"
                                      className="ap-btn ap-btn--ghost"
                                      onClick={() => setComposer(null)}
                                    >
                                      {en ? "Cancel" : "取消"}
                                    </button>
                                    <button
                                      type="button"
                                      className="ap-btn ap-btn--primary"
                                      disabled={!draftBody.trim() || submittingComment}
                                      onClick={() => void handleSaveComment()}
                                    >
                                      {submittingComment
                                        ? en
                                          ? "Saving..."
                                          : "保存中..."
                                        : en
                                          ? "Add comment"
                                          : "添加批注"}
                                    </button>
                                  </div>
                                </div>
                              </td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
