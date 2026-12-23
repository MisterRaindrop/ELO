// fetch and the Keychain are fakes: nothing here reaches GitLab or the real Keychain.
import { describe, expect, it, vi } from "vitest";
import { normalizeGitLabBaseUrl } from "../../shared/bot-connectors";
import { BotItemPullRequests } from "../bots/bot-item-pull-requests";
import { ConnectorStore } from "./ConnectorStore";
import { connectorWorld, fakeFetch } from "./connectors.test-support";
import type { GitLabAuthCredential, GitLabDiscoveredHost, GitLabDiscoveryResult } from "./gitlab-cli";
import { GitLabClient, type GitLabClientOptions, mergeRequestState } from "./gitlab-client";

const TOKEN = "test-gitlab-abcdefghijklmnopqrst";
const BASE = "https://gitlab.example.com";
const MR_URL = `${BASE}/example-org/example-repo/-/merge_requests/12`;
const MR = { iid: 12, title: "Add pg_stat views", web_url: MR_URL, state: "opened", draft: false, head_pipeline: { id: 900, status: "failed" }, detailed_merge_status: "mergeable" };

function discovered(overrides: Partial<GitLabDiscoveredHost> = {}): GitLabDiscoveredHost {
  return {
    host: "code.example.com",
    baseUrl: "https://code.example.com",
    user: null,
    source: "glab",
    credential: { token: "test-gitlab-glabtoken1234567890", kind: "private-token" },
    ...overrides,
  };
}

function setup(routes: Parameters<typeof fakeFetch>[0] = {}, options: { glab?: GitLabClientOptions["glab"]; fetch?: typeof fetch } = {}) {
  const w = connectorWorld();
  const store = new ConnectorStore(w.core, () => w.clock.now);
  const { fetcher, calls } = fakeFetch({
    "GET /user": (init) => (init.headers as Record<string, string>)["PRIVATE-TOKEN"] === TOKEN ? { body: { username: "example-user" } } : { status: 401, body: { message: "401 Unauthorized" } },
    ...routes,
  });
  const client = new GitLabClient({
    store,
    keychain: w.keychain,
    tokenReference: (base) => w.keychain.referenceForConnector("gitlab", base),
    ...(options.glab ? { glab: options.glab } : {}),
    fetch: options.fetch ?? fetcher,
    now: () => w.clock.now,
  });
  return { ...w, store, client, calls };
}

it("reads the originating branch’s MR, its pipeline and exact failed jobs on a fork and nested installation", async () => {
  const base = BASE + "/gitlab";
  const projectUrl = base + "/team/fork/app";
  const branch = "fix/中文";
  const query = `?scope=all&source_branch=${encodeURIComponent(branch)}&order_by=updated_at&sort=desc&per_page=100`;
  const w = setup({
    "GET /projects/team%2Ffork%2Fapp": () => ({ body: { id: 12, forked_from_project: { id: 20 } } }),
    [`GET /projects/12/merge_requests${query}`]: () => ({ body: [] }),
    [`GET /projects/20/merge_requests${query}`]: () => ({ body: [
      { iid: 1, source_project_id: 99, source_branch: branch, state: "opened" },
      { iid: 2, source_project_id: 12, source_branch: branch, target_branch: "main", state: "opened", title: "Fix parser", web_url: base + "/up/app/-/merge_requests/2" },
    ] }),
    "GET /projects/20/merge_requests/2": () => ({ body: { head_pipeline: { id: 14, project_id: 20, status: "failed", web_url: base + "/up/app/-/pipelines/14" } } }),
    "GET /projects/20/pipelines/14/jobs?scope%5B%5D=failed&per_page=100": () => ({ body: [{ id: 8, name: "unit", stage: "test", status: "failed" }] }),
  });
  await w.client.saveHost(base, TOKEN);
  await expect(w.client.branchReview(projectUrl, branch)).resolves.toMatchObject({
    branch, mergeRequest: { number: 2, title: "Fix parser" }, pipeline: { projectId: 20, id: 14, failedJobs: [{ id: 8, name: "unit" }] },
  });
  expect(w.calls.every((call) => call.url.startsWith(base + "/api/v4/"))).toBe(true);
});

it("reads branch CI without an MR and bounds large plain-text traces even if a range is ignored", async () => {
  const projectUrl = BASE + "/group/app";
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/trace")) {
      expect(new Headers(init?.headers).get("Range")).toBe("bytes=-65536");
      return new Response("obsolete log entry\n" + "old output\n".repeat(220_000) + "failure in parser.test.ts");
    }
    let data: unknown = [];
    if (url.pathname.endsWith("/user")) data = { username: "me" };
    if (url.pathname.endsWith("/group%2Fapp")) data = { id: 2 };
    if (url.pathname.endsWith("/pipelines")) { expect(url.searchParams.get("ref")).toBe("feature"); data = [{ id: 8, status: "success" }]; }
    return Response.json(data);
  });
  const w = setup({}, { fetch: fetcher });
  await w.client.saveHost(BASE, TOKEN);
  const review = await w.client.branchReview(projectUrl, "feature");
  expect(review.mergeRequest).toBeUndefined();
  expect(review.pipeline).toMatchObject({ id: 8, status: "success", failedJobs: [] });
  const log = await w.client.jobLog(projectUrl, 2, 9);
  expect(log).toContain("failure in parser.test.ts");
  expect(log).not.toContain("obsolete log entry");
  expect(log.length).toBeLessThanOrEqual(16384);
});

it("uses the live branch pipeline when an older MR with the same branch has already merged", async () => {
  const query = "?scope=all&source_branch=fix&order_by=updated_at&sort=desc&per_page=100";
  const w = setup({
    "GET /projects/group%2Fapp": () => ({ body: { id: 2 } }),
    [`GET /projects/2/merge_requests${query}`]: () => ({ body: [{ iid: 4, source_project_id: 2, source_branch: "fix", state: "merged" }] }),
    "GET /projects/2/merge_requests/4": () => ({ body: { head_pipeline: { id: 44, status: "success" } } }),
    "GET /projects/2/pipelines?ref=fix&order_by=id&sort=desc&per_page=1": () => ({ body: [{ id: 107, status: "failed", project_id: 2 }] }),
    "GET /projects/2/pipelines/107/jobs?scope%5B%5D=failed&per_page=100": () => ({ body: [{ id: 8, name: "regression", status: "failed" }] }),
  });
  await w.client.saveHost(BASE, TOKEN);
  const actual = await w.client.branchReview(BASE + "/group/app", "fix");
  expect(actual).toMatchObject({ mergeRequest: { state: "merged" }, pipeline: { id: 107, status: "failed", failedJobs: [{ name: "regression" }] } });
});

describe("GitLab hosts", () => {
  it("maps SSH namespaces to a unique configured web installation and rejects an ambiguous SSH host", async () => {
    const w = setup();
    const first = "https://code.example.com:8443/gitlab";
    const second = "https://code.example.com/other";
    await w.client.saveHost(first, TOKEN);
    expect(w.client.projectForRemote("https://code.example.com/team/app", true)).toBe(first + "/team/app");
    expect(w.client.projectForRemote("https://unknown.example/team/app", true)).toBeUndefined();
    await w.client.saveHost(second, TOKEN);
    expect(() => w.client.projectForRemote("https://code.example.com/team/app", true)).toThrow("多个 GitLab 实例");
    expect(w.client.projectForRemote(second + "/team/app", false)).toBe(second + "/team/app");
  });
  it("checks a token with GitLab, keeps it only in the Keychain, and never hands it back", async () => {
    const w = setup();
    const view = await w.client.saveHost("gitlab.example.com/", TOKEN);
    expect(view).toEqual({ baseUrl: BASE, host: "gitlab.example.com", username: "example-user", tokenSaved: true, source: "token", addedAt: w.clock.now, lastError: null });
    expect(JSON.stringify(view)).not.toContain(TOKEN);
    expect(w.keychain.setSecret).toHaveBeenCalledWith(w.keychain.referenceForConnector("gitlab", BASE), TOKEN);
    expect(JSON.stringify(w.core.db.prepare("SELECT * FROM gitlab_hosts").all())).not.toContain(TOKEN);
    // The request: https, the token in its header, and never following a redirect to another host.
    expect(w.calls[0]!.url).toBe(`${BASE}/api/v4/user`);
    expect(w.calls[0]!.init).toMatchObject({ method: "GET", redirect: "error" });
    await w.client.removeHost(BASE);
    expect(w.client.hosts()).toEqual([]);
    expect(w.secrets.size).toBe(0);
  });

  it("refuses a token GitLab doesn't take, without keeping it or echoing it", async () => {
    const w = setup();
    const error = await w.client.saveHost(BASE, "test-gitlab-wrongwrongwrongwrong").then(() => new Error("saved"), (reason: unknown) => reason as Error);
    expect(error.message).toBe("GitLab 不认这个令牌（已过期或被撤销）。");
    expect(error.message).not.toContain("glpat");
    expect(w.keychain.setSecret).not.toHaveBeenCalled();
    expect(w.client.hosts()).toEqual([]);
  });

  it("sends a token only to its own saved host, whatever an MR link says", async () => {
    const w = setup();
    await w.client.saveHost(BASE, TOKEN);
    const before = w.calls.length;
    for (const url of ["https://gitlab.example.com.evil.com/a/b/-/merge_requests/1", "https://evil.example/a/b/-/merge_requests/1", "https://gitlab.example.com:8443/a/b/-/merge_requests/1"]) {
      expect(await w.client.mergeRequest(url)).toMatchObject({ ok: false });
      await expect(w.client.note(url, "x")).rejects.toThrow();
    }
    expect(w.calls.length).toBe(before);
  });

  it("only sends a token over https, to an address without credentials", () => {
    expect(normalizeGitLabBaseUrl("https://gitlab.example.com/")).toBe(BASE);
    expect(normalizeGitLabBaseUrl("gitlab.example.com")).toBe(BASE);
    expect(normalizeGitLabBaseUrl("https://example.com/gitlab")).toBe("https://example.com/gitlab");
    expect(normalizeGitLabBaseUrl("http://gitlab.example.com")).toBeNull();
    expect(normalizeGitLabBaseUrl("https://user:pass@gitlab.example.com")).toBeNull();
    expect(normalizeGitLabBaseUrl("https://gitlab.example.com/?x=1")).toBeNull();
  });
});

describe("merge requests", () => {
  const routes = {
    "GET /projects/example-org%2Fexample-repo/merge_requests/12": () => ({ body: MR }),
    "GET /projects/example-org%2Fexample-repo/merge_requests/12/approvals": () => ({ body: { approved: false, approvals_left: 1, approved_by: [] } }),
    "GET /projects/example-org%2Fexample-repo/merge_requests/12/notes?sort=desc&order_by=created_at&per_page=50": () => ({ body: [
      { id: 5, body: "这里要加测试", author: { username: "wang", name: "Wang" }, system: false, created_at: "2026-11-24T07:00:00Z", type: "DiffNote", position: { new_path: "src/a.c" } },
      { id: 6, body: "added 1 commit", author: { username: "example-user" }, system: true, created_at: "2026-11-24T07:01:00Z" },
    ] }),
    "POST /projects/example-org%2Fexample-repo/merge_requests/12/notes": () => ({ status: 201, body: { id: 77 } }),
  };

  it("fills an item chip's MR state through the saved token", async () => {
    const w = setup(routes);
    await w.client.saveHost(BASE, TOKEN);
    const prs = new BotItemPullRequests({ commands: { run: async () => { throw new Error("gh is not for MRs"); } }, host: () => undefined, gitlab: w.client, now: () => w.clock.now });
    expect(await prs.read(MR_URL)).toEqual({ ok: true, pr: { url: MR_URL, number: 12, title: "Add pg_stat views", state: "open", checks: "failure", review: "review_required", checkedAt: w.clock.now } });
    // A host without a saved token says where to add one.
    const other = await prs.read("https://other-gitlab.example.com/a/b/-/merge_requests/1");
    expect(other).toMatchObject({ ok: false, message: expect.stringContaining("设置 › Bots › 连接器") });
  });

  it("maps drafts, merges and approvals as chips show them", () => {
    expect(mergeRequestState({ ...MR, draft: true, head_pipeline: { status: "running" } }, { approved: true, approvals_left: 0, approved_by: [{}] }, 1)).toMatchObject({ state: "draft", checks: "pending", review: "approved" });
    expect(mergeRequestState({ ...MR, state: "merged", head_pipeline: null }, null, 1)).toMatchObject({ state: "merged", checks: "none", review: null });
    expect(mergeRequestState({ ...MR, detailed_merge_status: "requested_changes" }, null, 1)).toMatchObject({ review: "changes_requested" });
  });

  it("reads notes (not system ones) and a failed head pipeline for events, and posts a reply as a note", async () => {
    const w = setup(routes);
    await w.client.saveHost(BASE, TOKEN);
    const snapshot = await w.client.snapshot(MR_URL);
    expect(snapshot).toMatchObject({ source: "gitlab", place: "example-org/example-repo!12", host: "gitlab.example.com", state: "open", failures: [{ key: "pipeline:900", name: "流水线 #900" }] });
    expect(snapshot.comments).toEqual([{ id: "note-5", kind: "review_comment", author: { login: "wang", name: "Wang" }, body: "这里要加测试", url: `${MR_URL}#note_5`, at: Date.parse("2026-11-24T07:00:00Z"), path: "src/a.c" }]);
    expect(await w.client.note(MR_URL, "已补测试")).toBe("note-77");
    const posted = w.calls.find((call) => call.init.method === "POST")!;
    expect(JSON.parse(String(posted.init.body))).toEqual({ body: "已补测试" });
  });

  it("reads the project after the installation's own path when GitLab lives under one", async () => {
    const base = "https://example.com/gitlab";
    const url = `${base}/group/project/-/merge_requests/12`;
    const w = setup({
      "GET /projects/group%2Fproject/merge_requests/12": () => ({ body: { ...MR, web_url: url, head_pipeline: null } }),
      "GET /projects/group%2Fproject/merge_requests/12/notes?sort=desc&order_by=created_at&per_page=50": () => ({ body: [] }),
    });
    await w.client.saveHost(base, TOKEN);
    expect(await w.client.mergeRequest(url)).toMatchObject({ ok: true, pr: { number: 12, url } });
    expect((await w.client.snapshot(url)).place).toBe("group/project!12");
    expect(w.calls.filter((call) => call.url.includes("/projects/")).map((call) => call.url)).toEqual(expect.arrayContaining([
      `${base}/api/v4/projects/group%2Fproject/merge_requests/12`,
    ]));
    expect(w.calls.some((call) => call.url.includes("gitlab%2Fgroup"))).toBe(false);
  });

  it("forgets a token GitLab stops taking and says so on the host", async () => {
    const w = setup({ "GET /projects/example-org%2Fexample-repo/merge_requests/12": () => ({ status: 401, body: {} }) });
    await w.client.saveHost(BASE, TOKEN);
    expect(await w.client.mergeRequest(MR_URL)).toMatchObject({ ok: false, message: "GitLab 不认这个令牌（已过期或被撤销）。" });
    expect(w.client.hosts()[0]!.lastError).toBe("GitLab 不认这个令牌（已过期或被撤销）。");
  });

  it("enforces redirect: error during BOTH discovery (/user) and MR calls without forwarding tokens to redirect targets", async () => {
    const glabToken = "test-gitlab-glabsecret1234567890";
    const redirectTargets = [
      "https://evil.attacker.example/steal",
      "http://code.example.com/downgrade",
      "http://169.254.169.254/latest/meta-data/",
    ];

    for (const location of redirectTargets) {
      // 1. Discovery /user blocks redirects on evil.example.com while still validating good.example.com.
      const seenDiscoveryUrls: string[] = [];
      const discoveryFetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
        const url = String(input);
        seenDiscoveryUrls.push(url);
        expect(init.redirect).toBe("error");
        if (url.startsWith("https://redirect.example.com/")) {
          throw new TypeError(`fetch failed: unexpected redirect to ${location}`);
        }
        if (url === "https://good.example.com/api/v4/user") {
          return new Response(JSON.stringify({ username: "alice" }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url.startsWith("https://good.example.com/api/v4/projects/")) {
          throw new TypeError(`fetch failed: unexpected redirect to ${location}`);
        }
        return new Response("{}", { status: 404 });
      });

      const glab = {
        discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
          glabAvailable: true,
          hosts: [
            discovered({ host: "redirect.example.com", baseUrl: "https://redirect.example.com", credential: { token: glabToken, kind: "private-token" } }),
            discovered({ host: "good.example.com", baseUrl: "https://good.example.com", credential: { token: glabToken, kind: "private-token" } }),
          ],
          error: null,
        })),
        tokenFor: vi.fn(async () => ({ token: glabToken, kind: "private-token" as const })),
      };

      const w = setup({}, { glab, fetch: discoveryFetch as unknown as typeof fetch });
      const view = await w.client.readAccounts();
      expect(view.accounts).toEqual([
        { host: "good.example.com", baseUrl: "https://good.example.com", user: "alice", active: true, source: "glab" },
      ]);

      // 2. MR call on good.example.com also rejects redirects without leaking token.
      const read = await w.client.mergeRequest("https://good.example.com/group/repo/-/merge_requests/12");
      expect(read.ok).toBe(false);
      if (!read.ok) expect(read.message).not.toContain(glabToken);

      // Redirect target was never requested during discovery or MR read.
      expect(seenDiscoveryUrls.every((url) => url.startsWith("https://redirect.example.com/api/v4/") || url.startsWith("https://good.example.com/api/v4/"))).toBe(true);
      expect(seenDiscoveryUrls).not.toContain(location);
    }
  });

  it("prevents stale in-flight tokenFor (Alice) from overwriting cache after account switch + readAccounts (Bob)", async () => {
    const aliceToken = "test-gitlab-alice-stale-token-111";
    const bobToken = "test-gitlab-bob-fresh-token-222";
    let currentUser: "alice" | "bob" = "alice";
    let resolveSlowAliceToken!: (cred: GitLabAuthCredential | null) => void;
    let tokenForCallCount = 0;

    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [
          discovered({
            host: "code.example.com",
            baseUrl: "https://code.example.com",
            credential: { token: currentUser === "alice" ? aliceToken : bobToken, kind: "private-token" },
          }),
        ],
        error: null,
      })),
      tokenFor: vi.fn(async (): Promise<GitLabAuthCredential | null> => {
        tokenForCallCount += 1;
        if (tokenForCallCount === 1) {
          return await new Promise<GitLabAuthCredential | null>((resolve) => {
            resolveSlowAliceToken = resolve;
          });
        }
        return { token: bobToken, kind: "private-token" };
      }),
    };

    const seenMrTokens: string[] = [];
    const w = setup({
      "GET /user": (init) => {
        const token = (init.headers as Record<string, string>)["PRIVATE-TOKEN"];
        if (token === aliceToken) return { body: { username: "alice" } };
        if (token === bobToken) return { body: { username: "bob" } };
        return { status: 401, body: {} };
      },
      "GET /projects/group%2Frepo/merge_requests/12": (init) => {
        const token = (init.headers as Record<string, string>)["PRIVATE-TOKEN"] ?? "";
        seenMrTokens.push(token);
        return { body: { ...MR, web_url: "https://code.example.com/group/repo/-/merge_requests/12", title: token === bobToken ? "As Bob" : "As Alice" } };
      },
      "GET /projects/group%2Frepo/merge_requests/12/approvals": () => ({ body: null }),
    }, { glab });

    // Initial discovery as Alice, then expire Alice's cached token so the next MR call invokes tokenFor().
    await w.client.readAccounts();
    w.clock.now += 10 * 60_000;

    // Start an MR request that blocks in slow tokenFor() for Alice.
    const inFlightRead = w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12");
    await Promise.resolve();
    expect(glab.tokenFor).toHaveBeenCalledTimes(1);

    // Concurrently switch glab login to Bob and refresh accounts.
    currentUser = "bob";
    const refreshed = await w.client.readAccounts();
    expect(refreshed.accounts).toEqual([
      { host: "code.example.com", baseUrl: "https://code.example.com", user: "bob", active: true, source: "glab" },
    ]);

    // Now Alice's slow tokenFor finally resolves — it MUST NOT pollute cache or be used!
    resolveSlowAliceToken({ token: aliceToken, kind: "private-token" });
    const firstResult = await inFlightRead;
    expect(firstResult).toMatchObject({ ok: true, pr: { title: "As Bob" } });

    // Subsequent request MUST use Bob's token, never Alice's.
    const secondResult = await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12");
    expect(secondResult).toMatchObject({ ok: true, pr: { title: "As Bob" } });
    expect(seenMrTokens.length).toBeGreaterThanOrEqual(2);
    expect(seenMrTokens.every((token) => token === bobToken)).toBe(true);
    expect(seenMrTokens).not.toContain(aliceToken);
  });

  it("never rotates glab OAuth2 refresh_token on 401; clears cache, surfaces re-auth guidance, and recovers once glab refreshes", async () => {
    const expiredBearer = "oauth2-expired-bearer-000";
    const refreshedBearer = "oauth2-refreshed-bearer-999";
    let activeGlabToken = expiredBearer;

    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [
          discovered({
            host: "code.example.com",
            baseUrl: "https://code.example.com",
            credential: { token: activeGlabToken, kind: "bearer" },
          }),
        ],
        error: null,
      })),
      tokenFor: vi.fn(async () => ({ token: activeGlabToken, kind: "bearer" as const })),
    };

    const seenUrls: string[] = [];
    let mrShould401Expired = false;
    const customFetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      seenUrls.push(url);
      const headers = (init.headers ?? {}) as Record<string, string>;
      expect(init.redirect).toBe("error");

      if (url === "https://code.example.com/api/v4/user") {
        expect(headers.Authorization).toBe(`Bearer ${activeGlabToken}`);
        expect(headers["PRIVATE-TOKEN"]).toBeUndefined();
        return new Response(JSON.stringify({ username: "alice" }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url === "https://code.example.com/api/v4/projects/group%2Frepo/merge_requests/12") {
        if (mrShould401Expired && headers.Authorization === `Bearer ${expiredBearer}`) {
          return new Response(JSON.stringify({ message: "401 Unauthorized" }), { status: 401, headers: { "content-type": "application/json" } });
        }
        return new Response(JSON.stringify({ ...MR, web_url: "https://code.example.com/group/repo/-/merge_requests/12" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === "https://code.example.com/api/v4/projects/group%2Frepo/merge_requests/12/approvals") {
        return new Response(JSON.stringify(null), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 404 });
    });

    const w = setup({}, { glab, fetch: customFetch as unknown as typeof fetch });
    await w.client.readAccounts();

    expect(await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12")).toMatchObject({ ok: true });

    // Token expires -> returns clear OAuth guidance, clears cache, and NEVER hits /oauth/token behind glab's back.
    mrShould401Expired = true;
    const expiredResult = await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12");
    expect(expiredResult).toMatchObject({ ok: false, message: expect.stringContaining("OAuth") });
    expect(seenUrls.some((u) => u.includes("/oauth/token"))).toBe(false);

    // Once user/glab refreshes the token, Moshi picks it up automatically on the next request.
    activeGlabToken = refreshedBearer;
    expect(await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12")).toMatchObject({ ok: true });
    expect(glab.tokenFor).toHaveBeenCalledTimes(1);
    expect(seenUrls.some((u) => u.includes("/oauth/token"))).toBe(false);
  });

  it("matches web MR URLs when glab configures a separate api_host and never sends a new token to an old api_host", async () => {
    const aliceToken = "test-gitlab-alice-oldapi-123456";
    const bobToken = "test-gitlab-bob-newapi-987654";
    let resolveSlowAliceToken!: (cred: { token: string; kind: "private-token" }) => void;
    let currentHostState: "alice-old" | "bob-new" = "alice-old";

    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [
          discovered({
            host: "git.example.com",
            baseUrl: currentHostState === "alice-old" ? "https://api-old.example.com/gitlab" : "https://api-new.example.com/gitlab",
            webBaseUrl: "https://git.example.com/gitlab",
            credential: { token: currentHostState === "alice-old" ? aliceToken : bobToken, kind: "private-token" },
          }),
        ],
        error: null,
      })),
      tokenFor: vi.fn(() => {
        if (currentHostState === "alice-old") {
          return new Promise<{ token: string; kind: "private-token" }>((resolve) => { resolveSlowAliceToken = resolve; });
        }
        return Promise.resolve({ token: bobToken, kind: "private-token" as const });
      }),
    };

    const requests: Array<{ url: string; token: string }> = [];
    const customFetch = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      const token = ((init.headers ?? {}) as Record<string, string>)["PRIVATE-TOKEN"] ?? "";
      requests.push({ url, token });
      expect(init.redirect).toBe("error");
      if (url.endsWith("/api/v4/user")) {
        return new Response(JSON.stringify({ username: token === bobToken ? "bob" : "alice" }), { status: 200 });
      }
      if (url.endsWith("/api/v4/projects/group%2Frepo/merge_requests/12")) {
        return new Response(JSON.stringify({ ...MR, web_url: "https://git.example.com/gitlab/group/repo/-/merge_requests/12", title: token === bobToken ? "Bob on new API" : "Alice on old API" }), { status: 200 });
      }
      if (url.endsWith("/api/v4/projects/group%2Frepo/merge_requests/12/approvals")) {
        return new Response(JSON.stringify(null), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    });

    const w = setup({}, { glab, fetch: customFetch as unknown as typeof fetch });
    await w.client.readAccounts();

    // Ordinary web MR link on git.example.com routes to api-old.example.com/gitlab/api/v4.
    const webMrUrl = "https://git.example.com/gitlab/group/repo/-/merge_requests/12";
    expect(await w.client.mergeRequest(webMrUrl)).toMatchObject({ ok: true, pr: { title: "Alice on old API" } });
    expect(requests.some((r) => r.url === "https://api-old.example.com/gitlab/api/v4/projects/group%2Frepo/merge_requests/12" && r.token === aliceToken)).toBe(true);

    // Expire cache so next MR call starts slow tokenFor() for Alice on api-old.
    w.clock.now += 10 * 60_000;
    const inFlight = w.client.mergeRequest(webMrUrl);
    await Promise.resolve();

    // Switch config to Bob on api-new.example.com and refresh.
    currentHostState = "bob-new";
    await w.client.readAccounts();

    // Late Alice token resolves -> retry MUST pair Bob's token with api-new.example.com, NEVER api-old.example.com!
    resolveSlowAliceToken({ token: aliceToken, kind: "private-token" });
    expect(await inFlight).toMatchObject({ ok: true, pr: { title: "Bob on new API" } });
    expect(requests.some((r) => r.url.startsWith("https://api-old.example.com") && r.token === bobToken)).toBe(false);
    expect(requests.some((r) => r.url === "https://api-new.example.com/gitlab/api/v4/projects/group%2Frepo/merge_requests/12" && r.token === bobToken)).toBe(true);
  });

  it("clears cached non-refreshable glab token on 401 and fetches a fresh one via tokenFor on the next request", async () => {
    const initialToken = "test-gitlab-initial-1234567890";
    const rotatedToken = "test-gitlab-rotated-9876543210";
    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [discovered({ host: "code.example.com", baseUrl: "https://code.example.com", credential: { token: initialToken, kind: "private-token" } })],
        error: null,
      })),
      tokenFor: vi.fn(async () => ({ token: rotatedToken, kind: "private-token" as const })),
    };
    let rejectInitial = false;
    const w = setup({
      "GET /user": (init) => (init.headers as Record<string, string>)["PRIVATE-TOKEN"] === initialToken
        ? { body: { username: "alice" } }
        : { status: 401, body: {} },
      "GET /projects/group%2Frepo/merge_requests/12": (init) => {
        const sent = (init.headers as Record<string, string>)["PRIVATE-TOKEN"];
        if (rejectInitial && sent === initialToken) return { status: 401, body: {} };
        return { body: { ...MR, web_url: "https://code.example.com/group/repo/-/merge_requests/12" } };
      },
      "GET /projects/group%2Frepo/merge_requests/12/approvals": () => ({ body: null }),
    }, { glab });
    await w.client.readAccounts();

    // Cached from readAccounts() -> tokenFor not called yet.
    expect(await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12")).toMatchObject({ ok: true });
    expect(glab.tokenFor).not.toHaveBeenCalled();

    // 401 invalidates cache -> next request fetches rotated token via tokenFor().
    rejectInitial = true;
    expect(await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12")).toMatchObject({ ok: false });
    expect(await w.client.mergeRequest("https://code.example.com/group/repo/-/merge_requests/12")).toMatchObject({ ok: true });
    expect(glab.tokenFor).toHaveBeenCalledTimes(1);
  });

  it("strips self-hosted subpath for glab-backed MRs", async () => {
    const base = "https://code.example.com/gitlab";
    const url = `${base}/group/repo/-/merge_requests/12`;
    const glabToken = "test-gitlab-subpath1234567890";
    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [discovered({ host: "code.example.com", baseUrl: base, credential: { token: glabToken, kind: "private-token" } })],
        error: null,
      })),
      tokenFor: vi.fn(async () => ({ token: glabToken, kind: "private-token" as const })),
    };
    const w = setup({
      "GET /user": (init) => (init.headers as Record<string, string>)["PRIVATE-TOKEN"] === glabToken ? { body: { username: "alice" } } : { status: 401, body: {} },
      "GET /projects/group%2Frepo/merge_requests/12": () => ({ body: { ...MR, web_url: url, head_pipeline: null } }),
      "GET /projects/group%2Frepo/merge_requests/12/approvals": () => ({ body: null }),
      "GET /projects/group%2Frepo/merge_requests/12/notes?sort=desc&order_by=created_at&per_page=50": () => ({ body: [] }),
    }, { glab });
    await w.client.readAccounts();

    expect(await w.client.mergeRequest(url)).toMatchObject({ ok: true, pr: { number: 12, url } });
    expect((await w.client.snapshot(url)).place).toBe("group/repo!12");
    expect(w.calls.map((call) => call.url)).toContain("https://code.example.com/gitlab/api/v4/projects/group%2Frepo/merge_requests/12");
    expect(w.calls.some((call) => call.url.includes("gitlab%2Fgroup"))).toBe(false);
  });

  it("prefers Keychain PAT over glab even when MR URL host is uppercase, and ownLogins matches both host and api_host", async () => {
    const glabToken = "test-gitlab-glabtoken1234567890";
    const glab = {
      discover: vi.fn(async (): Promise<GitLabDiscoveryResult> => ({
        glabAvailable: true,
        hosts: [
          discovered({ host: "code.example.com", baseUrl: "https://code.example.com", credential: { token: glabToken, kind: "private-token" } }),
          discovered({ host: "git.corp.example", baseUrl: "https://api.corp.example", credential: { token: glabToken, kind: "private-token" } }),
        ],
        error: null,
      })),
      tokenFor: vi.fn(async () => ({ token: glabToken, kind: "private-token" as const })),
    };
    const w = setup({
      "GET /user": (init) => {
        const sent = (init.headers as Record<string, string>)["PRIVATE-TOKEN"];
        if (sent === TOKEN) return { body: { username: "pat-robot" } };
        if (sent === glabToken) return { body: { username: "alice" } };
        return { status: 401, body: {} };
      },
      "GET /projects/group%2Frepo/merge_requests/12": (init) => ({
        body: {
          ...MR,
          web_url: "https://code.example.com/group/repo/-/merge_requests/12",
          title: (init.headers as Record<string, string>)["PRIVATE-TOKEN"] === TOKEN ? "From PAT" : "From glab",
        },
      }),
      "GET /projects/group%2Frepo/merge_requests/12/approvals": () => ({ body: null }),
    }, { glab });
    await w.client.readAccounts();
    await w.client.saveHost("https://code.example.com", TOKEN);

    const upperUrl = "https://CODE.EXAMPLE.COM/group/repo/-/merge_requests/12";
    expect(w.client.hostFor(upperUrl)).toMatchObject({ baseUrl: "https://code.example.com", username: "pat-robot" });
    expect(await w.client.mergeRequest(upperUrl)).toMatchObject({ ok: true, pr: { title: "From PAT" } });
    expect(glab.tokenFor).not.toHaveBeenCalled();

    // ownLogins includes both PAT username and glab username, case-insensitively deduplicated.
    expect(w.client.ownLogins("CODE.EXAMPLE.COM")).toEqual(["pat-robot", "alice"]);
    // When api_host differs from host, ownLogins matches both!
    expect(w.client.ownLogins("git.corp.example")).toEqual(["alice"]);
    expect(w.client.ownLogins("api.corp.example")).toEqual(["alice"]);
  });
});
