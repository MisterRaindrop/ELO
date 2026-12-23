import type { Language } from "../../../shared/contracts";
import { hasWorktreeCleanupLock, worktreeCleanupChannels, type WorktreeCleanupCandidate, type WorktreeCleanupRemoveResult } from "../../../shared/worktree-cleanup";
import { lossLines } from "../cleanup/worktree-cleanup-model";
import type { WorktreeDeleteTarget } from "./WorktreeDeleteDialog";
import type { WorktreeInvoke } from "./useWorktreeOverviews";

/** Undefined means a fresh, explicit review is required; never remove on uncertain evidence. */
export async function deleteCleanWorktree(invoke: WorktreeInvoke, target: WorktreeDeleteTarget, language: Language, sessionCwds?: Record<string, string>): Promise<WorktreeCleanupRemoveResult | undefined> {
  try {
    const candidate = await invoke<WorktreeCleanupCandidate>(worktreeCleanupChannels.inspect, { hostId: target.hostId, repo: target.repo, path: target.path, sessionCwds });
    if (hasWorktreeCleanupLock(candidate) || lossLines(candidate, language).length > 0 || !candidate.git.checked || candidate.git.clean !== true || candidate.git.changes > 0 || (candidate.git.unpushed ?? 0) > 0) return undefined;
    const result = await invoke<WorktreeCleanupRemoveResult>(worktreeCleanupChannels.remove, { id: candidate.id, token: candidate.token, acknowledged: true, endSessions: candidate.running.sessions.length > 0, deleteBranch: true, hostId: target.hostId, sessionCwds });
    return result.ok ? result : undefined;
  } catch {
    return undefined;
  }
}
