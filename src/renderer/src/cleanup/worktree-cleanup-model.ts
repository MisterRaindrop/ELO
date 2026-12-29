/*
 * The browse model follows Orca's workspace cleanup dialog (https://github.com/stablyai/orca):
 * src/renderer/src/components/workspace-cleanup/query (facets, matchers, the git state and its
 * order, the default sort by last activity, oldest first), candidate-list/workspace-cleanup-
 * candidate-labels.ts and -row-data.ts (what each fact is called and how it is toned), and
 * browse/workspace-cleanup-selection-model.ts. Moshi's facets are the ones its data has: location
 * (host, repository), git, running sessions, safety, ignored, and "nothing left to lose".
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
import type { Language } from "../../../shared/contracts";
import { localeTag } from "../locale";
import {
  hasWorktreeCleanupLock,
  isWorktreeCleanupBulkSelectable,
  needsWorktreeCleanupReview,
  type WorktreeCleanupCandidate,
  type WorktreeCleanupFlag,
} from "../../../shared/worktree-cleanup";

export type GitState = "clean" | "dirty" | "unpushed" | "unknown";
export type Presence = "any" | "some" | "none";
export type TriState = "any" | "only" | "exclude";
export type Safety = "any" | "safe" | "review" | "locked";
export type SortKey = "activity-asc" | "activity-desc" | "name" | "repo" | "size";

export interface CleanupFilters {
  query: string;
  /** "" for every host. */
  hostId: string;
  /** Repository keys (`repoKey`); empty for every repository. */
  repos: string[];
  git: GitState[];
  running: Presence;
  safety: Safety;
  dismissed: TriState;
  /** Orca's "Nothing left to lose". */
  nothingToLose: boolean;
}

export function defaultCleanupFilters(): CleanupFilters {
  return { query: "", hostId: "", repos: [], git: [], running: "any", safety: "any", dismissed: "any", nothingToLose: false };
}

export function hasActiveCleanupFilters(filters: CleanupFilters): boolean {
  const base = defaultCleanupFilters();
  return filters.query.trim() !== "" || filters.hostId !== base.hostId || filters.repos.length > 0 || filters.git.length > 0
    || filters.running !== base.running || filters.safety !== base.safety || filters.dismissed !== base.dismissed || filters.nothingToLose;
}

export function repoKey(candidate: Pick<WorktreeCleanupCandidate, "hostId" | "repo">): string {
  return `${candidate.hostId}\u0000${candidate.repo}`;
}

/** Unpushed outranks unknown: a lost commit is worse than an unreadable status (Orca). */
export function gitState(candidate: WorktreeCleanupCandidate): GitState {
  if (candidate.flags.includes("unpushed-commits") || candidate.flags.includes("detached-commits")) return "unpushed";
  if (candidate.missing) return "clean";
  if (candidate.flags.includes("git-status-error") || candidate.flags.includes("unknown-base") || !candidate.git.checked) return "unknown";
  return candidate.git.clean === false ? "dirty" : "clean";
}

export function hasRunningWork(candidate: WorktreeCleanupCandidate): boolean {
  return candidate.running.sessions.length > 0 || candidate.running.tmux.length > 0;
}

/** Verified, nothing at risk, nothing running, no chat left behind: deleting it loses nothing. */
export function isNothingToLose(candidate: WorktreeCleanupCandidate): boolean {
  return (candidate.missing || candidate.git.checked)
    && candidate.flags.every((flag) => flag === "dismissed")
    && !hasRunningWork(candidate)
    && candidate.running.stoppedChats === 0;
}

export function isSelectable(candidate: WorktreeCleanupCandidate): boolean {
  return !hasWorktreeCleanupLock(candidate);
}

function matchesPresence(filter: Presence, value: boolean): boolean {
  return filter === "any" || (filter === "some" ? value : !value);
}

function matchesTriState(filter: TriState, value: boolean): boolean {
  return filter === "any" || (filter === "only" ? value : !value);
}

export function searchText(candidate: WorktreeCleanupCandidate): string {
  return [candidate.name, candidate.repoName, candidate.branch, candidate.path, candidate.hostName].filter(Boolean).join(" ").toLowerCase();
}

export function matchesCleanupFilters(candidate: WorktreeCleanupCandidate, filters: CleanupFilters): boolean {
  const query = filters.query.trim().toLowerCase();
  if (query && !searchText(candidate).includes(query)) return false;
  if (filters.hostId && candidate.hostId !== filters.hostId) return false;
  if (filters.repos.length > 0 && !filters.repos.includes(repoKey(candidate))) return false;
  if (filters.git.length > 0 && !filters.git.includes(gitState(candidate))) return false;
  if (!matchesPresence(filters.running, hasRunningWork(candidate))) return false;
  if (!matchesTriState(filters.dismissed, candidate.flags.includes("dismissed"))) return false;
  if (filters.nothingToLose && !isNothingToLose(candidate)) return false;
  switch (filters.safety) {
    case "safe": return isWorktreeCleanupBulkSelectable(candidate);
    case "review": return !hasWorktreeCleanupLock(candidate) && needsWorktreeCleanupReview(candidate);
    case "locked": return hasWorktreeCleanupLock(candidate);
    default: return true;
  }
}

export function sortCleanupCandidates(
  candidates: readonly WorktreeCleanupCandidate[],
  sort: SortKey,
  sizes: Readonly<Record<string, number | null>> = {},
  language?: Language,
): WorktreeCleanupCandidate[] {
  const locale = localeTag(language);
  const activity = (candidate: WorktreeCleanupCandidate): number => candidate.lastActivityAt ?? 0;
  const name = (left: WorktreeCleanupCandidate, right: WorktreeCleanupCandidate): number =>
    left.name.localeCompare(right.name, locale) || left.hostName.localeCompare(right.hostName, locale) || left.path.localeCompare(right.path);
  return [...candidates].sort((left, right) => {
    switch (sort) {
      case "activity-desc": return activity(right) - activity(left) || name(left, right);
      case "name": return name(left, right);
      case "repo": return left.repoName.localeCompare(right.repoName, locale) || name(left, right);
      case "size": return (sizes[right.id] ?? -1) - (sizes[left.id] ?? -1) || name(left, right);
      default: return activity(left) - activity(right) || name(left, right);
    }
  });
}

export function scopeRepos(candidates: readonly WorktreeCleanupCandidate[], scope: { hostId: string; directory?: string }): string[] {
  const directory = scope.directory?.replace(/\/+$/u, "");
  if (!directory) return [];
  const within = (path: string, root: string): boolean => path === root || path.startsWith(`${root}/`);
  return [...new Set(candidates
    .filter((candidate) => candidate.hostId === scope.hostId
      && (within(directory, candidate.repo) || within(directory, candidate.path) || within(directory, candidate.realPath)))
    .map(repoKey))];
}

export type Tone = "ready" | "review" | "danger" | "neutral";

export interface Fact {
  label: string;
  tone: Tone;
}

const copy = {
  "zh-CN": {
    locked: (reason?: string) => reason ? `已被 git 锁定（${reason}）` : "已被 git 锁定",
    hostOffline: "远程未连接",
    gitError: "无法验证 Git 状态",
    detached: (count?: number) => count ? `游离 HEAD 上有 ${count} 个提交不在任何分支上` : "游离 HEAD 上的提交无法确认",
    nested: "里面还有别的 worktree",
    bot: "Bot 对话正在使用",
    unreadable: "路径不是 UTF-8",
    protectedPath: "受保护的目录（根目录、主目录或符号链接）",
    tooMany: "文件太多，无法核对确认之后的变化",
    dirty: (count: number) => `未提交的更改：${count}`,
    unpushed: (count: number | null) => count ? `未推送的提交：${count}` : "未推送的提交",
    unknownBase: "无法验证未推送提交",
    ignoredNamed: (names: string) => `Git 忽略的文件：${names}`,
    ignoredUnchecked: "未完整检查 Git 忽略的文件",
    ignored: "Git 忽略的本地文件",
    submodules: "含子模块",
    tmux: (names: string) => `正在运行的终端进程（tmux：${names}）`,
    tmuxUnknown: "终端状态未知",
    dismissed: "已忽略",
    landed: (base: string) => `已合入 ${base}`,
    noUnpushed: "没有未推送提交",
    missing: "目录已不存在",
    nothing: "没有可丢失的内容",
    session: (name: string, agent?: string, state?: string) => `会话：${name}${agent ? `（${agent}${state ? ` ${state}` : ""}）` : ""}`,
    state: { working: "工作中", waiting: "等你操作", idle: "空闲" } as Record<string, string>,
    stoppedChats: (count: number) => `已停止的聊天：${count}`,
  },
  en: {
    locked: (reason?: string) => reason ? `Locked by git (${reason})` : "Locked by git",
    hostOffline: "Remote not connected",
    gitError: "Git status could not be verified",
    detached: (count?: number) => count ? `${count} commits on a detached HEAD, on no branch` : "Commits on a detached HEAD could not be checked",
    nested: "Contains another worktree",
    bot: "Used by a Bot conversation",
    unreadable: "Path is not UTF-8",
    protectedPath: "Protected directory (root, home or a symlink)",
    tooMany: "Too many files to check for changes after confirmation",
    dirty: (count: number) => `Uncommitted changes: ${count}`,
    unpushed: (count: number | null) => count ? `Unpushed commits: ${count}` : "Unpushed commits",
    unknownBase: "Could not verify unpushed commits",
    ignoredNamed: (names: string) => `Ignored files: ${names}`,
    ignoredUnchecked: "Ignored files not fully checked",
    ignored: "Ignored local files",
    submodules: "Has submodules",
    tmux: (names: string) => `Running terminal process (tmux: ${names})`,
    tmuxUnknown: "Terminal liveness unknown",
    dismissed: "Ignored",
    landed: (base: string) => `In ${base}`,
    noUnpushed: "No unpushed commits",
    missing: "Directory is gone",
    nothing: "Nothing left to lose",
    session: (name: string, agent?: string, state?: string) => `Session: ${name}${agent ? ` (${agent}${state ? ` ${state}` : ""})` : ""}`,
    state: { working: "working", waiting: "waiting on you", idle: "idle" } as Record<string, string>,
    stoppedChats: (count: number) => `Stopped chats: ${count}`,
  },
} as const;

const agentName = (agent?: string): string | undefined => {
  if (!agent) return undefined;
  const lower = agent.toLowerCase();
  return lower.includes("claude") ? "Claude" : lower.includes("codex") ? "Codex" : agent;
};

export function flagLabel(candidate: WorktreeCleanupCandidate, flag: WorktreeCleanupFlag, language: Language): string {
  const t = copy[language];
  switch (flag) {
    case "locked": return t.locked(candidate.lockedReason || undefined);
    case "host-offline": return t.hostOffline;
    case "git-status-error": return t.gitError;
    case "detached-commits": return t.detached(candidate.git.detachedCommits);
    case "contains-worktree": return t.nested;
    case "bot-in-use": return t.bot;
    case "path-unreadable": return t.unreadable;
    case "protected-path": return t.protectedPath;
    case "too-many-files": return t.tooMany;
    case "dirty-files": return t.dirty(candidate.git.changes);
    case "unpushed-commits": return t.unpushed(candidate.git.unpushed);
    case "unknown-base": return t.unknownBase;
    case "ignored-files": {
      const files = candidate.git.ignoredFiles;
      if (files?.samples.length) return t.ignoredNamed(files.samples.join(", ") + (files.count > files.samples.length ? " …" : ""));
      return files && !files.complete ? t.ignoredUnchecked : t.ignored;
    }
    case "submodules": return t.submodules;
    case "unmanaged-tmux": return t.tmux(candidate.running.tmux.join(", "));
    case "tmux-unknown": return t.tmuxUnknown;
    case "dismissed": return t.dismissed;
  }
}

function flagTone(flag: WorktreeCleanupFlag): Tone {
  if (flag === "git-status-error" || flag === "unknown-base" || flag === "detached-commits" || flag === "host-offline" || flag === "tmux-unknown") return "danger";
  if (flag === "dismissed" || flag === "locked" || flag === "bot-in-use" || flag === "path-unreadable" || flag === "contains-worktree" || flag === "protected-path" || flag === "too-many-files") return "neutral";
  return "review";
}

export function sessionLabel(session: WorktreeCleanupCandidate["running"]["sessions"][number], language: Language): string {
  const t = copy[language];
  return t.session(session.name, agentName(session.agent), session.state ? t.state[session.state] : undefined);
}

/** The pills a row shows, risks first (Orca's fact statuses), then what is running, then good news. */
export function candidateFacts(candidate: WorktreeCleanupCandidate, language: Language): Fact[] {
  const t = copy[language];
  const facts: Fact[] = candidate.flags.map((flag) => ({ label: flagLabel(candidate, flag, language), tone: flagTone(flag) }));
  for (const session of candidate.running.sessions) facts.push({ label: sessionLabel(session, language), tone: session.state === "working" || session.state === "waiting" ? "review" : "neutral" });
  if (candidate.running.stoppedChats > 0) facts.push({ label: t.stoppedChats(candidate.running.stoppedChats), tone: "neutral" });
  if (candidate.missing) facts.push({ label: t.missing, tone: "neutral" });
  if (candidate.git.landedIn) facts.push({ label: t.landed(candidate.git.landedIn), tone: "ready" });
  else if (candidate.git.checked && candidate.git.unpushed === 0) facts.push({ label: t.noUnpushed, tone: "ready" });
  if (isNothingToLose(candidate)) facts.push({ label: t.nothing, tone: "ready" });
  return facts;
}

/** What the confirm step lists for a row: everything its deletion loses, in words. */
export function lossLines(candidate: WorktreeCleanupCandidate, language: Language): string[] {
  const zh = language === "zh-CN";
  const lines: string[] = [];
  const git = candidate.git;
  if (git.changes > 0) {
    const sample = git.changeSamples.slice(0, 5).map((change) => change.path).join(", ");
    lines.push(zh ? `${git.changes} 个未提交的更改会丢失：${sample}${git.changes > 5 ? " …" : ""}` : `${git.changes} uncommitted changes will be lost: ${sample}${git.changes > 5 ? " …" : ""}`);
  }
  if (git.ignoredFiles && (git.ignoredFiles.count > 0 || !git.ignoredFiles.complete)) {
    const names = git.ignoredFiles.samples.join(", ");
    lines.push(git.ignoredFiles.count > 0
      ? zh ? `${git.ignoredFiles.count} 个 Git 忽略的本地文件只在这里：${names}${git.ignoredFiles.count > git.ignoredFiles.samples.length ? " …" : ""}` : `${git.ignoredFiles.count} ignored local files exist only here: ${names}`
      : zh ? "Git 忽略的文件没能完整检查，可能还有只在这里的文件" : "Ignored files were not fully checked; some may exist only here");
    if (git.ignoredFiles.count > 0 && !git.ignoredFiles.complete) lines.push(zh ? "Git 忽略的文件没能完整检查，可能还有更多" : "Ignored files were not fully checked; there may be more");
  }
  if (candidate.flags.includes("unpushed-commits")) {
    lines.push(zh ? `${git.unpushed ?? "若干"} 个提交不在任何远程上（分支会保留，提交不会丢）` : `${git.unpushed ?? "Some"} commits are on no remote (the branch is kept, so they are not lost)`);
  }
  if (candidate.flags.includes("unknown-base")) lines.push(zh ? "无法确认提交是否都已推送（分支会保留）" : "Whether every commit was pushed could not be checked (the branch is kept)");
  if (git.submodules) lines.push(zh ? "含子模块：子模块里没推送的内容会一起删除" : "Has submodules: anything unpushed in them is deleted too");
  if (git.regenerable?.count) {
    const names = git.regenerable.samples.join(", ") + (git.regenerable.count > git.regenerable.samples.length ? " …" : "");
    lines.push(zh ? `可重新生成的依赖和缓存目录不做比较，会一起删除：${names}` : `Dependency and cache directories are not compared and go too: ${names}`);
  }
  if (candidate.running.tmux.length > 0) {
    lines.push(zh ? `tmux 会话 ${candidate.running.tmux.join("、")} 有窗格在这里，ELO 不会结束它；目录删除后，里面的程序会失去工作目录`
      : `tmux session ${candidate.running.tmux.join(", ")} has a pane here and is left running; its programs lose their working directory`);
  }
  if (candidate.flags.includes("tmux-unknown")) lines.push(zh ? "无法读取主机上的 tmux 会话，不知道是否还有程序在这里运行" : "tmux on the host could not be read; programs may still run here");
  if (candidate.running.stoppedChats > 0) lines.push(zh ? `${candidate.running.stoppedChats} 个已停止的聊天会从 ELO 一并移除` : `${candidate.running.stoppedChats} stopped ${candidate.running.stoppedChats === 1 ? "chat" : "chats"} will also be removed from ELO`);
  return lines;
}

export function branchLine(candidate: WorktreeCleanupCandidate, deleteBranch: boolean, language: Language): string | undefined {
  const zh = language === "zh-CN";
  if (!candidate.branch) return undefined;
  if (!deleteBranch) return zh ? `分支 ${candidate.branch} 会保留` : `Branch ${candidate.branch} is kept`;
  if (candidate.branchFate === "delete") {
    return candidate.git.landedIn
      ? zh ? `分支 ${candidate.branch} 会一起删除（已合入 ${candidate.git.landedIn}）` : `Branch ${candidate.branch} is deleted too (it is in ${candidate.git.landedIn})`
      : zh ? `分支 ${candidate.branch} 会一起删除（提交都在远程上）` : `Branch ${candidate.branch} is deleted too (every commit is on a remote)`;
  }
  return zh ? `分支 ${candidate.branch} 会保留（有提交不在主分支或远程上）` : `Branch ${candidate.branch} is kept (it has commits on no base branch or remote)`;
}

export function relativeTime(at: number | undefined, now: number, language: Language): string {
  const zh = language === "zh-CN";
  if (!at) return zh ? "从未" : "Never";
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return zh ? "刚刚" : "Just now";
  if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return zh ? `${hours} 小时前` : `${hours}h ago`;
  const days = Math.floor(hours / 24);
  return zh ? `${days} 天前` : `${days}d ago`;
}

export function formatSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
