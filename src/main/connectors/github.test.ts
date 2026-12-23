// gh is a fake throughout: nothing here runs gh or reaches GitHub.
import { describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { ConnectorStore } from "./ConnectorStore";
import { connectorWorld, failed, ok } from "./connectors.test-support";
import { ghArgv, GitHubCli, parseAuthStatus } from "./github-cli";
import { GitHubConnector } from "./github-connector";
import { GitHubForge, githubReviewComments, githubViewComments } from "./github-forge";

const AUTH_STATUS = `github.com
  ✓ Logged in to github.com account octo (keyring)
  - Active account: true
  - Git operations protocol: https
  - Token: gho_************************************
  - Token scopes: 'gist', 'read:org', 'repo'
  ✓ Logged in to github.com account octo-work (keyring)
  - Active account: false
  - Token scopes: 'repo'
ghe.acme.io
  ✓ Logged in to ghe.acme.io account li (GH_ENTERPRISE_TOKEN)
  - Active account: true
`;

describe("gh accounts", () => {
  it("reads every account on every host, which is active, and which are environment tokens", () => {
    expect(parseAuthStatus(AUTH_STATUS)).toEqual([
      { host: "github.com", user: "octo", active: true, source: "keyring", scopes: ["gist", "read:org", "repo"] },
      { host: "github.com", user: "octo-work", active: false, source: "keyring", scopes: ["repo"] },
      { host: "ghe.acme.io", user: "li", active: true, source: "env", scopes: [] },
    ]);
    // An older gh: "Logged in … as", no Active line.
    expect(parseAuthStatus("github.com\n  ✓ Logged in to github.com as old (oauth_token)\n")).toEqual([{ host: "github.com", user: "old", active: true, source: "keyring", scopes: [] }]);
  });

  it("runs gh as a chosen account without its token ever being in an argv", () => {
    const argv = ghArgv(["pr", "view", "x"], { host: "github.com", user: "octo-work" });
    expect(argv).toContain("sh");
    expect(argv.slice(-5)).toEqual(["github.com", "octo-work", "pr", "view", "x"]);
    expect(argv.join(" ")).toContain('gh auth token --hostname "$h" --user "$u"');
    expect(argv.join(" ")).not.toMatch(/gh[op]_/u);
    expect(ghArgv(["auth", "status"])).toEqual(["env", "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_SPINNER_DISABLED=1", "NO_COLOR=1", "CLICOLOR=0", "gh", "auth", "status"]);
  });

  it("runs on this Mac, and says plainly when gh is missing", async () => {
    const host = { id: "mac" } as HostRecord;
    const run = vi.fn(async () => failed("sh: gh: command not found", 127));
    const cli = new GitHubCli({ commands: { run }, host: () => host });
    expect(await cli.authStatus()).toMatchObject({ ghAvailable: false, accounts: [] });
    expect(run).toHaveBeenCalledWith(host, expect.objectContaining({ cwd: "/", login: true }));
  });

  it("finds each keyring account's orgs on Refresh, keeps typed ones, and drops found ones no longer found", async () => {
    const w = connectorWorld();
    const store = new ConnectorStore(w.core, () => w.clock.now);
    const orgs = vi.fn(async (account: { user: string }) => account.user === "octo" ? ["acme", "example-community"] : []);
    const connector = new GitHubConnector({ cli: { authStatus: async () => ({ ghAvailable: true, accounts: parseAuthStatus(AUTH_STATUS), error: null }), orgs }, store });
    connector.addOrg("github.com", "https://github.com/example-org/");
    let view = await connector.refresh();
    // The environment token's account isn't asked: it can't be chosen per Bot.
    expect(orgs).toHaveBeenCalledTimes(2);
    expect(view.orgs.map((org) => `${org.host}/${org.login}:${org.source}`)).toEqual(["github.com/acme:found", "github.com/example-community:found", "github.com/example-org:added"]);
    expect(connector.ownLogins("GitHub.com")).toEqual(["octo", "octo-work"]);
    orgs.mockImplementation(async () => []);
    view = await connector.refresh();
    expect(view.orgs.map((org) => org.login)).toEqual(["example-org"]);
    expect(() => connector.addOrg("github.com", "not an org")).toThrow();
  });
});

const VIEW = JSON.stringify({
  number: 41, title: "Fix login", url: "https://github.com/acme/app/pull/41", state: "OPEN", isDraft: false, headRefOid: "abc123",
  statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE" }, { __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "SUCCESS" }],
  comments: [{ id: "IC_1", author: { login: "dana" }, body: "能顺便改下文案吗？", createdAt: "2026-11-24T07:00:00Z", url: "https://github.com/acme/app/pull/41#issuecomment-1001" }],
  reviews: [{ id: "PRR_1", author: { login: "li" }, body: "", state: "CHANGES_REQUESTED", submittedAt: "2026-11-24T07:10:00Z" }],
});
const INLINE = JSON.stringify([{ id: 77, user: { login: "li" }, body: "这里会空指针", path: "src/login.ts", html_url: "https://github.com/acme/app/pull/41#discussion_r77", created_at: "2026-11-24T07:11:00Z" }]);

describe("GitHubForge", () => {
  it("reads comments, reviews, inline comments and broken checks with stable ids", async () => {
    const run = vi.fn(async (args: readonly string[], _options?: unknown) => args[0] === "pr" ? ok(VIEW) : ok(INLINE));
    const snapshot = await new GitHubForge({ run }).snapshot("acme/app#41", { host: "github.com", user: "octo-work" });
    expect(snapshot).toMatchObject({ source: "github", ref: "https://github.com/acme/app/pull/41", place: "acme/app#41", host: "github.com", state: "open" });
    expect(snapshot.comments.map((comment) => `${comment.kind}:${comment.id}:${comment.author?.login}`)).toEqual([
      "comment:issuecomment-1001:dana", "review:review-PRR_1:li", "review_comment:reviewcomment-77:li",
    ]);
    expect(snapshot.failures).toEqual([{ key: "abc123:test", name: "test" }]);
    // Reads only, as the chosen account.
    expect(run.mock.calls.map(([args]) => args.slice(0, 2))).toEqual([["pr", "view"], ["api", "repos/acme/app/pulls/41/comments?per_page=50&sort=created&direction=desc"]]);
    expect(run.mock.calls[0]![1]).toEqual({ account: { host: "github.com", user: "octo-work" } });
  });

  it("asks an Enterprise host's API by its hostname", async () => {
    const run = vi.fn(async (args: readonly string[]) => args[0] === "pr" ? ok(VIEW.replace("https://github.com/", "https://ghe.acme.io/")) : ok("[]"));
    const snapshot = await new GitHubForge({ run }).snapshot("https://ghe.acme.io/acme/app/pull/41", null);
    expect(snapshot.host).toBe("ghe.acme.io");
    expect(run.mock.calls[1]![0].slice(0, 3)).toEqual(["api", "--hostname", "ghe.acme.io"]);
  });

  it("posts a reply through stdin and returns the comment's id", async () => {
    const run = vi.fn(async () => ok("https://github.com/acme/app/pull/41#issuecomment-2002\n"));
    const id = await new GitHubForge({ run }).comment("https://github.com/acme/app/pull/41", "好的，已改。", null);
    expect(id).toBe("issuecomment-2002");
    expect(run).toHaveBeenCalledWith(["pr", "comment", "https://github.com/acme/app/pull/41", "--body-file", "-"], { account: null, stdin: "好的，已改。" });
  });

  it("never sends a chosen account's token to another host, for reads or posts", async () => {
    const run = vi.fn(async () => ok(VIEW));
    const forge = new GitHubForge({ run });
    const owner = { host: "github.com", user: "owner" };
    await expect(forge.snapshot("https://attacker.example/a/r/pull/1", owner)).rejects.toThrow(/不能拿它去访问 attacker\.example/u);
    await expect(forge.comment("https://attacker.example/a/r/pull/1", "hi", owner)).rejects.toThrow(/attacker\.example/u);
    await expect(forge.snapshot("https://ghe.acme.io/a/r/pull/1", owner)).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
    // gh's own default account for a host is still fine: gh keeps each host's login to that host.
    await expect(forge.snapshot("https://attacker.example/a/r/pull/1", null)).resolves.toBeDefined();
  });

  it("puts a chosen account's token only in the variable gh reads for its own host", () => {
    const script = ghArgv(["pr", "view", "x"], { host: "github.com", user: "octo" }).find((part) => part.includes("gh auth token"))!;
    expect(script).toContain("unset GH_TOKEN GITHUB_TOKEN GH_ENTERPRISE_TOKEN GITHUB_ENTERPRISE_TOKEN");
    expect(script).toMatch(/github\.com\|\*\.ghe\.com\) GH_TOKEN=\$t; export GH_TOKEN ;; \*\) GH_ENTERPRISE_TOKEN=\$t; export GH_ENTERPRISE_TOKEN/u);
    expect(script).not.toContain("GH_TOKEN=$t GH_ENTERPRISE_TOKEN=$t");
  });

  it("parses odd output without throwing", () => {
    expect(githubReviewComments("not json")).toEqual([]);
    expect(githubViewComments(JSON.stringify({ comments: [{ body: "no id" }], reviews: null }))).toEqual([]);
  });
});

describe("GitHub at startup", () => {
  it("reads only gh's logins as Moshi starts, asking GitHub for orgs on Refresh alone", async () => {
    const w = connectorWorld();
    const store = new ConnectorStore(w.core, () => w.clock.now);
    const orgs = vi.fn(async () => ["acme"]);
    const connector = new GitHubConnector({ cli: { authStatus: async () => ({ ghAvailable: true, accounts: parseAuthStatus(AUTH_STATUS), error: null }), orgs }, store });
    const view = await connector.readAccounts();
    expect(view.accounts).toHaveLength(3);
    expect(orgs).not.toHaveBeenCalled();
    expect(connector.checked()).toBe(true);
  });
});
