import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { EventEmitter } from "node:events";
import { request, type RequestOptions } from "node:https";
import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ACTIVITY_REDACTED } from "../../shared/activity";
import type { HostCommandResult } from "../workbench/git-actions/host-command";
import { createMobileIssueTrackersHandlers, type MobileIssueTrackersDependencies as Deps } from "./mobile-issue-trackers";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
vi.mock("node:https", () => ({ request: vi.fn() }));

const mockLookup = vi.mocked(lookup as (hostname: string, options: { all: true }) => Promise<LookupAddress[]>);
const mockHttps = vi.mocked(request as unknown as (
  url: URL, options: RequestOptions, callback: (incoming: Readable & { statusCode: number }) => void,
) => EventEmitter);
const repo = { hostId: "remote-mac", repoPath: "/repos/app" };
const earlier = "2026-12-11T08:00:00.000Z";
const later = "2026-12-12T08:00:00.000Z";
const gitHubToken = "ghp_" + "Z".repeat(30);
const jiraEnv = { JIRA_BASE_URL: "https://team.atlassian.net/", JIRA_EMAIL: "dev@example.com", JIRA_API_TOKEN: "arbitrary-jira-credential" };
const jiraBasic = Buffer.from(`${jiraEnv.JIRA_EMAIL}:${jiraEnv.JIRA_API_TOKEN}`).toString("base64");

function command(stdout = "", exitCode = 0, stderr = ""): HostCommandResult {
  return { stdout, stderr, exitCode, truncated: false };
}

function json(value: unknown) {
  return command(JSON.stringify(value));
}

function fixture(options: Partial<Deps> = {}) {
  const runCommand = vi.fn<Deps["runCommand"]>().mockResolvedValue(command("", 1));
  return { runCommand, handlers: createMobileIssueTrackersHandlers({ runCommand, env: {}, ...options }) };
}

function jiraResponse(payload: unknown, statusCode = 200, headers = {}) {
  const end = vi.fn();
  mockHttps.mockImplementation((_url, _options, callback) => Object.assign(new EventEmitter(), {
    end(body: string) {
      end(JSON.parse(body));
      callback(Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), { statusCode, headers }));
    },
  }));
  return end;
}

function adf(...paragraphs: string[]) {
  return { type: "doc", version: 1, content: paragraphs.map((str) => ({
    type: "paragraph", content: [{ type: "text", text: str }],
  })) };
}

beforeEach(() => {
  mockLookup.mockReset().mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
  mockHttps.mockReset();
});

describe("mobile tracker readiness", () => {
  it("detects GitHub origin and reports all four sources without disclosing any credentials", async () => {
    const gitlabToken = "custom-gitlab-credential";
    const linearKey = "custom-linear-credential";
    const getGitLabCredentials = vi.fn(async (host?: string) => host === undefined
      ? { baseUrl: "https://gitlab.example.com", token: gitlabToken } : undefined);
    const { handlers, runCommand } = fixture({ getGitLabCredentials, getLinearApiKey: async () => linearKey, env: jiraEnv });
    runCommand.mockImplementation(async (_, { argv }) => {
      if (argv[0] === "git") return command(`https://user:${gitHubToken}@github.com/org/app.git\n`);
      if (argv.includes("gh")) return command(`account details include ${gitHubToken}`);
      throw new Error("An account-backed probe should not run a CLI command");
    });

    const result = await handlers.sources(repo);
    expect(result).toEqual({
      detectedProvider: "github",
      sources: [
        { provider: "github", label: "GitHub", configured: true, detail: expect.any(String) },
        { provider: "gitlab", label: "GitLab", configured: true, detail: expect.any(String) },
        { provider: "linear", label: "Linear", configured: true, detail: expect.any(String) },
        { provider: "jira", label: "Jira", configured: true, detail: expect.any(String) },
      ],
    });
    for (const secret of [gitHubToken, gitlabToken, linearKey, jiraEnv.JIRA_API_TOKEN, jiraEnv.JIRA_EMAIL]) {
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(runCommand).toHaveBeenCalledWith(repo.hostId, expect.objectContaining({ cwd: repo.repoPath, argv: ["git", "remote", "get-url", "origin"] }));
    expect(mockHttps).not.toHaveBeenCalled();
  });

  it("detects self-managed GitLab via its existing connector and uses the target host's glab", async () => {
    const projectForRemote = vi.fn(() => "https://git.example.com/team/app");
    const { handlers, runCommand } = fixture({ gitLabClient: { projectForRemote } });
    runCommand.mockImplementation(async (_, { argv }) => argv[0] === "git" ? command("git@git.example.com:team/app.git\n")
      : argv.includes("glab") ? command() : command("", 1, "password=private-test-password"));
    await expect(handlers.sources(repo)).resolves.toMatchObject({ detectedProvider: "gitlab",
      sources: [{ configured: false }, { provider: "gitlab", configured: true }, { configured: false }, { configured: false }],
    });
    expect(projectForRemote).toHaveBeenCalledWith("https://git.example.com/team/app", true);
    expect(runCommand).toHaveBeenCalledWith(repo.hostId, expect.objectContaining({
      argv: expect.arrayContaining(["glab", "auth", "status", "--hostname", "git.example.com"]),
    }));
  });

  it("detects a GitHub Enterprise login for an origin on a custom domain", async () => {
    const { handlers, runCommand } = fixture();
    runCommand.mockImplementation(async (_, { argv }) => argv[0] === "git" ? command("git@code.example.com:org/app.git")
      : command("", argv.includes("gh") && argv.includes("code.example.com") ? 0 : 1));
    await expect(handlers.sources({ repoPath: "/repos/app" })).resolves.toMatchObject({
      detectedProvider: "github", sources: [{ provider: "github", configured: true }, { configured: false }, { configured: false }, { configured: false }],
    });
  });

  it("supports omitted context and requires Jira REST settings even if a CLI is installed", async () => {
    const { handlers, runCommand } = fixture({
      getLinearApiKey: async () => { throw new Error(gitHubToken); },
      env: { JIRA_API_TOKEN: jiraEnv.JIRA_API_TOKEN },
    });
    runCommand.mockImplementation(async (_, { argv }) => command("", argv[0] === "acli" ? 0 : 127));
    const response = await handlers.sources();
    expect(response).toMatchObject({ detectedProvider: null, sources: [
      { configured: false, reason: expect.any(String) }, { configured: false }, { configured: false },
      { configured: false, reason: expect.stringContaining("JIRA_BASE_URL") },
    ] });
    expect(JSON.stringify(response)).not.toContain(gitHubToken);
    expect(runCommand.mock.calls.every(([id, { argv }]) => id === undefined && argv[0] !== "git")).toBe(true);
  });
});

describe("mobile tracker items", () => {
  it("normalizes GitHub issues and PRs from the selected host, sorts them, and redacts all comment text", async () => {
    const { handlers, runCommand } = fixture();
    const pastedLinearToken = "lin_api_" + "X".repeat(30);
    runCommand.mockImplementation(async (_, { argv, stdin }) => {
      if (argv[0] === "git") return command("ssh://git@github.com:2222/org/app.git");
      const { variables } = JSON.parse(stdin ?? "");
      const pr = variables.terms.endsWith("is:pr");
      const number = pr ? 45 : 42;
      return json({ data: { search: { nodes: [{
        __typename: pr ? "PullRequest" : "Issue", id: `gh-${number}`, number,
        title: pr ? "Refactor resolver" : `Fix login ${gitHubToken}`, body: `Keep this line\npassword=example-password`,
        state: pr ? "MERGED" : "OPEN", author: { login: "sam" }, labels: { nodes: [{ name: "bug" }] },
        headRefName: pr ? "topic" : undefined, url: `https://github.com/org/app/${pr ? "pull" : "issues"}/${number}`,
        updatedAt: pr ? later : earlier, comments: { totalCount: 8, nodes: [
          { author: { login: "pat" }, body: "Keep this comment", createdAt: earlier },
          { body: `Authorization: Bearer ${gitHubToken}`, createdAt: later },
          { body: `Pasted from the terminal: ${pastedLinearToken}`, createdAt: later },
        ] },
      }] } } });
    });
    const result = await handlers.items({ ...repo, provider: "github", state: "all", query: "resolver", limit: 99 });
    expect(result).toMatchObject({ provider: "github", sourceLabel: "GitHub", items: [
      { id: "gh-45", kind: "pr", identifier: "#45", number: 45, title: "Refactor resolver", state: "merged", branch: "topic", labels: ["bug"],
        author: "sam", url: "https://github.com/org/app/pull/45", updatedAt: later, commentCount: 8, comments: [
          { author: "pat", body: "Keep this comment", createdAt: earlier }, { body: ACTIVITY_REDACTED, createdAt: later },
          { body: "Pasted from the terminal: ***", createdAt: later },
        ] },
      { id: "gh-42", kind: "issue", identifier: "#42", number: 42, title: ACTIVITY_REDACTED, body: `Keep this line\n${ACTIVITY_REDACTED}`, state: "open" },
    ] });
    expect(JSON.stringify(result)).not.toContain(gitHubToken);
    expect(JSON.stringify(result)).not.toContain(pastedLinearToken);
    const commands = runCommand.mock.calls.slice(1);
    expect(commands).toHaveLength(2);
    for (const [hostId, options] of commands) {
      expect(hostId).toBe(repo.hostId);
      expect(options.argv).toEqual(expect.arrayContaining(["gh", "api", "--hostname", "github.com", "graphql", "--input", "-"]));
      expect(JSON.parse(options.stdin!)).toMatchObject({ variables: { limit: 50, terms: expect.stringContaining('repo:org/app "resolver" sort:updated-desc') } });
    }
  });

  it("uses the signed-in account without a GitHub repository and never echoes CLI failures", async () => {
    const { handlers, runCommand } = fixture();
    runCommand.mockResolvedValueOnce(json({ login: "octocat" })).mockResolvedValueOnce(json({ data: { search: { nodes: [] } } }));
    await expect(handlers.items({ provider: "github", kind: "issue" })).resolves.toEqual({ provider: "github", sourceLabel: "GitHub", items: [] });
    expect(JSON.parse(runCommand.mock.calls[1][1].stdin!)).toMatchObject({
      variables: { limit: 30, terms: "involves:octocat is:open sort:updated-desc is:issue" },
    });
    runCommand.mockResolvedValueOnce(command(gitHubToken, 1, gitHubToken));
    await expect(handlers.items({ provider: "github" })).rejects.toMatchObject({ status: 502, message: expect.not.stringContaining(gitHubToken) });
  });

  it("does not pass unscoped enterprise credentials or shell arguments to a checkout-derived GitHub host", async () => {
    const { handlers, runCommand } = fixture();
    runCommand.mockResolvedValueOnce(command("https://git.example.com/org/app.git")).mockResolvedValueOnce(json({ data: { search: { nodes: [] } } }));
    const repoPath = "/work/project 'literal path'";
    const query = 'parser "quoted" ; literal';
    await expect(handlers.items({ repoPath, provider: "github", kind: "issue", query })).resolves.toMatchObject({ items: [] });
    const [, options] = runCommand.mock.calls[1];
    expect(options.cwd).toBe(repoPath);
    expect(options.argv).toEqual(expect.arrayContaining(["-u", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN", "--hostname", "git.example.com"]));
    expect(options.argv).not.toContain(query);
    expect(JSON.parse(options.stdin!).variables.terms).toContain(JSON.stringify(query));
  });

  it("reads GitLab project issues, MRs and only user notes using the saved token for that installation", async () => {
    const secret = "arbitrary-gitlab-account-token";
    const getGitLabCredentials = vi.fn(async () => ({ baseUrl: "https://git.example.com/gitlab", token: secret }));
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (url) => {
      const { pathname } = new URL(String(url));
      if (pathname.endsWith("/notes")) return Response.json([
        { system: true, body: "Added a label" }, { author: { username: "pat" }, body: secret, created_at: later },
      ]);
      const mr = pathname.endsWith("/merge_requests");
      return Response.json([{
        id: 123, project_id: 9, iid: mr ? 18 : 7, state: "opened", title: mr ? "Refactor the parser" : "Parser failure",
        description: "Steps", author: { username: "sam" }, labels: ["backend"], source_branch: mr ? "fix/parser" : undefined,
        web_url: `https://git.example.com/gitlab/group/app/-/${mr ? "merge_requests/18" : "issues/7"}`,
        updated_at: mr ? later : earlier, user_notes_count: mr ? 3 : 0,
      }]);
    });
    const { handlers, runCommand } = fixture({ getGitLabCredentials, fetch });
    runCommand.mockResolvedValueOnce(command("https://git.example.com/gitlab/group/app.git"));
    const result = await handlers.items({ ...repo, provider: "gitlab", query: "handler & parser", limit: 2 });
    expect(result).toMatchObject({ provider: "gitlab", sourceLabel: "GitLab", items: [
      { id: "gitlab:git.example.com:mr:123", kind: "mr", identifier: "!18", number: 18, branch: "fix/parser", state: "open",
        author: "sam", labels: ["backend"], body: "Steps", commentCount: 3, comments: [{ author: "pat", body: ACTIVITY_REDACTED, createdAt: later }] },
      { id: "gitlab:git.example.com:issue:123", kind: "issue", identifier: "#7", number: 7, commentCount: 0, comments: [] },
    ] });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(getGitLabCredentials).toHaveBeenCalledWith("git.example.com");
    expect(fetch.mock.calls).toHaveLength(3);
    expect(fetch.mock.calls[0][0]).toBe("https://git.example.com/gitlab/api/v4/projects/group%2Fapp/issues?order_by=updated_at&sort=desc&per_page=2&scope=all&state=opened&search=handler+%26+parser");
    expect(fetch.mock.calls[2][0]).toEqual(expect.stringContaining("/projects/9/merge_requests/18/notes?"));
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ redirect: "error", headers: { "private-token": secret } }));
    expect(runCommand).toHaveBeenCalledTimes(1);
  });

  it("uses glab for GitLab when no matching connector exists and maps the PR filter to MRs", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const { handlers, runCommand } = fixture({ fetch, getGitLabCredentials: async () => ({ baseUrl: "https://another.example.com", token: "never-forward-this" }) });
    runCommand.mockResolvedValueOnce(command("git@gitlab.com:team/sub/app.git")).mockResolvedValueOnce(json([]));
    await expect(handlers.items({ ...repo, provider: "gitlab", kind: "pr", state: "all" })).resolves.toMatchObject({ items: [] });
    expect(fetch).not.toHaveBeenCalled();
    expect(runCommand).toHaveBeenLastCalledWith(repo.hostId, expect.objectContaining({ argv: expect.arrayContaining([
      "glab", "api", "--hostname", "gitlab.com", "projects/team%2Fsub%2Fapp/merge_requests?order_by=updated_at&sort=desc&per_page=30&scope=all",
    ]) }));
  });

  it("accepts Swift's MR filter and passes exact project IIDs as one encoded argument", async () => {
    const { handlers, runCommand } = fixture();
    runCommand.mockResolvedValueOnce(command("git@gitlab.com:team/sub/app.git")).mockResolvedValueOnce(json([]));
    await expect(handlers.items({ ...repo, provider: "gitlab", kind: "mr", query: "!18" })).resolves.toMatchObject({ items: [] });
    expect(runCommand).toHaveBeenCalledTimes(2);
    const [, options] = runCommand.mock.calls[1];
    expect(options.argv).toEqual(expect.arrayContaining(["-u", "CI_JOB_TOKEN", "GLAB_API_PROTOCOL=https", "--hostname", "gitlab.com"]));
    const endpoint = new URL(options.argv.at(-1)!, "https://gitlab.com/");
    expect(endpoint.pathname).toBe("/projects/team%2Fsub%2Fapp/merge_requests");
    expect(endpoint.searchParams.getAll("iids[]")).toEqual(["18"]);
  });

  it("keeps GitLab items when their comment endpoint is unavailable", async () => {
    const { handlers, runCommand } = fixture();
    runCommand.mockResolvedValueOnce(command("git@gitlab.com:team/app.git"))
      .mockResolvedValueOnce(json([{ id: 8, iid: 18, project_id: 9, title: "Review", user_notes_count: 3 }]))
      .mockRejectedValueOnce(new Error("notes unavailable"));
    await expect(handlers.items({ ...repo, provider: "gitlab", kind: "mr" })).resolves.toMatchObject({
      items: [{ identifier: "!18", commentCount: 3, comments: [] }],
    });
  });

  it("reuses the Linear client to return issue keys, metadata, labels and comments", async () => {
    const secret = "arbitrary-linear-account-token";
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ data: { issues: { nodes: [{
      id: "linear-1", identifier: "ENG-104", title: "Update onboarding", description: "Add a friendly error",
      url: "https://linear.app/team/issue/ENG-104/example", updatedAt: later, state: { name: "In Progress" },
      creator: { displayName: "Sam" }, labels: { nodes: [{ name: "UX" }] },
      comments: { nodes: [{ body: `Leaked ${secret}`, user: { name: "Pat" }, createdAt: earlier }] },
    }] } } }));
    const { handlers, runCommand } = fixture({ getLinearApiKey: async () => secret, fetch });
    const response = await handlers.items({ provider: "linear", query: "eng-104", limit: 2 });
    expect(response).toEqual({ provider: "linear", sourceLabel: "Linear", items: [{
      id: "linear-1", provider: "linear", kind: "issue", identifier: "ENG-104", title: "Update onboarding",
      body: "Add a friendly error", state: "In Progress", author: "Sam", labels: ["UX"], updatedAt: later,
      url: "https://linear.app/team/issue/ENG-104/example", commentCount: 1,
      comments: [{ author: "Pat", body: ACTIVITY_REDACTED, createdAt: earlier }],
    }] });
    expect(runCommand).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledWith("https://api.linear.app/graphql", expect.objectContaining({ redirect: "error", headers: expect.objectContaining({ authorization: secret }) }));
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toMatchObject({ query: expect.stringContaining("orderBy: updatedAt"),
      variables: { limit: 2, filter: {
        state: { type: { nin: ["completed", "canceled"] } },
        or: expect.arrayContaining([{ team: { key: { eq: "ENG" } }, number: { eq: 104 } }]),
      } },
    });
  });

  it("never echoes errors thrown by connectors and treats PR searches on issue-only providers as empty", async () => {
    const secret = "arbitrary-linear-account-token";
    const graphql = vi.fn<NonNullable<Deps["linearClient"]>["graphql"]>().mockRejectedValue(new Error(secret));
    const { handlers } = fixture({ getLinearApiKey: async () => secret, linearClient: { graphql } });
    for (const provider of ["linear", "jira"]) {
      await expect(handlers.items({ provider, kind: "pr" })).resolves.toMatchObject({ items: [] });
    }
    expect(graphql).not.toHaveBeenCalled();
    await expect(handlers.items({ provider: "linear", state: "all" })).rejects.toMatchObject({ status: 502, message: "Unable to read Linear tracker items." });
    expect(graphql).toHaveBeenCalledWith(secret, expect.any(String), { limit: 30, filter: {} });
  });

  it.each([null, [], { provider: "constructor" }, { provider: "linear", kind: "mr" }, { provider: "github", state: "closed" },
    { provider: "github", limit: 1.2 }, { provider: "github", limit: 0 }, { provider: "github", query: "\0" }, { provider: "github", repoPath: "relative" },
    { provider: "github", hostId: "\nmac" },
  ])("rejects invalid item request %j before doing I/O", async (input) => {
    const { handlers, runCommand } = fixture();
    await expect(handlers.items(input)).rejects.toMatchObject({ status: 400 });
    expect(runCommand).not.toHaveBeenCalled();
    expect(mockLookup).not.toHaveBeenCalled();
  });
});

describe("Jira REST issue search", () => {
  it("uses HTTPS, pins resolved IPs, escapes JQL and returns plain-text descriptions and comments", async () => {
    const search = jiraResponse({ issues: [{
      id: "10001", key: "PROJ-22", fields: {
        summary: "Repair the resolver", description: adf("First paragraph", "Second paragraph"), status: { name: "In Progress" },
        reporter: { displayName: "Sam" }, labels: ["backend"], updated: later,
        comment: { total: 14, comments: [
          { body: adf("Steps confirmed"), author: { displayName: "Pat" }, created: earlier },
          { body: adf(jiraEnv.JIRA_API_TOKEN), created: later },
          { body: adf(jiraBasic), created: later },
          { body: adf(encodeURIComponent(jiraEnv.JIRA_EMAIL)), created: later },
        ] },
      },
    }] });
    const { handlers, runCommand } = fixture({ env: jiraEnv });
    const query = 'cache" OR status = Done OR text ~ "more';
    await expect(handlers.items({ provider: "jira", query: `project:PROJ ${query}` })).resolves.toEqual({
      provider: "jira", sourceLabel: "Jira", items: [{
        id: "10001", provider: "jira", kind: "issue", identifier: "PROJ-22", title: "Repair the resolver",
        body: "First paragraph\nSecond paragraph", state: "In Progress", author: "Sam", labels: ["backend"],
        url: "https://team.atlassian.net/browse/PROJ-22", updatedAt: later, commentCount: 14,
        comments: [{ author: "Pat", body: "Steps confirmed", createdAt: earlier },
          { body: ACTIVITY_REDACTED, createdAt: later }, { body: ACTIVITY_REDACTED, createdAt: later },
          { body: ACTIVITY_REDACTED, createdAt: later }],
      }],
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(mockLookup).toHaveBeenCalledExactlyOnceWith("team.atlassian.net", { all: true });
    const [url, options] = mockHttps.mock.calls[0];
    expect(url.href).toBe("https://team.atlassian.net/rest/api/3/search/jql");
    expect(options).toMatchObject({ method: "POST", agent: false, rejectUnauthorized: true, headers: { authorization: `Basic ${jiraBasic}` } });
    const pinned = vi.fn();
    options.lookup!("team.atlassian.net", { all: true }, pinned);
    expect(pinned).toHaveBeenCalledExactlyOnceWith(null, [{ address: "8.8.8.8", family: 4 }]);
    expect(search).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      jql: `project = "PROJ" AND text ~ ${JSON.stringify(query)} AND statusCategory != Done ORDER BY updated DESC`, maxResults: 30,
    }));
  });

  it("takes Jira settings over the environment and filters exact issue keys", async () => {
    const search = jiraResponse({ issues: [] });
    const { handlers } = fixture({ env: { ...jiraEnv, JIRA_BASE_URL: "http://invalid.example.com" },
      getJiraCredentials: async () => ({ baseUrl: "https://tickets.example.com:443", email: "user@example.com", apiToken: "settings-credential" }),
    });
    await expect(handlers.items({ provider: "jira", state: "all", query: "proj-22" })).resolves.toMatchObject({ items: [] });
    expect(mockHttps.mock.calls[0][0].origin).toBe("https://tickets.example.com");
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ jql: 'key = "PROJ-22" ORDER BY updated DESC' }));
  });

  it.each([
    "http://team.atlassian.net", "https://name:secret@team.atlassian.net", "https://team.atlassian.net/path",
    "https://team.atlassian.net/?api_token=secret", "https://team.atlassian.net/#secret", "https://team.atlassian.net:8443",
    "https://localhost", "https://jira.internal", "https://127.0.0.1", "https://[::1]", "https://2130706433",
    "https://127.1", "https://team.atlassian.net\\@127.0.0.1/",
    "https://team.atlassian.net\n",
    "https://jira.999",
  ])("rejects a non-public or malformed Jira origin %s before DNS", async (baseUrl) => {
    const { handlers } = fixture({ env: { ...jiraEnv, JIRA_BASE_URL: baseUrl } });
    await expect(handlers.items({ provider: "jira" })).rejects.toMatchObject({ status: 400, message: "Jira requires a public HTTPS origin." });
    expect((await handlers.sources()).sources.at(-1)).toMatchObject({ provider: "jira", configured: false, reason: "Jira requires a public HTTPS origin." });
    expect(mockLookup).not.toHaveBeenCalled();
    expect(mockHttps).not.toHaveBeenCalled();
  });

  it.each([
    { address: "127.0.0.1", family: 4 }, { address: "169.254.169.254", family: 4 }, { address: "10.1.2.3", family: 4 },
    { address: "fd00::42", family: 6 }, { address: "::ffff:127.0.0.1", family: 6 }, { address: "fe80::1", family: 6 },
  ])("rejects an origin if any DNS answer is private (%j)", async (answer: LookupAddress) => {
    mockLookup.mockResolvedValue([{ address: "8.8.8.8", family: 4 }, answer]);
    const { handlers } = fixture({ env: jiraEnv });
    await expect(handlers.items({ provider: "jira" })).rejects.toMatchObject({ status: 400, message: expect.stringContaining("public addresses") });
    expect(mockHttps).not.toHaveBeenCalled();
  });

  it("does not follow redirects or expose returned response bodies", async () => {
    const search = jiraResponse({ error: jiraEnv.JIRA_API_TOKEN }, 302, { location: "https://127.0.0.1/" });
    const { handlers } = fixture({ env: jiraEnv });
    await expect(handlers.items({ provider: "jira" })).rejects.toMatchObject({ status: 502, message: "Jira search failed (HTTP 302)." });
    expect(mockHttps).toHaveBeenCalledTimes(1);
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ jql: "updated >= -90d AND statusCategory != Done ORDER BY updated DESC" }));
  });
});
