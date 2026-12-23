import React, {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import {
  ipcChannels,
  type Language,
  type RemoteGitCommit,
  type RemoteGitCommitContent,
  type RemoteGitCommitFile,
  type RemoteGitStatus,
} from "../../../../shared/contracts";
import {
  surfaceWorkbenchChannels as ch,
  type SurfaceGitActionResult,
  type SurfaceGitCheckoutRequest,
  type SurfaceGitCreateBranchRequest,
  type SurfaceGitCommitOpRequest,
  type SurfaceGitMutationRequest,
  type SurfaceGitTagRequest,
  type SurfaceGitLogSearchRequest,
  type SurfaceGitLogSearchCommit,
  type SurfaceGitCompareFile,
} from "../../../../shared/surface-workbench";
import { BranchSymbol, CheckSymbol, CloseSymbol, RefreshSymbol } from "../symbols";
import { CodeCascadingMenu, type CodeMenuItem } from "./CodeCascadingMenu";
import { buildGraphRows, resolveHeadHash, graphRowSegments, type GraphRow } from "../git-graph-layout";
import { CommitFilesTree, type CommitFilesTreeProps } from "../CommitFilesTree";
import type { CommitReviewRequest } from "./CodeCommitReviewTab";
import "./CodeGitGraphTab.css";

export interface CodeGitGraphTabProps {
  hostId?: string;
  repositoryPath?: string;
  status?: RemoteGitStatus;
  language: Language;
  loading?: boolean;
  isActive?: boolean;
  initialSelectedHash?: string | null;
  initialCompareHash?: string | null;
  onSelectionChange?(selectedHash: string | null, compareHash: string | null): void;
  onReviewCommit?(request: CommitReviewRequest): void;
  onRefresh(): void;
  onSelectBranch(ref?: string): void;
  onLoadMore?(): void;
  onOpenWorkingFile?(relativePath: string): void;
  onOpenCommitFile(relativePath: string, revision: string, baseRevision?: string, originalPath?: string): void;
}

interface ParsedRefPill {
  kind: "head" | "local" | "remote" | "tag";
  label: string;
  raw: string;
  isRemote: boolean;
}

interface ParsedCommitMeta {
  author?: string;
  committer?: string;
  message: string;
}

interface CommitDetailEntry {
  loading: boolean;
  data?: RemoteGitCommitContent;
  error?: string;
}

interface CompareEntry {
  loading: boolean;
  files?: SurfaceGitCompareFile[];
  error?: string;
}

const GRAPH_LANE_WIDTH = 14;
const GRAPH_LANE_INSET = 11;
const GRAPH_ROW_HEIGHT = 26;
const GRAPH_CENTER_Y = GRAPH_ROW_HEIGHT / 2;

const GRAPH_LANE_COLORS = [
  "var(--mac-blue)",
  "var(--mac-purple)",
  "var(--mac-accent)",
  "var(--mac-orange)",
  "var(--mac-danger)",
  "var(--mac-codex)",
] as const;

const copy = {
  "zh-CN": {
    branchesLabel: "分支:",
    showAll: "全部分支",
    localBranches: "本地分支",
    remoteBranches: "远程分支",
    showRemoteBranches: "显示远程分支",
    searchToggle: "搜索提交 (⌘F)",
    searchPlaceholder: "搜索提交信息、作者、Hash 或分支/标签…",
    clearSearch: "清除搜索",
    refresh: "刷新 Git Graph",
    hint: "点击展开文件详情 · ⌘+点击另一行对比两次提交",
    graph: "提交图",
    description: "说明",
    date: "日期",
    author: "作者",
    commit: "Commit",
    uncommittedChanges: "未提交的更改",
    noRepository: "当前工作区不是 Git 仓库",
    emptyCommits: "当前分支还没有提交记录",
    noSearchResults: "没有匹配的提交记录",
    emptyMessage: "（无提交信息）",
    loadMore: "加载更多提交",
    loadingMore: "正在加载…",
    loadingDetails: "正在读取提交详情…",
    loadingCompare: "正在对比两次提交…",
    commitLabel: "Commit",
    authorLabel: "作者",
    dateLabel: "日期",
    parentsLabel: "父提交",
    rootCommit: "初始提交",
    copyHash: "复制完整 Hash",
    copied: "已复制",
    changedFiles: "变更文件",
    noChangedFiles: "此次提交没有文件变更",
    noCompareDiff: "两次提交之间没有文件差异",
    compareHeader: "对比提交",
    compareBase: "基准 (Base)",
    compareTarget: "目标 (Target)",
    swapCompare: "交换对比方向",
    closeCompare: "退出对比",
    truncated: "提交信息过长，仅展示前半部分。",
    commitsUnit: "条提交",
  },
  en: {
    branchesLabel: "Branches:",
    showAll: "Show All",
    localBranches: "Local",
    remoteBranches: "Remote",
    showRemoteBranches: "Show Remote Branches",
    searchToggle: "Search commits (⌘F)",
    searchPlaceholder: "Filter by message, author, hash, or branch/tag…",
    clearSearch: "Clear search",
    refresh: "Refresh Git Graph",
    hint: "Click to inspect files · ⌘+Click another row to compare",
    graph: "Graph",
    description: "Description",
    date: "Date",
    author: "Author",
    commit: "Commit",
    uncommittedChanges: "Uncommitted Changes",
    noRepository: "Current workspace is not a Git repository",
    emptyCommits: "No commits found in this branch",
    noSearchResults: "No commits match your filter",
    emptyMessage: "(no commit message)",
    loadMore: "Load More",
    loadingMore: "Loading…",
    loadingDetails: "Loading commit details…",
    loadingCompare: "Comparing commits…",
    commitLabel: "Commit",
    authorLabel: "Author",
    dateLabel: "Date",
    parentsLabel: "Parents",
    rootCommit: "Root commit",
    copyHash: "Copy full hash",
    copied: "Copied",
    changedFiles: "Changed Files",
    noChangedFiles: "No file changes in this commit",
    noCompareDiff: "No differences between these two commits",
    compareHeader: "Compare",
    compareBase: "Base",
    compareTarget: "Target",
    swapCompare: "Swap comparison order",
    closeCompare: "Clear comparison",
    truncated: "Commit metadata was truncated.",
    commitsUnit: "commits",
  },
} as const;

type SearchMode = "local" | NonNullable<SurfaceGitLogSearchRequest["mode"]>;
type GraphPrompt = { kind: "branch" | "tag" | "hard"; hash: string };
interface GraphActionRequests {
  [ch.gitCheckout]: SurfaceGitCheckoutRequest;
  [ch.gitCreateBranch]: SurfaceGitCreateBranchRequest;
  [ch.gitCherryPick]: SurfaceGitCommitOpRequest;
  [ch.gitRevertCommit]: SurfaceGitCommitOpRequest;
  [ch.gitReset]: SurfaceGitCommitOpRequest;
  [ch.gitCreateTag]: SurfaceGitTagRequest;
  [ch.gitStage]: SurfaceGitMutationRequest;
  [ch.gitUnstage]: SurfaceGitMutationRequest;
}

export const CodeGitGraphTab = React.memo(function CodeGitGraphTab(props: CodeGitGraphTabProps): React.JSX.Element {
  return <RepositoryGraph key={JSON.stringify([props.hostId, props.repositoryPath ?? props.status?.repositoryPath])} {...props} />;
});

function RepositoryGraph({
  hostId,
  repositoryPath,
  status,
  language,
  loading = false,
  isActive = true,
  initialSelectedHash,
  initialCompareHash,
  onSelectionChange,
  onReviewCommit,
  onRefresh,
  onSelectBranch,
  onLoadMore,
  onOpenCommitFile,
  onOpenWorkingFile,
}: CodeGitGraphTabProps): React.JSX.Element {
  const t = copy[language];
  const effectiveRepoPath = repositoryPath ?? status?.repositoryPath;

  const [showRemoteBranches, setShowRemoteBranches] = useState(true);
  const [searchOpen, setSearchOpen] = useState(true);
  const [searchQuery, setSearchQuery] = useState("");
  const zh = language === "zh-CN";
  const [searchMode, setSearchMode] = useState<SearchMode>("local");
  const [searchResult, setSearchResult] = useState<RemoteGitCommit[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [submittedSearch, setSubmittedSearch] = useState<Pick<SurfaceGitLogSearchRequest, "query" | "mode"> | null>(null);
  const [workingOpen, setWorkingOpen] = useState(false);
  const [notice, setNotice] = useState<{ text: string; failed?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const mutationLock = useRef(false);
  const [menu, setMenu] = useState<{ commit: RemoteGitCommit; x: number; y: number } | null>(null);
  const [menuAnchor, setMenuAnchor] = useState<HTMLSpanElement | null>(null);
  const [prompt, setPrompt] = useState<GraphPrompt | null>(null);
  const [name, setName] = useState("");
  const [selectedHash, setSelectedHash] = useState<string | null>(initialSelectedHash ?? null);
  const [compareHash, setCompareHash] = useState<string | null>(initialCompareHash ?? null);
  const [copiedHash, setCopiedHash] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollPosition = useRef({ top: 0, left: 0 });
  const [collapsedDirsByKey, setCollapsedDirsByKey] = useState<Record<string, ReadonlySet<string>>>({});
  const [lastOpenedFile, setLastOpenedFile] = useState<Record<string, string>>({});
  useLayoutEffect(() => {
    if (isActive && scrollRef.current) {
      scrollRef.current.scrollTop = scrollPosition.current.top;
      scrollRef.current.scrollLeft = scrollPosition.current.left;
    }
  }, [isActive]);
  const reportedSelection = useRef({ selectedHash, compareHash });
  useEffect(() => {
    if (!status?.repositoryPath) return;
    const previous = reportedSelection.current;
    if (previous.selectedHash === selectedHash && previous.compareHash === compareHash) return;
    reportedSelection.current = { selectedHash, compareHash };
    onSelectionChange?.(selectedHash, compareHash);
  }, [selectedHash, compareHash, onSelectionChange, status?.repositoryPath]);

  const [detailMap, setDetailMap] = useState<Record<string, CommitDetailEntry>>({});
  const [compareMap, setCompareMap] = useState<Record<string, CompareEntry>>({});
  const [refreshNonce, setRefreshNonce] = useState(0);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const rowRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const copyTimerRef = useRef<number | null>(null);
  const detailRequestedRef = useRef<Set<string>>(new Set());
  const compareRequestedRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  // Partition branches into local and remote for the branch dropdown & ref pill classification
  const { localBranchRefs, remoteBranchRefs, localRefNames, remoteRefNames } = useMemo(() => {
    const branches = status?.branches ?? [];
    const locals: string[] = [];
    const remotes: string[] = [];
    const localNames = new Set<string>();
    const remoteNames = new Set<string>();

    for (const ref of branches) {
      if (ref.startsWith("refs/heads/")) {
        locals.push(ref);
        localNames.add(ref.slice("refs/heads/".length));
      } else if (ref.startsWith("refs/remotes/")) {
        remotes.push(ref);
        remoteNames.add(ref.slice("refs/remotes/".length));
      } else {
        locals.push(ref);
        localNames.add(ref);
      }
    }
    return {
      localBranchRefs: locals,
      remoteBranchRefs: remotes,
      localRefNames: localNames,
      remoteRefNames: remoteNames,
    };
  }, [status?.branches]);

  const commits = searchResult ?? status?.commits ?? [];
  const closeMenu = useCallback(() => setMenu(null), []);

  useEffect(() => {
    if (!menu) return;
    const dismiss = (event: PointerEvent) => {
      if (!(event.target instanceof Element && event.target.closest("[data-code-cascade]"))) closeMenu();
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [menu, closeMenu]);

  const clearSearchResult = useCallback(() => {
    setSubmittedSearch(null);
    setSearchResult(null);
    setSearching(false);
  }, []);

  const changeQuery = useCallback((value: string) => {
    clearSearchResult();
    setSearchQuery(value);
  }, [clearSearchResult]);

  function searchRepository() {
    const query = searchQuery.trim();
    if (searchMode !== "local" && query) setSubmittedSearch({ query, mode: searchMode });
  }

  useEffect(() => {
    if (!submittedSearch || !hostId || !effectiveRepoPath) return;
    let active = true;
    const request: SurfaceGitLogSearchRequest = {
      hostId, repositoryPath: effectiveRepoPath, ...submittedSearch,
      ...(status?.historyRef ? { branch: status.historyRef } : {}),
    };
    setSearching(true);
    const search = async () => {
      try {
        const result = await window.moshi.invoke<SurfaceGitLogSearchCommit[]>(ch.gitLogSearch, request);
        if (active) setSearchResult(result.map(({ parents, authorDate, ...commit }) => ({
          ...commit, parentHashes: parents, authoredAt: authorDate,
        })));
      } catch (error) {
        if (active) {
          setSearchResult(null);
          setNotice({ text: errorMessage(error), failed: true });
        }
      } finally {
        if (active) setSearching(false);
      }
    };
    void search();
    return () => { active = false; };
  }, [submittedSearch, hostId, effectiveRepoPath, status?.historyRef, refreshNonce]);

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const filteredCommits = useMemo(() => {
    if (searchResult || !normalizedQuery) return commits;
    return commits.filter((commit) => {
      if (commit.subject.toLowerCase().includes(normalizedQuery)) return true;
      if (commit.authorName.toLowerCase().includes(normalizedQuery)) return true;
      if (commit.hash.toLowerCase().includes(normalizedQuery)) return true;
      if (commit.shortHash.toLowerCase().includes(normalizedQuery)) return true;
      if (commit.refs.some((ref) => ref.toLowerCase().includes(normalizedQuery))) return true;
      return false;
    });
  }, [commits, normalizedQuery, searchResult]);

  const commitByHash = useMemo(() => {
    const map = new Map<string, RemoteGitCommit>();
    for (const commit of commits) {
      map.set(commit.hash, commit);
    }
    return map;
  }, [commits]);

  const showUncommittedRow = Boolean(!normalizedQuery && status?.changes.length);
  const headHash = resolveHeadHash(status);
  const workingConnected = showUncommittedRow && filteredCommits.some(commit => commit.hash === headHash);
  const rows = useMemo(() => buildGraphRows(filteredCommits, { filtered: !!normalizedQuery || !!searchResult, headHash, showUncommittedRow }), [filteredCommits, normalizedQuery, searchResult, headHash, showUncommittedRow]);

  const graphColumnWidth = useMemo(() => {
    const maxLanes = rows.reduce(
      (max, row) => Math.max(max, row.before.length, row.after.length),
      1,
    );
    return Math.max(76, maxLanes * GRAPH_LANE_WIDTH + GRAPH_LANE_INSET * 2);
  }, [rows]);

  // Fetch single commit details when selectedHash changes (and not in compare mode)
  useEffect(() => {
    if (!selectedHash || compareHash) return;
    if (!hostId || !effectiveRepoPath) return;

    const cacheKey = `${hostId}\0${effectiveRepoPath}\0${selectedHash}`;
    if (detailRequestedRef.current.has(cacheKey)) return;

    const invoke = window.moshi?.invoke;
    if (!invoke) {
      setDetailMap((prev) => ({
        ...prev,
        [cacheKey]: { loading: false, error: "IPC bridge unavailable" },
      }));
      return;
    }

    detailRequestedRef.current.add(cacheKey);
    setDetailMap((prev) => ({
      ...prev,
      [cacheKey]: { loading: true },
    }));

    invoke<RemoteGitCommitContent>(ipcChannels.remoteGitCommitRead, {
      hostId,
      repositoryPath: effectiveRepoPath,
      revision: selectedHash,
    })
      .then((data) => {
        if (!mountedRef.current) return;
        setDetailMap((prev) => ({
          ...prev,
          [cacheKey]: { loading: false, data },
        }));
      })
      .catch((err: unknown) => {
        detailRequestedRef.current.delete(cacheKey);
        if (!mountedRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        setDetailMap((prev) => ({
          ...prev,
          [cacheKey]: { loading: false, error: message },
        }));
      });
  }, [selectedHash, compareHash, hostId, effectiveRepoPath, refreshNonce]);

  // Fetch two-commit diff file list when compareHash + selectedHash are both set
  useEffect(() => {
    if (!selectedHash || !compareHash) return;
    if (!hostId || !effectiveRepoPath) return;

    const cacheKey = `${hostId}\0${effectiveRepoPath}\0${compareHash}..${selectedHash}`;
    if (compareRequestedRef.current.has(cacheKey)) return;

    const invoke = window.moshi?.invoke;
    if (!invoke) {
      setCompareMap((prev) => ({
        ...prev,
        [cacheKey]: { loading: false, error: "IPC bridge unavailable" },
      }));
      return;
    }

    compareRequestedRef.current.add(cacheKey);
    setCompareMap((prev) => ({
      ...prev,
      [cacheKey]: { loading: true },
    }));

    invoke<SurfaceGitCompareFile[]>(ch.gitCompareCommits, {
      hostId,
      repositoryPath: effectiveRepoPath,
      fromRevision: compareHash,
      toRevision: selectedHash,
    })
      .then((files) => {
        if (!mountedRef.current) return;
        setCompareMap((prev) => ({
          ...prev,
          [cacheKey]: { loading: false, files: Array.isArray(files) ? files : [] },
        }));
      })
      .catch((err: unknown) => {
        compareRequestedRef.current.delete(cacheKey);
        if (!mountedRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        setCompareMap((prev) => ({
          ...prev,
          [cacheKey]: { loading: false, error: message },
        }));
      });
  }, [selectedHash, compareHash, hostId, effectiveRepoPath, refreshNonce]);

  const handleRefresh = useCallback(() => {
    detailRequestedRef.current.clear();
    compareRequestedRef.current.clear();
    setDetailMap({});
    setCompareMap({});
    setRefreshNonce((n) => n + 1);
    onRefresh();
  }, [onRefresh]);

  const handleToggleSearch = () => {
    setSearchOpen(!searchOpen);
    if (searchOpen) changeQuery("");
    else window.requestAnimationFrame(() => searchInputRef.current?.focus());
  };

  async function mutate<K extends keyof GraphActionRequests>(
    channel: K, fields: Omit<GraphActionRequests[K], "hostId" | "repositoryPath">, label: string,
  ) {
    if (!hostId || !effectiveRepoPath || mutationLock.current) return;
    mutationLock.current = true;
    setBusy(true);
    try {
      const result = await window.moshi.invoke<SurfaceGitActionResult | void>(channel, { hostId, repositoryPath: effectiveRepoPath, ...fields });
      if (result && !result.ok) throw new Error(result.output || (zh ? "Git 操作失败" : "Git action failed"));
      if (mountedRef.current) setNotice({ text: label });
    } catch (error) {
      if (mountedRef.current) setNotice({ text: errorMessage(error), failed: true });
    } finally {
      mutationLock.current = false;
      if (mountedRef.current) {
        setBusy(false);
        handleRefresh();
      }
    }
  }

  async function copyCommit(commit: RemoteGitCommit, message = false) {
    try {
      let value = commit.hash;
      if (message) {
        const key = `${hostId}\0${effectiveRepoPath}\0${commit.hash}`;
        const detail = detailMap[key]?.data ?? await window.moshi.invoke<RemoteGitCommitContent>(ipcChannels.remoteGitCommitRead,
          { hostId, repositoryPath: effectiveRepoPath, revision: commit.hash });
        value = parseCommitDetailContent(detail.content, commit.subject).message;
      }
      try { await navigator.clipboard.writeText(value); }
      catch { await window.moshi.invoke(ipcChannels.clipboardWriteText, { text: value }); }
      if (!mountedRef.current) return;
      setNotice({ text: t.copied });
      if (!message) {
        setCopiedHash(commit.hash);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => setCopiedHash(null), 1400);
      }
    } catch (error) {
      if (mountedRef.current) setNotice({ text: errorMessage(error), failed: true });
    }
  }

  function commitMenu(commit: RemoteGitCommit): Array<CodeMenuItem | null> {
    const revision = commit.hash;
    const disabled = busy || !hostId || !effectiveRepoPath;
    const branches = parseCommitRefs(commit.refs, localRefNames, remoteRefNames, true)
      .filter(ref => ref.kind !== "tag" && ref.raw !== "HEAD")
      .map(ref => stripRefPrefix(ref.raw.replace(/^HEAD -> /u, "")));
    const checkout = (branch: string) => void mutate(ch.gitCheckout, { branch }, zh ? "已签出" : "Checked out");
    const checkoutLabel = zh ? "签出此提交 / 分支 (Checkout)" : "Checkout commit / branch";
    const openPrompt = (kind: GraphPrompt["kind"]) => { setName(""); setPrompt({ kind, hash: revision }); };
    const reset = (mode: "soft" | "mixed") => void mutate(ch.gitReset, { revision, mode }, zh ? "已重置分支" : "Branch reset");
    return [
      { label: checkoutLabel, disabled, ...(branches.length ? { children: [
        { label: commit.shortHash, action: () => checkout(revision) },
        ...[...new Set(branches)].map(branch => ({ label: branch, action: () => checkout(branch) })),
      ] } : { action: () => checkout(revision) }) },
      { label: zh ? "基于此提交新建分支…" : "Create branch from commit…", disabled, action: () => openPrompt("branch") },
      { label: zh ? "Cherry-pick 此提交" : "Cherry-pick commit", disabled, action: () => void mutate(ch.gitCherryPick, { revision }, zh ? "已应用提交" : "Commit cherry-picked") },
      { label: zh ? "Revert 此提交" : "Revert commit", disabled, action: () => void mutate(ch.gitRevertCommit, { revision }, zh ? "已还原提交" : "Commit reverted") },
      { label: zh ? "Reset 当前分支到此提交" : "Reset current branch to commit", disabled, children: [
        { label: zh ? "Soft（保留暂存与改动）" : "Soft (keep index and changes)", action: () => reset("soft") },
        { label: zh ? "Mixed（保留工作区改动）" : "Mixed (keep working tree)", action: () => reset("mixed") },
        { label: zh ? "Hard（清空改动，需二次确认）" : "Hard (discard changes, confirm…)", action: () => openPrompt("hard") },
      ] },
      { label: zh ? "新建 Tag…" : "Create tag…", disabled, action: () => openPrompt("tag") },
      null,
      { label: t.copyHash, action: () => void copyCommit(commit) },
      { label: zh ? "复制提交信息" : "Copy commit message", action: () => void copyCommit(commit, true) },
    ];
  }

  function confirmPrompt() {
    if (!prompt || (prompt.kind !== "hard" && !name.trim())) return;
    const revision = prompt.hash;
    if (prompt.kind === "hard") void mutate(ch.gitReset, { revision, mode: "hard" }, zh ? "已重置分支" : "Branch reset");
    if (prompt.kind === "branch") void mutate(ch.gitCreateBranch, { name: name.trim(), startPoint: revision }, zh ? "已创建分支" : "Branch created");
    if (prompt.kind === "tag") void mutate(ch.gitCreateTag, { name: name.trim(), revision }, zh ? "已创建标签" : "Tag created");
    setPrompt(null);
  }

  const handleRowClick = useCallback(
    (commit: RemoteGitCommit, event: MouseEvent<HTMLButtonElement>) => {
      const isCompareModifier = event.metaKey || event.ctrlKey;
      if (isCompareModifier && selectedHash) {
        event.preventDefault();
        if (commit.hash === selectedHash) {
          setCompareHash(null);
          return;
        }
        setCompareHash((prev) => (prev === commit.hash ? null : commit.hash));
        return;
      }

      if (selectedHash === commit.hash && !compareHash) {
        setSelectedHash(null);
        return;
      }

      setSelectedHash(commit.hash);
      setCompareHash(null);
    },
    [selectedHash, compareHash],
  );

  const handleSwapCompare = useCallback(() => {
    if (!selectedHash || !compareHash) return;
    const prevSelected = selectedHash;
    const prevCompare = compareHash;
    setSelectedHash(prevCompare);
    setCompareHash(prevSelected);
  }, [selectedHash, compareHash]);

  const handleJumpToCommit = useCallback((hash: string) => {
    if (!commitByHash.has(hash)) return;
    setCompareHash(null);
    setSelectedHash(hash);
    window.requestAnimationFrame(() => {
      rowRefs.current[hash]?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
  }, [commitByHash]);

  const handleContainerKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
      event.preventDefault();
      setSearchOpen(true);
      window.requestAnimationFrame(() => {
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      });
      return;
    }

    if (event.key === "Escape") {
      if (document.activeElement === searchInputRef.current && searchQuery) {
        changeQuery("");
        return;
      }
      if (compareHash) {
        setCompareHash(null);
        return;
      }
      if (selectedHash) {
        setSelectedHash(null);
      }
    }
  }, [searchQuery, compareHash, selectedHash, changeQuery]);

  const selectedDetailKey =
    selectedHash && hostId && effectiveRepoPath
      ? `${hostId}\0${effectiveRepoPath}\0${selectedHash}`
      : undefined;
  const selectedDetailEntry = selectedDetailKey ? detailMap[selectedDetailKey] : undefined;

  const compareKey =
    selectedHash && compareHash && hostId && effectiveRepoPath
      ? `${hostId}\0${effectiveRepoPath}\0${compareHash}..${selectedHash}`
      : undefined;
  const activeCompareEntry = compareKey ? compareMap[compareKey] : undefined;

  const activeBranchValue = status?.historyRef ?? "";
  const treeKey = compareKey ?? selectedDetailKey ?? "";
  const treeProps: Omit<CommitFilesTreeProps, "files" | "language"> = {
    collapsedDirs: collapsedDirsByKey[treeKey] ?? new Set(),
    onToggleDir: path => setCollapsedDirsByKey(previous => {
      const next = new Set(previous[treeKey]);
      if (!next.delete(path)) next.add(path);
      return { ...previous, [treeKey]: next };
    }),
    activeFilePath: lastOpenedFile[treeKey],
    onOpenFile: (path, originalPath) => {
      setLastOpenedFile(previous => ({ ...previous, [treeKey]: path }));
      if (selectedHash) onOpenCommitFile(path, selectedHash, compareHash ?? undefined, originalPath);
    },
  };

  // Ensure currently selected remote ref stays visible in <select> even if user unchecks showRemoteBranches
  const visibleRemoteBranches = showRemoteBranches
    ? remoteBranchRefs
    : remoteBranchRefs.filter((ref) => ref === activeBranchValue);

  return (
    <div
      className="code-git-graph"
      onKeyDown={handleContainerKeyDown}
      tabIndex={-1}
    >
      {/* Top Compact Toolbar (36px) */}
      <header className="code-git-graph__toolbar">
        <div className="code-git-graph__toolbar-left">
          <span className="code-git-graph__brand">
            <BranchSymbol size={13} />
          </span>

          <label className="code-git-graph__branch-label" htmlFor="code-git-graph-branch-select">
            {t.branchesLabel}
          </label>
          <select
            id="code-git-graph-branch-select"
            className="code-git-graph__branch-select"
            value={activeBranchValue}
            disabled={loading || !effectiveRepoPath}
            onChange={(event) => onSelectBranch(event.target.value || undefined)}
          >
            <option value="">{t.showAll}</option>
            {localBranchRefs.length > 0 && visibleRemoteBranches.length > 0 ? (
              <>
                <optgroup label={t.localBranches}>
                  {localBranchRefs.map((ref) => (
                    <option key={ref} value={ref}>
                      {stripRefPrefix(ref)}
                    </option>
                  ))}
                </optgroup>
                <optgroup label={t.remoteBranches}>
                  {visibleRemoteBranches.map((ref) => (
                    <option key={ref} value={ref}>
                      {stripRefPrefix(ref)}
                    </option>
                  ))}
                </optgroup>
              </>
            ) : (
              <>
                {localBranchRefs.map((ref) => (
                  <option key={ref} value={ref}>
                    {stripRefPrefix(ref)}
                  </option>
                ))}
                {visibleRemoteBranches.map((ref) => (
                  <option key={ref} value={ref}>
                    {stripRefPrefix(ref)}
                  </option>
                ))}
              </>
            )}
          </select>

          <label className="code-git-graph__checkbox">
            <input
              type="checkbox"
              checked={showRemoteBranches}
              onChange={(event) => setShowRemoteBranches(event.target.checked)}
            />
            <span>{t.showRemoteBranches}</span>
          </label>
        </div>

        <div className="code-git-graph__toolbar-right">
          {status?.branch || status?.detached ? (
            <span
              className="code-git-graph__head-indicator"
              title={effectiveRepoPath}
            >
              {status.detached ? "HEAD (detached)" : status.branch}
            </span>
          ) : null}

          <button
            type="button"
            className={`code-git-graph__icon-btn${searchOpen ? " is-active" : ""}`}
            title={t.searchToggle}
            aria-label={t.searchToggle}
            aria-pressed={searchOpen}
            onClick={handleToggleSearch}
          >
            <SearchIcon />
          </button>

          <button
            type="button"
            className={`code-git-graph__icon-btn${loading ? " is-spinning" : ""}`}
            title={t.refresh}
            aria-label={t.refresh}
            disabled={loading}
            onClick={handleRefresh}
          >
            <RefreshSymbol size={14} />
          </button>
        </div>
      </header>

      {/* Commit Search & Hint Bar */}
      {searchOpen ? (
        <form className="code-git-graph__search-bar" onSubmit={event => { event.preventDefault(); setNotice(null); searchRepository(); }}>
          <select className="code-git-graph__branch-select code-git-graph__mode" aria-label={zh ? "搜索范围" : "Search mode"} value={searchMode}
            onChange={event => { clearSearchResult(); setSearchMode(event.target.value as SearchMode); }}>
            <option value="local">{zh ? "本地筛选" : "Local filter"}</option>
            <option value="message">{zh ? "全仓消息" : "Repository messages"}</option>
            <option value="author">{zh ? "全仓作者" : "Repository authors"}</option>
            <option value="code">{zh ? "全仓代码 -S" : "Repository code -S"}</option>
          </select>
          <div className="code-git-graph__search-box">
            <span className="code-git-graph__search-icon" aria-hidden="true">
              <SearchIcon />
            </span>
            <input
              ref={searchInputRef}
              type="text"
              className="code-git-graph__search-input"
              value={searchQuery}
              placeholder={searchMode === "local" ? t.searchPlaceholder : (zh ? "输入关键词，按 Enter 搜索…" : "Enter query, then press Enter…")}
              aria-label={t.searchPlaceholder}
              onChange={(event) => changeQuery(event.target.value)}
            />
            {searchQuery ? (
              <button
                type="button"
                className="code-git-graph__search-clear"
                title={t.clearSearch}
                aria-label={t.clearSearch}
                onClick={() => {
                  changeQuery("");
                  searchInputRef.current?.focus();
                }}
              >
                <CloseSymbol size={11} />
              </button>
            ) : null}
          </div>

          {searchMode !== "local" && <button className="code-git-graph__mini-btn" type="submit" disabled={searching || !normalizedQuery || !hostId || !effectiveRepoPath}>
            {searching ? "…" : (zh ? "搜索" : "Search")}
          </button>}
          <span className="code-git-graph__match-count">
            {normalizedQuery && !searchResult
              ? `${filteredCommits.length} / ${commits.length}`
              : `${commits.length} ${t.commitsUnit}`}
          </span>

          <span className="code-git-graph__hint">{t.hint}</span>
        </form>
      ) : null}

      {notice && <div className="code-git-graph__notice" role={notice.failed ? "alert" : "status"}>
        <span>{notice.text}</span><button type="button" className="code-git-graph__icon-btn" aria-label={zh ? "关闭提示" : "Dismiss"} onClick={() => setNotice(null)}>×</button>
      </div>}
      {prompt && <form className="code-git-graph__prompt" aria-label={zh ? "确认 Git 操作" : "Confirm Git action"}
        onKeyDown={event => { if (event.key === "Escape") { event.stopPropagation(); setPrompt(null); } }}
        onSubmit={event => { event.preventDefault(); confirmPrompt(); }}>
        {prompt.kind === "hard" ? <strong>{zh ? "丢弃暂存和工作区改动并重置到" : "Discard staged and working tree changes and reset to"} {prompt.hash.slice(0, 8)}?</strong>
          : <label>{prompt.kind === "branch" ? (zh ? "分支名称" : "Branch name") : (zh ? "标签名称" : "Tag name")}
            <input autoFocus value={name} onChange={event => setName(event.target.value)} /></label>}
        <button className="code-git-graph__mini-btn" type="button" autoFocus={prompt.kind === "hard"} onClick={() => setPrompt(null)}>{zh ? "取消" : "Cancel"}</button>
        <button className="code-git-graph__mini-btn" type="submit" disabled={busy || (prompt.kind !== "hard" && !name.trim())}>
          {prompt.kind === "hard" ? (zh ? "确认 Hard Reset" : "Confirm hard reset") : (zh ? "创建" : "Create")}
        </button>
      </form>}
      {menu && <>
        <span ref={setMenuAnchor} className="code-git-graph__menu-anchor" style={{ left: menu.x, top: menu.y }} />
        {menuAnchor && <CodeCascadingMenu anchor={menuAnchor} items={commitMenu(menu.commit)} onClose={closeMenu} />}
      </>}

      {/* Main Commit Table Region */}
      {!effectiveRepoPath ? (
        <div className="code-git-graph__empty">
          <BranchSymbol size={22} />
          <span>{t.noRepository}</span>
        </div>
      ) : commits.length === 0 && !showUncommittedRow && !normalizedQuery ? (
        <div className="code-git-graph__empty">
          <span>{loading ? t.loadingMore : t.emptyCommits}</span>
        </div>
      ) : (
        <div
          ref={scrollRef}
          onScroll={event => { if (isActive) scrollPosition.current = { top: event.currentTarget.scrollTop, left: event.currentTarget.scrollLeft }; }}
          className="code-git-graph__scroll"
          role="region"
          aria-label="Git Graph"
          style={{ "--cgg-graph-col": `${graphColumnWidth}px` } as CSSProperties}
        >
          {/* Sticky 5-Column Header */}
          <div className="code-git-graph__header" role="row">
            <span className="code-git-graph__col-graph" role="columnheader">{t.graph}</span>
            <span className="code-git-graph__col-desc" role="columnheader">{t.description}</span>
            <span className="code-git-graph__col-date" role="columnheader">{t.date}</span>
            <span className="code-git-graph__col-author" role="columnheader">{t.author}</span>
            <span className="code-git-graph__col-commit" role="columnheader">{t.commit}</span>
          </div>

          {/* Uncommitted Changes Indicator Row */}
          {showUncommittedRow ? (
            <><button type="button" className="code-git-graph__working-row" aria-expanded={workingOpen} onClick={() => setWorkingOpen(!workingOpen)}>
              <WorkingChangesGraph
                width={graphColumnWidth}
                connected={workingConnected}
              />
              <span className="code-git-graph__working-desc">
                <span className="code-git-graph__working-pill">{status?.changes.length}</span>
                <strong>{t.uncommittedChanges}</strong><span aria-hidden="true">{workingOpen ? "▾" : "▸"}</span>
              </span>
              <span className="code-git-graph__cell-date">—</span>
              <span className="code-git-graph__cell-author">—</span>
              <span className="code-git-graph__cell-hash">*</span>
            </button>
            {workingOpen && (["staged", "unstaged"] as const).map(group => {
              const staged = group === "staged";
              const files = status!.changes.filter(change => staged
                ? !!change.indexStatus.trim() && change.indexStatus.trim() !== "?"
                : !!change.worktreeStatus.trim() || change.indexStatus.trim() === "?");
              if (!files.length) return null;
              const label = staged ? (zh ? "取消暂存" : "Unstage") : (zh ? "暂存" : "Stage");
              return <div className="code-git-graph__detail-row" key={group}>
                <div className="code-git-graph__detail-lanes" style={{ width: graphColumnWidth }} aria-hidden="true">
                  {workingConnected && <span className="code-git-graph__detail-lane-line is-working" style={{ left: graphLaneX(0) }} />}
                </div><section className="code-git-graph__working-files">
                <strong>{staged ? (zh ? "已暂存" : "Staged") : (zh ? "未暂存" : "Unstaged")}</strong>
                {files.map(file => <div key={file.path}>
                  <button type="button" className="code-git-graph__file-item" disabled={!onOpenWorkingFile} onClick={() => onOpenWorkingFile?.(file.path)}>
                    <code>{(staged ? file.indexStatus : file.worktreeStatus).trim() || "?"}</code>{file.path}
                  </button>
                  <button type="button" className="code-git-graph__mini-btn" disabled={busy || !hostId || !effectiveRepoPath}
                    onClick={() => void mutate(staged ? ch.gitUnstage : ch.gitStage, { relativePath: file.path }, label + " · " + file.path)}>{label}</button>
                </div>)}
              </section></div>;
            })}</>
          ) : null}

          {/* Filtered Empty State */}
          {rows.length === 0 ? (
            <div className="code-git-graph__empty code-git-graph__empty--compact">
              <span>{normalizedQuery ? t.noSearchResults : t.emptyCommits}</span>
            </div>
          ) : (
            <div className="code-git-graph__rows" role="rowgroup">
              {rows.map((row) => {
                const { commit } = row;
                const isSelected = commit.hash === selectedHash;
                const isCompare = commit.hash === compareHash;
                const isMerge = commit.parentHashes.length > 1;
                const pills = parseCommitRefs(
                  commit.refs,
                  localRefNames,
                  remoteRefNames,
                  showRemoteBranches,
                );
                const rowClassName = [
                  "code-git-graph__row",
                  isSelected ? "is-selected" : "",
                  isCompare ? "is-compare" : "",
                ]
                  .filter(Boolean)
                  .join(" ");

                return (
                  <Fragment key={commit.hash}>
                    <button
                      ref={(el) => {
                        rowRefs.current[commit.hash] = el;
                      }}
                      type="button"
                      role="row"
                      aria-expanded={isSelected}
                      className={rowClassName}
                      onClick={(event) => handleRowClick(commit, event)}
                      onContextMenu={event => {
                        event.preventDefault();
                        const rect = event.currentTarget.getBoundingClientRect();
                        setMenu({ commit, x: event.clientX || rect.left + 20, y: event.clientY || rect.bottom });
                      }}
                    >
                      <CommitSwimlaneSvg
                        row={row}
                        width={graphColumnWidth}
                        selected={isSelected}
                        compared={isCompare}
                        isMerge={isMerge}
                      />

                      <span className="code-git-graph__cell-desc">
                        {isCompare ? (
                          <span className="code-git-graph__role-tag code-git-graph__role-tag--base">
                            Base
                          </span>
                        ) : null}
                        {isSelected && compareHash ? (
                          <span className="code-git-graph__role-tag code-git-graph__role-tag--target">
                            Target
                          </span>
                        ) : null}
                        {pills.length > 0 ? (
                          <span className="code-git-graph__refs">
                            {pills.map((pill) => (
                              <span
                                key={`${pill.kind}:${pill.raw}`}
                                className={`code-git-graph__ref-pill code-git-graph__ref-pill--${pill.kind}`}
                                title={pill.raw}
                              >
                                {pill.kind === "tag" ? <TagIcon /> : null}
                                {pill.kind === "remote" ? <RemoteIcon /> : null}
                                {pill.kind === "head" ? <span className="code-git-graph__head-dot" /> : null}
                                <span>{pill.label}</span>
                              </span>
                            ))}
                          </span>
                        ) : null}
                        <span
                          className="code-git-graph__subject"
                          title={commit.subject || t.emptyMessage}
                        >
                          {commit.subject || t.emptyMessage}
                        </span>
                      </span>

                      <time
                        className="code-git-graph__cell-date"
                        dateTime={commit.authoredAt}
                        title={formatFullDate(commit.authoredAt, language)}
                      >
                        {formatCompactDate(commit.authoredAt, language)}
                      </time>

                      <span className="code-git-graph__cell-author" title={commit.authorName}>
                        {commit.authorName}
                      </span>

                      <code className="code-git-graph__cell-hash" title={commit.hash}>
                        {commit.hash.slice(0, 8)}
                      </code>
                    </button>

                    {isSelected ? (
                      <div className="code-git-graph__detail-row">
                        {/* Continuous vertical swimlanes alongside the expanded detail drawer */}
                        <div
                          className="code-git-graph__detail-lanes"
                          style={{ width: graphColumnWidth }}
                          aria-hidden="true"
                        >
                          {row.after.map((lane, laneIndex) => (
                            <span
                              key={`${lane.hash}-${laneIndex}`}
                              className={`code-git-graph__detail-lane-line${lane.isWorking ? " is-working" : ""}`}
                              style={{
                                left: graphLaneX(laneIndex),
                                backgroundColor: lane.isWorking ? undefined : graphLaneColor(lane.colorIndex),
                              }}
                            />
                          ))}
                        </div>

                        {compareHash ? (
                          <CompareDetailPanel
                            baseCommit={commitByHash.get(compareHash)}
                            baseHash={compareHash}
                            targetCommit={commit}
                            targetHash={commit.hash}
                            entry={activeCompareEntry}
                            language={language}
                            onSwap={handleSwapCompare}
                            onClose={() => setCompareHash(null)}
                            treeProps={treeProps}
                            onReviewCommit={onReviewCommit}
                          />
                        ) : (
                          <SingleCommitDetailPanel
                            commit={commit}
                            entry={selectedDetailEntry}
                            language={language}
                            copied={copiedHash === commit.hash}
                            loadedCommitHashes={commitByHash}
                            onCopyHash={() => void copyCommit(commit)}
                            onJumpParent={handleJumpToCommit}
                            treeProps={treeProps}
                            onReviewCommit={onReviewCommit}
                          />
                        )}
                      </div>
                    ) : null}
                  </Fragment>
                );
              })}
            </div>
          )}

          {/* Load More Footer */}
          {!searchResult && status?.hasMoreCommits && onLoadMore ? (
            <div className="code-git-graph__footer">
              <button
                type="button"
                className="code-git-graph__load-more"
                disabled={loading}
                onClick={onLoadMore}
              >
                {loading ? t.loadingMore : t.loadMore}
              </button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* Single Commit Expanded Detail Drawer                                       */
/* -------------------------------------------------------------------------- */

function SingleCommitDetailPanel({
  commit,
  entry,
  language,
  copied,
  loadedCommitHashes,
  onCopyHash,
  onJumpParent,
  treeProps,
  onReviewCommit,
}: {
  commit: RemoteGitCommit;
  entry?: CommitDetailEntry;
  language: Language;
  copied: boolean;
  loadedCommitHashes: Map<string, RemoteGitCommit>;
  onCopyHash(hash: string): void;
  onJumpParent(hash: string): void;
  treeProps: Omit<CommitFilesTreeProps, "files" | "language">;
  onReviewCommit?(request: CommitReviewRequest): void;
}): React.JSX.Element {
  const t = copy[language];
  const parsedMeta = useMemo(
    () => parseCommitDetailContent(entry?.data?.content, commit.subject),
    [entry?.data?.content, commit.subject],
  );
  const files: RemoteGitCommitFile[] = entry?.data?.files ?? [];

  return (
    <section
      className="code-git-graph__detail-card"
      aria-label={`${t.commitLabel} ${commit.hash.slice(0, 8)}`}
    >
      {/* Left column: Commit Metadata & Message */}
      <div className="code-git-graph__detail-meta">
        <dl className="code-git-graph__meta-grid">
          <dt>{t.commitLabel}</dt>
          <dd className="code-git-graph__meta-hash">
            <code>{commit.hash}</code>
            <button
              type="button"
              className={`code-git-graph__copy-btn${copied ? " is-copied" : ""}`}
              title={copied ? t.copied : t.copyHash}
              aria-label={copied ? t.copied : t.copyHash}
              onClick={() => onCopyHash(commit.hash)}
            >
              {copied ? <CheckSymbol size={11} /> : <CopyIcon />}
              <span>{copied ? t.copied : "Copy"}</span>
            </button>
          </dd>

          <dt>{t.authorLabel}</dt>
          <dd>{parsedMeta.author || commit.authorName}</dd>

          <dt>{t.dateLabel}</dt>
          <dd>{formatFullDate(commit.authoredAt, language)}</dd>

          <dt>{t.parentsLabel}</dt>
          <dd className="code-git-graph__parents">
            {commit.parentHashes.length === 0 ? (
              <span className="code-git-graph__muted">{t.rootCommit}</span>
            ) : (
              commit.parentHashes.map((parentHash) => {
                const canJump = loadedCommitHashes.has(parentHash);
                return canJump ? (
                  <button
                    key={parentHash}
                    type="button"
                    className="code-git-graph__parent-chip is-clickable"
                    title={parentHash}
                    onClick={() => onJumpParent(parentHash)}
                  >
                    {parentHash.slice(0, 8)}
                  </button>
                ) : (
                  <code key={parentHash} className="code-git-graph__parent-chip" title={parentHash}>
                    {parentHash.slice(0, 8)}
                  </code>
                );
              })
            )}
          </dd>
        </dl>

        <div className="code-git-graph__message-box">
          <pre className="code-git-graph__message-text">
            {parsedMeta.message || commit.subject || t.emptyMessage}
          </pre>
          {entry?.data?.truncated ? (
            <p className="code-git-graph__truncated">{t.truncated}</p>
          ) : null}
        </div>
      </div>

      {/* Right column: Changed Files */}
      <div className="code-git-graph__detail-files">
        <div className="code-git-graph__files-header">
          <span>{t.changedFiles}</span>
          {entry?.data ? (
            <span className="code-git-graph__files-count">{files.length}</span>
          ) : null}
          {onReviewCommit && entry?.data && <button type="button" className="code-git-graph__review-btn"
            title={language === "zh-CN" ? "上下滚动审阅此提交的全部文件变更" : "Review all changed files in this commit in a stacked diff view"}
            onClick={() => onReviewCommit({ revision: commit.hash, subject: commit.subject, authorName: commit.authorName, authoredAt: commit.authoredAt, files })}>
            {language === "zh-CN" ? "审阅整个提交" : "Review Commit"}
          </button>}
        </div>

        {entry?.error ? (
          <div className="code-git-graph__detail-state is-error" role="alert">
            {entry.error}
          </div>
        ) : entry?.loading && !entry.data ? (
          <div className="code-git-graph__detail-state">{t.loadingDetails}</div>
        ) : files.length === 0 ? (
          <div className="code-git-graph__detail-state">{t.noChangedFiles}</div>
        ) : (
          <CommitFilesTree files={files} language={language} {...treeProps} />
        )}
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Two-Commit Comparison Detail Drawer                                        */
/* -------------------------------------------------------------------------- */

function CompareDetailPanel({
  baseCommit,
  baseHash,
  targetCommit,
  targetHash,
  entry,
  language,
  onSwap,
  onClose,
  treeProps,
  onReviewCommit,
}: {
  baseCommit?: RemoteGitCommit;
  baseHash: string;
  targetCommit: RemoteGitCommit;
  targetHash: string;
  entry?: CompareEntry;
  language: Language;
  onSwap(): void;
  onClose(): void;
  treeProps: Omit<CommitFilesTreeProps, "files" | "language">;
  onReviewCommit?(request: CommitReviewRequest): void;
}): React.JSX.Element {
  const t = copy[language];
  const files = entry?.files ?? [];

  return (
    <section
      className="code-git-graph__detail-card code-git-graph__detail-card--compare"
      aria-label={`${t.compareHeader} ${baseHash.slice(0, 8)} ${targetHash.slice(0, 8)}`}
    >
      <div className="code-git-graph__compare-banner">
        <div className="code-git-graph__compare-title">
          <span className="code-git-graph__compare-glyph" aria-hidden="true">⑂</span>
          <span>
            {t.compareHeader}:{" "}
            <code className="code-git-graph__compare-hash is-base">{baseHash.slice(0, 8)}</code>
            {" ↔ "}
            <code className="code-git-graph__compare-hash is-target">{targetHash.slice(0, 8)}</code>
          </span>
        </div>

        <div className="code-git-graph__compare-actions">
          <button
            type="button"
            className="code-git-graph__mini-btn"
            title={t.swapCompare}
            onClick={onSwap}
          >
            ⇄
          </button>
          <button
            type="button"
            className="code-git-graph__mini-btn"
            title={t.closeCompare}
            aria-label={t.closeCompare}
            onClick={onClose}
          >
            <CloseSymbol size={11} />
          </button>
        </div>
      </div>

      <div className="code-git-graph__compare-body">
        {/* Left column: Summary of Base & Target commits */}
        <div className="code-git-graph__compare-commits">
          <div className="code-git-graph__compare-commit-box is-base">
            <div className="code-git-graph__compare-commit-head">
              <span className="code-git-graph__role-tag code-git-graph__role-tag--base">
                {t.compareBase}
              </span>
              <code>{baseHash.slice(0, 8)}</code>
            </div>
            <div className="code-git-graph__compare-commit-subject">
              {baseCommit?.subject || t.emptyMessage}
            </div>
            {baseCommit ? (
              <div className="code-git-graph__compare-commit-meta">
                <span>{baseCommit.authorName}</span>
                <span>·</span>
                <span>{formatCompactDate(baseCommit.authoredAt, language)}</span>
              </div>
            ) : null}
          </div>

          <div className="code-git-graph__compare-commit-box is-target">
            <div className="code-git-graph__compare-commit-head">
              <span className="code-git-graph__role-tag code-git-graph__role-tag--target">
                {t.compareTarget}
              </span>
              <code>{targetHash.slice(0, 8)}</code>
            </div>
            <div className="code-git-graph__compare-commit-subject">
              {targetCommit.subject || t.emptyMessage}
            </div>
            <div className="code-git-graph__compare-commit-meta">
              <span>{targetCommit.authorName}</span>
              <span>·</span>
              <span>{formatCompactDate(targetCommit.authoredAt, language)}</span>
            </div>
          </div>
        </div>

        {/* Right column: Diffed files between compareHash and selectedHash */}
        <div className="code-git-graph__detail-files">
          <div className="code-git-graph__files-header">
            <span>{t.changedFiles}</span>
            {entry?.files ? (
              <span className="code-git-graph__files-count">{files.length}</span>
            ) : null}
            {onReviewCommit && entry?.files && <button type="button" className="code-git-graph__review-btn"
              title={language === "zh-CN" ? "上下滚动审阅这两次提交之间的全部文件变更" : "Review all changed files between these commits in a stacked diff view"}
              onClick={() => onReviewCommit({ revision: targetHash, baseRevision: baseHash, subject: `${baseHash.slice(0, 8)} → ${targetCommit.subject}`, files })}>
              {language === "zh-CN" ? "审阅全部对比" : "Review Comparison"}
            </button>}
          </div>

          {entry?.error ? (
            <div className="code-git-graph__detail-state is-error" role="alert">
              {entry.error}
            </div>
          ) : entry?.loading && !entry.files ? (
            <div className="code-git-graph__detail-state">{t.loadingCompare}</div>
          ) : files.length === 0 ? (
            <div className="code-git-graph__detail-state">{t.noCompareDiff}</div>
          ) : (
            <CommitFilesTree files={files} language={language} {...treeProps} />
          )}
        </div>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------------------- */
/* Swimlane SVG Graph Components                                              */
/* -------------------------------------------------------------------------- */

function WorkingChangesGraph({
  width,
  connected,
}: {
  width: number;
  connected: boolean;
}): React.JSX.Element {
  const x = graphLaneX(0);
  const color = "var(--mac-tertiary)";
  return (
    <svg
      className="code-git-graph__svg"
      width={width}
      height={GRAPH_ROW_HEIGHT}
      viewBox={`0 0 ${width} ${GRAPH_ROW_HEIGHT}`}
      aria-hidden="true"
    >
      {connected && <line
        x1={x}
        y1={GRAPH_CENTER_Y}
        x2={x}
        y2={GRAPH_ROW_HEIGHT}
        stroke={color}
        strokeWidth={1.75}
        strokeDasharray="2.5 2"
      />}
      <circle
        cx={x}
        cy={GRAPH_CENTER_Y}
        r={3.75}
        className="code-git-graph__working-dot"
        stroke={color}
        strokeWidth={1.75}
      />
    </svg>
  );
}

function CommitSwimlaneSvg({
  row,
  width,
  selected,
  compared,
  isMerge,
}: {
  row: GraphRow;
  width: number;
  selected: boolean;
  compared: boolean;
  isMerge: boolean;
}): React.JSX.Element {
  const nodeX = graphLaneX(row.lane);
  const nodeColor = graphLaneColor(row.colorIndex);

  return (
    <svg
      className="code-git-graph__svg"
      width={width}
      height={GRAPH_ROW_HEIGHT}
      viewBox={`0 0 ${width} ${GRAPH_ROW_HEIGHT}`}
      aria-hidden="true"
    >
      {graphRowSegments(row, graphLaneX, GRAPH_ROW_HEIGHT).map(segment => <path key={segment.key}
        d={segment.d} stroke={segment.isWorking ? "var(--mac-tertiary)" : graphLaneColor(segment.colorIndex)}
        strokeDasharray={segment.isWorking ? "2.5 2" : undefined} strokeWidth={1.75} fill="none" />)}

      {/* Selection or Compare halo ring */}
      {selected ? (
        <circle
          cx={nodeX}
          cy={GRAPH_CENTER_Y}
          r={6.75}
          fill="none"
          stroke={nodeColor}
          strokeWidth={1.5}
          opacity={0.65}
        />
      ) : null}

      {compared ? (
        <circle
          cx={nodeX}
          cy={GRAPH_CENTER_Y}
          r={6.75}
          fill="none"
          className="code-git-graph__compare-ring"
          strokeWidth={1.75}
        />
      ) : null}

      {/* Commit dot with subtle background-matching border ring */}
      {isMerge ? (
        <>
          <circle
            cx={nodeX}
            cy={GRAPH_CENTER_Y}
            r={4.25}
            className="code-git-graph__node-ring"
            stroke={nodeColor}
            strokeWidth={1.8}
          />
          <circle cx={nodeX} cy={GRAPH_CENTER_Y} r={1.6} fill={nodeColor} />
        </>
      ) : (
        <circle
          cx={nodeX}
          cy={GRAPH_CENTER_Y}
          r={3.75}
          fill={nodeColor}
          className="code-git-graph__node-dot"
          strokeWidth={1.35}
        />
      )}
    </svg>
  );
}

/* -------------------------------------------------------------------------- */
/* Graph Lane Assignment & Formatting Helpers                                 */
/* -------------------------------------------------------------------------- */

function errorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");
}

function graphLaneX(lane: number): number {
  return lane * GRAPH_LANE_WIDTH + GRAPH_LANE_INSET;
}

function graphLaneColor(colorIndex: number): string {
  return GRAPH_LANE_COLORS[colorIndex % GRAPH_LANE_COLORS.length];
}

function stripRefPrefix(ref: string): string {
  return ref.replace(/^refs\/(?:heads|remotes)\//u, "");
}

function parseCommitRefs(
  refs: string[],
  localRefNames: Set<string>,
  remoteRefNames: Set<string>,
  showRemoteBranches: boolean,
): ParsedRefPill[] {
  const pills: ParsedRefPill[] = [];
  const seen = new Set<string>();

  for (const raw of refs) {
    const trimmed = raw.trim();
    if (!trimmed) continue;

    // Skip redundant remote symbolic HEAD pointers like "origin/HEAD" or "origin/HEAD -> origin/main"
    if (/^[^/]+\/HEAD(?:\s+->\s+.+)?$/u.test(trimmed)) continue;

    let pill: ParsedRefPill;
    if (trimmed === "HEAD") {
      pill = { kind: "head", label: "HEAD", raw: trimmed, isRemote: false };
    } else if (trimmed.startsWith("HEAD -> ")) {
      const target = trimmed.slice("HEAD -> ".length).trim();
      pill = { kind: "head", label: `HEAD → ${target}`, raw: trimmed, isRemote: false };
    } else if (trimmed.startsWith("tag: ")) {
      pill = {
        kind: "tag",
        label: trimmed.slice("tag: ".length).trim(),
        raw: trimmed,
        isRemote: false,
      };
    } else {
      const isKnownRemote = remoteRefNames.has(trimmed);
      const isKnownLocal = localRefNames.has(trimmed);
      const heuristicRemote =
        !isKnownLocal &&
        (isKnownRemote ||
          trimmed.startsWith("origin/") ||
          trimmed.startsWith("upstream/") ||
          trimmed.startsWith("remotes/"));

      if (heuristicRemote) {
        pill = {
          kind: "remote",
          label: trimmed.replace(/^remotes\//u, ""),
          raw: trimmed,
          isRemote: true,
        };
      } else {
        pill = {
          kind: "local",
          label: trimmed,
          raw: trimmed,
          isRemote: false,
        };
      }
    }

    if (pill.isRemote && !showRemoteBranches) continue;
    const dedupKey = `${pill.kind}:${pill.label}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    pills.push(pill);
  }

  return pills;
}

function parseCommitDetailContent(content: string | undefined, fallbackSubject: string): ParsedCommitMeta {
  if (!content) {
    return { message: fallbackSubject };
  }

  const lines = content.replace(/\r\n/gu, "\n").split("\n");
  let author: string | undefined;
  let committer: string | undefined;
  let bodyStartIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      bodyStartIndex = i + 1;
      break;
    }
    if (line.startsWith("Author:")) {
      author = line.slice("Author:".length).trim();
    } else if (line.startsWith("Commit:")) {
      committer = line.slice("Commit:".length).trim();
    }
  }

  if (bodyStartIndex < 0) {
    return { author, committer, message: fallbackSubject };
  }

  const message = lines
    .slice(bodyStartIndex)
    .map((line) => (line.startsWith("    ") ? line.slice(4) : line))
    .join("\n")
    .trim();

  return {
    author,
    committer,
    message: message || fallbackSubject,
  };
}

const compactDateFormatters: Partial<Record<Language, Intl.DateTimeFormat>> = {};
const fullDateFormatters: Partial<Record<Language, Intl.DateTimeFormat>> = {};

function formatCompactDate(isoValue: string, language: Language): string {
  const date = new Date(isoValue);
  if (Number.isNaN(date.getTime())) return isoValue;

  if (language === "zh-CN") {
    compactDateFormatters["zh-CN"] ??= new Intl.DateTimeFormat("zh-CN", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    return compactDateFormatters["zh-CN"].format(date);
  }

  compactDateFormatters.en ??= new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  return compactDateFormatters.en.format(date).replace(",", "");
}

function formatFullDate(isoValue: string, language: Language): string {
  const date = new Date(isoValue);
  if (Number.isNaN(date.getTime())) return isoValue;
  fullDateFormatters[language] ??= new Intl.DateTimeFormat(
    language === "zh-CN" ? "zh-CN" : "en-US",
    {
      year: "numeric",
      month: "short",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    },
  );
  return fullDateFormatters[language].format(date);
}

/* -------------------------------------------------------------------------- */
/* Crisp Inline Icons                                                         */
/* -------------------------------------------------------------------------- */

function SearchIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="11" cy="11" r="7" />
      <path d="m20 20-3.5-3.5" />
    </svg>
  );
}

function CopyIcon(): React.JSX.Element {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="9" y="9" width="11" height="11" rx="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function TagIcon(): React.JSX.Element {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M12.5 3H5a2 2 0 0 0-2 2v7.5L12.5 22l9.5-9.5L12.5 3Z" />
      <circle cx="7.5" cy="7.5" r="1.2" fill="currentColor" stroke="none" />
    </svg>
  );
}

function RemoteIcon(): React.JSX.Element {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3.6 9h16.8M3.6 15h16.8M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18" />
    </svg>
  );
}
