import { parseScanAnswer } from "./worktree-cleanup-protocol";
import { worktreeCleanupScript } from "./worktree-cleanup-script";

const SECONDS = 90;

/**
 * What `git worktree remove --force` would delete besides the worktree's own files, in words;
 * undefined when nothing. For a rollback, which happens while the failed run still holds the worktree
 * and so cannot go through the deletions. What could not be checked counts as something.
 */
export async function worktreeBystanders(
  run: (argv: readonly string[], options: { stdin: string; timeoutMs: number }) => Promise<{ stdout: string }>,
  repo: string,
  path: string,
): Promise<string | undefined> {
  const unchecked = "Moshi could not check what else the worktree contains";
  const worktree = await run(["python3", "-I", "-B", "-c", worktreeCleanupScript], {
    stdin: JSON.stringify({ v: 1, op: "scan", seconds: SECONDS, dirs: [repo], only: path, checkNested: true, submoduleCommits: true }),
    timeoutMs: (SECONDS + 20) * 1000,
  }).then(({ stdout }) => parseScanAnswer(stdout).worktrees[0]).catch(() => undefined);
  // Without a status (a damaged index, no time left) the scan did not get to everything asked below.
  if (!worktree || worktree.status?.ok === false) return unchecked;
  const nested = worktree.nested[0] ?? (worktree.nestedBlocker?.code === "nested" ? worktree.nestedBlocker.path : undefined);
  if (nested !== undefined) return `The worktree contains another repository: ${nested}`;
  if (worktree.nestedBlocker?.code === "mount") return `The worktree contains a mounted directory: ${worktree.nestedBlocker.path ?? ""}`;
  if (worktree.nestedBlocker?.code === "undeletable") return `The worktree contains files of another user: ${worktree.nestedBlocker.path ?? ""}`;
  if (worktree.nestedBlocker || worktree.protected) return unchecked;
  if (worktree.submodules && worktree.submoduleCommits !== 0) return "A submodule in the worktree may have commits that exist nowhere else";
  return undefined;
}
