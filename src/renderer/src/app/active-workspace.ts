import type { RemoteGitStatus } from "../../../shared/contracts";
import { getRuntimePathBasename } from "../../../shared/orca/file-access/cross-platform-path";
import type { WorktreeOverview } from "../../../shared/worktrees";
import { normalizeDirectory } from "../session/projects";

/** A host can have many repositories. Never borrow a branch from another checkout, even
 * when it shares the same repository or the directory is a prefix of the current path. */
export function workspaceCheckout(
  cwd: string,
  overview?: WorktreeOverview,
  status?: Pick<RemoteGitStatus, "directory" | "repositoryPath" | "branch">,
) {
  const directory = normalizeDirectory(cwd);
  if (!directory) return {};
  const indexed = overview?.directories[directory];
  const checkout = indexed?.worktree ?? directory;
  const cachedRoot = normalizeDirectory(status?.repositoryPath);
  const matches = cachedRoot === checkout || (!indexed && normalizeDirectory(status?.directory) === directory);
  const repository = indexed?.repo ?? (matches && cachedRoot ? cachedRoot : directory);
  const repo = getRuntimePathBasename(repository);
  for (const candidate of overview?.repos ?? []) {
    if (indexed && candidate.path !== indexed.repo) continue;
    const entry = candidate.worktrees.find((tree) => tree.path === checkout);
    if (entry) {
      // The overview can explicitly report a detached HEAD. Do not resurrect a cached branch.
      return { repo: getRuntimePathBasename(candidate.path), branch: entry.branch, matches };
    }
  }
  return { repo, branch: matches ? status?.branch : undefined, matches };
}
