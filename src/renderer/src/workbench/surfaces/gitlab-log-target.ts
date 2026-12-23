import { isPathInsideOrEqual } from "../../../../shared/orca/file-access/cross-platform-path";
import type { Language, RemoteGitStatus } from "../../../../shared/contracts";
import type { CodePopoutLogSource, GitLabLogTarget } from "../../../../shared/surface-workbench";

function sameDirectory(left?: string, right?: string): boolean {
  return Boolean(left?.startsWith("/") && right?.startsWith("/") && left.replace(/\/+$/u, "") === right.replace(/\/+$/u, ""));
}

/** A subdirectory belongs to the returned Git root only if Git inspected that session's cwd.
 * A different worktree or a nested repository can share a path prefix. */
export function popoutGitLabLogTarget(
  source: CodePopoutLogSource | undefined, hostId: string, repositoryPath?: string, status?: RemoteGitStatus | null,
): GitLabLogTarget | undefined {
  if (!source || source.hostId !== hostId || !repositoryPath?.startsWith("/") || !isPathInsideOrEqual(repositoryPath, source.directory)) return;
  const root = sameDirectory(source.directory, status?.directory) ? status?.repositoryPath : source.directory;
  if (!sameDirectory(root, repositoryPath)) return;
  return { sessionId: source.sessionId, hostId, repositoryPath, sourceDirectory: source.directory };
}

interface LiveSession { hostId: string; directory?: string; connectionId?: string }

/** The owner window validates the session again as it pastes. A cwd change needs a matching
 * inspected Git root; never fall back to whichever session the owner window is showing. */
export function resolveGitLabLogSession(
  target: GitLabLogTarget, session: LiveSession | undefined, status: RemoteGitStatus | undefined, language: Language,
): string {
  const directory = session?.directory;
  const knownRepository = sameDirectory(directory, status?.directory)
    ? sameDirectory(status?.repositoryPath, target.repositoryPath)
    : sameDirectory(directory, target.sourceDirectory) || sameDirectory(directory, target.repositoryPath);
  if (session?.connectionId && session.hostId === target.hostId && knownRepository
    && isPathInsideOrEqual(target.repositoryPath, target.sourceDirectory)) return target.sessionId;
  throw new Error(language === "zh-CN"
    ? "来源会话已断开，或当前目录与日志仓库无法对应。请从来源会话重新打开日志。"
    : "The source session disconnected or its directory no longer matches the log repository. Reopen the log from that session.");
}
