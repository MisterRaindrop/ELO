import type { WorktreeJobs } from "../cleanup/worktree-jobs";
import type { Language } from "../../../shared/contracts";
import { hasWorktreeCleanupLock, needsWorktreeCleanupReview, worktreeCleanupChannels, type WorktreeCleanupCandidate, isWorktreeCleanupAccepted, type WorktreeCleanupRemoveAnswer } from "../../../shared/worktree-cleanup";
import type { WorktreeDeleteTarget } from "./WorktreeDeleteDialog";
import type { WorktreeInvoke } from "./useWorktreeOverviews";

/** Undefined means a fresh, explicit review is required; never remove on uncertain evidence. */
export async function deleteCleanWorktree(invoke: WorktreeInvoke, target: WorktreeDeleteTarget, _language: Language, sessionCwds?: Record<string, string>, jobs?: WorktreeJobs | null): Promise<WorktreeCleanupRemoveAnswer | undefined> {
  try {
    const candidate = await invoke<WorktreeCleanupCandidate>(worktreeCleanupChannels.inspect, { hostId: target.hostId, repo: target.repo, path: target.path, sessionCwds });
    const hasAtRiskIgnored = Boolean(candidate.git.ignoredFiles && (candidate.git.ignoredFiles.count > 0 || !candidate.git.ignoredFiles.complete));
    const hasUnpushed = !candidate.git.landedIn && (candidate.git.unpushed ?? 0) > 0;
    if (
      hasWorktreeCleanupLock(candidate)
      || needsWorktreeCleanupReview(candidate)
      || !candidate.git.checked
      || candidate.git.clean !== true
      || candidate.git.changes > 0
      || hasUnpushed
      || hasAtRiskIgnored
      || candidate.git.submodules
      || candidate.running.tmux.length > 0
    ) return undefined;
    const send = () => invoke<WorktreeCleanupRemoveAnswer>(worktreeCleanupChannels.remove, { id: candidate.id, token: candidate.token, acknowledged: true, endSessions: candidate.running.sessions.length > 0, deleteBranch: true, hostId: target.hostId, sessionCwds });
    const result = jobs ? await jobs.submit(candidate, send) : await send();
    return isWorktreeCleanupAccepted(result) || result.ok ? result : undefined;
  } catch {
    return undefined;
  }
}
