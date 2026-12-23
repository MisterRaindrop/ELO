import { buildGraphRows, resolveHeadHash, graphRowSegments, type GraphRow } from "./git-graph-layout";
export { buildGraphRows } from "./git-graph-layout";
import { CommitFilesTree } from "./CommitFilesTree";
import { Fragment, useMemo, useState, type CSSProperties } from "react";
import { BranchSymbol, RefreshSymbol } from "./symbols";

import type {
  Language,
  RemoteGitCommit,
  RemoteGitCommitContent,
  RemoteGitCommitFile,
  RemoteGitStatus,
} from "../../../shared/contracts";

interface GitGraphViewerProps {
  status?: RemoteGitStatus;
  selectedRevision?: string;
  detail?: RemoteGitCommitContent;
  loading: boolean;
  error?: string;
  language: Language;
  onSelectCommit(commit: RemoteGitCommit): void;
  onOpenFile(commit: RemoteGitCommit, file: RemoteGitCommitFile): void;
  onRefresh(): void;
  onLoadMore(): void;
  onSelectBranch(ref?: string): void;
}

const labels = {
  "zh-CN": {
    graph: "提交图",
    emptyMessage: "（无提交信息）",
    graphHistory: "Git 提交历史",
    description: "说明",
    date: "日期",
    author: "作者",
    commit: "Commit",
    working: "未提交的更改",
    branch: "分支",
    loading: "正在读取提交详情…",
    empty: "当前仓库还没有提交记录",
    noRepository: "请先在 Git 侧栏中选择一个仓库",
    files: "本次提交的文件",
    noFiles: "这次提交没有可显示的文件变化",
    refresh: "刷新 Git Graph",
    truncated: "提交信息过大，当前只显示前半部分。",
    loaded: "已加载",
    loadMore: "继续加载历史",
    allBranches: "全部分支",
    chooseBranch: "查看分支历史",
  },
  en: {
    graph: "Graph",
    emptyMessage: "(no commit message)",
    graphHistory: "Git commit history",
    description: "Description",
    date: "Date",
    author: "Author",
    commit: "Commit",
    working: "Uncommitted Changes",
    branch: "Branch",
    loading: "Reading commit details…",
    empty: "This repository has no commits",
    noRepository: "Choose a repository from the Git sidebar first",
    files: "Files in this commit",
    noFiles: "This commit has no visible file changes",
    refresh: "Refresh Git Graph",
    truncated: "The commit details were truncated.",
    loaded: "Loaded",
    loadMore: "Load more history",
    allBranches: "All branches",
    chooseBranch: "View branch history",
  },
} as const;

const GRAPH_LANE_WIDTH = 16;
const GRAPH_LANE_INSET = 12;
const GRAPH_ROW_HEIGHT = 40;
const GRAPH_LANE_COLORS = [
  "#3ea6ff",
  "#ff6b2c",
  "#c968ff",
  "#2fd39a",
  "#f2b84b",
  "#ef5da8",
  "#7f8cff",
  "#20c5c7",
] as const;

export function GitGraphViewer({
  status,
  selectedRevision,
  detail,
  loading,
  error,
  language,
  onSelectCommit,
  onOpenFile,
  onRefresh,
  onLoadMore,
  onSelectBranch,
}: GitGraphViewerProps): React.JSX.Element {
  const t = labels[language];
  const headHash = resolveHeadHash(status);
  const rows = useMemo(() => buildGraphRows(status?.commits ?? [], { headHash, showUncommittedRow: !!status?.changes.length }), [status?.commits, headHash, status?.changes.length]);
  const workingConnected = rows.some(row => row.commit.hash === headHash);
  const [collapsedByHash, setCollapsedByHash] = useState<Record<string, ReadonlySet<string>>>({});
  const graphColumnWidth = Math.max(
    90,
    rows.reduce((maximum, row) => Math.max(maximum, row.before.length, row.after.length), 1)
      * GRAPH_LANE_WIDTH + GRAPH_LANE_INSET * 2,
  );
  const selectedCommit = status?.commits.find((commit) => commit.hash === selectedRevision);

  return (
    <div className="git-graph-viewer">
      <header className="git-graph-viewer__toolbar">
        <div>
          <strong>{status?.repositoryPath ? lastPathPart(status.repositoryPath) : "Git Graph"}</strong>
          <small>{status?.repositoryPath ?? t.noRepository}</small>
        </div>
        {status?.repositoryPath ? (
          <span className="git-graph-viewer__branch"><BranchSymbol size={13} /> {status.detached ? "HEAD" : status.branch ?? "HEAD"}</span>
        ) : null}
        {status?.repositoryPath ? <select aria-label={t.chooseBranch} title={t.chooseBranch} value={status.historyRef ?? ""}
          disabled={loading} onChange={(event) => onSelectBranch(event.target.value || undefined)}>
          <option value="">{t.allBranches}</option>
          {(status.branches ?? []).map((ref) => <option value={ref} key={ref}>{ref.replace(/^refs\/(?:heads|remotes)\//u, "")}</option>)}
        </select> : null}
        <span className="git-graph-viewer__limit">{t.loaded} {status?.commits.length ?? 0}</span>
        <button type="button" title={t.refresh} aria-label={t.refresh} onClick={onRefresh}><RefreshSymbol /></button>
      </header>

      {!status?.repositoryPath ? (
        <div className="workbench-document__message">{t.noRepository}</div>
      ) : !rows.length && !status.changes.length ? (
        <div className="workbench-document__message">{t.empty}</div>
      ) : (
        <div
          className="git-graph-viewer__body"
          role="region"
          aria-label={t.graphHistory}
          tabIndex={0}
          style={{ "--git-graph-column-width": `${graphColumnWidth}px` } as CSSProperties}
        >
          <div className="git-graph-viewer__columns" role="row">
            <span>{t.graph}</span>
            <span>{t.description}</span>
            <span>{t.date}</span>
            <span>{t.author}</span>
            <span>{t.commit}</span>
          </div>
          {status.changes.length ? (
            <div className="git-graph-viewer__working" role="row">
              <WorkingGraph
                width={graphColumnWidth}
                connected={workingConnected}
              />
              <strong>{t.working} ({status.changes.length})</strong>
              <time>{formatGitDate(new Date().toISOString(), language)}</time>
              <span>—</span>
              <span>—</span>
            </div>
          ) : null}
          <div className="git-graph-viewer__rows">
            {rows.map((row) => {
              const selected = row.commit.hash === selectedRevision;
              return (
                <Fragment key={row.commit.hash}>
                  <button
                    className={`git-graph-viewer__row${selected ? " selected" : ""}`}
                    type="button"
                    role="row"
                    aria-expanded={selected}
                    aria-label={`${row.commit.shortHash} ${row.commit.subject}`}
                    onClick={() => onSelectCommit(row.commit)}
                  >
                    <CommitGraph
                      row={row}
                      width={graphColumnWidth}
                      selected={selected}
                    />
                    <span className="git-graph-viewer__subject">
                      <span className="git-graph-viewer__refs">
                        {[...new Set(row.commit.refs.map(shortRef))]
                          .slice(0, 3)
                          .map((ref) => (
                            <b
                              key={ref}
                              style={{
                                color: graphLaneColor(row.colorIndex),
                                borderColor: graphLaneColor(row.colorIndex),
                              }}
                            >
                              {ref}
                            </b>
                          ))}
                      </span>
                      <strong>{row.commit.subject || t.emptyMessage}</strong>
                    </span>
                    <time>{formatGitDate(row.commit.authoredAt, language)}</time>
                    <span>{row.commit.authorName}</span>
                    <code>{row.commit.shortHash}</code>
                  </button>
                  {selected ? (
                    <div className="git-graph-detail-row">
                      <div className="git-graph-detail-row__lanes" aria-hidden="true">
                        {row.after.map((lane, laneIndex) => (
                          <span
                            key={`${lane.hash}-${laneIndex}`}
                            style={{
                              left: graphLaneX(laneIndex),
                              background: lane.isWorking ? "repeating-linear-gradient(to bottom, var(--mac-tertiary) 0 3px, transparent 3px 5px)" : graphLaneColor(lane.colorIndex),
                            }}
                          />
                        ))}
                      </div>
                      <CommitDetails
                        commit={row.commit}
                        detail={detail?.revision === row.commit.hash ? detail : undefined}
                        loading={loading}
                        error={error}
                        language={language}
                        onOpenFile={onOpenFile}
                        collapsedDirs={collapsedByHash[row.commit.hash] ?? new Set()}
                        onToggleDir={path => setCollapsedByHash(previous => {
                          const next = new Set(previous[row.commit.hash]);
                          if (!next.delete(path)) next.add(path);
                          return { ...previous, [row.commit.hash]: next };
                        })}
                      />
                    </div>
                  ) : null}
                </Fragment>
              );
            })}
          </div>
          {status.hasMoreCommits ? (
            <button
              className="git-graph-viewer__load-more"
              type="button"
              disabled={loading}
              onClick={onLoadMore}
            >
              {loading ? t.loading : t.loadMore}
            </button>
          ) : null}
          {!selectedCommit ? null : <span className="git-graph-viewer__selection" aria-live="polite">{selectedCommit.subject}</span>}
        </div>
      )}
    </div>
  );
}

function CommitDetails({
  commit,
  detail,
  loading,
  error,
  language,
  onOpenFile,
  collapsedDirs,
  onToggleDir,
}: {
  collapsedDirs: ReadonlySet<string>;
  onToggleDir(path: string): void;
  commit: RemoteGitCommit;
  detail?: RemoteGitCommitContent;
  loading: boolean;
  error?: string;
  language: Language;
  onOpenFile(commit: RemoteGitCommit, file: RemoteGitCommitFile): void;
}): React.JSX.Element {
  const t = labels[language];
  return (
    <section className="git-graph-detail" aria-label={`${t.commit} ${commit.shortHash}`}>
      {error ? <div className="git-graph-detail__message error" role="alert">{error}</div> : null}
      {loading && !detail ? <div className="git-graph-detail__message">{t.loading}</div> : null}
      {detail ? (
        <>
          <div className="git-graph-detail__metadata">
            {detail.truncated ? <p>{t.truncated}</p> : null}
            <pre>{detail.content}</pre>
          </div>
          <div className="git-graph-detail__files">
            <h3>{t.files} <span>{detail.files.length}</span></h3>
            {detail.files.length
              ? <CommitFilesTree files={detail.files} language={language} collapsedDirs={collapsedDirs} onToggleDir={onToggleDir} onOpenFile={path => { const file = detail.files.find(file => file.path === path); if (file) onOpenFile(commit, file); }} />
              : <p>{t.noFiles}</p>}
          </div>
        </>
      ) : null}
    </section>
  );
}

function WorkingGraph({
  width,
  connected,
}: {
  width: number;
  connected: boolean;
}): React.JSX.Element {
  const color = "var(--mac-tertiary)";
  return (
    <svg
      className="git-graph-viewer__graph"
      viewBox={`0 0 ${width} 34`}
      style={{ width }}
      aria-hidden="true"
    >
      {connected && <line
        strokeDasharray="3 2"
        x1={graphLaneX(0)}
        y1="17"
        x2={graphLaneX(0)}
        y2="34"
        stroke={color}
      />}
      <circle
        cx={graphLaneX(0)}
        cy="17"
        r="4.5"
        style={{ fill: "transparent", stroke: color }}
      />
    </svg>
  );
}

function CommitGraph({
  row,
  width,
  selected,
}: {
  row: GraphRow;
  width: number;
  selected: boolean;
}): React.JSX.Element {
  const nodeX = graphLaneX(row.lane);
  const nodeColor = graphLaneColor(row.colorIndex);
  return (
    <svg
      className="git-graph-viewer__graph"
      viewBox={`0 0 ${width} ${GRAPH_ROW_HEIGHT}`}
      style={{ width }}
      aria-hidden="true"
    >
      {graphRowSegments(row, graphLaneX, GRAPH_ROW_HEIGHT).map(segment => <path key={segment.key}
        d={segment.d} stroke={segment.isWorking ? "var(--mac-tertiary)" : graphLaneColor(segment.colorIndex)}
        strokeDasharray={segment.isWorking ? "3 2" : undefined} />)}
      {selected ? (
        <circle
          cx={nodeX}
          cy="20"
          r="7"
          style={{ fill: "transparent", stroke: nodeColor }}
          opacity="0.65"
        />
      ) : null}
      <circle
        cx={nodeX}
        cy="20"
        r="4.25"
        style={{ fill: nodeColor, stroke: nodeColor }}
      />
    </svg>
  );
}

function graphLaneX(lane: number): number {
  return lane * GRAPH_LANE_WIDTH + GRAPH_LANE_INSET;
}

function graphLaneColor(colorIndex: number): string {
  return GRAPH_LANE_COLORS[colorIndex % GRAPH_LANE_COLORS.length];
}

function shortRef(ref: string): string {
  return ref.replace(/^HEAD -> /u, "").replace(/^origin\//u, "");
}

function lastPathPart(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? "/";
}

/** One formatter per language: building one per commit row on every render costs far more than formatting. */
const gitDateFormats: Partial<Record<Language, Intl.DateTimeFormat>> = {};

function formatGitDate(value: string, language: Language): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  gitDateFormats[language] ??= new Intl.DateTimeFormat(language === "zh-CN" ? "zh-CN" : "en", {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
  return gitDateFormats[language].format(date);
}
