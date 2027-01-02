/*
 * Worktree cleanup follows Orca's workspace cleanup (https://github.com/stablyai/orca):
 * src/shared/workspace-cleanup/workspace-cleanup.ts (the evidence a candidate carries, which facts
 * keep it out of a bulk delete and which need the user's review, the ignore fingerprint) and
 * src/shared/worktree/removal/at-risk-local-files.ts. Moshi has no workspace catalog: a candidate is
 * a linked git worktree of a repository one of Moshi's projects is in, on one host.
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

/** The window's only: they run git on hosts and delete directories (never in the phone's registry). */
export const worktreeCleanupChannels = {
  hosts: "worktree-cleanup:hosts",
  scan: "worktree-cleanup:scan",
  /** One worktree's evidence, for the sidebar's 删除 worktree confirmation: WorktreeCleanupInspectInput. */
  inspect: "worktree-cleanup:inspect",
  sizes: "worktree-cleanup:sizes",
  remove: "worktree-cleanup:remove",
  ignore: "worktree-cleanup:ignore",
  restore: "worktree-cleanup:restore",
  ignored: "worktree-cleanup:ignored",
  /** Deletions under way, and ended ones no window has taken note of yet: WorktreeCleanupJob[]. */
  jobs: "worktree-cleanup:jobs",
  /** A window took note of ended deletions: { operationIds }. They are not listed again. */
  jobsSeen: "worktree-cleanup:jobs-seen",
  /** 设置 › 删除方式: WorktreeDeletionMode. */
  deletionMode: "worktree-cleanup:deletion-mode",
  /** { mode }; answers the mode there is now. */
  setDeletionMode: "worktree-cleanup:set-deletion-mode",
} as const;

/** Main process to windows: a WorktreeCleanupJob, each time it changes. */
export const worktreeCleanupJobChanged = "worktree-cleanup:job-changed";

/**
 * How a worktree is deleted, after the same checks in every mode. `wait`: the request is answered when
 * the files are gone. `background`: it is answered at once. `fast`: also at once, and a worktree Moshi
 * made on this computer is moved out of its place first, its files deleted after; others go as in `background`.
 */
export const worktreeDeletionModes = ["wait", "background", "fast"] as const;
export type WorktreeDeletionMode = typeof worktreeDeletionModes[number];
export const isWorktreeDeletionMode = (value: unknown): value is WorktreeDeletionMode => (worktreeDeletionModes as readonly unknown[]).includes(value);

/** Bump when what goes into a fingerprint changes: older ignores then stop matching. */
export const WORKTREE_CLEANUP_CLASSIFIER_VERSION = 1;

/**
 * What a scan found about a worktree that matters for deleting it. Two kinds:
 *
 * - locks (`WORKTREE_CLEANUP_LOCKS`): the row cannot be deleted from here at all — its state could
 *   not be verified, or deleting would lose what the user cannot be shown (commits only on a
 *   detached HEAD, another worktree inside it);
 * - review facts: deletable, but only when the user ticks the row themselves and confirms with the
 *   evidence in front of them; never part of 全选.
 */
export type WorktreeCleanupFlag =
  /** `git worktree lock`: someone asked git to keep it. */
  | "locked"
  /** The host is not connected; the row is from an earlier scan. */
  | "host-offline"
  /** git status could not be read (or the scan ran out of time). */
  | "git-status-error"
  /** A detached HEAD with commits on no branch, tag or remote: removing the worktree loses them. */
  | "detached-commits"
  /** Another worktree lies inside this one; a forced removal would take it along. */
  | "contains-worktree"
  /** A Bot conversation still works in it (Moshi's own worktree directory on this Mac). */
  | "bot-in-use"
  /** Its path is not valid UTF-8; Moshi will not hand it back to git. */
  | "path-unreadable"
  /** `/`, the home directory or a directory above it, or a symlink: never removed from here. */
  | "protected-path"
  /** More changed or at-risk files than a confirmation can cover: a later edit could go unnoticed. */
  | "too-many-files"
  | "dirty-files"
  | "unpushed-commits"
  /** `rev-list --not --remotes` failed: whether commits exist elsewhere is unknown. */
  | "unknown-base"
  | "ignored-files"
  /**
   * Submodules initialized at some point, also ones deinitialized since: their unpushed work cannot be
   * checked and goes with a forced removal.
   */
  | "submodules"
  /** A tmux session Moshi does not manage has a pane in it. */
  | "unmanaged-tmux"
  /** tmux on the host could not be listed, so such panes are unknown. */
  | "tmux-unknown"
  /** The user chose 忽略 for this state of the worktree. */
  | "dismissed";

export const WORKTREE_CLEANUP_LOCKS: ReadonlySet<WorktreeCleanupFlag> = new Set<WorktreeCleanupFlag>([
  "locked",
  "host-offline",
  "git-status-error",
  "detached-commits",
  "contains-worktree",
  "bot-in-use",
  "path-unreadable",
  "protected-path",
  "too-many-files",
  // A running tmux server that cannot be read may have panes here: not deletable until it can be.
  "tmux-unknown",
]);

/** Facts the user must see and confirm; 全选 leaves such rows out. */
export const WORKTREE_CLEANUP_REVIEW_FLAGS: ReadonlySet<WorktreeCleanupFlag> = new Set<WorktreeCleanupFlag>([
  "dirty-files",
  "unpushed-commits",
  "unknown-base",
  "ignored-files",
  "submodules",
  "unmanaged-tmux",
]);

/** git refuses these without --force; Moshi passes it only for a row the user confirmed with them. */
export const WORKTREE_CLEANUP_FORCE_FLAGS: ReadonlySet<WorktreeCleanupFlag> = new Set<WorktreeCleanupFlag>([
  "dirty-files",
  "submodules",
]);

export interface WorktreeCleanupIgnoredFiles {
  /** Ignored files or whole ignored directories holding content the main checkout lacks. */
  count: number;
  /** A few notable worktree-relative paths, `.env*` first; directories end in `/`. */
  samples: string[];
  /** False when a time or size cap or a failure cut the check short, so more may be at risk. */
  complete: boolean;
}

export interface WorktreeCleanupChange {
  /** Two status letters as `git status --short` shows them ("??" untracked). */
  xy: string;
  path: string;
}

/** A Moshi session (or structured chat) working in the worktree; deleting ends it first. */
export interface WorktreeCleanupSession {
  id: string;
  kind: "tmux" | "daemon" | "shell" | "chat";
  name: string;
  /** "claude" / "codex" when an Agent runs in it. */
  agent?: string;
  /** From the Agent's hook (or the chat's own status). */
  state?: "working" | "waiting" | "idle";
  /** Present when this terminal hosts a managed cloud session (closing only ends the local PTY). */
  cloud?: import("./cloud-sessions").CloudSessionRef;
}

export interface WorktreeCleanupCandidate {
  /** Host-qualified: the same path on two hosts is two rows. */
  id: string;
  /** Changes with every scan of the host; a deletion must name the scan the user looked at. */
  token: string;
  hostId: string;
  hostName: string;
  /** The repository's main checkout (its git directory for a bare repository). */
  repo: string;
  repoName: string;
  /** As `git worktree list` gives it. */
  path: string;
  /** With symlinks resolved on the host. */
  realPath: string;
  name: string;
  /** Short branch name; absent on a detached HEAD. */
  branch?: string;
  head?: string;
  /** The directory is gone; deleting only prunes git's record of it. */
  missing: boolean;
  lockedReason?: string;
  /** Newest of the worktree's index, HEAD reflog and directory times (ms). */
  lastActivityAt?: number;
  createdAt?: number;
  git: {
    /** git status was read. */
    checked: boolean;
    clean: boolean | null;
    changes: number;
    changeSamples: WorktreeCleanupChange[];
    upstream?: string;
    ahead: number | null;
    behind: number | null;
    /** Commits on HEAD no remote ref has; null when that could not be read. */
    unpushed: number | null;
    /** The base branch (`main`, `origin/main`) that already contains HEAD. */
    landedIn?: string;
    detachedCommits?: number;
    ignoredFiles: WorktreeCleanupIgnoredFiles | null;
    /** Ignored package-manager and cache directories (node_modules, .venv…): not compared, but deleted too. */
    regenerable?: { count: number; samples: string[] };
    submodules: boolean;
    /** Paths of other worktrees inside this one. */
    nested: string[];
  };
  /**
   * What happens to the branch when 同时删除已合并的分支 is on: deleted only when every commit is in
   * the base branch or on a remote ref, kept otherwise.
   */
  branchFate: "delete" | "keep" | "none";
  running: {
    /** Moshi's own sessions and running chats in it; deleting ends them first. */
    sessions: WorktreeCleanupSession[];
    /** tmux sessions Moshi does not manage with a pane in it; never ended, only listed. */
    tmux: string[];
    /** Structured chats in it whose Agent has stopped: they cannot go on there afterwards. */
    stoppedChats: number;
  };
  flags: WorktreeCleanupFlag[];
  fingerprint: string;
}

export interface WorktreeCleanupHost {
  hostId: string;
  name: string;
  connected: boolean;
}

export interface WorktreeCleanupHostScan {
  hostId: string;
  hostName: string;
  scannedAt: number;
  /** offline: not connected (candidates, if any, are from an earlier scan); error: the scan failed. */
  state: "ok" | "offline" | "error";
  /** Why, in plain Chinese. */
  error?: string;
  /** Repositories git could not list worktrees for. */
  repoErrors: Array<{ repo: string; message: string }>;
  candidates: WorktreeCleanupCandidate[];
}

export interface WorktreeCleanupScanInput {
  hostId: string;
  /** Where the window's shells say they are (shell integration), by session id. */
  sessionCwds?: Record<string, string>;
  /** The sidebar's project directories on this host. */
  directories?: string[];
}

/** The sidebar's 删除 worktree: one linked worktree of a repository, looked at fresh. */
export interface WorktreeCleanupInspectInput {
  hostId: string;
  /** The repository's main checkout. */
  repo: string;
  /** The worktree, as `git worktree list` gives it. */
  path: string;
  sessionCwds?: Record<string, string>;
}

export interface WorktreeCleanupRemoveInput {
  id: string;
  token: string;
  /** The user saw this row's review facts and confirmed them. */
  acknowledged: boolean;
  /** The user agreed to end the Moshi sessions working in it. */
  endSessions: boolean;
  /** 同时删除已合并的分支. */
  deleteBranch: boolean;
  sessionCwds?: Record<string, string>;
  /** The row's host: the sidebar reads that host's worktrees again after a removal. */
  hostId?: string;
}

export interface WorktreeCleanupRemoveResult {
  id: string;
  ok: boolean;
  /** Why not, in plain Chinese. */
  error?: string;
  /** The row changed since it was confirmed: a fresh scan shows what is there now. */
  stale?: boolean;
  /** Sessions ended before the removal. */
  endedSessions: string[];
  /** Structured chats forgotten from ELO once the worktree was removed. */
  removedChats?: string[];
  branch?: { name: string; outcome: "deleted" | "kept"; reason?: string };
}

/** `remove`'s answer once the deletion runs in the background: its jobs tell how it goes. */
export interface WorktreeCleanupAccepted {
  id: string;
  accepted: true;
  operationId: string;
}

/** With background deletion off, or a request refused at once, the answer is the result itself. */
export type WorktreeCleanupRemoveAnswer = WorktreeCleanupRemoveResult | WorktreeCleanupAccepted;

export const isWorktreeCleanupAccepted = (answer: WorktreeCleanupRemoveAnswer): answer is WorktreeCleanupAccepted => "accepted" in answer;

/**
 * pending → checking → removing → completed or failed. `unknown`: the host went away while it was
 * removing; the worktree is looked for once the host answers again, and never removed a second time.
 */
export type WorktreeCleanupJobState = "pending" | "checking" | "removing" | "unknown" | "completed" | "failed";

export interface WorktreeCleanupJob {
  operationId: string;
  /** The cleanup row it was started from. */
  id: string;
  hostId: string;
  /** The repository's main checkout. */
  repo: string;
  path: string;
  name: string;
  branch?: string;
  state: WorktreeCleanupJobState;
  startedAt: number;
  /** Once completed or failed. */
  result?: WorktreeCleanupRemoveResult;
  /** Whoever asked waits for the result itself (a phone, the CLI): no window has to say how it ended. */
  answered?: true;
}

export const isWorktreeCleanupJobActive = (job: Pick<WorktreeCleanupJob, "state">): boolean => job.state !== "completed" && job.state !== "failed";

export interface WorktreeCleanupIgnoreEntry {
  hostId: string;
  path: string;
  fingerprint: string;
  ignoredAt: number;
}

export function hasWorktreeCleanupLock(candidate: Pick<WorktreeCleanupCandidate, "flags">): boolean {
  return candidate.flags.some((flag) => WORKTREE_CLEANUP_LOCKS.has(flag));
}

/** Rows the user must confirm with their evidence shown; ignored files never make git refuse, but go. */
export function needsWorktreeCleanupReview(candidate: Pick<WorktreeCleanupCandidate, "flags">): boolean {
  return candidate.flags.some((flag) => WORKTREE_CLEANUP_REVIEW_FLAGS.has(flag));
}

export function needsWorktreeCleanupForce(candidate: Pick<WorktreeCleanupCandidate, "flags">): boolean {
  return candidate.flags.some((flag) => WORKTREE_CLEANUP_FORCE_FLAGS.has(flag));
}

/**
 * 全选 takes only rows with nothing to review: verified, nothing at risk, not ignored. A row whose
 * only extra is a Moshi session is in: ending it is confirmed in its own step (Orca's agent stop).
 */
export function isWorktreeCleanupBulkSelectable(candidate: Pick<WorktreeCleanupCandidate, "flags">): boolean {
  return !hasWorktreeCleanupLock(candidate) && !needsWorktreeCleanupReview(candidate) && !candidate.flags.includes("dismissed");
}

/** Orca's: a changed branch, HEAD, status or day of activity brings an ignored row back. */
export function worktreeCleanupFingerprint(input: {
  branch?: string;
  head?: string;
  clean: boolean | null;
  lastActivityAt?: number;
}): string {
  const day = Math.floor((input.lastActivityAt ?? 0) / (24 * 60 * 60 * 1000));
  return [
    WORKTREE_CLEANUP_CLASSIFIER_VERSION,
    input.branch ?? "",
    input.head ?? "",
    input.clean === null ? "unknown" : input.clean ? "clean" : "dirty",
    day,
  ].join("|");
}
