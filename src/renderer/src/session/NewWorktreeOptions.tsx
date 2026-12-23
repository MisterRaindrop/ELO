// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// The new-session page's options for a new worktree, after Orca's create dialog: the start-from
// picker (a local branch, a remote branch fetched first, or a commit SHA) and the task name the
// branch is derived from, with an explicit branch name under 高级 (docs/site/content/docs/model/
// worktrees.mdx, "Start-from picker" and "Naming the branch").
import { useState } from "react";
import type { Language } from "../../../shared/contracts";
import { branchFromTask, checkBranchName, WORKTREE_BRANCH_PREFIX, type WorktreeRepoSettings } from "../../../shared/worktrees";
import { MenuItem } from "./new-session-menu";
import { MultiRepoPicker, type MultiRepoDiscoveryItem } from "./MultiRepoPicker";
import "./new-worktree.css";

export type WorktreeStart = { kind: "head" } | { kind: "local" | "remote"; ref: string } | { kind: "commit"; sha: string };

const copy = {
  "zh-CN": {
    startFrom: "新分支从这里开始",
    filter: "筛选分支",
    local: "本地分支",
    current: "当前分支",
    remote: "远程分支（会先取回最新的）",
    noRemote: "没有远程分支",
    commit: "提交",
    commitPlaceholder: "提交哈希（至少 4 位）",
    useCommit: "用这个提交",
    badCommit: "提交要写成 4 到 64 位的十六进制哈希",
    more: (count: number) => `还有 ${count} 个，输入名字筛选`,
    task: "任务名",
    taskPlaceholder: "比如：修复登录",
    taskHint: "分支名从任务名生成；留空就用 moshi/ 加一串随机字符。",
    branchWillBe: (branch: string) => `分支：${branch}`,
    noBranch: "任务名里没有能用作分支名的字",
    advanced: "高级",
    branch: "分支名",
    branchPlaceholder: "feature/my-branch",
    branchHint: "填了就用这个分支名，不再从任务名生成；已存在的分支不能用。",
    setup: "先运行设置脚本",
    setupHint: "在新会话的终端里先运行这个仓库的设置脚本，成功后再启动",
    shared: (names: string) => `共享目录：${names}`,
    afterStart: (agent: string) => `${agent} 要等启动后才能收第一条消息：先运行设置脚本时，不能同时写第一条消息。`,
    unconfirmed: "这个仓库的 worktree 设置是在这台主机改地址或账号之前保存的，确认之前这次不会用（共享目录和设置脚本都不会用）。",
    settingsHint: "在侧栏仓库的菜单里改「worktree 设置…」",
  },
  en: {
    startFrom: "Start the new branch from",
    filter: "Filter branches",
    local: "Local branches",
    current: "Current branch",
    remote: "Remote branches (fetched first)",
    noRemote: "No remote branches",
    commit: "Commit",
    commitPlaceholder: "Commit hash (4 or more digits)",
    useCommit: "Use this commit",
    badCommit: "A commit is 4 to 64 hexadecimal digits",
    more: (count: number) => `${count} more; type to filter`,
    task: "Task name",
    taskPlaceholder: "For example: fix the login",
    taskHint: "The branch name comes from the task name; empty, it is moshi/ and a random id.",
    branchWillBe: (branch: string) => `Branch: ${branch}`,
    noBranch: "Nothing in the task name can be used for a branch",
    advanced: "Advanced",
    branch: "Branch name",
    branchPlaceholder: "feature/my-branch",
    branchHint: "Used as typed instead of the task name's; an existing branch cannot be used.",
    setup: "Run the setup script first",
    setupHint: "The repository's setup script runs in the new session's terminal first; the session starts once it succeeded",
    shared: (names: string) => `Shared directories: ${names}`,
    afterStart: (agent: string) => `${agent} takes its first message only once it is up: with the setup script first, leave the first message empty.`,
    unconfirmed: "This repository's worktree settings were saved before this host's address or user changed; until you confirm them they are not used (no shared directories, no setup script).",
    settingsHint: "Change them with Worktree settings… in the repository's sidebar menu",
  },
} as const;

const SHOWN = 30;
export const COMMIT_PATTERN = /^[0-9a-f]{4,64}$/u;

/** What the start-from button says. */
export function startLabel(start: WorktreeStart, currentBranch: string | undefined): string {
  if (start.kind === "local") return start.ref.slice("refs/heads/".length);
  if (start.kind === "remote") return start.ref.slice("refs/remotes/".length);
  if (start.kind === "commit") return start.sha.slice(0, 10);
  return currentBranch ?? "HEAD";
}

/** The start-from menu: local branches, remote branches, or a commit typed in. */
export function StartFromMenu({ language, branches, currentBranch, start, onPick }: {
  language: Language;
  /** `refs/heads/…` and `refs/remotes/…`, as the directory's repository lists them. */
  branches: readonly string[];
  currentBranch?: string;
  start: WorktreeStart;
  onPick(start: WorktreeStart): void;
}): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const [filter, setFilter] = useState("");
  const [commit, setCommit] = useState(start.kind === "commit" ? start.sha : "");
  const query = filter.trim().toLowerCase();
  const matches = (name: string): boolean => !query || name.toLowerCase().includes(query);
  const local = branches.filter((ref) => ref.startsWith("refs/heads/")).map((ref) => ref.slice("refs/heads/".length)).filter(matches);
  const remote = branches.filter((ref) => ref.startsWith("refs/remotes/")).map((ref) => ref.slice("refs/remotes/".length)).filter(matches);
  const typed = commit.trim().toLowerCase();
  const commitValid = COMMIT_PATTERN.test(typed);
  const checkedLocal = start.kind === "local" ? start.ref.slice("refs/heads/".length) : start.kind === "head" ? currentBranch : undefined;
  return (
    <>
      <div className="new-session__menu-heading">{t.startFrom}</div>
      {branches.length > 8 ? (
        <input className="new-session__menu-input" aria-label={t.filter} placeholder={t.filter} value={filter} onChange={(event) => setFilter(event.target.value)} />
      ) : null}
      <div className="new-session__menu-heading">{t.local}</div>
      {local.slice(0, SHOWN).map((branch) => (
        <MenuItem key={`l:${branch}`} checked={branch === checkedLocal} sub={branch === currentBranch ? t.current : undefined}
          onSelect={() => onPick(branch === currentBranch ? { kind: "head" } : { kind: "local", ref: `refs/heads/${branch}` })}>
          <span className="new-session__mono">{branch}</span>
        </MenuItem>
      ))}
      {local.length > SHOWN ? <div className="new-session__menu-note">{t.more(local.length - SHOWN)}</div> : null}
      <hr />
      <div className="new-session__menu-heading">{t.remote}</div>
      {remote.length ? remote.slice(0, SHOWN).map((branch) => (
        <MenuItem key={`r:${branch}`} checked={start.kind === "remote" && start.ref === `refs/remotes/${branch}`} onSelect={() => onPick({ kind: "remote", ref: `refs/remotes/${branch}` })}>
          <span className="new-session__mono">{branch}</span>
        </MenuItem>
      )) : <div className="new-session__menu-note">{t.noRemote}</div>}
      {remote.length > SHOWN ? <div className="new-session__menu-note">{t.more(remote.length - SHOWN)}</div> : null}
      <hr />
      <form
        className="new-session__menu-commit"
        onSubmit={(event) => {
          event.preventDefault();
          if (commitValid) onPick({ kind: "commit", sha: typed });
        }}
      >
        <label>
          <span className="new-session__menu-heading">{t.commit}</span>
          <input className="new-session__menu-input new-session__mono" value={commit} placeholder={t.commitPlaceholder} aria-invalid={Boolean(typed) && !commitValid}
            onChange={(event) => setCommit(event.target.value)} />
        </label>
        <button type="submit" className="new-session__small-button" disabled={!commitValid}>{t.useCommit}</button>
        {typed && !commitValid ? <div className="new-session__menu-note new-session__menu-note--error">{t.badCommit}</div> : null}
      </form>
    </>
  );
}

/** The branch a new worktree gets from what is typed: the explicit name, the task's, or `moshi/…`. */
export function plannedBranch(taskName: string, branchName: string, language: Language = "zh-CN"): { branch: string; error?: string } {
  if (branchName.trim()) {
    const error = checkBranchName(branchName.trim());
    return { branch: branchName.trim(), ...(error ? { error } : {}) };
  }
  if (taskName.trim()) {
    const branch = branchFromTask(taskName);
    return branch ? { branch } : { branch: `${WORKTREE_BRANCH_PREFIX}…`, error: copy[language === "en" ? "en" : "zh-CN"].noBranch };
  }
  return { branch: `${WORKTREE_BRANCH_PREFIX}…` };
}

/** The worktree's name menu: task name, the branch it gives, 高级 branch name, and the repository's setup. */
export function WorktreeNameMenu({ language, taskName, branchName, onTaskName, onBranchName, settings, runSetup, onRunSetup, afterStartAgent, multiRepos, selectedRepoPaths, onSelectedRepoPathsChange, onImportCodeWorkspace, onDone }: {
  language: Language;
  taskName: string;
  branchName: string;
  onTaskName(value: string): void;
  onBranchName(value: string): void;
  /** The repository's worktree settings, when read. */
  settings?: Pick<WorktreeRepoSettings, "sharedDirectories" | "setupScript" | "needsConfirmation">;
  runSetup: boolean;
  onRunSetup(value: boolean): void;
  /** The chosen Agent takes its first message only once it is up (its label), and one is written. */
  afterStartAgent?: string;
  /** Discovered repositories for a multi-repo project; renders MultiRepoPicker when multiple repos are present. */
  multiRepos?: readonly MultiRepoDiscoveryItem[];
  selectedRepoPaths?: readonly string[];
  onSelectedRepoPathsChange?(paths: string[]): void;
  onImportCodeWorkspace?(): void | Promise<void>;
  onDone(): void;
}): React.JSX.Element {
  const t = copy[language === "en" ? "en" : "zh-CN"];
  const [advanced, setAdvanced] = useState(Boolean(branchName));
  const planned = plannedBranch(taskName, branchName, language);
  const error = planned.error;
  const usable = settings && !settings.needsConfirmation ? settings : undefined;
  const enter = (event: React.KeyboardEvent): void => {
    if (event.key === "Enter" && !event.metaKey && !event.ctrlKey) {
      event.preventDefault();
      onDone();
    }
  };
  return (
    <>
      <label>
        <span className="new-session__menu-heading">{t.task}</span>
        <input autoFocus className="new-session__menu-input" maxLength={200} value={taskName} placeholder={t.taskPlaceholder} onChange={(event) => onTaskName(event.target.value)} onKeyDown={enter} />
      </label>
      <div className={`new-session__menu-note${error ? " new-session__menu-note--error" : ""}`}>
        {error ?? t.branchWillBe(planned.branch)}
        {!taskName.trim() && !branchName.trim() ? <><br />{t.taskHint}</> : null}
      </div>
      <button type="button" className="new-session__menu-disclosure" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>{advanced ? "▾" : "▸"} {t.advanced}</button>
      {advanced ? (
        <>
          <label>
            <span className="new-session__menu-heading">{t.branch}</span>
            <input className="new-session__menu-input new-session__mono" maxLength={200} value={branchName} placeholder={t.branchPlaceholder} aria-invalid={Boolean(branchName.trim() && planned.error)}
              onChange={(event) => onBranchName(event.target.value)} onKeyDown={enter} />
          </label>
          <div className="new-session__menu-note">{t.branchHint}</div>
        </>
      ) : null}
      {settings?.setupScript || settings?.sharedDirectories.length ? <hr /> : null}
      {settings?.needsConfirmation && (settings.setupScript || settings.sharedDirectories.length) ? <div className="new-session__menu-note new-session__menu-note--error">{t.unconfirmed}</div> : null}
      {usable?.setupScript ? (
        <label className="new-session__menu-check" title={t.setupHint}>
          <input type="checkbox" checked={runSetup} onChange={(event) => onRunSetup(event.target.checked)} />
          <span>{t.setup}</span>
        </label>
      ) : null}
      {usable?.setupScript && runSetup && afterStartAgent ? <div className="new-session__menu-note new-session__menu-note--error">{t.afterStart(afterStartAgent)}</div> : null}
      {usable?.sharedDirectories.length ? <div className="new-session__menu-note">{t.shared(usable.sharedDirectories.join("、"))}</div> : null}
      {settings?.setupScript || settings?.sharedDirectories.length ? <div className="new-session__menu-note">{t.settingsHint}</div> : null}
      {multiRepos && multiRepos.length > 1 ? (
        <>
          <hr />
          <MultiRepoPicker
            repositories={multiRepos}
            selectedPaths={selectedRepoPaths}
            onChange={onSelectedRepoPathsChange}
            onImportCodeWorkspace={onImportCodeWorkspace}
            language={language}
          />
        </>
      ) : null}
    </>
  );
}
