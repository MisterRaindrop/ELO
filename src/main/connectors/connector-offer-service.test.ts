import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CoreDatabase } from "../core/database";
import {
  ConnectorHostUntrustedError, ConnectorOfferInvalidError, ConnectorOfferService,
  DefaultStreamingDeviceFlowRunner, gitHubAccountVerifier, type ConnectorOfferServiceOptions, type CreateConnectorOffer,
} from "./connector-offer-service";
import {
  buildGitLabPatDeepLink, detectLookalikeHost, extractForgeLinksFromMessage, parseForgeSubject,
} from "./forge-subject";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));

const gitlab = "https://git.example.test/acme/platform/demo-service/-/merge_requests/1485";
const base = "https://corp.example:8443/gitlab";
const nested = `${base}/team/sub/repo/-/merge_requests/9`;
const github = "https://github.com/owner/repo/pull/1";
const enterprise = "https://ghe.corp/owner/repo/pull/42";
const token = "glpat-local-test-value";

describe("ForgeSubject", () => {
  it("preserves order and duplicates, strips Markdown, query, fragment and detail suffixes", () => {
    const links = extractForgeLinksFromMessage(
      `看 [MR](${gitlab}?foo=1#note_1)，<${nested}/diffs>。${github},${enterprise}/files 和 ${github}.`,
    );
    expect(links.map((link) => link.url)).toEqual([gitlab, nested, github, enterprise, github]);
    expect(links[0]).toMatchObject({
      provider: "gitlab", host: "git.example.test", repositoryPath: "acme/platform/demo-service",
      subjectKey: "forge:gitlab:https://git.example.test:acme/platform/demo-service!1485",
    });
    expect(links[1]).toEqual({
      provider: "gitlab", instanceId: base, host: "corp.example", webBaseUrl: base,
      apiBaseUrl: `${base}/api/v4`, repositoryPath: "team/sub/repo", number: 9, url: nested,
      subjectKey: `forge:gitlab:${base}:team/sub/repo!9`,
    });
    expect(links[2]).toEqual(parseForgeSubject("owner/repo#1"));
    expect(links[2].apiBaseUrl).toBe("https://api.github.com");
    expect(links[3]).toMatchObject({
      host: "ghe.corp", apiBaseUrl: "https://ghe.corp/api/v3", subjectKey: "forge:github:https://ghe.corp:owner/repo#42",
    });
  });

  it("uses the longest matching configured GitLab installation on the same origin only", () => {
    const root = "https://scm.corp/tools/code";
    const link = "https://SCM.CORP:443/tools/code/team/sub/repo/-/merge_requests/009";
    expect(parseForgeSubject(link, ["scm.corp/tools", "elsewhere/tools/code/team", root])).toMatchObject({
      instanceId: root, repositoryPath: "team/sub/repo", url: `${root}/team/sub/repo/-/merge_requests/9`,
    });
    expect(parseForgeSubject("gitlab/sub/project!1")?.repositoryPath).toBe("gitlab/sub/project");
    expect(parseForgeSubject("https://例子.corp/owner/repo/pull/1")?.host).toBe("xn--fsqu00a.corp");
  });

  it("refuses credentials, malformed authorities, non-HTTPS, options and path traversal", () => {
    for (const invalid of ["-host", "--help", "a@evil.example", "user:pass@evil", "host:65536", "x..y", "x\\@y", "h%6fst"]) {
      expect(parseForgeSubject(`https://${invalid}/x/y/pull/1`)).toBeNull();
    }
    expect(extractForgeLinksFromMessage("x/y#2 http://h/x/y/pull/1 https://h/other/%2e%2e/x/y/pull/2")).toEqual([]);
    expect(() => buildGitLabPatDeepLink("http://host")).toThrow();
  });

  it("warns on near matches and IDNs, ignoring case, port and path for similarity", () => {
    const known = ["https://git.example.test:8443/sub"];
    expect(detectLookalikeHost("git-example.test", known)).toContain("git.example.test");
    expect(detectLookalikeHost("git.exxmple.txst", known)).toBeTruthy();
    expect(detectLookalikeHost("GIT.EXAMPLE.TEST", known)).toBeUndefined();
    expect(detectLookalikeHost("github.com", known)).toBeUndefined();
    expect(detectLookalikeHost("例子.corp", [])).toBeTruthy();
    expect(detectLookalikeHost("xn--fsqu00a.corp", [])).toBeTruthy();
  });

  it("builds a subfolder-safe, read-only PAT link and encodes names separately from scopes", () => {
    const link = buildGitLabPatDeepLink(`${base}/`, { name: "Moshi &scopes=api" });
    expect(link).toContain(`${base}/-/user_settings/personal_access_tokens?`);
    expect(new URL(link).searchParams.get("name")).toBe("Moshi &scopes=api");
    expect(new URL(link).searchParams.getAll("scopes")).toEqual(["read_api,read_repository"]);
    expect(buildGitLabPatDeepLink(base, { writeAccess: true })).toContain("scopes=api");
    expect(buildGitLabPatDeepLink(base, { writeAccess: 1 as unknown as boolean })).not.toContain("scopes=api");
  });
});

const owner: CreateConnectorOffer = {
  principalId: "owner-1", principalKind: "owner", source: "app", botId: "bot", conversationId: "conversation",
  sourceMessageId: "message", sourceMessageText: nested, linkIndex: 0,
};
const alice = { user: "alice", host: "ghe.corp" };
const saveGitLabHost = vi.fn(async (_base: string, _token: string) => ({ username: "owner", tokenRef: "secret-ref" }));
const verifyGitHubAccount = vi.fn(async (_host: string, user: string) => ({ username: user }));
let db: CoreDatabase["db"];
let now: number;

function service(options: Partial<ConnectorOfferServiceOptions> = {}) {
  return new ConnectorOfferService({ db, now: () => now, saveGitLabHost, verifyGitHubAccount, ...options });
}

function issue(svc: ConnectorOfferService, overrides: Partial<CreateConnectorOffer> = {}) {
  const card = svc.createOffer({ ...owner, ...overrides });
  if (card.kind !== "connector_offer") throw new Error("Expected a native offer");
  return { card, ref: { offerId: card.offerId, principalId: owner.principalId } };
}

function row() {
  return db.prepare("SELECT * FROM pending_connector_intents").get();
}

describe("ConnectorOfferService", () => {
  beforeEach(() => {
    db = new CoreDatabase(":memory:").db;
    now = 1_800_000_000_000;
    vi.clearAllMocks();
  });
  afterEach(() => db.close());

  it.each([["external", "slack"], ["owner", "feishu"], ["owner", "api"], ["external", "mobile"], ["teammate", "app"]])(
    "escalates %s from %s with no card, account hints or intent", (principalKind, source) => {
      const result = service().createOffer({ ...owner, principalKind, source, detectedCliAccounts: [alice] });
      expect(result).toEqual({ kind: "escalate_needs_you", subject: parseForgeSubject(nested) });
      expect(row()).toBeUndefined();
      expect(saveGitLabHost).not.toHaveBeenCalled();
    },
  );

  it("derives the instance and warning only from the indexed message link, ignoring injected parameters", () => {
    const svc = service();
    const forged = { host: "github.com", pendingTurnId: "fake", webBaseUrl: "https://fake", linkIndex: 1 };
    const { card } = issue(svc, {
      ...forged, source: "mobile", sourceMessageText: `${github} ${gitlab.replace("git.", "git-")}`,
      knownHosts: ["git.example.test"], detectedCliAccounts: [alice],
    });
    expect(card).toMatchObject({
      provider: "gitlab", hostDisplay: "git-example.test", instanceId: "https://git-example.test",
      firstTimeHost: true, lookalikeWarning: expect.stringContaining("git.example.test"), state: "open",
    });
    expect(card.detectedCliAccount).toBeUndefined();
    expect(row()).toMatchObject({
      offer_id: card.offerId, turn_id: null, source_link_index: 1, state: "pending", expires_at: now + 900_000,
      subject_key: "forge:gitlab:https://git-example.test:acme/platform/demo-service!1485",
    });
    for (const linkIndex of [-1, 2, 0.5, NaN]) {
      expect(() => svc.createOffer({ ...owner, linkIndex })).toThrow(ConnectorOfferInvalidError);
    }
  });

  it("requires explicit trust before the first packet and only returns allowed fields from Keychain save", async () => {
    const { card, ref } = issue(service(), { knownHosts: ["corp.example", "corp.example:8443", "corp.example:8443/other"] });
    expect(card).toMatchObject({ hostDisplay: "corp.example:8443", webBaseUrl: base, scopes: ["read_api", "read_repository"] });
    expect(card.patDeepLink).toContain("scopes=read_api,read_repository");
    const svc = service(); // reload the persisted security decision
    await expect(svc.submitGitLabPat({ ...ref, token })).rejects.toBeInstanceOf(ConnectorHostUntrustedError);
    await expect(svc.submitGitLabPat({ ...ref, token, hostTrusted: "yes" as unknown as boolean }))
      .rejects.toMatchObject({ code: "CONNECTOR_HOST_UNTRUSTED" });
    expect(saveGitLabHost).not.toHaveBeenCalled();
    const result = await svc.submitGitLabPat({ ...ref, token, hostTrusted: true });
    expect(saveGitLabHost).toHaveBeenCalledExactlyOnceWith(base, token);
    expect(result).toEqual({ connected: true, instanceId: base, username: "owner", offerId: card.offerId });
    expect(row()?.state).toBe("connected");
    expect(JSON.stringify([card, result, row()])).not.toContain(token);
  });

  it("redacts both thrown credentials and reflected usernames, allowing a clean retry after failure", async () => {
    const svc = service();
    const { ref, card } = issue(svc, { knownHosts: [base] });
    expect(card.firstTimeHost).toBe(false);
    saveGitLabHost.mockRejectedValueOnce(new Error(`server error: ${token}`));
    const error = await svc.submitGitLabPat({ ...ref, token }).catch((err: Error) => err);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).stack).not.toContain(token);
    expect(error).not.toHaveProperty("cause");
    expect(row()?.state).toBe("pending");
    saveGitLabHost.mockResolvedValueOnce({ username: `echo-${token}`, tokenRef: token });
    const result = await svc.submitGitLabPat({ ...ref, token });
    expect(result.username).toBeNull();
    expect(JSON.stringify([result, row()])).not.toContain(token);
  });

  it("rejects unknown IDs, other principals, simultaneous actions and replay, including after reload", async () => {
    const svc = service();
    const { ref } = issue(svc, { knownHosts: [base] });
    const other = { ...ref, principalId: "other" };
    await expect(svc.submitGitLabPat({ ...other, token })).rejects.toThrow(ConnectorOfferInvalidError);
    await expect(svc.submitGitLabPat({ ...ref, offerId: "fake", token })).rejects.toThrow(ConnectorOfferInvalidError);
    expect(() => svc.dismissOffer(other)).toThrow(ConnectorOfferInvalidError);
    expect(() => svc.consumeForRetry(ref)).toThrow(ConnectorOfferInvalidError);
    const first = svc.submitGitLabPat({ ...ref, token });
    await expect(service().submitGitLabPat({ ...ref, token })).rejects.toThrow(ConnectorOfferInvalidError);
    await first;
    await expect(svc.submitGitLabPat({ ...ref, token })).rejects.toThrow(ConnectorOfferInvalidError);
    expect(saveGitLabHost).toHaveBeenCalledTimes(1);
    expect(() => svc.consumeForRetry(other)).toThrow(ConnectorOfferInvalidError);
    expect(() => svc.dismissOffer(ref)).toThrow(ConnectorOfferInvalidError);
    expect(service().consumeForRetry(ref)).toEqual({
      consumed: true, offerId: ref.offerId, botId: "bot", conversationId: "conversation", sourceMessageId: "message", linkIndex: 0,
    });
    expect(() => svc.consumeForRetry(ref)).toThrow(ConnectorOfferInvalidError);
    expect(row()?.state).toBe("consumed");
  });

  it("refuses expired intents both before and after authentication", async () => {
    const svc = service();
    const { ref } = issue(svc);
    now += 900_000;
    await expect(svc.submitGitLabPat({ ...ref, hostTrusted: true, token })).rejects.toThrow(ConnectorOfferInvalidError);
    expect(saveGitLabHost).not.toHaveBeenCalled();
    const second = issue(svc).ref;
    await svc.submitGitLabPat({ ...second, hostTrusted: true, token });
    now += 900_000;
    expect(() => svc.consumeForRetry(second)).toThrow(ConnectorOfferInvalidError);
  });

  it("rechecks expiry before committing an asynchronous verification result", async () => {
    const svc = service();
    const { ref } = issue(svc);
    const pending = svc.submitGitLabPat({ ...ref, hostTrusted: true, token });
    now += 900_000;
    await expect(pending).rejects.toThrow(ConnectorOfferInvalidError);
    expect(() => svc.consumeForRetry(ref)).toThrow(ConnectorOfferInvalidError);
  });

  it("cannot resurrect a dismissed offer even if a pending save finishes later", async () => {
    const svc = service();
    const { ref } = issue(svc);
    const pending = svc.submitGitLabPat({ ...ref, hostTrusted: true, token });
    svc.dismissOffer(ref);
    await expect(pending).rejects.toThrow(ConnectorOfferInvalidError);
    expect(row()?.state).toBe("cancelled");
    expect(() => svc.dismissOffer(ref)).toThrow(ConnectorOfferInvalidError);
    await expect(svc.submitGitLabPat({ ...ref, hostTrusted: true, token })).rejects.toThrow(ConnectorOfferInvalidError);
  });

  it("checks the runtime turn binding and refuses changed session, head or cancelled turn on retry", async () => {
    const turn = { turnId: "turn", sessionId: "session", grantEpoch: 7, sessionEpoch: 2, expectedHeadSha: "abc" };
    const resolveTurn = vi.fn<NonNullable<ConnectorOfferServiceOptions["resolveTurn"]>>(() => turn);
    const svc = service({ resolveTurn });
    const { ref } = issue(svc);
    expect(() => issue(svc, { sourceMessageId: "different" })).toThrow(ConnectorOfferInvalidError);
    await svc.submitGitLabPat({ ...ref, hostTrusted: true, token });
    for (const stale of [{ ...turn, sessionEpoch: 3 }, { ...turn, expectedHeadSha: "xyz" }, undefined]) {
      resolveTurn.mockReturnValueOnce(stale);
      expect(() => svc.consumeForRetry(ref)).toThrow(ConnectorOfferInvalidError);
    }
    expect(row()?.state).toBe("connected");
    expect(svc.consumeForRetry(ref).consumed).toBe(true);
  });

  it("binds GitHub verification to the detected host and user, never allowing a GitLab token", async () => {
    const svc = service();
    const { card, ref } = issue(svc, {
      sourceMessageText: enterprise,
      detectedCliAccounts: [{ user: "wrong", host: "github.com" }, { ...alice, user: "env", source: "env" }, alice],
    });
    expect(card.detectedCliAccount).toEqual(alice);
    await expect(svc.adoptDetectedCli(ref)).rejects.toThrow(ConnectorHostUntrustedError);
    expect(verifyGitHubAccount).not.toHaveBeenCalled();
    await expect(svc.submitGitLabPat({ ...ref, token, hostTrusted: true })).rejects.toThrow(ConnectorOfferInvalidError);
    expect(saveGitLabHost).not.toHaveBeenCalled();
    verifyGitHubAccount.mockResolvedValueOnce({ username: "someone-else" });
    await expect(svc.adoptDetectedCli({ ...ref, hostTrusted: true })).rejects.toThrow();
    await expect(svc.adoptDetectedCli({ ...ref, hostTrusted: true })).resolves.toMatchObject({ username: alice.user });
    expect(verifyGitHubAccount).toHaveBeenCalledWith(alice.host, alice.user);
  });

  it("uses the selected GitHubCli account for gh api user and selects only the login", async () => {
    const run = vi.fn(async () => ({ exitCode: 0, stdout: "alice\n", stderr: "", truncated: false }));
    const svc = service({ verifyGitHubAccount: gitHubAccountVerifier({ run }) });
    const { ref } = issue(svc, { sourceMessageText: enterprise, knownHosts: [alice.host], detectedCliAccounts: [alice] });
    await expect(svc.adoptDetectedCli(ref)).resolves.toMatchObject({ username: alice.user });
    expect(run).toHaveBeenCalledExactlyOnceWith(["api", "--hostname", alice.host, "user", "--jq", ".login"], { account: alice });
  });

  it("only adopts a GitLabClient-verified glab login for this installation", async () => {
    const customBase = "https://corp.example:8443/dev/tools";
    const account = { user: "alice", host: "corp.example:8443", source: "glab" as const, active: true, baseUrl: customBase };
    const readAccounts = vi.fn(async () => ({ accounts: [account], error: null, glabAvailable: true, checkedAt: now }));
    const svc = service({ gitLabClient: { readAccounts } });
    const { ref, card } = issue(svc, { sourceMessageText: nested.replace(base, customBase), detectedCliAccounts: [account] });
    expect(card).toMatchObject({ webBaseUrl: customBase, repositoryPath: "team/sub/repo", firstTimeHost: true });
    await expect(svc.adoptDetectedCli(ref)).rejects.toThrow(ConnectorHostUntrustedError);
    expect(readAccounts).not.toHaveBeenCalled();
    readAccounts.mockResolvedValueOnce({ accounts: [{ ...account, baseUrl: base }], error: null, glabAvailable: true, checkedAt: now });
    await expect(svc.adoptDetectedCli({ ...ref, hostTrusted: true })).rejects.toThrow();
    await expect(svc.adoptDetectedCli({ ...ref, hostTrusted: true })).resolves.toMatchObject({ username: "alice", instanceId: customBase });
    expect(readAccounts).toHaveBeenCalledTimes(2);
  });

  it("gates the device flow on native trust and passes only the server-bound hostname", async () => {
    const run = vi.fn(async () => {});
    const svc = service({ deviceFlowRunner: { run } });
    const { ref } = issue(svc, { sourceMessageText: enterprise });
    const input = { ...ref, host: "--malicious", onCode: vi.fn() };
    await expect(svc.runGitHubDeviceFlow(input)).rejects.toThrow(ConnectorHostUntrustedError);
    expect(run).not.toHaveBeenCalled();
    await expect(svc.runGitHubDeviceFlow({ ...input, hostTrusted: true })).resolves.toMatchObject({ connected: true });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ host: "ghe.corp" }));
  });
});

describe("DefaultStreamingDeviceFlowRunner", () => {
  const runner = new DefaultStreamingDeviceFlowRunner(() => true);
  const onCode = vi.fn();
  beforeEach(() => { vi.clearAllMocks(); });

  function fakeGh() {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
    return child;
  }

  it("rejects option injection, invalid hosts, missing Keychain and pre-aborted requests before spawn", async () => {
    for (const host of ["-evil", "--hostname=attacker", "gh;touch p", "bad..host", "gh:99999", "gh\n", "gh/path"]) {
      await expect(runner.run({ host, onCode })).rejects.toThrow();
    }
    const blocked = new DefaultStreamingDeviceFlowRunner(() => false);
    await expect(blocked.run({ host: "github.com", onCode })).rejects.toThrow(/钥匙串/u);
    await expect(runner.run({ host: "github.com", onCode, signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("streams a split device code once before exit without forwarding the rest of the output", async () => {
    const child = fakeGh();
    const login = runner.run({ host: "GHE.CORP", onCode });
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledWith("gh", ["auth", "login", "--web", "--hostname=ghe.corp"], expect.objectContaining({ shell: false }));
    child.stderr.write("! First copy your one-time code: AB1C-");
    child.stderr.write("DE2F\n");
    child.stdout.write("AB1C-DE2F\n");
    expect(onCode).toHaveBeenCalledExactlyOnceWith("AB1C-DE2F");
    child.emit("close", 0);
    await expect(login).resolves.toBeUndefined();
  });

  it("passes the abort signal to spawn, suppresses late codes and rejects an aborted login", async () => {
    const child = fakeGh();
    const controller = new AbortController();
    const login = runner.run({ host: "github.com", onCode, signal: controller.signal });
    await Promise.resolve();
    expect(vi.mocked(spawn).mock.calls[0][2]).toMatchObject({ signal: controller.signal });
    controller.abort();
    child.stderr.write("code: 12AB34CD");
    child.emit("error", new Error(token));
    await expect(login).rejects.toMatchObject({ name: "AbortError" });
    expect(onCode).not.toHaveBeenCalled();
  });

  it("rejects an insecure storage warning even after a streamed code", async () => {
    const child = fakeGh();
    const login = runner.run({ host: "github.com", onCode });
    await Promise.resolve();
    child.stdout.write("code: 12AB34CD\n");
    expect(onCode).toHaveBeenCalledExactlyOnceWith("12AB34CD");
    child.stderr.write("saved in plain");
    child.stderr.write(" text\n");
    expect(child.kill).toHaveBeenCalledTimes(1);
    child.emit("close", 0);
    await expect(login).rejects.toThrow(/钥匙串/u);
  });
});
