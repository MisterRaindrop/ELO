import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type {
  ForgeFailedCheck,
  ForgeInstanceConfig,
  ForgeIssue,
  ForgeKind,
  ForgePullRequest,
} from "../../shared/autopilot-contracts";

export interface ForgeExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ForgeExecRunner = (
  command: string,
  args: string[],
  options?: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
) => Promise<ForgeExecResult>;

export type ForgeFetchFn = typeof fetch;

export interface ForgeServiceOptions {
  exec?: ForgeExecRunner;
  fetch?: ForgeFetchFn;
  timeoutMs?: number;
}

export interface ParsedForgeUrl {
  kind: ForgeKind;
  baseUrl: string;
  repoPath: string;
  resourceKind: "pr" | "mr" | "issue" | "pipeline";
  number: number;
}

export interface ForgeConnectionTestResult {
  ok: boolean;
  message: string;
  username?: string;
  authUsed?: "cli" | "token";
}

export interface ListPullRequestsOptions {
  token?: string;
  state?: "open" | "closed" | "merged" | "all";
  limit?: number;
  onlyUnreviewed?: boolean;
}

export interface ListFailedChecksOptions {
  token?: string;
  branch?: string;
  limit?: number;
  includeLogExcerpt?: boolean;
  maxLogChars?: number;
}

export interface ListIssuesOptions {
  token?: string;
  state?: "open" | "closed" | "all";
  labels?: string[];
  limit?: number;
}

export interface CreatePullRequestInput {
  title: string;
  body: string;
  sourceBranch: string;
  targetBranch: string;
  draft?: boolean;
  cwd?: string;
  token?: string;
}

export interface CreatedPullRequest {
  number?: number;
  url: string;
  title: string;
}

const DEFAULT_TIMEOUT_MS = 20_000;
const DEFAULT_LIMIT = 20;
const DEFAULT_FAILED_LIMIT = 5;
const DEFAULT_MAX_LOG_CHARS = 4_000;

/** Keychain reference key for storing/fetching a forge's Personal Access Token. */
export function keychainRefForForge(forgeId: string): string {
  return `keychain://forge/${forgeId}/token`;
}

/** Normalizes a hostname or base URL into a clean scheme+host(+optional base path) without trailing slash. */
export function normalizeForgeBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/u, "");
  if (!trimmed) {
    throw new Error("Forge baseUrl must not be empty");
  }
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = new URL(withScheme);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported forge URL protocol: ${parsed.protocol}`);
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

/** Derives a host identifier suitable for `GH_HOST` / `GITLAB_HOST` from a forge baseUrl. */
export function extractForgeHost(rawBaseUrl: string): string {
  const normalized = normalizeForgeBaseUrl(rawBaseUrl);
  const parsed = new URL(normalized);
  if (parsed.protocol === "http:") {
    return `${parsed.protocol}//${parsed.host}`;
  }
  return parsed.host;
}

/**
 * Parses a GitHub or GitLab (including self-hosted / intranet GitLab with nested groups)
 * PR, MR, Issue, or Actions/Pipeline URL.
 */
export function parseForgeUrl(rawUrl: string): ParsedForgeUrl | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  const baseUrl = `${parsed.protocol}//${parsed.host}`;
  const pathname = parsed.pathname.replace(/\/+$/u, "");

  const parseNum = (value: string): number | undefined => {
    const num = Number.parseInt(value, 10);
    return Number.isSafeInteger(num) && num > 0 ? num : undefined;
  };

  // GitLab explicit `/-/` routes (supports nested groups like group/subgroup/project)
  const glMr = pathname.match(/^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)(?:\/|$)/u);
  if (glMr) {
    const num = parseNum(glMr[2]);
    if (num !== undefined && glMr[1].includes("/")) {
      return { kind: "gitlab", baseUrl, repoPath: glMr[1], resourceKind: "mr", number: num };
    }
  }

  const glPipeline = pathname.match(/^\/(.+?)\/(?:-\/)?pipelines\/(\d+)(?:\/|$)/u);
  if (glPipeline) {
    const num = parseNum(glPipeline[2]);
    if (num !== undefined && glPipeline[1].includes("/")) {
      return { kind: "gitlab", baseUrl, repoPath: glPipeline[1], resourceKind: "pipeline", number: num };
    }
  }

  const glIssue = pathname.match(/^\/(.+?)\/-\/issues\/(\d+)(?:\/|$)/u);
  if (glIssue) {
    const num = parseNum(glIssue[2]);
    if (num !== undefined && glIssue[1].includes("/")) {
      return { kind: "gitlab", baseUrl, repoPath: glIssue[1], resourceKind: "issue", number: num };
    }
  }

  // GitHub PR and Actions run routes
  const ghPr = pathname.match(/^\/([^/]+\/[^/]+)\/pull\/(\d+)(?:\/|$)/u);
  if (ghPr) {
    const num = parseNum(ghPr[2]);
    if (num !== undefined) {
      return { kind: "github", baseUrl, repoPath: ghPr[1], resourceKind: "pr", number: num };
    }
  }

  const ghRun = pathname.match(/^\/([^/]+\/[^/]+)\/actions\/runs\/(\d+)(?:\/|$)/u);
  if (ghRun) {
    const num = parseNum(ghRun[2]);
    if (num !== undefined) {
      return { kind: "github", baseUrl, repoPath: ghRun[1], resourceKind: "pipeline", number: num };
    }
  }

  // Ambiguous `/issues/:num` route without `/-/`
  const plainIssue = pathname.match(/^\/(.+?)\/issues\/(\d+)(?:\/|$)/u);
  if (plainIssue) {
    const num = parseNum(plainIssue[2]);
    const repoPath = plainIssue[1];
    if (num !== undefined && repoPath.includes("/")) {
      const hostLower = parsed.hostname.toLowerCase();
      const segments = repoPath.split("/");
      const isGithub =
        segments.length === 2 &&
        (hostLower === "github.com" || hostLower.endsWith(".github.com") || hostLower.includes("github"));
      return {
        kind: isGithub ? "github" : "gitlab",
        baseUrl,
        repoPath,
        resourceKind: "issue",
        number: num,
      };
    }
  }

  return undefined;
}

function defaultExecRunner(
  command: string,
  args: string[],
  options?: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
): Promise<ForgeExecResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        cwd: options?.cwd,
        env: options?.env ? { ...process.env, ...options.env } : process.env,
        timeout: options?.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        maxBuffer: 10 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ exitCode: 0, stdout: String(stdout), stderr: String(stderr) });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number };
        if (err.code === "ENOENT") {
          resolve({ exitCode: 127, stdout: "", stderr: `${command}: command not found` });
          return;
        }
        const exitCode = typeof err.code === "number" ? err.code : 1;
        resolve({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr || error.message || ""),
        });
      },
    );
  });
}

function redactSecret(text: string, token?: string): string {
  if (!token || token.length < 4) return text;
  return text.split(token).join("[REDACTED]");
}

function isCliUnavailable(result: ForgeExecResult): boolean {
  if (result.exitCode === 127) return true;
  return /command not found|ENOENT|not recognized/iu.test(result.stderr);
}

function assertSafeRepoPath(repoPath: string): string {
  const trimmed = repoPath.trim().replace(/^\/+|\/+$/gu, "");
  if (!trimmed || trimmed.startsWith("-") || !trimmed.includes("/")) {
    throw new Error(`Invalid repository path: "${repoPath}"`);
  }
  return trimmed;
}

function truncateLogTail(raw: string, maxChars: number): string {
  // Strip ANSI escape codes commonly found in CI traces
  const cleaned = raw.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `...[truncated]\n${cleaned.slice(-maxChars)}`;
}

function parseJsonSafe<T>(raw: string, context: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    throw new Error(`Failed to parse JSON from ${context}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function resolveLocalCwd(cwd?: string): string | undefined {
  const trimmed = cwd?.trim();
  if (!trimmed) return undefined;
  return existsSync(trimmed) ? trimmed : undefined;
}

function extractFirstUrl(output: string): string | undefined {
  const matches = output.match(/https?:\/\/[^\s"'<>]+/gu);
  return matches && matches.length > 0 ? matches[matches.length - 1] : undefined;
}

// Raw API / CLI shapes

interface GhPullRequestJson {
  number: number;
  title: string;
  url: string;
  author?: { login?: string } | null;
  headRefName?: string;
  baseRefName?: string;
  headRefOid?: string;
  state?: string;
  isDraft?: boolean;
  updatedAt?: string;
  reviewDecision?: string | null;
  reviews?: unknown[];
}

interface GhRestPullRequestJson {
  id: number;
  number: number;
  title: string;
  html_url: string;
  user?: { login?: string } | null;
  head?: { ref?: string; sha?: string };
  base?: { ref?: string };
  state?: string;
  merged_at?: string | null;
  draft?: boolean;
  updated_at?: string;
}

interface GhRunJson {
  databaseId: number;
  name?: string;
  displayTitle?: string;
  url?: string;
  headBranch?: string;
  headSha?: string;
  status?: string;
  conclusion?: string;
  updatedAt?: string;
}

interface GhIssueJson {
  number: number;
  title: string;
  body?: string | null;
  url: string;
  labels?: Array<string | { name?: string }>;
  updatedAt?: string;
}

interface GhRestIssueJson {
  id: number;
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  labels?: Array<string | { name?: string }>;
  pull_request?: unknown;
  updated_at?: string;
}

interface GitLabMergeRequestJson {
  id?: number;
  iid: number;
  title: string;
  web_url: string;
  author?: { username?: string; name?: string } | null;
  source_branch?: string;
  target_branch?: string;
  sha?: string;
  diff_refs?: { head_sha?: string } | null;
  state?: string;
  draft?: boolean;
  work_in_progress?: boolean;
  updated_at?: string;
  user_notes_count?: number;
  approved_by?: unknown[];
}

interface GitLabPipelineJson {
  id: number;
  ref?: string;
  sha?: string;
  status?: string;
  web_url?: string;
  updated_at?: string;
  created_at?: string;
}

interface GitLabJobJson {
  id: number;
  name: string;
  stage?: string;
  status?: string;
  web_url?: string;
}

interface GitLabIssueJson {
  id?: number;
  iid: number;
  title: string;
  description?: string | null;
  web_url: string;
  labels?: string[];
  updated_at?: string;
}

export class ForgeService {
  private readonly exec: ForgeExecRunner;
  private readonly fetchFn: ForgeFetchFn;
  private readonly timeoutMs: number;

  constructor(options: ForgeServiceOptions = {}) {
    this.exec = options.exec ?? defaultExecRunner;
    this.fetchFn = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  parseForgeUrl(url: string): ParsedForgeUrl | undefined {
    return parseForgeUrl(url);
  }

  async testConnection(forge: ForgeInstanceConfig, token?: string): Promise<ForgeConnectionTestResult> {
    if (forge.kind === "github") {
      return this.testGithubConnection(forge, token);
    }
    return this.testGitlabConnection(forge, token);
  }

  async listPullRequests(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListPullRequestsOptions = {},
  ): Promise<ForgePullRequest[]> {
    const safeRepo = assertSafeRepoPath(repoPath);
    if (forge.kind === "github") {
      return this.listGithubPullRequests(forge, safeRepo, options);
    }
    return this.listGitlabMergeRequests(forge, safeRepo, options);
  }

  async listFailedChecks(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListFailedChecksOptions = {},
  ): Promise<ForgeFailedCheck[]> {
    const safeRepo = assertSafeRepoPath(repoPath);
    if (forge.kind === "github") {
      return this.listGithubFailedChecks(forge, safeRepo, options);
    }
    return this.listGitlabFailedChecks(forge, safeRepo, options);
  }

  async listIssues(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListIssuesOptions = {},
  ): Promise<ForgeIssue[]> {
    const safeRepo = assertSafeRepoPath(repoPath);
    if (forge.kind === "github") {
      return this.listGithubIssues(forge, safeRepo, options);
    }
    return this.listGitlabIssues(forge, safeRepo, options);
  }

  async createPullRequest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    input: CreatePullRequestInput,
  ): Promise<CreatedPullRequest> {
    const safeRepo = assertSafeRepoPath(repoPath);
    if (forge.kind === "github") {
      return this.createGithubPullRequest(forge, safeRepo, input);
    }
    return this.createGitlabMergeRequest(forge, safeRepo, input);
  }

  // ---------------------------------------------------------------------------
  // GitHub implementation (gh CLI + REST API fallback/token mode)
  // ---------------------------------------------------------------------------

  private githubApiBase(forge: ForgeInstanceConfig): string {
    const normalized = normalizeForgeBaseUrl(forge.baseUrl || "https://github.com");
    const parsed = new URL(normalized);
    if (parsed.hostname.toLowerCase() === "github.com") {
      return "https://api.github.com";
    }
    return `${normalized}/api/v3`;
  }

  private githubCliEnv(forge: ForgeInstanceConfig): Record<string, string | undefined> | undefined {
    const host = extractForgeHost(forge.baseUrl || "https://github.com");
    if (host.toLowerCase() === "github.com") return undefined;
    return { GH_HOST: host };
  }

  private async githubRestRequest<T>(
    forge: ForgeInstanceConfig,
    path: string,
    token: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    const url = `${this.githubApiBase(forge)}${path}`;
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const response = await this.fetchFn(url, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        redactSecret(`GitHub API ${response.status}: ${text.slice(0, 300) || response.statusText}`, token),
      );
    }
    return parseJsonSafe<T>(text, `GitHub API ${path}`);
  }

  private async testGithubConnection(
    forge: ForgeInstanceConfig,
    token?: string,
  ): Promise<ForgeConnectionTestResult> {
    if (forge.authMode === "token") {
      if (!token) {
        return { ok: false, authUsed: "token", message: "No GitHub API token configured in Keychain" };
      }
      return this.testGithubViaToken(forge, token);
    }

    const host = extractForgeHost(forge.baseUrl || "https://github.com");
    const args = ["auth", "status"];
    if (host.toLowerCase() !== "github.com") {
      args.push("--hostname", host);
    }
    const result = await this.exec("gh", args, {
      env: this.githubCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode === 0) {
      const combined = `${result.stdout}\n${result.stderr}`;
      const userMatch = combined.match(/Logged in to [^\s]+ (?:account|as) ([^\s(]+)/iu);
      const username = userMatch?.[1];
      return {
        ok: true,
        authUsed: "cli",
        username,
        message: username ? `Connected to ${host} via gh as @${username}` : `Connected to ${host} via gh`,
      };
    }
    if (isCliUnavailable(result) && token) {
      return this.testGithubViaToken(forge, token);
    }
    const detail = redactSecret((result.stderr || result.stdout).trim(), token);
    return {
      ok: false,
      authUsed: "cli",
      message: detail || "gh auth status failed",
    };
  }

  private async testGithubViaToken(
    forge: ForgeInstanceConfig,
    token: string,
  ): Promise<ForgeConnectionTestResult> {
    try {
      const user = await this.githubRestRequest<{ login?: string }>(forge, "/user", token);
      const host = extractForgeHost(forge.baseUrl || "https://github.com");
      return {
        ok: true,
        authUsed: "token",
        username: user.login,
        message: user.login ? `Connected to ${host} as @${user.login}` : `Connected to ${host}`,
      };
    } catch (error) {
      return {
        ok: false,
        authUsed: "token",
        message: redactSecret(error instanceof Error ? error.message : String(error), token),
      };
    }
  }

  private async listGithubPullRequests(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListPullRequestsOptions,
  ): Promise<ForgePullRequest[]> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    const state = options.state ?? "open";

    if (forge.authMode === "token") {
      if (!options.token) throw new Error("No GitHub API token configured in Keychain");
      return this.listGithubPullRequestsRest(forge, repoPath, options.token, state, limit);
    }

    const args = [
      "pr",
      "list",
      "--repo",
      repoPath,
      "--state",
      state,
      "--limit",
      String(limit),
      "--json",
      "number,title,url,author,headRefName,baseRefName,headRefOid,state,isDraft,updatedAt,reviewDecision,reviews",
    ];
    const result = await this.exec("gh", args, {
      env: this.githubCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode !== 0) {
      if (isCliUnavailable(result) && options.token) {
        return this.listGithubPullRequestsRest(forge, repoPath, options.token, state, limit);
      }
      throw new Error(redactSecret(`gh pr list failed: ${result.stderr || result.stdout}`.trim(), options.token));
    }

    const items = parseJsonSafe<GhPullRequestJson[]>(result.stdout || "[]", "gh pr list");
    return items
      .filter((pr) => {
        if (!options.onlyUnreviewed) return true;
        return !pr.reviewDecision && (!pr.reviews || pr.reviews.length === 0);
      })
      .map((pr) => ({
        id: String(pr.number),
        number: pr.number,
        title: pr.title,
        url: pr.url,
        author: pr.author?.login ?? "",
        sourceBranch: pr.headRefName ?? "",
        targetBranch: pr.baseRefName ?? "",
        headSha: pr.headRefOid ?? "",
        state: normalizePrState(pr.state),
        draft: Boolean(pr.isDraft),
        updatedAt: pr.updatedAt ?? "",
      }));
  }

  private async listGithubPullRequestsRest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    token: string,
    state: "open" | "closed" | "merged" | "all",
    limit: number,
  ): Promise<ForgePullRequest[]> {
    const apiState = state === "merged" ? "closed" : state;
    const items = await this.githubRestRequest<GhRestPullRequestJson[]>(
      forge,
      `/repos/${repoPath}/pulls?state=${encodeURIComponent(apiState)}&per_page=${limit}`,
      token,
    );
    return items
      .filter((pr) => (state === "merged" ? Boolean(pr.merged_at) : true))
      .map((pr) => ({
        id: String(pr.id ?? pr.number),
        number: pr.number,
        title: pr.title,
        url: pr.html_url,
        author: pr.user?.login ?? "",
        sourceBranch: pr.head?.ref ?? "",
        targetBranch: pr.base?.ref ?? "",
        headSha: pr.head?.sha ?? "",
        state: pr.merged_at ? "merged" : normalizePrState(pr.state),
        draft: Boolean(pr.draft),
        updatedAt: pr.updated_at ?? "",
      }));
  }

  private async listGithubFailedChecks(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListFailedChecksOptions,
  ): Promise<ForgeFailedCheck[]> {
    const limit = options.limit ?? DEFAULT_FAILED_LIMIT;
    const includeLogExcerpt = options.includeLogExcerpt ?? true;
    const maxLogChars = options.maxLogChars ?? DEFAULT_MAX_LOG_CHARS;

    if (forge.authMode === "token") {
      if (!options.token) throw new Error("No GitHub API token configured in Keychain");
      return this.listGithubFailedChecksRest(forge, repoPath, options.token, options.branch, limit);
    }

    const args = [
      "run",
      "list",
      "--repo",
      repoPath,
      "--status",
      "failure",
      "--limit",
      String(limit),
      "--json",
      "databaseId,name,displayTitle,url,headBranch,headSha,status,conclusion,updatedAt",
    ];
    if (options.branch) {
      args.push("--branch", options.branch);
    }

    const result = await this.exec("gh", args, {
      env: this.githubCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode !== 0) {
      if (isCliUnavailable(result) && options.token) {
        return this.listGithubFailedChecksRest(forge, repoPath, options.token, options.branch, limit);
      }
      throw new Error(redactSecret(`gh run list failed: ${result.stderr || result.stdout}`.trim(), options.token));
    }

    const runs = parseJsonSafe<GhRunJson[]>(result.stdout || "[]", "gh run list");
    const checks: ForgeFailedCheck[] = [];

    for (const run of runs) {
      let logExcerpt: string | undefined;
      if (includeLogExcerpt) {
        const logRes = await this.exec(
          "gh",
          ["run", "view", String(run.databaseId), "--repo", repoPath, "--log-failed"],
          { env: this.githubCliEnv(forge), timeoutMs: this.timeoutMs },
        );
        if (logRes.exitCode === 0 && logRes.stdout.trim()) {
          logExcerpt = truncateLogTail(logRes.stdout, maxLogChars);
        }
      }
      checks.push({
        id: String(run.databaseId),
        name: run.name || run.displayTitle || `Run #${run.databaseId}`,
        url: run.url,
        branch: run.headBranch,
        commitSha: run.headSha,
        status: run.conclusion || run.status || "failure",
        logExcerpt,
        updatedAt: run.updatedAt ?? "",
      });
    }

    return checks;
  }

  private async listGithubFailedChecksRest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    token: string,
    branch: string | undefined,
    limit: number,
  ): Promise<ForgeFailedCheck[]> {
    const query = new URLSearchParams({ status: "failure", per_page: String(limit) });
    if (branch) query.set("branch", branch);
    const data = await this.githubRestRequest<{
      workflow_runs?: Array<{
        id: number;
        name?: string;
        display_title?: string;
        html_url?: string;
        head_branch?: string;
        head_sha?: string;
        status?: string;
        conclusion?: string;
        updated_at?: string;
      }>;
    }>(forge, `/repos/${repoPath}/actions/runs?${query.toString()}`, token);

    return (data.workflow_runs ?? []).map((run) => ({
      id: String(run.id),
      name: run.name || run.display_title || `Run #${run.id}`,
      url: run.html_url,
      branch: run.head_branch,
      commitSha: run.head_sha,
      status: run.conclusion || run.status || "failure",
      updatedAt: run.updated_at ?? "",
    }));
  }

  private async listGithubIssues(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListIssuesOptions,
  ): Promise<ForgeIssue[]> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    const state = options.state ?? "open";

    if (forge.authMode === "token") {
      if (!options.token) throw new Error("No GitHub API token configured in Keychain");
      return this.listGithubIssuesRest(forge, repoPath, options.token, state, options.labels, limit);
    }

    const args = [
      "issue",
      "list",
      "--repo",
      repoPath,
      "--state",
      state,
      "--limit",
      String(limit),
      "--json",
      "number,title,body,url,labels,updatedAt",
    ];
    for (const label of options.labels ?? []) {
      if (label.trim()) args.push("--label", label.trim());
    }

    const result = await this.exec("gh", args, {
      env: this.githubCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode !== 0) {
      if (isCliUnavailable(result) && options.token) {
        return this.listGithubIssuesRest(forge, repoPath, options.token, state, options.labels, limit);
      }
      throw new Error(redactSecret(`gh issue list failed: ${result.stderr || result.stdout}`.trim(), options.token));
    }

    const items = parseJsonSafe<GhIssueJson[]>(result.stdout || "[]", "gh issue list");
    return items.map((issue) => ({
      id: String(issue.number),
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      url: issue.url,
      labels: (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
      updatedAt: issue.updatedAt ?? "",
    }));
  }

  private async listGithubIssuesRest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    token: string,
    state: "open" | "closed" | "all",
    labels: string[] | undefined,
    limit: number,
  ): Promise<ForgeIssue[]> {
    const query = new URLSearchParams({ state, per_page: String(limit) });
    if (labels && labels.length > 0) query.set("labels", labels.join(","));
    const items = await this.githubRestRequest<GhRestIssueJson[]>(
      forge,
      `/repos/${repoPath}/issues?${query.toString()}`,
      token,
    );
    return items
      .filter((issue) => !issue.pull_request)
      .map((issue) => ({
        id: String(issue.id ?? issue.number),
        number: issue.number,
        title: issue.title,
        body: issue.body ?? "",
        url: issue.html_url,
        labels: (issue.labels ?? []).map((l) => (typeof l === "string" ? l : l.name ?? "")).filter(Boolean),
        updatedAt: issue.updated_at ?? "",
      }));
  }

  private async createGithubPullRequest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    input: CreatePullRequestInput,
  ): Promise<CreatedPullRequest> {
    if (forge.authMode === "token") {
      if (!input.token) throw new Error("No GitHub API token configured in Keychain");
      return this.createGithubPullRequestRest(forge, repoPath, input, input.token);
    }

    const args = [
      "pr",
      "create",
      "-R",
      repoPath,
      "--head",
      input.sourceBranch,
      "--base",
      input.targetBranch,
      "--title",
      input.title,
      "--body",
      input.body,
    ];
    if (input.draft) args.push("--draft");

    const localCwd = resolveLocalCwd(input.cwd);
    const result = await this.exec("gh", args, {
      ...(localCwd ? { cwd: localCwd } : {}),
      env: this.githubCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode !== 0) {
      if (isCliUnavailable(result) && input.token) {
        return this.createGithubPullRequestRest(forge, repoPath, input, input.token);
      }
      throw new Error(redactSecret(`gh pr create failed: ${result.stderr || result.stdout}`.trim(), input.token));
    }

    const url = extractFirstUrl(result.stdout) ?? result.stdout.trim();
    const numMatch = url.match(/\/pull\/(\d+)/u);
    return {
      number: numMatch ? Number.parseInt(numMatch[1], 10) : undefined,
      url,
      title: input.title,
    };
  }

  private async createGithubPullRequestRest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    input: CreatePullRequestInput,
    token: string,
  ): Promise<CreatedPullRequest> {
    const created = await this.githubRestRequest<{ number: number; html_url: string; title: string }>(
      forge,
      `/repos/${repoPath}/pulls`,
      token,
      {
        method: "POST",
        body: {
          title: input.title,
          body: input.body,
          head: input.sourceBranch,
          base: input.targetBranch,
          draft: Boolean(input.draft),
        },
      },
    );
    return {
      number: created.number,
      url: created.html_url,
      title: created.title,
    };
  }

  // ---------------------------------------------------------------------------
  // GitLab implementation (GitLab.com + self-hosted / intranet GitLab)
  // Supports REST API v4 with PRIVATE-TOKEN and glab CLI with GITLAB_HOST.
  // ---------------------------------------------------------------------------

  private gitlabApiBase(forge: ForgeInstanceConfig): string {
    const normalized = normalizeForgeBaseUrl(forge.baseUrl || "https://gitlab.com");
    return `${normalized}/api/v4`;
  }

  private gitlabCliEnv(forge: ForgeInstanceConfig): Record<string, string | undefined> {
    const host = extractForgeHost(forge.baseUrl || "https://gitlab.com");
    return { GITLAB_HOST: host };
  }

  private async gitlabRestRequest<T>(
    forge: ForgeInstanceConfig,
    path: string,
    token: string | undefined,
    init: { method?: string; body?: unknown; responseType?: "json" | "text" } = {},
  ): Promise<T> {
    const url = `${this.gitlabApiBase(forge)}${path}`;
    const headers: Record<string, string> = {};
    if (token) {
      headers["PRIVATE-TOKEN"] = token;
    }
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const response = await this.fetchFn(url, {
      method: init.method ?? "GET",
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(
        redactSecret(`GitLab API ${response.status}: ${text.slice(0, 300) || response.statusText}`, token),
      );
    }
    if (init.responseType === "text") {
      return text as unknown as T;
    }
    return parseJsonSafe<T>(text, `GitLab API ${path}`);
  }

  private shouldUseGitlabRest(forge: ForgeInstanceConfig): boolean {
    return forge.authMode === "token";
  }

  private async testGitlabConnection(
    forge: ForgeInstanceConfig,
    token?: string,
  ): Promise<ForgeConnectionTestResult> {
    if (this.shouldUseGitlabRest(forge)) {
      if (!token) {
        return { ok: false, authUsed: "token", message: "No GitLab API token configured in Keychain" };
      }
      return this.testGitlabViaToken(forge, token);
    }

    const host = extractForgeHost(forge.baseUrl || "https://gitlab.com");
    const result = await this.exec("glab", ["auth", "status"], {
      env: this.gitlabCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode === 0) {
      const combined = `${result.stdout}\n${result.stderr}`;
      const userMatch = combined.match(/Logged in to [^\s]+ as ([^\s(]+)/iu);
      const username = userMatch?.[1];
      return {
        ok: true,
        authUsed: "cli",
        username,
        message: username ? `Connected to ${host} via glab as @${username}` : `Connected to ${host} via glab`,
      };
    }
    if (isCliUnavailable(result) && token) {
      return this.testGitlabViaToken(forge, token);
    }
    const detail = redactSecret((result.stderr || result.stdout).trim(), token);
    return {
      ok: false,
      authUsed: "cli",
      message: detail || "glab auth status failed",
    };
  }

  private async testGitlabViaToken(
    forge: ForgeInstanceConfig,
    token: string,
  ): Promise<ForgeConnectionTestResult> {
    try {
      const user = await this.gitlabRestRequest<{ username?: string; name?: string }>(forge, "/user", token);
      const base = normalizeForgeBaseUrl(forge.baseUrl || "https://gitlab.com");
      return {
        ok: true,
        authUsed: "token",
        username: user.username,
        message: user.username ? `Connected to ${base} as @${user.username}` : `Connected to ${base}`,
      };
    } catch (error) {
      return {
        ok: false,
        authUsed: "token",
        message: redactSecret(error instanceof Error ? error.message : String(error), token),
      };
    }
  }

  private async listGitlabMergeRequests(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListPullRequestsOptions,
  ): Promise<ForgePullRequest[]> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    const state = options.state ?? "open";
    const glState = state === "open" ? "opened" : state;
    const encodedRepo = encodeURIComponent(repoPath);
    const apiPath = `/projects/${encodedRepo}/merge_requests?state=${encodeURIComponent(glState)}&per_page=${limit}&order_by=updated_at&sort=desc`;

    let items: GitLabMergeRequestJson[];
    if (this.shouldUseGitlabRest(forge)) {
      if (!options.token) throw new Error("No GitLab API token configured in Keychain");
      items = await this.gitlabRestRequest<GitLabMergeRequestJson[]>(forge, apiPath, options.token);
    } else {
      const cliResult = await this.exec("glab", ["api", apiPath.slice(1)], {
        env: this.gitlabCliEnv(forge),
        timeoutMs: this.timeoutMs,
      });
      if (cliResult.exitCode !== 0) {
        if (isCliUnavailable(cliResult) && options.token) {
          items = await this.gitlabRestRequest<GitLabMergeRequestJson[]>(forge, apiPath, options.token);
        } else {
          throw new Error(
            redactSecret(`glab api merge_requests failed: ${cliResult.stderr || cliResult.stdout}`.trim(), options.token),
          );
        }
      } else {
        items = parseJsonSafe<GitLabMergeRequestJson[]>(cliResult.stdout || "[]", "glab api merge_requests");
      }
    }

    return items
      .filter((mr) => {
        if (!options.onlyUnreviewed) return true;
        return (!mr.approved_by || mr.approved_by.length === 0) && (mr.user_notes_count ?? 0) === 0;
      })
      .map((mr) => ({
        id: String(mr.id ?? mr.iid),
        number: mr.iid,
        title: mr.title,
        url: mr.web_url,
        author: mr.author?.username ?? mr.author?.name ?? "",
        sourceBranch: mr.source_branch ?? "",
        targetBranch: mr.target_branch ?? "",
        headSha: mr.sha ?? mr.diff_refs?.head_sha ?? "",
        state: normalizeGitlabMrState(mr.state),
        draft: Boolean(mr.draft ?? mr.work_in_progress),
        updatedAt: mr.updated_at ?? "",
      }));
  }

  private async listGitlabFailedChecks(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListFailedChecksOptions,
  ): Promise<ForgeFailedCheck[]> {
    const limit = options.limit ?? DEFAULT_FAILED_LIMIT;
    const includeLogExcerpt = options.includeLogExcerpt ?? true;
    const maxLogChars = options.maxLogChars ?? DEFAULT_MAX_LOG_CHARS;
    const encodedRepo = encodeURIComponent(repoPath);

    const query = new URLSearchParams({ status: "failed", per_page: String(limit) });
    if (options.branch) query.set("ref", options.branch);
    const pipelinesPath = `/projects/${encodedRepo}/pipelines?${query.toString()}`;

    let useRest = this.shouldUseGitlabRest(forge);
    let pipelines: GitLabPipelineJson[];

    if (useRest) {
      if (!options.token) throw new Error("No GitLab API token configured in Keychain");
      pipelines = await this.gitlabRestRequest<GitLabPipelineJson[]>(forge, pipelinesPath, options.token);
    } else {
      const cliResult = await this.exec("glab", ["api", pipelinesPath.slice(1)], {
        env: this.gitlabCliEnv(forge),
        timeoutMs: this.timeoutMs,
      });
      if (cliResult.exitCode !== 0) {
        if (isCliUnavailable(cliResult) && options.token) {
          useRest = true;
          pipelines = await this.gitlabRestRequest<GitLabPipelineJson[]>(forge, pipelinesPath, options.token);
        } else {
          throw new Error(
            redactSecret(`glab api pipelines failed: ${cliResult.stderr || cliResult.stdout}`.trim(), options.token),
          );
        }
      } else {
        pipelines = parseJsonSafe<GitLabPipelineJson[]>(cliResult.stdout || "[]", "glab api pipelines");
      }
    }

    const checks: ForgeFailedCheck[] = [];

    for (const pipeline of pipelines) {
      let failedJobName: string | undefined;
      let logExcerpt: string | undefined;

      if (includeLogExcerpt) {
        const jobsPath = `/projects/${encodedRepo}/pipelines/${pipeline.id}/jobs?scope[]=failed`;
        try {
          let jobs: GitLabJobJson[] = [];
          if (useRest) {
            jobs = await this.gitlabRestRequest<GitLabJobJson[]>(forge, jobsPath, options.token);
          } else {
            const jobsRes = await this.exec("glab", ["api", jobsPath.slice(1)], {
              env: this.gitlabCliEnv(forge),
              timeoutMs: this.timeoutMs,
            });
            if (jobsRes.exitCode === 0 && jobsRes.stdout.trim()) {
              jobs = parseJsonSafe<GitLabJobJson[]>(jobsRes.stdout, "glab api pipeline jobs");
            }
          }

          const firstJob = jobs[0];
          if (firstJob) {
            failedJobName = firstJob.name;
            const tracePath = `/projects/${encodedRepo}/jobs/${firstJob.id}/trace`;
            let traceText = "";
            if (useRest) {
              traceText = await this.gitlabRestRequest<string>(forge, tracePath, options.token, {
                responseType: "text",
              });
            } else {
              const traceRes = await this.exec("glab", ["api", tracePath.slice(1)], {
                env: this.gitlabCliEnv(forge),
                timeoutMs: this.timeoutMs,
              });
              if (traceRes.exitCode === 0) {
                traceText = traceRes.stdout;
              }
            }
            if (traceText.trim()) {
              const header = `[job: ${firstJob.name}]`;
              const truncated = truncateLogTail(traceText, Math.max(200, maxLogChars - header.length - 1));
              logExcerpt = `${header}\n${truncated}`;
            }
          }
        } catch {
          // Best-effort log excerpt; never fail the whole pipeline list if job trace fetch fails.
        }
      }

      checks.push({
        id: String(pipeline.id),
        name: failedJobName
          ? `${pipeline.ref ?? "pipeline"} / ${failedJobName}`
          : `Pipeline #${pipeline.id}`,
        url: pipeline.web_url,
        branch: pipeline.ref,
        commitSha: pipeline.sha,
        status: pipeline.status || "failed",
        logExcerpt,
        updatedAt: pipeline.updated_at || pipeline.created_at || "",
      });
    }

    return checks;
  }

  private async listGitlabIssues(
    forge: ForgeInstanceConfig,
    repoPath: string,
    options: ListIssuesOptions,
  ): Promise<ForgeIssue[]> {
    const limit = options.limit ?? DEFAULT_LIMIT;
    const state = options.state ?? "open";
    const glState = state === "open" ? "opened" : state;
    const encodedRepo = encodeURIComponent(repoPath);

    const query = new URLSearchParams({
      state: glState,
      per_page: String(limit),
      order_by: "updated_at",
      sort: "desc",
    });
    if (options.labels && options.labels.length > 0) {
      query.set("labels", options.labels.map((l) => l.trim()).filter(Boolean).join(","));
    }
    const apiPath = `/projects/${encodedRepo}/issues?${query.toString()}`;

    let items: GitLabIssueJson[];
    if (this.shouldUseGitlabRest(forge)) {
      if (!options.token) throw new Error("No GitLab API token configured in Keychain");
      items = await this.gitlabRestRequest<GitLabIssueJson[]>(forge, apiPath, options.token);
    } else {
      const cliResult = await this.exec("glab", ["api", apiPath.slice(1)], {
        env: this.gitlabCliEnv(forge),
        timeoutMs: this.timeoutMs,
      });
      if (cliResult.exitCode !== 0) {
        if (isCliUnavailable(cliResult) && options.token) {
          items = await this.gitlabRestRequest<GitLabIssueJson[]>(forge, apiPath, options.token);
        } else {
          throw new Error(
            redactSecret(`glab api issues failed: ${cliResult.stderr || cliResult.stdout}`.trim(), options.token),
          );
        }
      } else {
        items = parseJsonSafe<GitLabIssueJson[]>(cliResult.stdout || "[]", "glab api issues");
      }
    }

    return items.map((issue) => ({
      id: String(issue.id ?? issue.iid),
      number: issue.iid,
      title: issue.title,
      body: issue.description ?? "",
      url: issue.web_url,
      labels: Array.isArray(issue.labels) ? issue.labels.map(String) : [],
      updatedAt: issue.updated_at ?? "",
    }));
  }

  private async createGitlabMergeRequest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    input: CreatePullRequestInput,
  ): Promise<CreatedPullRequest> {
    if (this.shouldUseGitlabRest(forge)) {
      if (!input.token) throw new Error("No GitLab API token configured in Keychain");
      return this.createGitlabMergeRequestRest(forge, repoPath, input, input.token);
    }

    const args = [
      "mr",
      "create",
      "-R",
      repoPath,
      "--source-branch",
      input.sourceBranch,
      "--target-branch",
      input.targetBranch,
      "--title",
      input.title,
      "--description",
      input.body,
      "--yes",
    ];
    if (input.draft) args.push("--draft");

    const localCwd = resolveLocalCwd(input.cwd);
    const result = await this.exec("glab", args, {
      ...(localCwd ? { cwd: localCwd } : {}),
      env: this.gitlabCliEnv(forge),
      timeoutMs: this.timeoutMs,
    });
    if (result.exitCode !== 0) {
      if (isCliUnavailable(result) && input.token) {
        return this.createGitlabMergeRequestRest(forge, repoPath, input, input.token);
      }
      throw new Error(redactSecret(`glab mr create failed: ${result.stderr || result.stdout}`.trim(), input.token));
    }

    const url = extractFirstUrl(result.stdout) ?? result.stdout.trim();
    const numMatch = url.match(/merge_requests\/(\d+)/u);
    return {
      number: numMatch ? Number.parseInt(numMatch[1], 10) : undefined,
      url,
      title: input.title,
    };
  }

  private async createGitlabMergeRequestRest(
    forge: ForgeInstanceConfig,
    repoPath: string,
    input: CreatePullRequestInput,
    token: string,
  ): Promise<CreatedPullRequest> {
    const encodedRepo = encodeURIComponent(repoPath);
    const title =
      input.draft && !/^Draft:/iu.test(input.title) ? `Draft: ${input.title}` : input.title;
    const created = await this.gitlabRestRequest<{ iid: number; web_url: string; title: string }>(
      forge,
      `/projects/${encodedRepo}/merge_requests`,
      token,
      {
        method: "POST",
        body: {
          source_branch: input.sourceBranch,
          target_branch: input.targetBranch,
          title,
          description: input.body,
        },
      },
    );
    return {
      number: created.iid,
      url: created.web_url,
      title: created.title,
    };
  }
}

function normalizePrState(state?: string): "open" | "closed" | "merged" {
  const lower = (state ?? "").toLowerCase();
  if (lower === "merged") return "merged";
  if (lower === "closed") return "closed";
  return "open";
}

function normalizeGitlabMrState(state?: string): "open" | "closed" | "merged" {
  const lower = (state ?? "").toLowerCase();
  if (lower === "merged") return "merged";
  if (lower === "closed") return "closed";
  return "open";
}
