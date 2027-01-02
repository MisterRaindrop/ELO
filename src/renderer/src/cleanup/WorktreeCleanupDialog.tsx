/*
 * The dialog follows Orca's workspace cleanup dialog (https://github.com/stablyai/orca):
 * src/renderer/src/components/workspace-cleanup/WorkspaceCleanupDialog.tsx and its parts — the
 * header with refresh, scan notices, the browse toolbar and filters, rows with their evidence and
 * hover actions (ignore, remove, details), 全选 of safety-checked rows only, the confirm step
 * ("This permanently deletes their local files. You can't undo this."), the agent stop step
 * ("Deleting will stop the agent's current work."), deletion progress and per-row failures.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { type RefObject, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { Language } from "../../../shared/contracts";
import {
  isWorktreeCleanupAccepted,
  isWorktreeCleanupBulkSelectable,
  needsWorktreeCleanupForce,
  needsWorktreeCleanupReview,
  worktreeCleanupChannels,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupHost,
  type WorktreeCleanupHostScan,
  type WorktreeCleanupJob,
  type WorktreeCleanupRemoveAnswer,
  type WorktreeCleanupRemoveResult,
  type WorktreeCleanupSession,
} from "../../../shared/worktree-cleanup";
import {
  branchLine,
  candidateFacts,
  defaultCleanupFilters,
  formatSize,
  hasActiveCleanupFilters,
  isSelectable,
  lossLines,
  matchesCleanupFilters,
  relativeTime,
  repoKey,
  scopeRepos,
  sessionLabel,
  sortCleanupCandidates,
  type CleanupFilters,
  type GitState,
  type SortKey,
} from "./worktree-cleanup-model";
import { localeTag } from "../locale";
import { useFocusScope } from "../focus-scope";
import { CloudSessionBadge } from "../app/WorkspaceTitlebar";
import { cloudSessionCloseNote } from "../session/SessionDeleteDialog";
import { keptBranchText } from "../session/WorktreeDeleteDialog";
import type { DeletedWorktreeEntry } from "../session/new-session-draft";
import { worktreeKey } from "../session/worktree-groups";
import { deletionLabel, useDeletingWorktrees, WorktreeJobsContext } from "./worktree-jobs";
import "./worktree-cleanup.css";

type Invoke = <T>(channel: string, payload?: unknown) => Promise<T>;
const bridgeInvoke: Invoke = (channel, payload) => window.moshi.invoke(channel, payload);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/^Error invoking remote method '[^']+': (?:Error: )?/u, "");

export interface WorktreeCleanupDialogProps {
  language: Language;
  onClose?(): void;
  /** Render embedded directly inside a settings page instead of a modal sheet. */
  inline?: boolean;
  /** Optional header action in inline mode to open the full modal dialog. */
  onExpandDialog?(): void;
  expandDialogLabel?: string;
  expandButtonRef?: RefObject<HTMLButtonElement | null>;
  /** Called after ignoring or restoring a worktree so the settings page can refresh its ignored list. */
  onIgnoredChange?(): void;
  /** Notifies the host container when a destructive deletion batch starts or finishes. */
  onBusyChange?(busy: boolean): void;
  /** Signal from Settings › 已忽略的建议 when a worktree is restored outside the inline list. */
  restoredEntry?: { hostId: string; path: string; nonce: number };
  /** From a project's menu: the list starts filtered to the repository of that directory. */
  scope?: { hostId: string; directory?: string };
  /** Where the window's shells say they are, by session id (the sidebar's own source). */
  sessionCwds?: Record<string, string>;
  /** The sidebar's project directories, by host. */
  directories?: Record<string, string[]>;
  /** 在这里新建会话; the dialog closes first. */
  onOpenDirectory?(hostId: string, path: string): void;
  /** Deleted worktrees, so the sidebar can drop directories it kept inside them. */
  onRemoved?(removed: Array<{ hostId: string; path: string }>): void;
  invoke?: Invoke;
}

type View = "list" | "confirm" | "stop" | "deleting";

const copy = {
  "zh-CN": {
    title: "Worktree 清理",
    close: "关闭",
    refresh: "刷新",
    scanning: (done: number, total: number) => `正在检查 worktree（${done}/${total} 台主机）`,
    updated: (time: string) => `更新于 ${time}`,
    hostOffline: (host: string) => `${host}：远程未连接，没有检查它的 worktree。`,
    offlineSummary: (count: number) => `${count} 台远程主机未连接，未检查其 worktree`,
    hostError: (host: string, message: string) => `${host}：${message}`,
    repoError: (host: string, repo: string, message: string) => `${host}：无法列出 ${repo} 的 worktree（${message}），可能有部分 worktree 未显示，请刷新后重试。`,
    hostsFailed: "无法读取主机列表",
    search: "搜索 worktree",
    searchPlaceholder: "搜索名称、仓库、分支、路径或主机",
    host: "主机",
    allHosts: "全部主机",
    repo: "仓库",
    allRepos: "全部仓库",
    git: "Git",
    gitAny: "Git：全部",
    gitStates: { clean: "干净", dirty: "有未提交更改", unpushed: "有未推送提交", unknown: "未检查" } as Record<GitState, string>,
    running: "运行中的会话",
    runningAny: "会话：任意",
    runningSome: "有运行中的会话",
    runningNone: "没有运行中的会话",
    safety: "安全性",
    safetyAny: "安全性：全部",
    safetySafe: "已通过安全检查",
    safetyReview: "需要确认",
    safetyLocked: "不能删除",
    dismissed: "已忽略",
    dismissedAny: "已忽略：全部",
    dismissedOnly: "只看已忽略",
    dismissedExclude: "不含已忽略",
    nothingToLose: "没有可丢失的内容",
    sort: "排序方式",
    sorts: { "activity-asc": "最近活动（最早的在前）", "activity-desc": "最近活动（最新的在前）", name: "名称", repo: "仓库", size: "大小" } as Record<SortKey, string>,
    scanSizes: "扫描 worktree 大小",
    scanningSizes: "正在扫描大小",
    sizesFailed: "扫描 worktree 大小失败",
    selectAll: (count: number) => `选择全部 ${count} 个已通过安全检查的 worktree`,
    selected: (count: number) => `已选择 ${count} 个`,
    showing: (shown: number, total: number) => `显示 ${shown} / ${total}`,
    clearFilters: "清除筛选",
    deleteSelected: (count: number) => count ? `删除所选（${count}）` : "删除所选",
    none: "没有找到 worktree。",
    noneHint: "这里列出侧栏里各项目所在仓库的 git worktree（主 checkout 除外），以及新建会话页在 ~/.moshi/worktrees 里建的。",
    noMatch: "没有 worktree 符合这些筛选条件。",
    withheld: (count: number) => `所选的 ${count} 个 worktree 被当前筛选条件隐藏，已取消选择。`,
    vanished: (count: number) => `所选的 ${count} 个 worktree 已不存在。`,
    select: (name: string) => `选择 ${name}`,
    lockedRow: "不能从这里删除",
    ignore: "忽略：批量删除时跳过",
    ignoreNamed: (name: string) => `忽略 ${name}`,
    stopIgnoring: "取消忽略",
    stopIgnoringNamed: (name: string) => `取消忽略 ${name}`,
    ignoreFailed: "无法忽略清理建议",
    restoreFailed: (name: string) => `无法取消忽略 ${name}`,
    remove: "删除",
    removeNamed: (name: string) => `删除 ${name}`,
    expand: "展开详情",
    collapse: "收起详情",
    open: "在这里新建会话",
    lastActive: (value: string) => `最后活跃：${value}`,
    size: (value: string) => `磁盘占用：${value}`,
    path: "路径",
    branchLabel: "分支",
    detached: "游离 HEAD",
    upstream: (name: string, ahead: number | null, behind: number | null) => `上游 ${name}${ahead !== null ? `，领先 ${ahead}` : ""}${behind !== null ? `，落后 ${behind}` : ""}`,
    changes: "未提交的更改",
    nested: "里面的 worktree",
    sessions: "运行中",
    created: (value: string) => `创建于 ${value}`,
    deletingRow: "正在删除…",
    deleteFailed: "未能删除 worktree",
    queuedRow: "已加入删除队列",
    confirmTitle: (count: number) => `删除 ${count} 个 worktree`,
    permanent: "这将永久删除它们的本地文件，无法撤销。",
    risk: (count: number) => `${count} 个 worktree 有未提交的更改或子模块，会强制删除`,
    deleteBranch: "同时删除已合并的本地分支",
    deleteBranchHint: "只删除提交都已在主分支或远程上的分支；其余的保留，提交不会丢。",
    back: "返回",
    cancel: "取消",
    confirmDelete: "删除",
    stopTitle: "删除",
    stopCount: (count: number) => `${count} 个 worktree`,
    stopAgentsOne: "删除将停止代理当前任务。",
    stopAgentsMany: "删除将停止这些代理当前任务。",
    stopSessions: "删除会先结束这些会话。",
    deletingTitle: (count: number) => `正在删除 ${count} 个 worktree`,
    deletingHint: "删除完成前请不要关闭这个窗口。",
    progress: (done: number, total: number, failed: number) => `已删除 ${done}/${total}${failed ? `，${failed} 个失败` : ""}`,
    done: (removed: number, kept: number) => `已删除 ${removed} 个 worktree。${kept ? `保留了 ${kept} 个本地分支，因为其中可能有未合并的提交；分支里的提交仍在仓库里。` : ""}`,
    someFailed: (count: number) => `${count} 个 worktree 没有删除，原因见各行。`,
    staleHint: "有 worktree 在确认后发生了变化，请刷新后再看。",
    refreshed: "worktree 的信息刚刚刷新了，请重新确认要删除的内容。",
    deletedRow: "已删除",
    unknownHost: "未知主机",
  },
  en: {
    title: "Worktree cleanup",
    close: "Close",
    refresh: "Refresh",
    scanning: (done: number, total: number) => `Checking worktrees (${done}/${total} hosts)`,
    updated: (time: string) => `Updated ${time}`,
    hostOffline: (host: string) => `${host}: remote not connected; its worktrees were not checked.`,
    offlineSummary: (count: number) => `${count} remote hosts not connected; their worktrees were not checked`,
    hostError: (host: string, message: string) => `${host}: ${message}`,
    repoError: (host: string, repo: string, message: string) => `${host}: could not list worktrees of ${repo} (${message}). Some worktrees may be missing. Refresh to try again.`,
    hostsFailed: "Could not read the hosts",
    search: "Search worktrees",
    searchPlaceholder: "Search name, repo, branch, path, host",
    host: "Host",
    allHosts: "All hosts",
    repo: "Repository",
    allRepos: "All repositories",
    git: "Git",
    gitAny: "Git: any",
    gitStates: { clean: "Clean", dirty: "Uncommitted changes", unpushed: "Unpushed commits", unknown: "Not checked" } as Record<GitState, string>,
    running: "Running sessions",
    runningAny: "Sessions: any",
    runningSome: "Has running sessions",
    runningNone: "No running sessions",
    safety: "Safety",
    safetyAny: "Safety: any",
    safetySafe: "Safety-checked",
    safetyReview: "Needs review",
    safetyLocked: "Cannot be deleted",
    dismissed: "Ignored",
    dismissedAny: "Ignored: any",
    dismissedOnly: "Only ignored",
    dismissedExclude: "Exclude ignored",
    nothingToLose: "Nothing left to lose",
    sort: "Sort by",
    sorts: { "activity-asc": "Last activity (oldest first)", "activity-desc": "Last activity (newest first)", name: "Name", repo: "Repository", size: "Size" } as Record<SortKey, string>,
    scanSizes: "Scan workspace sizes",
    scanningSizes: "Scanning sizes",
    sizesFailed: "Could not scan workspace sizes",
    selectAll: (count: number) => `Select all ${count} safety-checked worktrees`,
    selected: (count: number) => `${count} selected`,
    showing: (shown: number, total: number) => `Showing ${shown} of ${total}`,
    clearFilters: "Clear filters",
    deleteSelected: (count: number) => count ? `Delete selected (${count})` : "Delete selected",
    none: "No worktrees found.",
    noneHint: "This lists the git worktrees (main checkouts aside) of the repositories your sidebar's projects are in, and those the new-session page made under ~/.moshi/worktrees.",
    noMatch: "No worktrees match these filters.",
    withheld: (count: number) => `${count} selected worktrees are hidden by the current filters and were deselected.`,
    vanished: (count: number) => `${count} selected worktrees no longer exist.`,
    select: (name: string) => `Select ${name}`,
    lockedRow: "Cannot be deleted from here",
    ignore: "Ignore: skip in bulk delete",
    ignoreNamed: (name: string) => `Ignore ${name}`,
    stopIgnoring: "Stop ignoring",
    stopIgnoringNamed: (name: string) => `Stop ignoring ${name}`,
    ignoreFailed: "Could not ignore cleanup suggestion",
    restoreFailed: (name: string) => `Could not stop ignoring ${name}`,
    remove: "Remove",
    removeNamed: (name: string) => `Remove ${name}`,
    expand: "Expand details",
    collapse: "Collapse details",
    open: "New session here",
    lastActive: (value: string) => `Last active ${value}`,
    size: (value: string) => `Size on disk: ${value}`,
    path: "Path",
    branchLabel: "Branch",
    detached: "Detached HEAD",
    upstream: (name: string, ahead: number | null, behind: number | null) => `Upstream ${name}${ahead !== null ? `, ahead ${ahead}` : ""}${behind !== null ? `, behind ${behind}` : ""}`,
    changes: "Uncommitted changes",
    nested: "Worktrees inside",
    sessions: "Running",
    created: (value: string) => `Created ${value}`,
    deletingRow: "Deleting…",
    deleteFailed: "Could not delete the worktree",
    queuedRow: "Queued for deletion",
    confirmTitle: (count: number) => `Delete ${count} worktrees`,
    permanent: "This permanently deletes their local files. You can't undo this.",
    risk: (count: number) => `${count} worktrees have uncommitted changes or submodules and need a force delete`,
    deleteBranch: "Also delete merged local branches",
    deleteBranchHint: "Only branches whose commits are all in the base branch or on a remote; the others stay, so no commit is lost.",
    back: "Back",
    cancel: "Cancel",
    confirmDelete: "Delete",
    stopTitle: "Delete",
    stopCount: (count: number) => `${count} worktrees`,
    stopAgentsOne: "Deleting will stop the agent's current work.",
    stopAgentsMany: "Deleting will stop these agents' current work.",
    stopSessions: "Deleting ends these sessions first.",
    deletingTitle: (count: number) => `Deleting ${count} worktrees`,
    deletingHint: "Keep this window open until deletion finishes.",
    progress: (done: number, total: number, failed: number) => `${done}/${total} deleted${failed ? `, ${failed} failed` : ""}`,
    done: (removed: number, kept: number) => `Deleted ${removed} worktrees.${kept ? ` Git kept ${kept} local branches because they may contain unmerged commits; their commits remain in the repository.` : ""}`,
    someFailed: (count: number) => `${count} worktrees were not deleted; each row says why.`,
    staleHint: "Some worktrees changed after you confirmed them. Refresh to review them.",
    refreshed: "The worktrees were just refreshed. Review what to delete again.",
    deletedRow: "Deleted",
    unknownHost: "Unknown host",
  },
} as const;

type Copy = (typeof copy)[Language];
type RowPhase = "queued" | "deleting" | "done";
/** A row the list still shows is never "done": a deleted row leaves the list. */
const listPhase = (phase: RowPhase | undefined): "queued" | "deleting" | undefined => phase === "done" ? undefined : phase;

// Line icons on the 24-unit grid of the app frame's (shell/icons.tsx); decorative, the button has the name.
const glyphs = {
  close: <path d="M6 6l12 12M18 6 6 18" />,
  lock: <><rect x="5" y="10.5" width="14" height="10" rx="2" /><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5" /></>,
  trash: <path d="M4.5 7h15M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4.5h6V7" />,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.5" /></>,
  eyeOff: <><path d="M3 3l18 18M10.6 5.6A9.6 9.6 0 0 1 12 5.5C18 5.5 21.5 12 21.5 12a17 17 0 0 1-3 3.8M6.6 6.6A16.7 16.7 0 0 0 2.5 12S6 18.5 12 18.5a9.3 9.3 0 0 0 4.4-1.1" /><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2" /></>,
  open: <path d="M14 4.5h5.5V10M19.5 4.5 11 13M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />,
  down: <path d="m6 9 6 6 6-6" />,
  up: <path d="m6 15 6-6 6 6" />,
};

function Glyph({ name }: { name: keyof typeof glyphs }): React.JSX.Element {
  return (
    <svg className="wtc-glyph" aria-hidden="true" viewBox="0 0 24 24" width={14} height={14} fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
      {glyphs[name]}
    </svg>
  );
}

/** Reuse main-process cached scans for 5 minutes when reopening inline cleanup, and refresh periodically. */
const INLINE_CACHE_TTL_MS = 5 * 60_000;

interface Notice {
  tone: "info" | "danger";
  text: string;
}

export function WorktreeCleanupDialog({ language, onClose, inline = false, onExpandDialog, expandDialogLabel, expandButtonRef, onIgnoredChange, onBusyChange, restoredEntry, scope, sessionCwds, directories, onOpenDirectory, onRemoved, invoke = bridgeInvoke }: WorktreeCleanupDialogProps): React.JSX.Element {
  const t = copy[language];
  const jobs = useContext(WorktreeJobsContext);
  const active = useDeletingWorktrees();
  const [hosts, setHosts] = useState<WorktreeCleanupHost[]>();
  const [scans, setScans] = useState<Record<string, WorktreeCleanupHostScan>>({});
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  /** The host list is being read: a scan has started though no host is pending yet. */
  const [listing, setListing] = useState(true);
  const [listError, setListError] = useState<string>();
  const [filters, setFilters] = useState<CleanupFilters>(() => ({ ...defaultCleanupFilters(), ...(scope ? { hostId: scope.hostId } : {}) }));
  const [sort, setSort] = useState<SortKey>("activity-asc");
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [sizes, setSizes] = useState<Record<string, number | null>>({});
  const [sizing, setSizing] = useState(false);
  const [view, setView] = useState<View>("list");
  // The rows exactly as the user saw them when they chose 删除: what they confirm, and what is deleted.
  const [confirmRows, setConfirmRows] = useState<WorktreeCleanupCandidate[]>([]);
  const [deleteBranch, setDeleteBranch] = useState(true);
  const [progress, setProgress] = useState<{ done: number; failed: number; total: number }>();
  const [rowState, setRowState] = useState<Record<string, RowPhase>>({});
  const [failures, setFailures] = useState<Record<string, string>>({});
  const [notices, setNotices] = useState<Notice[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const scopeApplied = useRef(!scope?.directory);
  const scanRound = useRef(0);
  const removedDuringScan = useRef(new Set<string>());
  const mounted = useRef(true);
  // Set again on every mount: React's development StrictMode unmounts and remounts once, and a flag
  // left false by that drops every scan result, so the dialog stays on 正在检查 forever.
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const dialog = useRef<HTMLElement>(null);

  const scanAll = useCallback(async (options?: { force?: boolean }) => {
    const round = ++scanRound.current;
    removedDuringScan.current.clear();
    const useCache = inline && !options?.force;
    setListing(true);
    setListError(undefined);
    setFailures({});
    setNow(Date.now());
    let list: WorktreeCleanupHost[];
    try {
      const raw = await invoke<WorktreeCleanupHost[] | undefined>(worktreeCleanupChannels.hosts);
      list = Array.isArray(raw) ? raw : [];
    } catch (error) {
      if (mounted.current && round === scanRound.current) {
        setListError(`${t.hostsFailed}：${errorText(error)}`);
        // Rows from before cannot be deleted from any more (the service retired them): not shown either.
        setScans({});
        setListing(false);
      }
      return;
    }
    if (!mounted.current || round !== scanRound.current) return;
    setHosts(list);
    setPending(new Set(list.map((host) => host.hostId)));
    setListing(false);
    await Promise.all(list.map(async (host) => {
      let result: WorktreeCleanupHostScan;
      try {
        result = await invoke<WorktreeCleanupHostScan>(worktreeCleanupChannels.scan, {
          hostId: host.hostId,
          ...(useCache ? { maxAgeMs: INLINE_CACHE_TTL_MS } : {}),
          ...(sessionCwds ? { sessionCwds } : {}),
          ...(directories?.[host.hostId] ? { directories: directories[host.hostId] } : {}),
        });
      } catch (error) {
        result = { hostId: host.hostId, hostName: host.name, scannedAt: Date.now(), state: "error", error: errorText(error), repoErrors: [], candidates: [] };
      }
      if (!mounted.current || round !== scanRound.current) return;
      // From a project's menu: narrow to that directory's repository in the same render the rows arrive.
      if (!scopeApplied.current && scope?.directory && host.hostId === scope.hostId) {
        scopeApplied.current = true;
        const repos = scopeRepos(result.candidates, scope);
        if (repos.length) setFilters((current) => ({ ...current, repos }));
      }
      // A scan can have listed a directory just before its deletion finished.
      const candidates = result.candidates.filter((row) => !removedDuringScan.current.has(row.id));
      setScans((current) => ({ ...current, [host.hostId]: { ...result, candidates } }));
      setPending((current) => {
        const next = new Set(current);
        next.delete(host.hostId);
        return next;
      });
    }));
  }, [directories, inline, invoke, scope, sessionCwds, t.hostsFailed]);

  useEffect(() => {
    void scanAll();
    // Once per open: inline mode reuses cached scans within INLINE_CACHE_TTL_MS.
  }, []);

  const prevView = useRef<View>(view);
  useEffect(() => {
    const changed = prevView.current !== view;
    prevView.current = view;
    if (inline && changed) dialog.current?.focus();
  }, [inline, view]);

  useEffect(() => {
    if (!restoredEntry) return;
    setScans((current) => {
      const scan = current[restoredEntry.hostId];
      if (!scan) return current;
      let touched = false;
      const candidates = scan.candidates.map((candidate) => {
        if (candidate.path !== restoredEntry.path && candidate.realPath !== restoredEntry.path) return candidate;
        if (!candidate.flags.includes("dismissed")) return candidate;
        touched = true;
        return { ...candidate, flags: candidate.flags.filter((flag) => flag !== "dismissed") };
      });
      return touched ? { ...current, [restoredEntry.hostId]: { ...scan, candidates } } : current;
    });
  }, [restoredEntry]);

  const dropRow = useCallback((hostId: string, path: string) => {
    setScans((current) => {
      const scan = current[hostId];
      if (!scan?.candidates.some((row) => row.path === path)) return current;
      return { ...current, [hostId]: { ...scan, candidates: scan.candidates.filter((row) => row.path !== path) } };
    });
  }, []);

  useEffect(() => jobs?.observe((job) => {
    if (job.state === "completed") {
      removedDuringScan.current.add(job.id);
      dropRow(job.hostId, job.path);
    } else {
      const error = job.result?.error || t.deleteFailed;
      setFailures((current) => ({ ...current, [job.id]: job.result?.stale ? `${error} ${t.staleHint}` : error }));
    }
  }), [jobs, dropRow, t]);

  const candidates = useMemo(() => Object.values(scans).flatMap((scan) => scan.candidates), [scans]);
  const byId = useMemo(() => new Map(candidates.map((candidate) => [candidate.id, candidate])), [candidates]);

  const visible = useMemo(
    () => sortCleanupCandidates(candidates.filter((candidate) => matchesCleanupFilters(candidate, filters)), sort, sizes, language),
    [candidates, filters, language, sizes, sort],
  );
  const visibleIds = useMemo(() => new Set(visible.map((candidate) => candidate.id)), [visible]);
  const busy = view === "deleting";
  useEffect(() => {
    onBusyChange?.(busy);
    return () => {
      if (busy) onBusyChange?.(false);
    };
  }, [busy, onBusyChange]);

  // In inline mode, intercept Escape at window level whenever a confirm/stop/deleting step is active
  // so SettingsWindow never closes while confirming or running deletions.
  useEffect(() => {
    if (!inline || view === "list") return;
    const onWindowKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (view === "confirm") setView("list");
      else if (view === "stop") setView("confirm");
    };
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => window.removeEventListener("keydown", onWindowKeyDown, true);
  }, [inline, view]);
  useEffect(() => {
    if (!active.size) return;
    setSelected((current) => {
      const next = new Set(current);
      for (const job of active.values()) next.delete(job.id);
      return next.size === current.size ? current : next;
    });
  }, [active]);

  const runningJob = useCallback((row: WorktreeCleanupCandidate) => active.get(worktreeKey(row.hostId, row.path)), [active]);
  const available = useCallback((row: WorktreeCleanupCandidate | undefined): row is WorktreeCleanupCandidate =>
    row !== undefined && !runningJob(row) && !rowState[row.id] && isSelectable(row), [rowState, runningJob]);
  const bulkIds = useMemo(() => busy ? [] : visible.filter((candidate) => isWorktreeCleanupBulkSelectable(candidate) && !runningJob(candidate) && !rowState[candidate.id]).map((candidate) => candidate.id), [busy, rowState, runningJob, visible]);
  const scanningNow = listing || pending.size > 0;
  const submitting = progress !== undefined;
  // Periodic background refresh in inline mode (every 5 min) instead of live/continuous rescanning.
  const scanAllRef = useRef(scanAll);
  scanAllRef.current = scanAll;
  const scanningRef = useRef(scanningNow);
  scanningRef.current = scanningNow;
  const selectedSizeRef = useRef(selected.size);
  selectedSizeRef.current = selected.size;
  useEffect(() => {
    if (!inline || view !== "list" || submitting) return;
    const timer = window.setInterval(() => {
      if (!document.hidden && !scanningRef.current && selectedSizeRef.current === 0) {
        void scanAllRef.current({ force: true });
      }
    }, INLINE_CACHE_TTL_MS);
    return () => window.clearInterval(timer);
  }, [inline, submitting, view]);
  const selectedRows = useMemo(() => [...selected].map((id) => byId.get(id)).filter(available), [available, byId, selected]);

  // Orca: a filter change deselects what it hides, and says so.
  const filtersRef = useRef(filters);
  useEffect(() => {
    if (filtersRef.current === filters) return;
    filtersRef.current = filters;
    setSelected((current) => {
      const kept = [...current].filter((id) => visibleIds.has(id));
      if (kept.length === current.size) return current;
      setNotices((list) => [...list.filter((notice) => notice.tone !== "info"), { tone: "info", text: t.withheld(current.size - kept.length) }]);
      return new Set(kept);
    });
  }, [filters, t, visibleIds]);
  // A rescan that no longer finds a selected row drops it, and says so (not the rows a deletion just took).
  useEffect(() => {
    if (pending.size > 0 || busy) return;
    setSelected((current) => {
      const kept = [...current].filter((id) => byId.has(id));
      if (kept.length === current.size) return current;
      setNotices((list) => [...list, { tone: "info", text: t.vanished(current.size - kept.length) }]);
      return new Set(kept);
    });
  }, [busy, byId, pending, t]);

  const toggle = (set: ReadonlySet<string>, id: string): Set<string> => {
    const next = new Set(set);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  };

  const ignoreRow = async (candidate: WorktreeCleanupCandidate): Promise<void> => {
    try {
      const updated = await invoke<WorktreeCleanupCandidate>(worktreeCleanupChannels.ignore, { id: candidate.id });
      replaceRow(updated);
      setSelected((current) => {
        const next = new Set(current);
        next.delete(candidate.id);
        return next;
      });
      onIgnoredChange?.();
    } catch (error) {
      setNotices((list) => [...list, { tone: "danger", text: `${t.ignoreFailed}：${errorText(error)}` }]);
    }
  };
  const restoreRow = async (candidate: WorktreeCleanupCandidate): Promise<void> => {
    try {
      await invoke(worktreeCleanupChannels.restore, { id: candidate.id });
      replaceRow({ ...candidate, flags: candidate.flags.filter((flag) => flag !== "dismissed") });
      onIgnoredChange?.();
    } catch (error) {
      setNotices((list) => [...list, { tone: "danger", text: `${t.restoreFailed(candidate.name)}：${errorText(error)}` }]);
    }
  };
  const replaceRow = (updated: WorktreeCleanupCandidate): void => {
    setScans((current) => {
      const scan = current[updated.hostId];
      if (!scan) return current;
      return { ...current, [updated.hostId]: { ...scan, candidates: scan.candidates.map((candidate) => candidate.id === updated.id ? updated : candidate) } };
    });
  };

  const scanSizes = async (): Promise<void> => {
    setSizing(true);
    try {
      const ids = visible.filter((candidate) => !candidate.missing).map((candidate) => candidate.id);
      const measured = await invoke<Record<string, number | null>>(worktreeCleanupChannels.sizes, { ids });
      if (mounted.current) setSizes((current) => ({ ...current, ...measured }));
    } catch (error) {
      if (mounted.current) setNotices((list) => [...list, { tone: "danger", text: `${t.sizesFailed}：${errorText(error)}` }]);
    } finally {
      if (mounted.current) setSizing(false);
    }
  };

  const openConfirm = (ids: string[]): void => {
    // Not while a scan runs: its answer would replace the rows being confirmed.
    if (submitting || scanningNow) return;
    const rows = ids.map((id) => byId.get(id)).filter(available);
    if (!rows.length) return;
    setConfirmRows(rows);
    setView("confirm");
  };
  const stopRows = confirmRows.filter((candidate) => candidate.running.sessions.length > 0);
  // A scan that replaced a confirmed row (new token, new evidence) voids the confirmation: the user
  // confirms again what is there now, never facts that arrived after they looked.
  useEffect(() => {
    if (view !== "confirm" && view !== "stop") return;
    if (confirmRows.every((candidate) => !runningJob(candidate) && byId.get(candidate.id)?.token === candidate.token)) return;
    setView("list");
    setConfirmRows([]);
    setNotices((list) => [...list, { tone: "info", text: t.refreshed }]);
  }, [byId, confirmRows, runningJob, t, view]);

  const runDeletion = async (): Promise<void> => {
    const rows = confirmRows.filter(available).sort((left, right) => right.path.length - left.path.length);
    if (!rows.length) return;
    setView("deleting");
    setNotices([]);
    setFailures((current) => {
      const next = { ...current };
      for (const row of rows) delete next[row.id];
      return next;
    });
    setRowState(Object.fromEntries(rows.map((candidate) => [candidate.id, "queued" as const])));
    setProgress({ done: 0, failed: 0, total: rows.length });
    const removed: DeletedWorktreeEntry[] = [];
    const retry = new Set<string>();
    let done = 0;
    let failed = 0;
    let kept = 0;
    const otherBranches: string[] = [];
    let stale = false;
    let submitted = false;
    let background = false;
    const summarize = (): void => {
      if (!submitted || done + failed !== rows.length || !mounted.current) return;
      setNotices((list) => [
        ...list,
        ...(done ? [{ tone: "info" as const, text: t.done(done, kept) }] : []),
        ...otherBranches.map((text) => ({ tone: "info" as const, text })),
        ...(failed ? [{ tone: "danger" as const, text: t.someFailed(failed) }] : []),
        ...(stale ? [{ tone: "danger" as const, text: t.staleHint }] : []),
      ]);
    };
    const record = (result: WorktreeCleanupRemoveResult): void => {
      if (result.ok) {
        done += 1;
        const branch = result.branch;
        if (branch?.outcome === "kept" && branch.reason !== "option" && branch.reason !== "gone") {
          if (branch.reason === "unmerged") kept += 1;
          else otherBranches.push(keptBranchText(language, branch.name, branch.reason));
        }
      } else {
        failed += 1;
        if (result.stale) stale = true;
      }
      summarize();
    };
    // A nested worktree goes before its parent. Only submission is serial when main owns the job.
    for (const candidate of rows) {
      if (mounted.current) setRowState((current) => ({ ...current, [candidate.id]: "deleting" }));
      const send = () => invoke<WorktreeCleanupRemoveAnswer>(worktreeCleanupChannels.remove, {
        id: candidate.id,
        token: candidate.token,
        acknowledged: needsWorktreeCleanupReview(candidate),
        endSessions: candidate.running.sessions.length > 0,
        deleteBranch,
        ...(sessionCwds ? { sessionCwds } : {}),
      });
      const result = await (jobs ? jobs.submit(candidate, send, (job) => {
        if (!mounted.current) return false;
        record(job.result ?? { id: candidate.id, ok: job.state === "completed", endedSessions: [] });
        return true;
      }) : send()).catch((error): WorktreeCleanupRemoveAnswer => ({ id: candidate.id, ok: false, error: errorText(error), endedSessions: [] }));
      const accepted = isWorktreeCleanupAccepted(result);
      if (mounted.current) {
        setRowState((current) => {
          const next = { ...current };
          if (!accepted && result.ok) next[candidate.id] = "done";
          else delete next[candidate.id];
          return next;
        });
      }
      if (accepted) {
        if (!background && mounted.current) setView("list");
        background = true;
        continue;
      }
      record(result);
      if (result.ok) {
        const { hostId, path, repo } = candidate;
        removed.push(jobs ? {
          hostId, path, repo, endedSessions: result.endedSessions,
          ...(result.removedChats ? { removedChats: result.removedChats } : {}),
        } : { hostId, path });
      }
      if (!mounted.current) continue;
      if (!result.ok) {
        retry.add(candidate.id);
        setFailures((current) => ({ ...current, [candidate.id]: result.error || t.deleteFailed }));
      }
      setProgress({ done, failed, total: rows.length });
      if (result.ok) dropRow(candidate.hostId, candidate.path);
    }
    if (removed.length) onRemoved?.(removed);
    if (!mounted.current) return;
    submitted = true;
    summarize();
    setSelected(retry);
    setProgress(undefined);
    setRowState({});
    setConfirmRows([]);
    setView("list");
  };

  const close = (): void => {
    if (!busy) onClose?.();
  };
  useFocusScope(dialog, {
    kind: "modal",
    enabled: !inline,
    focusKey: view,
    onEscape: () => {
      if (view === "confirm") setView("list");
      else if (view === "stop") setView("confirm");
      else close();
    },
  });

  const totalHosts = hosts?.length ?? 0;
  const scanning = scanningNow;
  const lastScan = Math.max(0, ...Object.values(scans).map((scan) => scan.scannedAt));
  const offlineScans = Object.values(scans).filter((scan) => scan.state === "offline");
  const hostErrorNotices: Notice[] = Object.values(scans).flatMap((scan) => [
    ...(scan.state !== "offline" && scan.error ? [{ tone: "danger" as const, text: t.hostError(scan.hostName, scan.error) }] : []),
    ...scan.repoErrors.map((error) => ({ tone: "danger" as const, text: t.repoError(scan.hostName, error.repo, error.message) })),
  ]);
  const repoOptions = useMemo(() => {
    const seen = new Map<string, string>();
    for (const candidate of candidates) {
      if (filters.hostId && candidate.hostId !== filters.hostId) continue;
      const key = repoKey(candidate);
      if (!seen.has(key)) seen.set(key, hosts && hosts.length > 1 ? `${candidate.repoName} · ${candidate.hostName}` : candidate.repoName);
    }
    const locale = localeTag(language);
    return [...seen].sort((left, right) => left[1].localeCompare(right[1], locale));
  }, [candidates, filters.hostId, hosts, language]);
  const multipleHosts = (hosts?.length ?? 0) > 1;
  const showSizes = Object.keys(sizes).length > 0;
  const allBulkSelected = bulkIds.length > 0 && bulkIds.every((id) => selected.has(id));

  const panel = (
    <section
      className={`wtc-dialog${inline ? " wtc-dialog--inline" : ""}`}
      tabIndex={-1}
      {...(inline ? { "aria-label": t.title } : { role: "dialog", "aria-modal": true, "aria-labelledby": "wtc-title" })}
      ref={dialog}
      data-block-command-palette={(inline && view !== "list") || undefined}
      onKeyDown={(event) => {
        // Keep page-local shortcuts (e.g. Settings search) behind the modal.
        if (!inline && (event.metaKey || event.ctrlKey)) event.stopPropagation();
      }}
    >
      {view === "list" ? (
        <>
          <header className="wtc-header">
            <div className="wtc-header__title">
              {inline ? <h3>{t.title}</h3> : <h2 id="wtc-title">{t.title}</h2>}
              <p role="status">{scanning ? t.scanning(totalHosts - pending.size, totalHosts) : lastScan ? t.updated(relativeTime(lastScan, now, language)) : ""}</p>
            </div>
            <div className="wtc-header__actions">
              <button type="button" onClick={() => void scanAll({ force: true })} disabled={scanning || submitting}>{t.refresh}</button>
              {inline && onExpandDialog && expandDialogLabel ? (
                <button ref={expandButtonRef} type="button" onClick={onExpandDialog}>{expandDialogLabel}</button>
              ) : null}
              {!inline ? <button type="button" className="wtc-icon" aria-label={t.close} title={t.close} onClick={close}><Glyph name="close" /></button> : null}
            </div>
          </header>
          {listError || hostErrorNotices.length || notices.length ? (
            <div className="wtc-notices">
              {listError ? <p className="wtc-notice wtc-notice--danger" role="alert">{listError}</p> : null}
              {[...notices, ...hostErrorNotices].map((notice, index) => (
                <p key={`${index}-${notice.text}`} className={`wtc-notice wtc-notice--${notice.tone}`} role={notice.tone === "danger" ? "alert" : undefined}>{notice.text}</p>
              ))}
            </div>
          ) : null}
          <Toolbar t={t} filters={filters} setFilters={setFilters} sort={sort} setSort={setSort} hosts={hosts ?? []} repoOptions={repoOptions}
            sizing={sizing} onScanSizes={() => void scanSizes()} canScanSizes={visible.some((candidate) => !candidate.missing)} />
          <div className="wtc-selectbar">
            <label className="wtc-selectbar__all">
              <input type="checkbox" aria-label={t.selectAll(bulkIds.length)} title={t.selectAll(bulkIds.length)} disabled={!bulkIds.length}
                checked={allBulkSelected} onChange={() => setSelected((current) => {
                  const next = new Set(current);
                  for (const id of bulkIds) if (allBulkSelected) next.delete(id); else next.add(id);
                  return next;
                })} />
              <span>{t.selected(selectedRows.length)} · {t.showing(visible.length, candidates.length)}</span>
            </label>
            {hasActiveCleanupFilters(filters) ? <button type="button" onClick={() => setFilters(defaultCleanupFilters())}>{t.clearFilters}</button> : null}
            <button type="button" className="wtc-danger" disabled={!selectedRows.length || scanning || submitting} onClick={() => openConfirm(selectedRows.map((candidate) => candidate.id))}>{t.deleteSelected(selectedRows.length)}</button>
          </div>
          <ul className="wtc-rows" aria-label={t.title} aria-busy={scanning}>
            {visible.map((candidate) => (
              <Row key={candidate.id} candidate={candidate} t={t} language={language} now={now} multipleHosts={multipleHosts}
                selected={selected.has(candidate.id) && !runningJob(candidate)} expanded={expanded.has(candidate.id)} phase={listPhase(rowState[candidate.id])}
                job={runningJob(candidate)} failure={failures[candidate.id]}
                removable={!scanning && !submitting}
                size={showSizes ? formatSize(sizes[candidate.id]) : undefined}
                onToggle={() => setSelected((current) => toggle(current, candidate.id))}
                onExpand={() => setExpanded((current) => toggle(current, candidate.id))}
                onIgnore={() => void ignoreRow(candidate)}
                onRestore={() => void restoreRow(candidate)}
                onRemove={() => {
                  setSelected(new Set([candidate.id]));
                  openConfirm([candidate.id]);
                }}
                {...(onOpenDirectory ? { onOpen: () => { onClose?.(); onOpenDirectory(candidate.hostId, candidate.path); } } : {})} />
            ))}
            {scanning && !candidates.length ? [0, 1, 2].map((index) => <li key={`skeleton-${index}`} className="wtc-row wtc-row--skeleton" aria-hidden="true"><span /><span /></li>) : null}
          </ul>
          {!scanning && !candidates.length && !listError ? (
            <div className="wtc-empty"><strong>{t.none}</strong><p>{t.noneHint}</p></div>
          ) : null}
          {candidates.length > 0 && !visible.length ? (
            <div className="wtc-empty"><strong>{t.noMatch}</strong><button type="button" onClick={() => setFilters(defaultCleanupFilters())}>{t.clearFilters}</button></div>
          ) : null}
          {offlineScans.length === 1 ? (
            <div className="wtc-offline-bar">
              <span className="wtc-offline-bar__dot" aria-hidden="true" />
              <span className="wtc-offline-bar__single">{t.hostOffline(offlineScans[0]!.hostName)}</span>
            </div>
          ) : offlineScans.length > 1 ? (
            <details className="wtc-offline-bar wtc-offline-bar--group">
              <summary className="wtc-offline-bar__summary">
                <span className="wtc-offline-bar__dot" aria-hidden="true" />
                <span className="wtc-offline-bar__title">{t.offlineSummary(offlineScans.length)}</span>
                <span className="wtc-offline-bar__hosts">
                  {offlineScans.map((scan) => <span key={scan.hostId} className="wtc-offline-bar__chip">{scan.hostName}</span>)}
                </span>
                <span className="wtc-offline-bar__chevron" aria-hidden="true"><Glyph name="down" /></span>
              </summary>
              <ul className="wtc-offline-bar__list">
                {offlineScans.map((scan) => <li key={scan.hostId}>{t.hostOffline(scan.hostName)}</li>)}
              </ul>
            </details>
          ) : null}
        </>
      ) : view === "stop" ? (
        <StopStep t={t} language={language} rows={stopRows} total={confirmRows.length} onBack={() => setView("confirm")} onConfirm={() => void runDeletion()} />
      ) : (
        <ConfirmStep t={t} language={language} rows={confirmRows} deleteBranch={deleteBranch} setDeleteBranch={setDeleteBranch} progress={progress} rowState={rowState} failures={failures}
          onBack={() => setView("list")} onConfirm={() => stopRows.length ? setView("stop") : void runDeletion()} />
      )}
    </section>
  );

  if (inline) return panel;
  return (
    <div className="wtc-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) close(); }}>
      {panel}
    </div>
  );
}

function Toolbar({ t, filters, setFilters, sort, setSort, hosts, repoOptions, sizing, onScanSizes, canScanSizes }: {
  t: Copy;
  filters: CleanupFilters;
  setFilters: React.Dispatch<React.SetStateAction<CleanupFilters>>;
  sort: SortKey;
  setSort(sort: SortKey): void;
  hosts: readonly WorktreeCleanupHost[];
  repoOptions: Array<[string, string]>;
  sizing: boolean;
  onScanSizes(): void;
  canScanSizes: boolean;
}): React.JSX.Element {
  const patch = <K extends keyof CleanupFilters>(key: K, value: CleanupFilters[K]): void => setFilters((current) => ({ ...current, [key]: value }));
  return (
    <div className="wtc-toolbar">
      <div className="wtc-toolbar__row">
        <input type="search" value={filters.query} placeholder={t.searchPlaceholder} aria-label={t.search} onChange={(event) => patch("query", event.target.value)} />
        {hosts.length > 1 ? (
          <select aria-label={t.host} value={filters.hostId} onChange={(event) => setFilters((current) => ({ ...current, hostId: event.target.value, repos: [] }))}>
            <option value="">{t.allHosts}</option>
            {hosts.map((host) => <option key={host.hostId} value={host.hostId}>{host.name}</option>)}
          </select>
        ) : null}
        <select aria-label={t.repo} value={filters.repos.length === 1 ? filters.repos[0] : filters.repos.length ? "__many" : ""} onChange={(event) => patch("repos", event.target.value && event.target.value !== "__many" ? [event.target.value] : [])}>
          <option value="">{t.allRepos}</option>
          {filters.repos.length > 1 ? <option value="__many">{filters.repos.length} × {t.repo}</option> : null}
          {repoOptions.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>
        <select aria-label={t.sort} value={sort} onChange={(event) => setSort(event.target.value as SortKey)}>
          {(Object.keys(t.sorts) as SortKey[]).map((key) => <option key={key} value={key}>{t.sorts[key]}</option>)}
        </select>
        <button type="button" onClick={onScanSizes} disabled={sizing || !canScanSizes}>{sizing ? t.scanningSizes : t.scanSizes}</button>
      </div>
      <div className="wtc-toolbar__row wtc-toolbar__row--filters">
        <select aria-label={t.git} value={filters.git[0] ?? ""} onChange={(event) => patch("git", event.target.value ? [event.target.value as GitState] : [])}>
          <option value="">{t.gitAny}</option>
          {(["clean", "dirty", "unpushed", "unknown"] as const).map((state) => <option key={state} value={state}>{t.gitStates[state]}</option>)}
        </select>
        <select aria-label={t.running} value={filters.running} onChange={(event) => patch("running", event.target.value as CleanupFilters["running"])}>
          <option value="any">{t.runningAny}</option>
          <option value="some">{t.runningSome}</option>
          <option value="none">{t.runningNone}</option>
        </select>
        <select aria-label={t.safety} value={filters.safety} onChange={(event) => patch("safety", event.target.value as CleanupFilters["safety"])}>
          <option value="any">{t.safetyAny}</option>
          <option value="safe">{t.safetySafe}</option>
          <option value="review">{t.safetyReview}</option>
          <option value="locked">{t.safetyLocked}</option>
        </select>
        <select aria-label={t.dismissed} value={filters.dismissed} onChange={(event) => patch("dismissed", event.target.value as CleanupFilters["dismissed"])}>
          <option value="any">{t.dismissedAny}</option>
          <option value="only">{t.dismissedOnly}</option>
          <option value="exclude">{t.dismissedExclude}</option>
        </select>
        <label className="wtc-toolbar__check">
          <input type="checkbox" checked={filters.nothingToLose} onChange={(event) => patch("nothingToLose", event.target.checked)} />
          {t.nothingToLose}
        </label>
      </div>
    </div>
  );
}

function CleanupSessionLabel({ session, language }: { session: WorktreeCleanupSession; language: Language }) {
  return <>{session.cloud ? <><CloudSessionBadge cloud={session.cloud} language={language} />{" "}</> : null}{sessionLabel(session, language)}</>;
}

function CleanupSessions({ sessions, language }: { sessions: readonly WorktreeCleanupSession[]; language: Language }) {
  return <>
    {sessions.map((session) => (
      <p key={session.id} className="wtc-confirm__session"><CleanupSessionLabel session={session} language={language} /></p>
    ))}
    {sessions.some((session) => session.cloud) ? <p className="wtc-confirm__loss">{cloudSessionCloseNote(language)}</p> : null}
  </>;
}

function Row({ candidate, t, language, now, multipleHosts, selected, expanded, job, phase, failure, size, removable, onToggle, onExpand, onIgnore, onRestore, onRemove, onOpen }: {
  candidate: WorktreeCleanupCandidate;
  t: Copy;
  language: Language;
  now: number;
  multipleHosts: boolean;
  selected: boolean;
  expanded: boolean;
  job?: WorktreeCleanupJob | undefined;
  phase?: "queued" | "deleting";
  failure?: string;
  size?: string;
  /** False while a scan runs: its answer would replace the row being confirmed. */
  removable: boolean;
  onToggle(): void;
  onExpand(): void;
  onIgnore(): void;
  onRestore(): void;
  onRemove(): void;
  onOpen?(): void;
}): React.JSX.Element {
  const deleting = Boolean(job || phase);
  const status = job ? deletionLabel(job, language) : phase === "queued" ? t.queuedRow : t.deletingRow;
  const selectable = isSelectable(candidate) && !deleting;
  const facts = candidateFacts(candidate, language);
  const label = multipleHosts ? `${candidate.name} · ${candidate.hostName}` : candidate.name;
  const dismissed = candidate.flags.includes("dismissed");
  const lastActive = relativeTime(candidate.lastActivityAt, now, language);
  return (
    <li className={`wtc-row${selected ? " wtc-row--selected" : ""}${deleting ? " wtc-row--busy" : ""}`} aria-label={label}>
      <div className="wtc-row__check">
        {deleting ? <span className="wtc-spinner" aria-label={status} />
          : selectable ? <input type="checkbox" checked={selected} aria-label={t.select(label)} onChange={onToggle} />
            : <span className="wtc-lock" role="img" aria-label={t.lockedRow} title={t.lockedRow}><Glyph name="lock" /></span>}
      </div>
      <div className="wtc-row__main">
        <div className="wtc-row__title">
          <strong>{candidate.name}</strong>
          <span>{candidate.repoName}</span>
          {multipleHosts ? <span>{candidate.hostName}</span> : null}
          {candidate.branch ? <code>{candidate.branch}</code> : <code>{t.detached}</code>}
        </div>
        <div className="wtc-row__facts">
          {deleting ? <span className="wtc-pill" role="status">{status}</span>
            : facts.map((fact, index) => {
              // candidateFacts lists sessions immediately after the flags. Identical session names are allowed.
              const session = candidate.running.sessions[index - candidate.flags.length];
              return (
                <span key={session?.id ?? fact.label} className={`wtc-pill wtc-pill--${fact.tone}`}>
                  {session?.cloud ? <CleanupSessionLabel session={session} language={language} /> : fact.label}
                </span>
              );
            })}
        </div>
        {candidate.running.sessions.some((session) => session.cloud) ? (
          <div className="wtc-confirm__loss" style={{ fontSize: 12, marginTop: 4 }}>{cloudSessionCloseNote(language)}</div>
        ) : null}
        {failure && !deleting ? <p className="wtc-row__failure" role="alert">{failure}</p> : null}
        {expanded ? <Details candidate={candidate} t={t} language={language} now={now} /> : null}
      </div>
      <div className="wtc-row__side">
        <div className="wtc-row__actions">
          {onOpen && !deleting && !candidate.missing ? <button type="button" className="wtc-icon" title={t.open} aria-label={`${t.open}：${label}`} onClick={onOpen}><Glyph name="open" /></button> : null}
          {dismissed
            ? <button type="button" className="wtc-icon" title={t.stopIgnoring} aria-label={t.stopIgnoringNamed(label)} onClick={onRestore} disabled={deleting}><Glyph name="eye" /></button>
            : <button type="button" className="wtc-icon" title={t.ignore} aria-label={t.ignoreNamed(label)} onClick={onIgnore} disabled={deleting}><Glyph name="eyeOff" /></button>}
          {selectable ? <button type="button" className="wtc-icon wtc-icon--danger" title={t.remove} aria-label={t.removeNamed(label)} onClick={onRemove} disabled={!removable}><Glyph name="trash" /></button> : null}
        </div>
        <span className="wtc-row__metric" title={t.lastActive(lastActive)}>{lastActive}</span>
        {size !== undefined ? <span className="wtc-row__metric" title={t.size(size)}>{size}</span> : null}
        <button type="button" className="wtc-icon" aria-expanded={expanded} aria-label={expanded ? t.collapse : t.expand} title={expanded ? t.collapse : t.expand} onClick={onExpand}><Glyph name={expanded ? "up" : "down"} /></button>
      </div>
    </li>
  );
}

function Details({ candidate, t, language, now }: { candidate: WorktreeCleanupCandidate; t: Copy; language: Language; now: number }): React.JSX.Element {
  const git = candidate.git;
  return (
    <dl className="wtc-details">
      <dt>{t.path}</dt>
      <dd><code>{candidate.path}</code>{candidate.realPath !== candidate.path ? <code>→ {candidate.realPath}</code> : null}</dd>
      <dt>{t.branchLabel}</dt>
      <dd>
        {branchLine(candidate, true, language) ?? t.detached}
        {git.upstream ? <span>{t.upstream(git.upstream, git.ahead, git.behind)}</span> : null}
      </dd>
      {git.changeSamples.length ? (
        <>
          <dt>{t.changes}</dt>
          <dd><ul>{git.changeSamples.map((change) => <li key={change.path}><code>{change.xy}</code> {change.path}</li>)}{git.changes > git.changeSamples.length ? <li>…</li> : null}</ul></dd>
        </>
      ) : null}
      {git.nested.length ? (
        <>
          <dt>{t.nested}</dt>
          <dd><ul>{git.nested.map((path) => <li key={path}><code>{path}</code></li>)}</ul></dd>
        </>
      ) : null}
      {candidate.running.sessions.length ? (
        <>
          <dt>{t.sessions}</dt>
          <dd><ul>{candidate.running.sessions.map((session) => (
            <li key={session.id}><CleanupSessionLabel session={session} language={language} /></li>
          ))}</ul></dd>
        </>
      ) : null}
      {lossLines(candidate, language).map((line) => <dd key={line} className="wtc-details__loss">{line}</dd>)}
      {candidate.createdAt ? <dd className="wtc-details__muted">{t.created(relativeTime(candidate.createdAt, now, language))}</dd> : null}
    </dl>
  );
}

function ConfirmStep({ t, language, rows, deleteBranch, setDeleteBranch, progress, rowState, failures, onBack, onConfirm }: {
  t: Copy;
  language: Language;
  rows: readonly WorktreeCleanupCandidate[];
  deleteBranch: boolean;
  setDeleteBranch(value: boolean): void;
  progress?: { done: number; failed: number; total: number };
  rowState: Record<string, RowPhase>;
  failures: Record<string, string>;
  onBack(): void;
  onConfirm(): void;
}): React.JSX.Element {
  const deleting = progress !== undefined;
  const risky = rows.filter(needsWorktreeCleanupForce).length;
  const finished = progress ? progress.done + progress.failed : 0;
  return (
    <>
      <header className="wtc-header">
        <div>
          <h2 id="wtc-title">{deleting ? t.deletingTitle(rows.length) : t.confirmTitle(rows.length)}</h2>
          <p>{deleting ? t.deletingHint : t.permanent}</p>
          {!deleting && risky ? <p className="wtc-header__danger">{t.risk(risky)}</p> : null}
        </div>
        {!deleting ? <button type="button" className="wtc-icon" aria-label={t.back} title={t.back} onClick={onBack}><Glyph name="close" /></button> : null}
      </header>
      {progress ? (
        <div className="wtc-progress" role="status">
          <span>{t.progress(progress.done, progress.total, progress.failed)}</span>
          <progress max={progress.total} value={finished} />
        </div>
      ) : null}
      <ul className="wtc-confirm">
        {rows.map((candidate) => {
          const lines = lossLines(candidate, language);
          const branch = branchLine(candidate, deleteBranch, language);
          const state = rowState[candidate.id];
          return (
            <li key={candidate.id} aria-label={candidate.name}>
              <div className="wtc-row__title">
                <strong>{candidate.name}</strong>
                <span>{candidate.repoName}</span>
                <span>{candidate.hostName}</span>
                {state === "done" ? <span className="wtc-pill wtc-pill--ready">{t.deletedRow}</span>
                  : state ? <span className="wtc-pill wtc-pill--danger">{state === "queued" ? t.queuedRow : t.deletingRow}</span> : null}
              </div>
              {failures[candidate.id] ? <p className="wtc-row__failure" role="alert">{failures[candidate.id]}</p> : null}
              {lines.map((line) => <p key={line} className="wtc-confirm__loss">{line}</p>)}
              <CleanupSessions sessions={candidate.running.sessions} language={language} />
              {branch ? <p className="wtc-confirm__branch">{branch}</p> : null}
              <p className="wtc-confirm__path"><code>{candidate.path}</code></p>
            </li>
          );
        })}
      </ul>
      <footer className="wtc-footer">
        <label className="wtc-footer__option" title={t.deleteBranchHint}>
          <input type="checkbox" checked={deleteBranch} disabled={deleting} onChange={(event) => setDeleteBranch(event.target.checked)} />
          <span>{t.deleteBranch}<small>{t.deleteBranchHint}</small></span>
        </label>
        <button type="button" onClick={onBack} disabled={deleting}>{t.cancel}</button>
        <button type="button" className="wtc-danger" onClick={onConfirm} disabled={deleting || !rows.length}>{t.confirmDelete}</button>
      </footer>
    </>
  );
}

function StopStep({ t, language, rows, total, onBack, onConfirm }: {
  t: Copy;
  language: Language;
  rows: readonly WorktreeCleanupCandidate[];
  total: number;
  onBack(): void;
  onConfirm(): void;
}): React.JSX.Element {
  const localSessions = rows.flatMap((candidate) => candidate.running.sessions).filter((session) => !session.cloud);
  const agents = localSessions.filter((session) => session.agent).length;
  return (
    <>
      <header className="wtc-header">
        <div>
          <h2 id="wtc-title">{t.stopTitle}</h2>
          <p>{t.stopCount(total)}</p>
          {localSessions.length > 0 ? (
            <p className="wtc-header__danger">{agents === 0 ? t.stopSessions : agents === 1 ? t.stopAgentsOne : t.stopAgentsMany}</p>
          ) : null}
        </div>
      </header>
      <ul className="wtc-confirm">
        {rows.map((candidate) => (
          <li key={candidate.id} aria-label={candidate.name}>
            <div className="wtc-row__title"><strong>{candidate.name}</strong><span>{candidate.repoName}</span><span>{candidate.hostName}</span></div>
            <CleanupSessions sessions={candidate.running.sessions} language={language} />
          </li>
        ))}
      </ul>
      <footer className="wtc-footer">
        <span />
        <button type="button" onClick={onBack}>{t.back}</button>
        <button type="button" className="wtc-danger" onClick={onConfirm}>{t.confirmDelete}</button>
      </footer>
    </>
  );
}
