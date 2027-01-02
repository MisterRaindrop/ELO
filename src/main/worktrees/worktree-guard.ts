import type { HostRecord } from "../../shared/contracts";

/** A worktree to delete for a caller that cannot show the user what goes along. */
export interface WorktreeDiscard {
  /** A directory of its repository. */
  repo: string;
  path: string;
  /** Gives up its uncommitted files, as git's --force does, and nothing else. */
  force?: boolean;
}

/** What is being deleted, as the deletions' owner knows it. `host` absent: this Mac. */
export interface WorktreeGuard {
  deleting(host: HostRecord | undefined, directory: string): boolean;
  /** Throws when it is being deleted; otherwise a deletion is refused until the answer is called. */
  hold(host: HostRecord | undefined, directory: string): () => void;
  /** Throws with the reason when something would be lost or interrupted with the worktree. */
  discard(host: HostRecord | undefined, request: WorktreeDiscard): Promise<void>;
}

export const WORKTREE_DELETING = "这个 worktree 正在删除，不能在里面启动新的工作";

let guard: WorktreeGuard | undefined;

/** Sessions, chats, Bots and Autopilot are built before the deletions are, so they ask through here. */
export function setWorktreeGuard(next: WorktreeGuard | undefined): void {
  guard = next;
}

export function isWorktreeDeleting(host: HostRecord | undefined, directory: string | undefined): boolean {
  return directory !== undefined && guard?.deleting(host, directory) === true;
}

/** Before something starts in `directory` that takes no time to show up where a deletion looks. */
export function assertWorktreeFree(host: HostRecord | undefined, directory: string | undefined): void {
  if (isWorktreeDeleting(host, directory)) throw new Error(WORKTREE_DELETING);
}

/** Keeps a deletion out of `directory` until the answer is called: work is starting or going on there that no list shows. */
export function holdWorktree(host: HostRecord | undefined, directory: string | undefined): () => void {
  return guard && directory !== undefined ? guard.hold(host, directory) : () => undefined;
}

export async function startInWorktree<T>(host: HostRecord | undefined, directory: string | undefined, work: () => Promise<T>): Promise<T> {
  const release = holdWorktree(host, directory);
  try {
    return await work();
  } finally {
    release();
  }
}

/** The one way to delete a worktree for the phone, the CLI, Bots and Autopilot. Its branch is kept. */
export async function discardWorktree(host: HostRecord | undefined, request: WorktreeDiscard): Promise<void> {
  if (!guard) throw new Error("ELO 还在启动，请稍后再删除 worktree");
  await guard.discard(host, request);
}
