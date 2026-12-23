import type { HostRecord } from "../../../shared/contracts";
import {
  isSafeBranchName,
  type GitBranchState,
  type GitCreatePullRequestInput,
  type GitHubPullRequestLookup,
  type PullRequestCheck,
  type PullRequestInfo,
  type PullRequestReviewThread,
} from "../../../shared/git-actions";
import {
  isBrokenCheck,
  mapStatusCheckRollupEntry,
  PROMPT_DETAIL_CHECK_LIMIT,
  sliceCheckLogTail,
  type BrokenCheckDetail,
} from "../../../shared/orca/source-control/pr-checks";
import { GitActionError, outputExcerpt, redactSecrets, type HostCommandResult, type HostCommandRunner } from "./host-command";

/** gh never asks anything, never checks for updates and prints no colours or spinners. */
const GH = ["env", "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_SPINNER_DISABLED=1", "NO_COLOR=1", "CLICOLOR=0", "gh"] as const;

const PR_FIELDS = "number,title,url,state,isDraft,baseRefName,headRefName,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";
/** What an older gh knows: it refuses the whole request over one field it does not. */
const PR_FIELDS_BASIC = "number,title,url,state,isDraft,baseRefName,headRefName,statusCheckRollup";

/** After Orca's pr-review-threads-query.ts: threads with their place and comments, a page at a time. */
const REVIEW_THREADS_QUERY = `query($owner: String!, $repo: String!, $pr: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) { pullRequest(number: $pr) {
    reviewThreads(first: 100, after: $cursor) { pageInfo { hasNextPage endCursor } nodes {
      id isResolved isOutdated line startLine originalLine originalStartLine path
      comments(first: 20) { nodes { author { login } body url createdAt } }
    } }
  } }
}`;
/** Pages of 100 threads read at most; a pull request with more says some were not read. */
const REVIEW_THREAD_PAGES = 10;

/** The bytes of a job log read from its end; Orca scans at most this much for its excerpt. */
const LOG_TAIL_SCAN_BYTES = 256 * 1024;
const TITLE_LIMIT = 256;
const BODY_LIMIT = 65_536;

export interface GitHubRepositoryRef {
  host: string;
  owner: string;
  repo: string;
  number: number;
}

/** The repository and number in a pull request's web URL (https://<host>/<owner>/<repo>/pull/<n>). */
export function parsePullRequestUrl(url: string): GitHubRepositoryRef | undefined {
  const match = /^https:\/\/([A-Za-z0-9.-]+(?::\d+)?)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]|$)/u.exec(url);
  if (!match) return undefined;
  const number = Number(match[4]);
  return Number.isSafeInteger(number) ? { host: match[1], owner: match[2], repo: match[3], number } : undefined;
}

/** The owner and repository of an Actions job URL on the pull request's host. */
function actionsRepository(url: string | null, host: string): { owner: string; repo: string } | undefined {
  const match = /^https:\/\/([^/]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\//u.exec(url ?? "");
  return match && match[1] === host ? { owner: match[2], repo: match[3] } : undefined;
}

/** The owner in a GitHub remote URL (scp-like, ssh:// or https://), for `--head owner:branch`. */
export function remoteOwner(url: string): string | undefined {
  const match = /^(?:[a-z+]+:\/\/)?(?:[^@/\s]+@)?[^/:\s]+(?::\d+)?[:/]([A-Za-z0-9_.-]+)\/[A-Za-z0-9_.-]+?(?:\.git)?\/?$/iu.exec(url.trim());
  return match?.[1];
}

export class GitHubCliService {
  constructor(private readonly commands: HostCommandRunner) {}

  /** The current branch's pull request (the latest one, open or not), its checks and unresolved threads. */
  async pullRequest(host: HostRecord, repositoryPath: string, options: { threads?: boolean } = {}): Promise<GitHubPullRequestLookup> {
    let result = await this.gh(host, repositoryPath, ["pr", "view", "--json", PR_FIELDS], { outputLimitBytes: 2 * 1024 * 1024 });
    if (result.exitCode !== 0 && /Unknown JSON field/iu.test(result.stderr)) {
      result = await this.gh(host, repositoryPath, ["pr", "view", "--json", PR_FIELDS_BASIC], { outputLimitBytes: 2 * 1024 * 1024 });
    }
    if (result.exitCode !== 0) {
      if (/no (?:open )?pull requests? found|could not find any pull requests/iu.test(result.stderr)) return { kind: "none" };
      throw new GitActionError(describeGhFailure(result, "读取 PR"));
    }
    const pullRequest = parsePullRequestView(result.stdout);
    const ref = parsePullRequestUrl(pullRequest.url);
    if (ref && options.threads !== false) {
      try {
        const { threads, complete } = await this.unresolvedThreads(host, repositoryPath, ref);
        pullRequest.reviewThreads = threads;
        if (!complete) pullRequest.reviewThreadsIncomplete = true;
      } catch (error) {
        // The pull request and its checks are still worth showing without its threads.
        pullRequest.reviewThreadsError = error instanceof Error ? error.message : String(error);
      }
    }
    return { kind: "found", pullRequest };
  }

  async unresolvedThreads(host: HostRecord, repositoryPath: string, ref: GitHubRepositoryRef): Promise<{ threads: PullRequestReviewThread[]; complete: boolean }> {
    const threads: PullRequestReviewThread[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < REVIEW_THREAD_PAGES; page += 1) {
      const result = await this.gh(host, repositoryPath, [
        "api", "graphql", "--hostname", ref.host,
        "-f", `query=${REVIEW_THREADS_QUERY}`, "-f", `owner=${ref.owner}`, "-f", `repo=${ref.repo}`, "-F", `pr=${ref.number}`,
        ...(cursor ? ["-f", `cursor=${cursor}`] : []),
      ], { outputLimitBytes: 8 * 1024 * 1024 });
      if (result.truncated) throw new GitActionError("这个 PR 的评审意见太多，Moshi 一次读不完，请在 GitHub 上查看。");
      // gh exits non-zero for partial GraphQL errors; the data that came back is still used.
      if (result.exitCode !== 0 && !result.stdout.trim().startsWith("{")) throw new GitActionError(describeGhFailure(result, "读取评审意见"));
      const parsed = parseReviewThreads(result.stdout);
      threads.push(...parsed.threads);
      // Resolved threads are skipped, not counted: an unresolved one on a later page is still found.
      if (!parsed.nextCursor || parsed.nextCursor === cursor) return { threads, complete: true };
      cursor = parsed.nextCursor;
    }
    return { threads, complete: false };
  }

  /** The broken checks (at most five with logs) and the bounded tail of each one's job log. */
  async brokenCheckDetails(host: HostRecord, repositoryPath: string, pullRequest: PullRequestInfo): Promise<BrokenCheckDetail[]> {
    const ref = parsePullRequestUrl(pullRequest.url);
    const broken = pullRequest.checks.filter(isBrokenCheck);
    return Promise.all(broken.map(async (check, index): Promise<BrokenCheckDetail> => {
      if (!ref || !check.jobId || index >= PROMPT_DETAIL_CHECK_LIMIT) return { check };
      // The job belongs to the repository its own URL names (the PR's, for a pull_request run).
      const repository = actionsRepository(check.url, ref.host) ?? ref;
      const log = await this.gh(host, repositoryPath, [
        "api", "--hostname", ref.host, `repos/${repository.owner}/${repository.repo}/actions/jobs/${check.jobId}/logs`,
      ], { outputLimitBytes: LOG_TAIL_SCAN_BYTES, tail: true, timeoutMs: 90_000 }).catch(() => undefined);
      if (!log || log.exitCode !== 0) return { check, logError: true };
      // GitHub masks secrets it knows of; anything token-like it missed stays out of the prompt too.
      const logTail = redactSecrets(sliceCheckLogTail(log.stdout));
      return logTail.trim() ? { check, logTail } : { check };
    }));
  }

  /**
   * `gh pr create` for the pushed branch. The branch must be on its push target and up to date
   * there first (the window's 推送 does that); `--head` names that branch so gh never pushes or
   * forks on its own.
   */
  async createPullRequest(host: HostRecord, input: GitCreatePullRequestInput, state: GitBranchState): Promise<{ url: string; number?: number }> {
    const base = input.base.trim();
    const title = input.title.trim();
    if (!isSafeBranchName(base)) throw new GitActionError("基础分支名无效。");
    if (!title) throw new GitActionError("请填写 PR 标题。");
    if (title.length > TITLE_LIMIT) throw new GitActionError(`PR 标题不能超过 ${TITLE_LIMIT} 个字符。`);
    if (input.body.length > BODY_LIMIT) throw new GitActionError("PR 描述太长（GitHub 最多 65536 个字符）。");
    if (state.detached || !state.branch) throw new GitActionError("当前是分离 HEAD，不能创建 PR。");
    const target = state.pushTarget;
    if (!target || !target.exists) throw new GitActionError("分支还没有推送到远端。先推送，再创建 PR。");
    if (target.ahead > 0) throw new GitActionError(`分支还有 ${target.ahead} 个提交没有推送到 ${target.remote}。先推送，再创建 PR。`);
    const url = await this.commands.run(host, {
      cwd: input.repositoryPath,
      argv: ["git", "remote", "get-url", "--push", "--", target.remote],
      timeoutMs: 20_000,
    });
    const owner = url.exitCode === 0 ? remoteOwner(url.stdout) : undefined;
    // --head is always given: it is what keeps gh from pushing or forking on its own. Without the
    // push remote's owner it names the branch in the base repository (and gh fails rather than push).
    // Values are attached with `=`, so a title starting with "-" is never read as an option.
    const result = await this.gh(host, input.repositoryPath, [
      "pr", "create", `--base=${base}`, `--title=${title}`, "--body-file", "-",
      `--head=${owner ? `${owner}:${target.branch}` : target.branch}`,
      ...(input.draft ? ["--draft"] : []),
    ], { stdin: input.body, timeoutMs: 90_000 });
    if (result.exitCode !== 0) {
      const existing = /already exists:?\s*(https:\/\/\S+)/iu.exec(`${result.stderr}\n${result.stdout}`);
      if (existing) throw new GitActionError(`这个分支已经有 PR 了：${existing[1]}`);
      if (/must first push|use the --head flag|could not find .* on remote/iu.test(result.stderr)) {
        throw new GitActionError("GitHub 上找不到这个分支。先推送，再创建 PR。");
      }
      if (/No commits between/iu.test(result.stderr)) throw new GitActionError(`分支和「${base}」之间没有不同的提交，无法创建 PR。`);
      throw new GitActionError(describeGhFailure(result, "创建 PR"));
    }
    const created = /https:\/\/\S+\/pull\/\d+/u.exec(result.stdout)?.[0];
    if (!created) throw new GitActionError("gh 没有返回新 PR 的地址，请在 GitHub 上查看是否已创建。");
    const ref = parsePullRequestUrl(created);
    return { url: created, ...(ref ? { number: ref.number } : {}) };
  }

  private gh(host: HostRecord, repositoryPath: string, args: readonly string[], options: { stdin?: string; outputLimitBytes?: number; tail?: boolean; timeoutMs?: number } = {}): Promise<HostCommandResult> {
    return this.commands.run(host, {
      cwd: repositoryPath,
      argv: [...GH, ...args],
      login: true,
      timeoutMs: options.timeoutMs ?? 60_000,
      ...options,
    });
  }
}

export function parsePullRequestView(stdout: string): PullRequestInfo {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new GitActionError("gh 返回的 PR 信息无法识别。");
  }
  if (!value || typeof value !== "object") throw new GitActionError("gh 返回的 PR 信息无法识别。");
  const record = value as Record<string, unknown>;
  const number = typeof record.number === "number" ? record.number : Number.NaN;
  const url = typeof record.url === "string" ? record.url : "";
  if (!Number.isSafeInteger(number) || !url.startsWith("https://")) throw new GitActionError("gh 返回的 PR 信息无法识别。");
  const state = String(record.state ?? "").toLowerCase();
  const text = (key: string): string | undefined => typeof record[key] === "string" && record[key] ? record[key] as string : undefined;
  return {
    number,
    title: text("title") ?? "",
    url,
    state: state === "merged" ? "merged" : state === "closed" ? "closed" : "open",
    isDraft: record.isDraft === true,
    baseRefName: text("baseRefName") ?? "",
    headRefName: text("headRefName") ?? "",
    ...(text("mergeable") ? { mergeable: text("mergeable") } : {}),
    ...(text("mergeStateStatus") ? { mergeStateStatus: text("mergeStateStatus") } : {}),
    ...(text("reviewDecision") ? { reviewDecision: text("reviewDecision") } : {}),
    checks: rollupChecks(record.statusCheckRollup),
  };
}

/** As Orca: check runs first, then legacy commit statuses except those named like a check run (the run keeps its job). */
function rollupChecks(rollup: unknown): PullRequestCheck[] {
  if (!Array.isArray(rollup)) return [];
  const isStatus = (entry: unknown): boolean => {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
    return record.__typename === "StatusContext" || (record.context !== undefined && record.name === undefined);
  };
  const mapped = (entries: unknown[]): PullRequestCheck[] => entries.map(mapStatusCheckRollupEntry).filter((check): check is PullRequestCheck => check !== null);
  const runs = mapped(rollup.filter((entry) => !isStatus(entry)));
  const runNames = new Set(runs.map((check) => check.name));
  return [...runs, ...mapped(rollup.filter(isStatus)).filter((check) => !runNames.has(check.name))];
}

/** One page of review threads: the unresolved ones, and where the next page starts when there is one. */
export function parseReviewThreads(stdout: string): { threads: PullRequestReviewThread[]; nextCursor?: string } {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    throw new GitActionError("GitHub 返回的评审意见无法识别。");
  }
  const connection = (value as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown; pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } } } } })
    ?.data?.repository?.pullRequest?.reviewThreads;
  const nodes = connection?.nodes;
  if (!Array.isArray(nodes)) throw new GitActionError("GitHub 没有返回这个 PR 的评审意见。");
  const pageInfo = connection?.pageInfo;
  const nextCursor = pageInfo?.hasNextPage === true && typeof pageInfo.endCursor === "string" && pageInfo.endCursor ? pageInfo.endCursor : undefined;
  const threads: PullRequestReviewThread[] = [];
  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const thread = node as Record<string, unknown>;
    if (thread.isResolved === true || typeof thread.id !== "string") continue;
    const comments = Array.isArray((thread.comments as { nodes?: unknown })?.nodes)
      ? ((thread.comments as { nodes: unknown[] }).nodes)
        .filter((comment): comment is Record<string, unknown> => Boolean(comment) && typeof comment === "object")
        .map((comment) => ({
          author: typeof (comment.author as { login?: unknown })?.login === "string" ? (comment.author as { login: string }).login : "ghost",
          body: typeof comment.body === "string" ? comment.body : "",
          ...(typeof comment.url === "string" ? { url: comment.url } : {}),
          ...(typeof comment.createdAt === "string" ? { createdAt: comment.createdAt } : {}),
        }))
      : [];
    if (!comments.length) continue;
    const lineNumber = (key: string): number | undefined => typeof thread[key] === "number" && Number.isSafeInteger(thread[key]) ? thread[key] as number : undefined;
    // An outdated thread has no current line; its original line still says where it was.
    const line = lineNumber("line") ?? lineNumber("originalLine");
    const startLine = lineNumber("startLine") ?? lineNumber("originalStartLine");
    threads.push({
      id: thread.id,
      ...(typeof thread.path === "string" && thread.path ? { path: thread.path } : {}),
      ...(line ? { line } : {}),
      ...(startLine ? { startLine } : {}),
      isOutdated: thread.isOutdated === true,
      comments,
    });
  }
  return { threads, ...(nextCursor ? { nextCursor } : {}) };
}

/** gh's failure in plain Chinese: missing, not logged in, not a GitHub repository, or what it said. */
export function describeGhFailure(result: HostCommandResult, action: string): string {
  const output = `${result.stderr}\n${result.stdout}`;
  if (result.exitCode === 127 || /(?:^|\s)gh: (?:command )?not found|command not found: gh/iu.test(output)) {
    return "这台主机上没有安装 GitHub CLI（gh）。请先在主机上安装 gh 并运行 gh auth login。";
  }
  // Before the login check: gh's "no GitHub remote" message ends by suggesting `gh auth login` for a
  // new host, which is not a login problem.
  if (/none of the git remotes configured for this repository point to a known GitHub host|not a GitHub repository|no git remotes found|unable to determine base repository/iu.test(output)) {
    return "未识别这个仓库的 GitHub 或 GitLab 远端。自建 GitLab 可在设置的 GitLab 连接器中添加主机。";
  }
  if (/gh auth login|not logged (?:in|into)|authentication required|HTTP 401|Bad credentials|token.*(?:expired|invalid)/iu.test(output)) {
    return "主机上的 gh 还没有登录 GitHub（或登录已失效）。请在这台主机的终端里运行 gh auth login。";
  }
  if (/HTTP 403|rate limit|Resource not accessible/iu.test(output)) {
    return `GitHub 拒绝了请求（权限不足或达到频率限制）：${outputExcerpt(result)}`;
  }
  if (/could not resolve host|dial tcp|i\/o timeout|connection refused|TLS handshake/iu.test(output)) {
    return `主机连不上 GitHub：${outputExcerpt(result)}`;
  }
  return `${action}失败：${outputExcerpt(result) || `gh 退出码 ${result.exitCode}`}`;
}
