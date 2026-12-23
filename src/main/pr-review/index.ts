import type { AppSnapshot, HostRecord } from "../../shared/contracts";
import type { TurnFileEdit } from "../../shared/chat-turn-activity";
import type { PrWatchTarget } from "../../shared/pr-review";
import type { GitHubForge } from "../connectors/github-forge";
import type { GitLabClient } from "../connectors/gitlab-client";
import type { RemoteCommandRunner } from "../remote";
import type { GitHubCliService } from "../workbench/git-actions/GitHubCliService";
import type { LineAttributionService } from "./LineAttributionService";
import type { PrWatchPollReading } from "./PrWatchService";

export {
  LineAttributionService,
  applyMicroHunks,
  normalizeRanges,
  parseUnifiedDiffHunks,
  type DiffMicroHunk,
  type LineAttributionMeta,
  type LineAttributionServiceOptions,
} from "./LineAttributionService";
export {
  ReviewGuideService,
  extractJsonObject,
  parseReviewGuideJson,
  type ReviewGuideServiceOptions,
} from "./ReviewGuideService";
export {
  PrWatchService,
  buildPrWatchAgentPrompt,
  type PrWatchPollReading,
  type PrWatchServiceOptions,
  type PrWatchStructuredChatPort,
} from "./PrWatchService";

/**
 * Creates a forge snapshot reader for PrWatchService that supports both GitHub
 * (combining GitHubForge + GitHubCliService mergeability/headSha/logs) and GitLab.
 */
export function createPrWatchSnapshotReader(deps: {
  findHost: (hostId: string) => Promise<HostRecord | undefined>;
  githubForge?: () => Pick<GitHubForge, "snapshot"> | undefined;
  githubCli: Pick<GitHubCliService, "pullRequest" | "brokenCheckDetails">;
  gitlab?: () => Pick<GitLabClient, "snapshot"> | undefined;
}): (target: PrWatchTarget) => Promise<PrWatchPollReading> {
  return async (target) => {
    if (target.forge === "gitlab") {
      const gitlab = deps.gitlab?.();
      if (!gitlab) throw new Error("GitLab 连接器尚未就绪。");
      const snapshot = await gitlab.snapshot(target.prUrl);
      return { snapshot };
    }

    const forge = deps.githubForge?.();
    const host = await deps.findHost(target.hostId);
    const [forgeSnap, cliLookup] = await Promise.all([
      forge ? forge.snapshot(target.prUrl, null) : Promise.resolve(undefined),
      host ? deps.githubCli.pullRequest(host, target.repositoryPath, { threads: false }).catch(() => undefined) : Promise.resolve(undefined),
    ]);

    const cliPr = cliLookup?.kind === "found" ? cliLookup.pullRequest : undefined;
    const hasMergeConflict = cliPr
      ? cliPr.mergeable === "CONFLICTING" || cliPr.mergeStateStatus === "DIRTY"
      : false;

    let failedCheckLog: string | undefined;
    if (host && cliPr && forgeSnap && forgeSnap.failures.length > 0) {
      const details = await deps.githubCli.brokenCheckDetails(host, target.repositoryPath, cliPr).catch(() => []);
      const logs = details
        .filter((d) => d.logTail)
        .map((d) => `[${d.check.name}]\n${d.logTail}`)
        .join("\n\n");
      if (logs) failedCheckLog = logs;
    }

    if (forgeSnap) {
      const headKey = forgeSnap.failures[0]?.key.split(":")[0];
      return {
        snapshot: forgeSnap,
        ...(headKey && headKey !== "head" ? { headSha: headKey } : {}),
        hasMergeConflict,
        ...(failedCheckLog ? { failedCheckLog } : {}),
      };
    }

    if (!cliPr) throw new Error("无法读取 GitHub PR 状态，请确认 gh 已登录。");
    return {
      snapshot: {
        source: "github",
        ref: cliPr.url,
        place: `#${cliPr.number}`,
        host: new URL(cliPr.url).host,
        title: cliPr.title,
        state: cliPr.state,
        comments: [],
        failures: cliPr.checks
          .filter((check) => check.conclusion === "failure" || check.conclusion === "timed_out" || check.conclusion === "cancelled")
          .map((check) => ({ key: `head:${check.name}`, name: check.name })),
      },
      hasMergeConflict,
      ...(failedCheckLog ? { failedCheckLog } : {}),
    };
  };
}

/**
 * Attributes external filesystem edits to AI when a terminal agent session
 * in the same repository is actively working, by inspecting `git diff -U0`.
 */
export async function attributeExternalFsChanges(deps: {
  event: { hostId: string; rootPath: string; changedPaths: string[] };
  getSnapshot: () => AppSnapshot;
  runner: RemoteCommandRunner;
  attribution: LineAttributionService;
}): Promise<void> {
  const { hostId, rootPath, changedPaths } = deps.event;
  if (!changedPaths.length) return;
  const normalizedRoot = rootPath.replace(/\\/gu, "/").replace(/\/+$/u, "");
  const hostSnap = deps.getSnapshot().hosts.find((entry) => entry.host.id === hostId);
  if (!hostSnap) return;

  const workingSession = hostSnap.sessions.find((session) => {
    const isWorking = session.hookState?.state === "working" || session.runtimeState === "working";
    if (!isWorking || !session.cwd) return false;
    const cwd = session.cwd.replace(/\\/gu, "/").replace(/\/+$/u, "");
    return cwd === normalizedRoot || cwd.startsWith(`${normalizedRoot}/`) || normalizedRoot.startsWith(`${cwd}/`);
  });
  if (!workingSession) return;

  const relPaths = changedPaths
    .map((absPath) => {
      const norm = absPath.replace(/\\/gu, "/");
      if (!norm.startsWith(`${normalizedRoot}/`)) return undefined;
      return norm.slice(normalizedRoot.length + 1);
    })
    .filter((rel): rel is string => typeof rel === "string" && rel.length > 0 && !rel.startsWith(".git/") && rel !== ".git")
    .slice(0, 20);
  if (!relPaths.length) return;

  const edits: TurnFileEdit[] = [];
  for (const rel of relPaths) {
    const diffRes = await deps.runner
      .run(
        hostSnap.host,
        ["git", "-C", normalizedRoot, "--no-pager", "diff", "-U0", "--no-color", "--no-ext-diff", "HEAD", "--", rel],
        { timeoutMs: 10_000 },
      )
      .catch(() => undefined);
    if (!diffRes || diffRes.exitCode !== 0 || !diffRes.stdout.includes("@@")) continue;
    edits.push({ path: rel, patch: diffRes.stdout, added: 0, removed: 0 });
  }

  if (edits.length > 0) {
    deps.attribution.recordAiPatch(hostId, normalizedRoot, edits, {
      agent: workingSession.agentType || "terminal-agent",
      sessionId: workingSession.id,
    });
  }
}
