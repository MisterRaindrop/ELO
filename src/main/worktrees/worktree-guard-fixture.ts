import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { onTestFinished } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { setWorktreeGuard, WORKTREE_DELETING, type WorktreeDiscard } from "./worktree-guard";

const noDiscard = async (): Promise<void> => { throw new Error("not expected here"); };

/** Until the test ends: `path` is being deleted. Answers every directory asked about, with its host. */
export function deletingWorktree(path: string): Array<[host: HostRecord | undefined, directory: string]> {
  const asked: Array<[HostRecord | undefined, string]> = [];
  const deleting = (host: HostRecord | undefined, directory: string) => {
    asked.push([host, directory]);
    return directory === path;
  };
  setWorktreeGuard({
    deleting,
    hold: (host, directory) => {
      if (deleting(host, directory)) throw new Error(WORKTREE_DELETING);
      return () => undefined;
    },
    discard: noDiscard,
  });
  onTestFinished(() => setWorktreeGuard(undefined));
  return asked;
}

/** Until the test ends: the directories a deletion is kept out of right now. */
export function heldWorktrees(): string[] {
  const held: string[] = [];
  setWorktreeGuard({
    deleting: () => false,
    hold: (_host, directory) => {
      held.push(directory);
      return () => { held.splice(held.indexOf(directory), 1); };
    },
    discard: noDiscard,
  });
  onTestFinished(() => setWorktreeGuard(undefined));
  return held;
}

/**
 * Until the test ends: git alone deletes what is asked for, without the checks the deletions' own tests
 * cover. Answers every request, with its host.
 */
export function gitDiscards(): Array<[host: HostRecord | undefined, request: WorktreeDiscard]> {
  const requests: Array<[HostRecord | undefined, WorktreeDiscard]> = [];
  setWorktreeGuard({
    deleting: () => false,
    hold: () => () => undefined,
    discard: async (host, request) => {
      requests.push([host, request]);
      await promisify(execFile)("git", ["-C", request.repo, "worktree", "remove", ...(request.force ? ["--force"] : []), request.path]);
    },
  });
  onTestFinished(() => setWorktreeGuard(undefined));
  return requests;
}
