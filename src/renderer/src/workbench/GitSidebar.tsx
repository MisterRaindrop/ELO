import { useEffect, useMemo, useRef, useState } from "react";
import { BranchSymbol, ChevronSymbol, RefreshSymbol, ReturnSymbol } from "./symbols";
import { bridgeInvoke, type Invoke } from "./git-actions/git-actions-client";
import { GitWorkingTreeActions, type ChangeGroup } from "./git-actions/GitWorkingTreeActions";

import type {
  Language,
  RemoteDirectoryListing,
  RemoteGitChange,
  RemoteGitCommit,
  RemoteGitStatus,
} from "../../../shared/contracts";

export interface GitSidebarState {
  requestedDirectory?: string;
  status?: RemoteGitStatus;
  loading: boolean;
  error?: string;
}

interface GitSidebarProps {
  state?: GitSidebarState;
  initialDirectory?: string;
  explorerPath?: string;
  directoryOptions?: string[];
  language: Language;
  onInspect(directory: string): void;
  onRefresh(): void;
  onReadDirectory(path: string): Promise<RemoteDirectoryListing>;
  onOpenChange(change: RemoteGitChange): void;
  onOpenGraph(commit?: RemoteGitCommit): void;
  onSelectBranch(ref?: string): void;
  /**
   * The host the repository is on: with it the sidebar can stage, commit, push and work with the
   * branch's pull request (GitWorkingTreeActions); without it, it only reads.
   */
  hostId?: string;
  /** The main-process bridge; the window's own by default. */
  invoke?: Invoke;
  /** The workbench's linked session, where 把失败的检查发给 Agent and 把评审意见发给 Agent put their text. */
  sessionName?: string;
  sessionConnected?: boolean;
  onSendToSession?(prompt: string): Promise<void>;
}

const labels = {
  "zh-CN": {
    directory: "Git 查找目录",
    inspect: "查看",
    refresh: "刷新 Git",
    useExplorer: "使用资源管理器目录",
    loading: "正在读取 Git 状态…",
    noRepo: "当前目录不在 Git 仓库中",
    noRepoHint: "输入另一个目录，或先在资源管理器中进入项目目录。",
    changes: "更改",
    clean: "工作区没有更改",
    history: "历史",
    noCommits: "还没有提交记录",
    emptyMessage: "（无提交信息）",
    detached: "分离 HEAD",
    chooseDirectory: "选择目录",
    openGraph: "打开 Git Graph",
    openCommit: "在 Git Graph 中查看",
    branchHistory: "查看分支历史",
    allBranches: "全部分支",
  },
  en: {
    directory: "Git lookup directory",
    inspect: "Inspect",
    refresh: "Refresh Git",
    useExplorer: "Use Explorer directory",
    loading: "Reading Git status…",
    noRepo: "This directory is not in a Git repository",
    noRepoHint: "Enter another directory, or browse to a project in Explorer first.",
    changes: "Changes",
    clean: "Working tree is clean",
    history: "History",
    noCommits: "No commits yet",
    emptyMessage: "(no commit message)",
    detached: "Detached HEAD",
    chooseDirectory: "Choose a directory",
    openGraph: "Open Git Graph",
    openCommit: "View in Git Graph",
    branchHistory: "View branch history",
    allBranches: "All branches",
  },
} as const;

export function GitSidebar({
  state,
  initialDirectory,
  explorerPath,
  directoryOptions = [],
  language,
  onInspect,
  onRefresh,
  onReadDirectory,
  onOpenChange,
  onOpenGraph,
  onSelectBranch,
  hostId,
  invoke,
  sessionName,
  sessionConnected = false,
  onSendToSession,
}: GitSidebarProps): React.JSX.Element {
  const t = labels[language];
  const actionsInvoke = invoke ?? (typeof window !== "undefined" && window.moshi ? bridgeInvoke : undefined);
  const displayedDirectory = state?.requestedDirectory
    ?? state?.status?.directory
    ?? initialDirectory
    ?? explorerPath
    ?? "";
  const [directory, setDirectory] = useState(displayedDirectory);
  const [directoryMenuOpen, setDirectoryMenuOpen] = useState(false);
  const [expandedChangePaths, setExpandedChangePaths] = useState<Set<string>>(() => new Set());
  const [lazyChangeDirectories, setLazyChangeDirectories] = useState<Record<string, LazyChangeDirectory>>({});
  const candidates = useMemo(
    () => gitDirectoryCandidates([
      displayedDirectory,
      initialDirectory,
      explorerPath,
      state?.status?.repositoryPath,
      ...directoryOptions,
    ]),
    [directoryOptions, displayedDirectory, explorerPath, initialDirectory, state?.status?.repositoryPath],
  );
  const candidateFilter = directory.trim() === displayedDirectory ? "" : directory.trim().toLowerCase();
  const matchingCandidates = candidates
    .filter((candidate) => !candidateFilter || candidate.toLowerCase().includes(candidateFilter))
    .slice(0, 12);

  const changesKey = JSON.stringify(state?.status?.changes?.map((change) => [
    change.path, change.originalPath, change.indexStatus, change.worktreeStatus,
  ]) ?? []);
  const treeKey = JSON.stringify([state?.status?.repositoryPath, changesKey]);
  const currentTreeKey = useRef(treeKey);
  currentTreeKey.current = treeKey;
  const treeGeneration = useRef(0);
  const treeRepository = useRef(state?.status?.repositoryPath);
  const lazyPaths = useRef<string[]>([]);
  lazyPaths.current = Object.keys(lazyChangeDirectories);
  useEffect(() => setDirectory(displayedDirectory), [displayedDirectory]);
  useEffect(() => {
    treeGeneration.current += 1;
    const sameRepository = treeRepository.current === state?.status?.repositoryPath;
    treeRepository.current = state?.status?.repositoryPath;
    // Staging a file changes the list, but the folders the user opened stay open; untracked
    // folders read on demand close, since what was read of them may be stale. Another repository
    // starts closed.
    const stale = lazyPaths.current;
    setExpandedChangePaths((current) => sameRepository
      ? new Set([...current].filter((key) => {
        const path = key.replace(/^(?:staged|changes):/u, "");
        return !stale.some((lazy) => path === lazy || path.startsWith(`${lazy}/`));
      }))
      : new Set());
    setLazyChangeDirectories({});
    return () => { treeGeneration.current += 1; };
  }, [treeKey]);

  const changeTree = useMemo(
    () => buildChangeTree(state?.status?.changes ?? []),
    [changesKey],
  );

  const toggleChangeDirectory = async (node: ChangeTreeNode, group: ChangeGroup | "" = ""): Promise<void> => {
    // Each group (staged, changes) keeps its own folders open; the read-only list has no prefix.
    const key = group ? `${group}:${node.path}` : node.path;
    if (expandedChangePaths.has(key)) {
      setExpandedChangePaths((current) => withoutSetValue(current, key));
      return;
    }
    setExpandedChangePaths((current) => withSetValue(current, key));
    if (node.children.length || lazyChangeDirectories[node.path] || !state?.status?.repositoryPath) return;

    const generation = treeGeneration.current;
    setLazyChangeDirectories((current) => ({
      ...current,
      [node.path]: { loading: true, nodes: [] },
    }));
    try {
      const listing = await onReadDirectory(remoteChangeDirectoryPath(state.status.repositoryPath, node.path));
      if (generation !== treeGeneration.current || treeKey !== currentTreeKey.current) return;
      setLazyChangeDirectories((current) => ({
        ...current,
        [node.path]: {
          loading: false,
          nodes: listing.entries.map((entry) => lazyChangeNode(node.path, entry)),
          truncated: listing.truncated,
        },
      }));
    } catch (error) {
      if (generation !== treeGeneration.current || treeKey !== currentTreeKey.current) return;
      setLazyChangeDirectories((current) => ({
        ...current,
        [node.path]: {
          loading: false,
          nodes: [],
          error: error instanceof Error ? error.message : String(error),
        },
      }));
    }
  };

  const renderTree = (group: ChangeGroup | "", changes: RemoteGitChange[], rowAction?: (node: ChangeTreeNode) => ChangeRowAction | undefined): React.ReactNode => (
    <ul className="git-sidebar__changes" role="tree" aria-label={group === "staged" ? (language === "zh-CN" ? "已暂存的更改" : "Staged changes") : t.changes}>
      {renderChangeNodes(group ? buildChangeTree(changes) : changeTree, {
        expandedPaths: expandedChangePaths,
        lazyDirectories: lazyChangeDirectories,
        onToggle: (node) => void toggleChangeDirectory(node, group),
        onOpenChange,
        language,
        keyPrefix: group ? `${group}:` : "",
        rowAction,
      })}
    </ul>
  );

  return (
    <div className="git-sidebar">
      <form
        className="remote-browser__toolbar git-sidebar__toolbar"
        onSubmit={(event) => {
          event.preventDefault();
          if (directory.trim()) onInspect(directory.trim());
        }}
      >
        <div className="git-sidebar__directory-field">
          <label>
            <span>{t.directory}</span>
            <input
              aria-label={t.directory}
              aria-expanded={directoryMenuOpen}
              aria-controls="git-directory-options"
              value={directory}
              placeholder="/root/project"
              onFocus={() => setDirectoryMenuOpen(true)}
              onKeyDown={(event) => {
                if (event.key === "Escape") setDirectoryMenuOpen(false);
              }}
              onBlur={() => setDirectoryMenuOpen(false)}
              onChange={(event) => {
                setDirectory(event.target.value);
                setDirectoryMenuOpen(true);
              }}
            />
          </label>
          {directoryMenuOpen && matchingCandidates.length ? (
            <div className="git-sidebar__directory-options" id="git-directory-options" role="listbox" aria-label={t.chooseDirectory}>
              {matchingCandidates.map((candidate) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={candidate === displayedDirectory}
                  key={candidate}
                  title={candidate}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    setDirectory(candidate);
                    setDirectoryMenuOpen(false);
                    onInspect(candidate);
                  }}
                >
                  {candidate}
                </button>
              ))}
            </div>
          ) : null}
        </div>
        <button type="submit" title={t.inspect} aria-label={t.inspect} disabled={!directory.trim() || state?.loading}><ReturnSymbol /></button>
        <button type="button" title={t.refresh} aria-label={t.refresh} disabled={state?.loading} onClick={onRefresh}><RefreshSymbol /></button>
      </form>
      {explorerPath && explorerPath !== displayedDirectory ? (
        <button
          className="git-sidebar__use-explorer"
          type="button"
          onClick={() => {
            setDirectory(explorerPath);
            onInspect(explorerPath);
          }}
        >
          {t.useExplorer}: <span>{explorerPath}</span>
        </button>
      ) : null}

      {state?.error ? <div className="remote-browser__error" role="alert">{state.error}</div> : null}
      {state?.loading && !state.status ? (
        <div className="remote-browser__status">{t.loading}</div>
      ) : state?.status && !state.status.repositoryPath ? (
        <div className="remote-browser__status">
          <strong>{t.noRepo}</strong>
          <span>{t.noRepoHint}</span>
        </div>
      ) : state?.status?.repositoryPath ? (
        <div className="git-sidebar__content" tabIndex={0}>
          <div className="git-sidebar__repo">
            <strong title={state.status.repositoryPath}>{lastPathPart(state.status.repositoryPath)}</strong>
            <span>{state.status.detached ? t.detached : state.status.branch ?? "HEAD"}</span>
            <small>{state.status.repositoryPath}</small>
          </div>
          <label className="git-sidebar__branch-picker">
            <span>{t.branchHistory}</span>
            <select aria-label={t.branchHistory} value={state.status.historyRef ?? ""} disabled={state.loading}
              onChange={(event) => onSelectBranch(event.target.value || undefined)}>
              <option value="">{t.allBranches}</option>
              {(state.status.branches ?? []).map((ref) => <option value={ref} key={ref}>{ref.replace(/^refs\/(?:heads|remotes)\//u, "")}</option>)}
            </select>
          </label>
          <button className="git-sidebar__open-graph" type="button" onClick={() => onOpenGraph()}>
            <span aria-hidden="true"><BranchSymbol /></span>
            <strong>{t.openGraph}</strong>
            <small>{state.status.commits.length}</small>
          </button>
          {hostId && actionsInvoke ? (
            <GitWorkingTreeActions
              hostId={hostId}
              status={state.status}
              language={language}
              invoke={actionsInvoke}
              onRefresh={onRefresh}
              frozen={Boolean(state.loading)}
              sessionName={sessionName}
              sessionConnected={sessionConnected}
              onSendToSession={onSendToSession}
              renderTree={renderTree}
            />
          ) : (
            <section>
              <h3>{t.changes} <span>{state.status.changes.length}</span></h3>
              {state.status.changes.length ? renderTree("", state.status.changes) : <p>{t.clean}</p>}
            </section>
          )}
          <section>
            <h3>{t.history} <span>{state.status.commits.length}</span></h3>
            {state.status.commits.length ? (
              <div className="git-sidebar__history">
                {state.status.commits.map((commit) => (
                  <button
                    type="button"
                    key={commit.hash}
                    title={`${t.openCommit}: ${commit.hash}`}
                    onClick={() => onOpenGraph(commit)}
                  >
                    <i aria-hidden="true" />
                    <div>
                      <strong>{commit.subject || t.emptyMessage}</strong>
                      <span>{commit.shortHash} · {commit.authorName}</span>
                    </div>
                  </button>
                ))}
              </div>
            ) : <p>{t.noCommits}</p>}
          </section>
        </div>
      ) : null}
    </div>
  );
}

function statusLabel(change: RemoteGitChange): string {
  return `${change.indexStatus === " " ? "" : change.indexStatus}${change.worktreeStatus === " " ? "" : change.worktreeStatus}` || "?";
}

export interface ChangeTreeNode {
  name: string;
  path: string;
  directory: boolean;
  change?: RemoteGitChange;
  children: ChangeTreeNode[];
}

/** A button at the end of a change row: stage (+) or unstage (−) the file or folder. */
export interface ChangeRowAction {
  label: string;
  symbol: string;
  disabled?: boolean;
  onClick(): void;
}

interface LazyChangeDirectory {
  loading: boolean;
  nodes: ChangeTreeNode[];
  truncated?: boolean;
  error?: string;
}

interface MutableChangeTreeNode extends Omit<ChangeTreeNode, "children"> {
  children: Map<string, MutableChangeTreeNode>;
}

export function buildChangeTree(changes: RemoteGitChange[]): ChangeTreeNode[] {
  const roots = new Map<string, MutableChangeTreeNode>();
  for (const change of changes) {
    const directoryEntry = change.path.endsWith("/");
    const parts = change.path.split("/").filter(Boolean);
    if (!parts.length) continue;
    let siblings = roots;
    let currentPath = "";
    parts.forEach((part, index) => {
      currentPath = currentPath ? `${currentPath}/${part}` : part;
      const last = index === parts.length - 1;
      let node = siblings.get(part);
      if (!node) {
        node = {
          name: part,
          path: currentPath,
          directory: !last || directoryEntry,
          children: new Map(),
        };
        siblings.set(part, node);
      }
      if (last) {
        node.change = change;
        node.directory ||= directoryEntry;
      } else {
        node.directory = true;
      }
      siblings = node.children;
    });
  }
  const finalize = (nodes: Map<string, MutableChangeTreeNode>): ChangeTreeNode[] => [...nodes.values()]
    .map((node) => ({ ...node, children: finalize(node.children) }))
    .sort((left, right) => Number(right.directory) - Number(left.directory) || left.name.localeCompare(right.name));
  return finalize(roots);
}

function renderChangeNodes(
  nodes: ChangeTreeNode[],
  options: {
    expandedPaths: Set<string>;
    lazyDirectories: Record<string, LazyChangeDirectory>;
    onToggle(node: ChangeTreeNode): void;
    onOpenChange(change: RemoteGitChange): void;
    language: Language;
    keyPrefix?: string;
    rowAction?(node: ChangeTreeNode): ChangeRowAction | undefined;
  },
  depth = 0,
): React.JSX.Element[] {
  return nodes.map((node) => {
    const expanded = node.directory && options.expandedPaths.has(`${options.keyPrefix ?? ""}${node.path}`);
    const action = options.rowAction?.(node);
    const lazyDirectory = options.lazyDirectories[node.path];
    const children = lazyDirectory?.nodes ?? node.children;
    const toggleLabel = options.language === "zh-CN" ? (expanded ? "折叠" : "展开") : (expanded ? "Collapse" : "Expand");
    const row = (
      <button
        type="button"
        aria-label={node.directory ? `${toggleLabel} ${node.name}` : node.path}
        title={node.path}
        style={{ paddingLeft: `${10 + depth * 14}px` }}
        onClick={() => node.directory ? options.onToggle(node) : node.change && options.onOpenChange(node.change)}
      >
        <span className="git-sidebar__change-caret" aria-hidden="true">{node.directory ? <ChevronSymbol expanded={expanded} size={11} /> : null}</span>
        {node.directory ? <GitChangeFolderIcon open={expanded} /> : <GitChangeFileIcon />}
        <span className="git-sidebar__change-name">{node.name}</span>
        <b>{treeStatusLabel(node)}</b>
      </button>
    );
    return (
      <li
        className={`git-sidebar__change-node${node.directory ? " git-sidebar__change-node--directory" : ""}`}
        role="treeitem"
        aria-expanded={node.directory ? expanded : undefined}
        key={node.path}
      >
        {action ? (
          <div className="git-sidebar__change-row">
            {row}
            <button type="button" className="git-actions__row-action" aria-label={action.label} title={action.label} disabled={action.disabled} onClick={action.onClick}>
              {action.symbol}
            </button>
          </div>
        ) : row}
        {expanded && children.length ? (
          <ul role="group">{renderChangeNodes(children, options, depth + 1)}</ul>
        ) : null}
        {expanded && lazyDirectory?.loading ? <span className="git-sidebar__change-message">…</span> : null}
        {expanded && lazyDirectory?.error ? <span className="git-sidebar__change-message" role="alert">{lazyDirectory.error}</span> : null}
        {expanded && lazyDirectory?.truncated ? <span className="git-sidebar__change-message">5000+</span> : null}
      </li>
    );
  });
}

function lazyChangeNode(parentPath: string, entry: RemoteDirectoryListing["entries"][number]): ChangeTreeNode {
  const path = `${parentPath.replace(/\/$/u, "")}/${entry.name}`;
  const directory = entry.kind === "directory" && !entry.symbolicLink;
  const change: RemoteGitChange = {
    path: directory ? `${path}/` : path,
    indexStatus: "?",
    worktreeStatus: "?",
  };
  return { name: entry.name, path, directory, change, children: [] };
}

function remoteChangeDirectoryPath(repositoryPath: string, relativePath: string): string {
  return `${repositoryPath.replace(/\/+$/u, "")}/${relativePath.replace(/^\/+|\/+$/gu, "")}`;
}

function withSetValue(values: Set<string>, value: string): Set<string> {
  const next = new Set(values);
  next.add(value);
  return next;
}

function withoutSetValue(values: Set<string>, value: string): Set<string> {
  const next = new Set(values);
  next.delete(value);
  return next;
}

function treeStatusLabel(node: ChangeTreeNode): string {
  const labels = new Set<string>();
  const collect = (entry: ChangeTreeNode): void => {
    if (entry.change) labels.add(statusLabel(entry.change));
    entry.children.forEach(collect);
  };
  collect(node);
  return labels.size === 1 ? [...labels][0] : labels.size ? "•" : "";
}

function GitChangeFolderIcon({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg className="git-sidebar__change-icon git-sidebar__change-icon--folder" viewBox="0 0 20 16" aria-hidden="true">
      <path d={open ? "M1.5 5.5h17l-2 8.5h-13z" : "M1.5 3h6l1.7 2H18v9H1.5z"} />
    </svg>
  );
}

function GitChangeFileIcon(): React.JSX.Element {
  return (
    <svg className="git-sidebar__change-icon git-sidebar__change-icon--file" viewBox="0 0 16 18" aria-hidden="true">
      <path d="M3 1.5h6l4 4v11H3z" />
      <path d="M9 1.5v4h4" />
    </svg>
  );
}

function lastPathPart(path: string): string {
  return path.split("/").filter(Boolean).at(-1) ?? "/";
}

function gitDirectoryCandidates(paths: Array<string | undefined>): string[] {
  const candidates = new Set<string>();
  const add = (path: string): void => {
    if (!path.startsWith("/")) return;
    let current = path.replace(/\/+$/u, "") || "/";
    while (true) {
      candidates.add(current);
      if (current === "/") break;
      current = current.slice(0, current.lastIndexOf("/")) || "/";
    }
  };
  paths.forEach((path) => path && add(path));
  return [...candidates];
}
