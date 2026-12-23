import { describe, expect, it, vi } from "vitest";
import type { ForgeInstanceConfig } from "../../shared/autopilot-contracts";
import {
  ForgeService,
  extractForgeHost,
  keychainRefForForge,
  normalizeForgeBaseUrl,
  parseForgeUrl,
  type ForgeExecRunner,
  type ForgeFetchFn,
} from "./ForgeProvider";

const githubForge: ForgeInstanceConfig = {
  id: "forge-gh",
  kind: "github",
  name: "GitHub",
  baseUrl: "github.com",
  authMode: "cli",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const gitlabSelfHostedTokenForge: ForgeInstanceConfig = {
  id: "forge-gl-corp",
  kind: "gitlab",
  name: "Corp GitLab",
  baseUrl: "https://gitlab.example.com",
  authMode: "token",
  hasToken: true,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const gitlabCliForge: ForgeInstanceConfig = {
  id: "forge-gl-cli",
  kind: "gitlab",
  name: "GitLab CLI",
  baseUrl: "https://gitlab.example.com:8443",
  authMode: "cli",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain" },
  });
}

describe("ForgeProvider helpers", () => {
  it("builds keychain reference for forge id", () => {
    expect(keychainRefForForge("gl-corp-1")).toBe("keychain://forge/gl-corp-1/token");
  });

  it("normalizes forge base URLs and extracts hosts", () => {
    expect(normalizeForgeBaseUrl("github.com/")).toBe("https://github.com");
    expect(normalizeForgeBaseUrl("https://gitlab.example.com///")).toBe(
      "https://gitlab.example.com",
    );
    expect(normalizeForgeBaseUrl("http://gitlab.local:8080/sub/")).toBe("http://gitlab.local:8080/sub");
    expect(extractForgeHost("https://gitlab.example.com")).toBe("gitlab.example.com");
    expect(extractForgeHost("https://gitlab.example.com:8443")).toBe(
      "gitlab.example.com:8443",
    );
    expect(extractForgeHost("http://gitlab.local:8080")).toBe("http://gitlab.local:8080");
    expect(() => normalizeForgeBaseUrl("   ")).toThrow();
  });

  it("parses GitHub, GitLab.com, and self-hosted GitLab URLs", () => {
    expect(parseForgeUrl("https://github.com/example-org/example-repo/pull/2023/files#diff-1")).toEqual({
      kind: "github",
      baseUrl: "https://github.com",
      repoPath: "example-org/example-repo",
      resourceKind: "pr",
      number: 2023,
    });

    expect(parseForgeUrl("https://github.com/example-org/example-repo/issues/415")).toEqual({
      kind: "github",
      baseUrl: "https://github.com",
      repoPath: "example-org/example-repo",
      resourceKind: "issue",
      number: 415,
    });

    expect(parseForgeUrl("https://github.com/example-org/example-repo/actions/runs/35191083866")).toEqual({
      kind: "github",
      baseUrl: "https://github.com",
      repoPath: "example-org/example-repo",
      resourceKind: "pipeline",
      number: 35191083866,
    });

    expect(
      parseForgeUrl("https://gitlab.example.com:8443/platform/core/backend/-/merge_requests/42/diffs"),
    ).toEqual({
      kind: "gitlab",
      baseUrl: "https://gitlab.example.com:8443",
      repoPath: "platform/core/backend",
      resourceKind: "mr",
      number: 42,
    });

    expect(parseForgeUrl("https://gitlab.com/group/sub/app/-/pipelines/9876")).toEqual({
      kind: "gitlab",
      baseUrl: "https://gitlab.com",
      repoPath: "group/sub/app",
      resourceKind: "pipeline",
      number: 9876,
    });

    expect(parseForgeUrl("https://gitlab.example.com/team/app/-/issues/77")).toEqual({
      kind: "gitlab",
      baseUrl: "https://gitlab.example.com",
      repoPath: "team/app",
      resourceKind: "issue",
      number: 77,
    });

    expect(parseForgeUrl("https://gitlab.example.com/team/app/merge_requests/12")).toEqual({
      kind: "gitlab",
      baseUrl: "https://gitlab.example.com",
      repoPath: "team/app",
      resourceKind: "mr",
      number: 12,
    });

    expect(parseForgeUrl("not-a-url")).toBeUndefined();
    expect(parseForgeUrl("javascript:alert(1)")).toBeUndefined();
    expect(parseForgeUrl("https://github.com/example-org/example-repo")).toBeUndefined();
  });
});

describe("ForgeService - GitHub", () => {
  it("tests connection via gh auth status", async () => {
    const exec = vi.fn<ForgeExecRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n",
      stderr: "",
    });
    const service = new ForgeService({ exec });

    const res = await service.testConnection(githubForge);
    expect(res.ok).toBe(true);
    expect(res.username).toBe("octocat");
    expect(res.authUsed).toBe("cli");
    expect(exec).toHaveBeenCalledWith("gh", ["auth", "status"], expect.objectContaining({ env: undefined }));
  });

  it("lists pull requests via gh CLI and supports onlyUnreviewed filter", async () => {
    const exec = vi.fn<ForgeExecRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify([
        {
          number: 10,
          title: "Fix race condition",
          url: "https://github.com/org/repo/pull/10",
          author: { login: "alice" },
          headRefName: "fix/race",
          baseRefName: "main",
          headRefOid: "abc123",
          state: "OPEN",
          isDraft: false,
          updatedAt: "2026-11-25T10:00:00Z",
          reviewDecision: null,
          reviews: [],
        },
        {
          number: 11,
          title: "Already reviewed",
          url: "https://github.com/org/repo/pull/11",
          author: { login: "bob" },
          headRefName: "feat/x",
          baseRefName: "main",
          headRefOid: "def456",
          state: "OPEN",
          isDraft: true,
          updatedAt: "2026-11-25T10:05:00Z",
          reviewDecision: "APPROVED",
          reviews: [{ id: "r1" }],
        },
      ]),
      stderr: "",
    });
    const service = new ForgeService({ exec });

    const prs = await service.listPullRequests(githubForge, "org/repo", { onlyUnreviewed: true });
    expect(prs).toHaveLength(1);
    expect(prs[0]).toEqual({
      id: "10",
      number: 10,
      title: "Fix race condition",
      url: "https://github.com/org/repo/pull/10",
      author: "alice",
      sourceBranch: "fix/race",
      targetBranch: "main",
      headSha: "abc123",
      state: "open",
      draft: false,
      updatedAt: "2026-11-25T10:00:00Z",
    });
  });

  it("lists failed GitHub Actions runs with truncated failed log excerpt", async () => {
    const longLog = "ok line\n".repeat(100) + "FAIL src/auth.test.ts: AssertionError";
    const exec = vi.fn<ForgeExecRunner>().mockImplementation(async (_cmd, args) => {
      if (args[0] === "run" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              databaseId: 9001,
              name: "CI",
              url: "https://github.com/org/repo/actions/runs/9001",
              headBranch: "main",
              headSha: "deadbeef",
              status: "completed",
              conclusion: "failure",
              updatedAt: "2026-11-25T10:10:00Z",
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "run" && args[1] === "view") {
        return { exitCode: 0, stdout: longLog, stderr: "" };
      }
      throw new Error(`Unexpected args: ${args.join(" ")}`);
    });

    const service = new ForgeService({ exec });
    const checks = await service.listFailedChecks(githubForge, "org/repo", {
      branch: "main",
      maxLogChars: 120,
    });
    expect(checks).toHaveLength(1);
    expect(checks[0].id).toBe("9001");
    expect(checks[0].commitSha).toBe("deadbeef");
    expect(checks[0].logExcerpt).toContain("...[truncated]");
    expect(checks[0].logExcerpt).toContain("AssertionError");
  });

  it("lists GitHub issues and creates a draft pull request", async () => {
    const exec = vi.fn<ForgeExecRunner>().mockImplementation(async (_cmd, args) => {
      if (args[0] === "issue" && args[1] === "list") {
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            {
              number: 5,
              title: "Memory leak",
              body: "OOM after 2h",
              url: "https://github.com/org/repo/issues/5",
              labels: [{ name: "bug" }, { name: "p1" }],
              updatedAt: "2026-11-25T09:00:00Z",
            },
          ]),
          stderr: "",
        };
      }
      if (args[0] === "pr" && args[1] === "create") {
        return {
          exitCode: 0,
          stdout: "https://github.com/org/repo/pull/55\n",
          stderr: "",
        };
      }
      return { exitCode: 1, stdout: "", stderr: "unexpected" };
    });

    const service = new ForgeService({ exec });
    const issues = await service.listIssues(githubForge, "org/repo", { labels: ["bug"] });
    expect(issues).toHaveLength(1);
    expect(issues[0].labels).toEqual(["bug", "p1"]);

    const pr = await service.createPullRequest(githubForge, "org/repo", {
      title: "Fix leak",
      body: "Closes #5",
      sourceBranch: "moshi/ap-1",
      targetBranch: "main",
      draft: true,
    });
    expect(pr).toEqual({
      number: 55,
      url: "https://github.com/org/repo/pull/55",
      title: "Fix leak",
    });
    expect(exec).toHaveBeenCalledWith(
      "gh",
      expect.arrayContaining(["pr", "create", "--draft", "--head", "moshi/ap-1", "--base", "main"]),
      expect.any(Object),
    );
  });

  it("rejects unsafe repo paths", async () => {
    const service = new ForgeService({ exec: vi.fn<ForgeExecRunner>() });
    await expect(service.listPullRequests(githubForge, "--evil/repo")).rejects.toThrow(/Invalid repository path/);
    await expect(service.listIssues(githubForge, "no-slash")).rejects.toThrow(/Invalid repository path/);
  });

  it("omits non-existent remote SSH cwd and passes -R repoPath explicitly for gh pr create", async () => {
    const exec = vi.fn<ForgeExecRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: "https://github.com/org/repo/pull/88\n",
      stderr: "",
    });
    const service = new ForgeService({ exec });

    const remotePr = await service.createPullRequest(githubForge, "org/repo", {
      title: "Remote SSH fix",
      body: "Created from SSH worktree",
      sourceBranch: "moshi/ap-ssh1",
      targetBranch: "main",
      cwd: "/srv/remote/repo",
    });

    expect(remotePr).toEqual({
      number: 88,
      url: "https://github.com/org/repo/pull/88",
      title: "Remote SSH fix",
    });

    const [cmd, args, opts] = exec.mock.calls[0];
    expect(cmd).toBe("gh");
    expect(args).toEqual([
      "pr",
      "create",
      "-R",
      "org/repo",
      "--head",
      "moshi/ap-ssh1",
      "--base",
      "main",
      "--title",
      "Remote SSH fix",
      "--body",
      "Created from SSH worktree",
    ]);
    expect(opts?.cwd).toBeUndefined();

    // When cwd exists locally, it IS passed through
    const localCwd = process.cwd();
    await service.createPullRequest(githubForge, "org/repo", {
      title: "Local fix",
      body: "Body",
      sourceBranch: "moshi/ap-local1",
      targetBranch: "main",
      cwd: localCwd,
    });
    expect(exec.mock.calls[1]?.[2]?.cwd).toBe(localCwd);
  });
});

describe("ForgeService - GitHub token and CLI fallback", () => {
  const enterprise: ForgeInstanceConfig = { ...githubForge, baseUrl: "https://github.example.test:8443", authMode: "token" };
  const enterpriseCli: ForgeInstanceConfig = { ...enterprise, authMode: "cli" };
  const token = "fixture-github-token";
  const repo = "platform/preview";
  const rest = `${enterprise.baseUrl}/api/v3`;
  const pr = { sourceBranch: "preview", targetBranch: "main", title: "Preview release", body: "Release notes", draft: true };
  const missingCli = { exitCode: 127, stdout: "", stderr: "gh: command not found" };

  it("uses the enterprise host for CLI auth and falls back to authenticated REST only when gh is unavailable", async () => {
    const exec = vi.fn<ForgeExecRunner>().mockResolvedValue(missingCli);
    const fetch = vi.fn<ForgeFetchFn>().mockResolvedValueOnce(jsonResponse({ login: "octocat" }));
    const forge = new ForgeService({ exec, fetch });
    await expect(forge.testConnection(enterpriseCli, token)).resolves.toMatchObject({ ok: true, authUsed: "token", username: "octocat" });
    expect(exec).toHaveBeenCalledExactlyOnceWith("gh", ["auth", "status", "--hostname", "github.example.test:8443"], {
      env: { GH_HOST: "github.example.test:8443" }, timeoutMs: expect.any(Number),
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${rest}/user`, expect.objectContaining({
      method: "GET", headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28" },
      signal: expect.any(AbortSignal),
    }));

    exec.mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: `Login refused for ${token}` });
    await expect(forge.testConnection(enterpriseCli, token)).resolves.toEqual({ ok: false, authUsed: "cli", message: "Login refused for [REDACTED]" });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("normalizes REST pull requests and checks, distinguishing merged PRs from closed PRs", async () => {
    const noCli = vi.fn<ForgeExecRunner>();
    const pullUrl = `${enterprise.baseUrl}/${repo}/pull/17`;
    const runUrl = `${enterprise.baseUrl}/${repo}/actions/runs/71`;
    const fetch = vi.fn<ForgeFetchFn>()
      .mockResolvedValueOnce(jsonResponse([
        { id: 117, number: 17, title: "Landed", html_url: pullUrl, merged_at: "2026-02-12T10:30:00Z", state: "closed", user: { login: "sam" }, head: { ref: "preview", sha: "abc" }, base: { ref: "main" } },
        { number: 18, title: "Rejected", state: "closed" },
      ]))
      .mockResolvedValueOnce(jsonResponse({ workflow_runs: [{ id: 71, display_title: "Build", html_url: runUrl, head_branch: "feature/fix", head_sha: "abc", conclusion: "failure" }] }));
    const forge = new ForgeService({ exec: noCli, fetch });

    await expect(forge.listPullRequests(enterprise, repo, { token, state: "merged", limit: 5 })).resolves.toEqual([{
      id: "117", number: 17, title: "Landed", url: pullUrl, state: "merged", author: "sam", draft: false,
      sourceBranch: "preview", targetBranch: "main", headSha: "abc", updatedAt: "",
    }]);
    await expect(forge.listFailedChecks(enterprise, repo, { token, branch: "feature/fix", limit: 2 })).resolves.toEqual([{
      id: "71", name: "Build", url: runUrl, branch: "feature/fix", commitSha: "abc", status: "failure", updatedAt: "",
    }]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `${rest}/repos/${repo}/pulls?state=closed&per_page=5`,
      `${rest}/repos/${repo}/actions/runs?status=failure&per_page=2&branch=feature%2Ffix`,
    ]);
    expect(noCli).not.toHaveBeenCalled();
  });

  it("filters pull requests out of REST issues and posts the draft payload after CLI lookup fails", async () => {
    const issueUrl = `https://github.com/${repo}/issues/4`;
    const pullUrl = `https://github.com/${repo}/pull/9`;
    const exec = vi.fn<ForgeExecRunner>().mockResolvedValue(missingCli);
    const fetch = vi.fn<ForgeFetchFn>()
      .mockResolvedValueOnce(jsonResponse([
        { number: 4, title: "Fix report", html_url: issueUrl, labels: ["bug", { name: "needs review" }, {}] },
        { number: 5, title: "PR returned from issues endpoint", pull_request: {} },
      ]))
      .mockResolvedValueOnce(jsonResponse({ number: 9, html_url: pullUrl, title: pr.title }, 201));
    const forge = new ForgeService({ exec, fetch });
    await expect(forge.listIssues(githubForge, repo, { token, state: "all", labels: ["bug", "needs review"], limit: 3 })).resolves.toEqual([{
      id: "4", number: 4, title: "Fix report", url: issueUrl, labels: ["bug", "needs review"], body: "", updatedAt: "",
    }]);
    await expect(forge.createPullRequest(githubForge, repo, { ...pr, token })).resolves.toEqual({ number: 9, url: pullUrl, title: pr.title });
    expect(fetch).toHaveBeenNthCalledWith(1, `https://api.github.com/repos/${repo}/issues?state=all&per_page=3&labels=bug%2Cneeds+review`, expect.objectContaining({ method: "GET" }));
    expect(fetch).toHaveBeenNthCalledWith(2, `https://api.github.com/repos/${repo}/pulls`, expect.objectContaining({
      method: "POST", headers: expect.objectContaining({ "Content-Type": "application/json", Authorization: `Bearer ${token}` }),
      body: JSON.stringify({ title: pr.title, body: pr.body, head: "preview", base: "main", draft: true }),
    }));
  });

  it("requires a token before any token-mode operation and redacts REST errors", async () => {
    const exec = vi.fn<ForgeExecRunner>();
    const fetch = vi.fn<ForgeFetchFn>();
    const forge = new ForgeService({ exec, fetch });
    const message = "No GitHub API token configured in Keychain";
    await expect(forge.testConnection(enterprise)).resolves.toEqual({ ok: false, authUsed: "token", message });
    await expect(forge.listPullRequests(enterprise, repo)).rejects.toThrow(message);
    await expect(forge.listFailedChecks(enterprise, repo)).rejects.toThrow(message);
    await expect(forge.listIssues(enterprise, repo)).rejects.toThrow(message);
    await expect(forge.createPullRequest(enterprise, repo, pr)).rejects.toThrow(message);
    expect(exec).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();

    fetch.mockResolvedValueOnce(textResponse(`Invalid credential ${token}`, 401));
    await expect(forge.testConnection(enterprise, token)).resolves.toEqual({
      ok: false, authUsed: "token", message: "GitHub API 401: Invalid credential [REDACTED]",
    });
    fetch.mockResolvedValueOnce(textResponse("upstream did not return JSON"));
    await expect(forge.testConnection(enterprise, token)).resolves.toMatchObject({
      ok: false, authUsed: "token", message: expect.stringContaining("GitHub API /user"),
    });
  });
});

describe("ForgeService - GitLab (GitLab.com & self-hosted)", () => {
  it("keeps failed pipelines visible when glab cannot provide a trace", async () => {
    const repo = "platform/core/preview";
    const project = `projects/${encodeURIComponent(repo)}`;
    const branch = "fix/build";
    const exec = vi.fn<ForgeExecRunner>().mockImplementation(async (_command, [, endpoint]) => {
      switch (endpoint) {
        case `${project}/pipelines?status=failed&per_page=3&ref=fix%2Fbuild`:
          return { exitCode: 0, stderr: "", stdout: JSON.stringify([
            { id: 4, ref: branch, sha: "abcd", status: "failed" },
            { id: 5, ref: branch, sha: "ef01", status: "failed" },
          ]) };
        case `${project}/pipelines/4/jobs?scope[]=failed`:
          return { exitCode: 0, stderr: "", stdout: JSON.stringify([{ id: 13, name: "build" }]) };
        case `${project}/pipelines/5/jobs?scope[]=failed`:
          return { exitCode: 0, stderr: "", stdout: "invalid JSON from completed pipeline" };
        case `${project}/jobs/13/trace`:
          return { exitCode: 0, stderr: "", stdout: "build exited with 1\n" };
        default:
          throw new Error(`Unexpected glab endpoint ${endpoint}`);
      }
    });
    const fetch = vi.fn<ForgeFetchFn>();
    const forge = new ForgeService({ exec, fetch });
    await expect(forge.listFailedChecks(gitlabCliForge, repo, { branch, limit: 3 })).resolves.toMatchObject([
      { id: "4", name: `${branch} / build`, branch, commitSha: "abcd", status: "failed", logExcerpt: "[job: build]\nbuild exited with 1" },
      { id: "5", name: "Pipeline #5", branch, commitSha: "ef01", status: "failed", logExcerpt: undefined },
    ]);
    expect(exec.mock.calls.map(([command, args]) => [command, ...args])).toEqual([
      ["glab", "api", `${project}/pipelines?status=failed&per_page=3&ref=fix%2Fbuild`],
      ["glab", "api", `${project}/pipelines/4/jobs?scope[]=failed`],
      ["glab", "api", `${project}/jobs/13/trace`],
      ["glab", "api", `${project}/pipelines/5/jobs?scope[]=failed`],
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("encodes glab issue filters and distinguishes a missing CLI from an API rejection", async () => {
    const token = "fixture-gitlab-token";
    const first = { iid: 4, title: "Build failure", labels: ["bug"] };
    const exec = vi.fn<ForgeExecRunner>()
      .mockResolvedValueOnce({ exitCode: 0, stderr: "", stdout: JSON.stringify([first]) })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: `Unauthorized using ${token}` })
      .mockResolvedValueOnce({ exitCode: 1, stdout: "", stderr: "glab not recognized" });
    const fetch = vi.fn<ForgeFetchFn>().mockResolvedValueOnce(jsonResponse([{ ...first, iid: 7 }]));
    const forge = new ForgeService({ exec, fetch });
    const repo = "platform/team/app";
    const options = { state: "closed" as const, labels: ["  bug  ", "", "needs review"], limit: 2, token };
    const endpoint = "projects/platform%2Fteam%2Fapp/issues?state=closed&per_page=2&order_by=updated_at&sort=desc&labels=bug%2Cneeds+review";
    await expect(forge.listIssues(gitlabCliForge, repo, options)).resolves.toMatchObject([{ id: "4", number: 4, title: "Build failure", body: "", labels: ["bug"] }]);
    expect(exec).toHaveBeenNthCalledWith(1, "glab", ["api", endpoint], {
      env: { GITLAB_HOST: "gitlab.example.com:8443" }, timeoutMs: expect.any(Number),
    });
    await expect(forge.listIssues(gitlabCliForge, repo, options)).rejects.toThrow("glab api issues failed: Unauthorized using [REDACTED]");
    expect(fetch).not.toHaveBeenCalled();
    await expect(forge.listIssues(gitlabCliForge, repo, options)).resolves.toMatchObject([{ id: "7", number: 7 }]);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${gitlabCliForge.baseUrl}/api/v4/${endpoint}`, expect.objectContaining({
      method: "GET", headers: expect.objectContaining({ "PRIVATE-TOKEN": token }),
    }));
  });

  it("tests connection via REST API v4 with PRIVATE-TOKEN and never leaks token in errors", async () => {
    const secretToken = "test-gitlab-super-secret-99999";
    const fetchMock = vi
      .fn<ForgeFetchFn>()
      .mockResolvedValueOnce(jsonResponse({ username: "alex", name: "Alex" }))
      .mockResolvedValueOnce(textResponse(`401 Unauthorized for ${secretToken}`, 401));

    const service = new ForgeService({ fetch: fetchMock });

    const ok = await service.testConnection(gitlabSelfHostedTokenForge, secretToken);
    expect(ok).toMatchObject({ ok: true, username: "alex", authUsed: "token" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://gitlab.example.com/api/v4/user",
      expect.objectContaining({
        headers: expect.objectContaining({ "PRIVATE-TOKEN": secretToken }),
      }),
    );

    const fail = await service.testConnection(gitlabSelfHostedTokenForge, secretToken);
    expect(fail.ok).toBe(false);
    expect(fail.message).not.toContain(secretToken);
    expect(fail.message).toContain("[REDACTED]");

    const noToken = await service.testConnection(gitlabSelfHostedTokenForge, undefined);
    expect(noToken.ok).toBe(false);
    expect(noToken.message).toContain("No GitLab API token");
  });

  it("lists MRs, failed pipelines with job trace excerpt, issues, and creates MRs on self-hosted GitLab with nested groups", async () => {
    const token = "test-gitlab-corp-token";
    const repoPath = "platform/core/backend";
    const encoded = encodeURIComponent(repoPath);

    const fetchMock = vi.fn<ForgeFetchFn>().mockImplementation(async (input, init) => {
      const url = String(input);
      expect((init?.headers as Record<string, string>)["PRIVATE-TOKEN"]).toBe(token);

      if (url.includes(`/projects/${encoded}/merge_requests`) && (init?.method ?? "GET") === "GET") {
        return jsonResponse([
          {
            id: 500,
            iid: 42,
            title: "Add caching layer",
            web_url: "https://gitlab.example.com/platform/core/backend/-/merge_requests/42",
            author: { username: "dev1" },
            source_branch: "feat/cache",
            target_branch: "main",
            sha: "cafe0123",
            state: "opened",
            draft: false,
            updated_at: "2026-11-25T11:00:00Z",
          },
        ]);
      }
      if (url.includes(`/projects/${encoded}/pipelines?`)) {
        return jsonResponse([
          {
            id: 7001,
            ref: "main",
            sha: "beef9999",
            status: "failed",
            web_url: "https://gitlab.example.com/platform/core/backend/-/pipelines/7001",
            updated_at: "2026-11-25T11:10:00Z",
          },
        ]);
      }
      if (url.includes(`/projects/${encoded}/pipelines/7001/jobs?scope[]=failed`)) {
        return jsonResponse([{ id: 8801, name: "unit-tests", stage: "test", status: "failed" }]);
      }
      if (url.includes(`/projects/${encoded}/jobs/8801/trace`)) {
        return textResponse("\u001b[31mERROR:\u001b[0m expected 200 to equal 500\n");
      }
      if (url.includes(`/projects/${encoded}/issues?`)) {
        return jsonResponse([
          {
            id: 900,
            iid: 19,
            title: "Timeout in worker",
            description: "Seen on prod cluster",
            web_url: "https://gitlab.example.com/platform/core/backend/-/issues/19",
            labels: ["bug", "urgent"],
            updated_at: "2026-11-25T10:30:00Z",
          },
        ]);
      }
      if (url.endsWith(`/projects/${encoded}/merge_requests`) && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({
          iid: 43,
          web_url: "https://gitlab.example.com/platform/core/backend/-/merge_requests/43",
          title: body.title,
        });
      }
      return textResponse(`Unexpected URL: ${url}`, 404);
    });

    const service = new ForgeService({ fetch: fetchMock });

    const mrs = await service.listPullRequests(gitlabSelfHostedTokenForge, repoPath, { token });
    expect(mrs).toEqual([
      {
        id: "500",
        number: 42,
        title: "Add caching layer",
        url: "https://gitlab.example.com/platform/core/backend/-/merge_requests/42",
        author: "dev1",
        sourceBranch: "feat/cache",
        targetBranch: "main",
        headSha: "cafe0123",
        state: "open",
        draft: false,
        updatedAt: "2026-11-25T11:00:00Z",
      },
    ]);

    const checks = await service.listFailedChecks(gitlabSelfHostedTokenForge, repoPath, {
      token,
      branch: "main",
    });
    expect(checks).toHaveLength(1);
    expect(checks[0].name).toBe("main / unit-tests");
    expect(checks[0].logExcerpt).toBe("[job: unit-tests]\nERROR: expected 200 to equal 500");

    const issues = await service.listIssues(gitlabSelfHostedTokenForge, repoPath, {
      token,
      labels: ["bug"],
    });
    expect(issues).toHaveLength(1);
    expect(issues[0].number).toBe(19);
    expect(issues[0].body).toBe("Seen on prod cluster");

    const created = await service.createPullRequest(gitlabSelfHostedTokenForge, repoPath, {
      title: "Fix worker timeout",
      body: "Increases retry budget",
      sourceBranch: "moshi/ap-2",
      targetBranch: "main",
      draft: true,
      token,
    });
    expect(created).toEqual({
      number: 43,
      url: "https://gitlab.example.com/platform/core/backend/-/merge_requests/43",
      title: "Draft: Fix worker timeout",
    });
  });

  it("uses glab CLI with GITLAB_HOST and falls back to REST API when glab is unavailable and token is provided", async () => {
    const exec = vi
      .fn<ForgeExecRunner>()
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: "✓ Logged in to gitlab.example.com:8443 as alice\n",
        stderr: "",
      })
      .mockResolvedValueOnce({
        exitCode: 127,
        stdout: "",
        stderr: "glab: command not found",
      });

    const fetchMock = vi.fn<ForgeFetchFn>().mockResolvedValue(
      jsonResponse([
        {
          id: 1,
          iid: 7,
          title: "Fallback MR",
          web_url: "https://gitlab.example.com:8443/team/app/-/merge_requests/7",
          author: { username: "bob" },
          source_branch: "b1",
          target_branch: "main",
          sha: "111222",
          state: "opened",
          updated_at: "2026-11-25T12:00:00Z",
        },
      ]),
    );

    const service = new ForgeService({ exec, fetch: fetchMock });

    const conn = await service.testConnection(gitlabCliForge);
    expect(conn).toMatchObject({ ok: true, authUsed: "cli", username: "alice" });
    expect(exec).toHaveBeenCalledWith(
      "glab",
      ["auth", "status"],
      expect.objectContaining({ env: { GITLAB_HOST: "gitlab.example.com:8443" } }),
    );

    const mrs = await service.listPullRequests(gitlabCliForge, "team/app", {
      token: "test-gitlab-fallback-token",
    });
    expect(mrs).toHaveLength(1);
    expect(mrs[0].title).toBe("Fallback MR");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("omits non-existent remote SSH cwd and passes -R repoPath explicitly for glab mr create", async () => {
    const exec = vi.fn<ForgeExecRunner>().mockResolvedValue({
      exitCode: 0,
      stdout: "https://gitlab.example.com:8443/team/sub/app/-/merge_requests/91\n",
      stderr: "",
    });
    const service = new ForgeService({ exec });

    const created = await service.createPullRequest(gitlabCliForge, "team/sub/app", {
      title: "Remote GitLab MR",
      body: "From SSH box",
      sourceBranch: "moshi/ap-gl1",
      targetBranch: "main",
      cwd: "/srv/remote/repo",
    });

    expect(created).toEqual({
      number: 91,
      url: "https://gitlab.example.com:8443/team/sub/app/-/merge_requests/91",
      title: "Remote GitLab MR",
    });

    const [cmd, args, opts] = exec.mock.calls[0];
    expect(cmd).toBe("glab");
    expect(args).toEqual([
      "mr",
      "create",
      "-R",
      "team/sub/app",
      "--source-branch",
      "moshi/ap-gl1",
      "--target-branch",
      "main",
      "--title",
      "Remote GitLab MR",
      "--description",
      "From SSH box",
      "--yes",
    ]);
    expect(opts?.cwd).toBeUndefined();
    expect(opts?.env).toEqual({ GITLAB_HOST: "gitlab.example.com:8443" });
  });
});
