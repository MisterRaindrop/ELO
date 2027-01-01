import { onTestFinished } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { setWorktreeGuard, WORKTREE_DELETING } from "./worktree-guard";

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
  });
  onTestFinished(() => setWorktreeGuard(undefined));
  return held;
}
