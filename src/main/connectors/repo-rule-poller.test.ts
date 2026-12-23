import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { REPO_RULE_TRIGGERS, type RepoRuleDraft, type RepoRuleRecord } from "../../shared/repo-rules";
import { CoreDatabase } from "../core/database";
import { BotRepository } from "../bots/BotRepository";
import { ConnectorStore } from "./ConnectorStore";
import { BotAccess } from "./bot-access";
import { connectorWorld, failed, ok } from "./connectors.test-support";
import { GitLabClient } from "./gitlab-client";
import type { GitLabAuthCredential, GitLabDiscoveryResult } from "./gitlab-cli";
import {
  RepoRulePoller, createGitHubRepoRuleReader, createGitLabRepoRuleReader,
  type RepoRulePollerOptions, type RepoRulePullRequest, type RepoRuleWake,
} from "./repo-rule-poller";
import { RepoRuleStore } from "./repo-rule-store";

const cores: CoreDatabase[] = [];
afterEach(() => { cores.splice(0).forEach((core) => core.close()); });
const draft = (extra: Partial<RepoRuleDraft> = {}): RepoRuleDraft => ({ botId: "b1", conversationId: "work", source: "github", repo: "acme/app", triggers: [...REPO_RULE_TRIGGERS], enabled: true, ...extra });
const pr = (extra: Partial<RepoRulePullRequest> = {}): RepoRulePullRequest => ({ number: 41, title: "Fix login", url: "https://github.com/acme/app/pull/41", headSha: "head-1", targetBranch: "main", ...extra });
function setup(extra: Partial<RepoRulePollerOptions> = {}, ruleDraft: Partial<RepoRuleDraft> = {}) {
  const world = connectorWorld();
  const { core, bots } = world; cores.push(core);
  world.conversations.set("work", { ...bots.getConversation("work")!, kind: "group", memberIds: ["b1", "b2"] });
  const access = new BotAccess({ store: new ConnectorStore(core), bots, deliver: () => undefined });
  for (const bot of bots.list) access.setPolicy(bot.id, { github: "anyone", gitlab: "anyone" });
  const store = new RepoRuleStore(core);
  const rule = store.save(draft(ruleDraft));
  let prs = [pr()];
  const githubReader = vi.fn(async (_rule: RepoRuleRecord) => prs), gitlabReader = vi.fn(async (_rule: RepoRuleRecord) => prs);
  const wake = vi.fn(async ({ allowed }: RepoRuleWake) => { allowed(); });
  const options = { store, access, botExists: (id: string) => !!bots.getBot(id), conversations: bots, canAutoReply: (rule: RepoRuleRecord) => rule.autoReply,
    githubReader, gitlabReader, wake, now: () => Date.parse("2026-12-01T00:00:00Z"), ...extra };
  return { ...world, access, store, rule, options, githubReader, gitlabReader, wake, poller: new RepoRulePoller(options), set: (next: RepoRulePullRequest[]) => { prs = next; } };
}

describe("RepoRulePoller discovery and durable dedupe", () => {
  it("discovers open PRs without Bot items, dedupes all triggers and binds updates to the new SHA", async () => {
    const w = setup();
    w.set([pr({ reviewRequested: true, failedChecks: [{ name: "unit", runId: "100", url: "https://ci/100", logExcerpt: "FAILED: expected 1, got 0" }], mentions: [{ id: "77", body: "@小助手 看一下", author: "dana" }] })]);
    const first = await w.poller.tick();
    expect(first.map((event) => event.dedupeKey)).toEqual(["opened:41", "review_requested:41", "ci_failed:41:head-1:unit:100", "mention:41:77"]);
    expect(first.some((event) => event.trigger === "head_updated")).toBe(false);
    expect(w.wake).toHaveBeenCalledTimes(4);
    expect(w.wake.mock.calls[2]![0].prompt).toContain("FAILED: expected 1, got 0");
    expect(w.wake.mock.calls[2]![0].prompt).toContain("https://ci/100");
    expect(w.wake.mock.calls[2]![0].prompt).toContain("autoReply 已关闭");
    expect(await new RepoRulePoller(w.options).tick()).toEqual([]);
    w.set([pr({ headSha: "head-2", reviewRequested: true, mentions: [{ id: "77", body: "@小助手 看一下" }] })]);
    expect((await w.poller.tick()).map((event) => event.dedupeKey)).toEqual(["head:41:head-2"]);
    expect(w.store.get(w.rule.id)?.lastCheckedAt).toBe("2026-12-01T00:00:00.000Z");
  });

  it("records a baseline when only head_updated is enabled and recognizes a new head after poller restart", async () => {
    const w = setup({}, { triggers: ["head_updated"] });
    expect(await w.poller.tick()).toEqual([]);
    w.set([pr({ headSha: "new-sha" })]);
    expect((await new RepoRulePoller(w.options).tick()).map((event) => event.dedupeKey)).toEqual(["head:41:new-sha"]);
    expect(await w.poller.tick()).toEqual([]);
  });

  it("dedupes by run ID or completion time, trims logs, and reports missing log evidence honestly", async () => {
    const w = setup({}, { triggers: ["ci_failed"] });
    const check = { name: "build", runId: "1", logExcerpt: `${"old\n".repeat(500)}\u001b[31mFAILED: compile\u001b[0m` };
    w.set([pr({ failedChecks: [check] })]);
    const first = await w.poller.tick();
    expect(first[0]?.failedChecks?.[0].logExcerpt).toContain("FAILED: compile");
    expect(first[0]?.failedChecks?.[0].logExcerpt).not.toContain("\u001b");
    expect(first[0]!.failedChecks![0]!.logExcerpt!.split("\n").length).toBeLessThanOrEqual(200);
    expect(await w.poller.tick()).toEqual([]);
    w.set([pr({ failedChecks: [{ ...check, runId: "2" }, { name: "lint", completedAt: "time-1" }, { name: "external" }] })]);
    expect((await w.poller.tick()).map((event) => event.dedupeKey)).toEqual(["ci_failed:41:head-1:build:2", "ci_failed:41:head-1:lint:time-1", "ci_failed:41:head-1:external:fail"]);
    expect(w.wake.mock.calls.at(-1)![0].prompt).toContain("证据缺失");
  });

  it("filters target branches, ignores disabled rules and dispatches GitLab separately", async () => {
    const w = setup({}, { source: "gitlab", host: "code.example.com", repo: "group/sub/app", targetBranch: "release", triggers: ["pr_opened"] });
    w.set([pr(), pr({ number: 42, targetBranch: "release" })]);
    expect((await w.poller.tick()).map((event) => event.prNumber)).toEqual([42]);
    expect(w.githubReader).not.toHaveBeenCalled();
    expect(w.gitlabReader).toHaveBeenCalledOnce();
    w.store.save(draft({ ...w.rule, enabled: false }));
    await w.poller.tick();
    expect(w.gitlabReader).toHaveBeenCalledOnce();
    await expect(w.poller.runRuleNow(w.rule.id)).rejects.toThrow(/停用/u);
    await expect(w.poller.runRuleNow("missing")).rejects.toThrow(/不存在/u);
  });

  it("records reader errors independently and clears them after a successful check", async () => {
    const w = setup();
    w.githubReader.mockRejectedValueOnce(new Error("offline"));
    expect(await w.poller.tick()).toEqual([]);
    expect(w.store.get(w.rule.id)?.lastError).toBe("offline");
    await w.poller.tick();
    expect(w.store.get(w.rule.id)?.lastError).toBeUndefined();
    const disconnected = new RepoRulePoller({ ...w.options, githubReader: undefined, gitlabReader: undefined });
    await disconnected.tick();
    expect(w.store.get(w.rule.id)?.lastError).toContain("尚未连接");
  });

  it("does not enqueue results from a rule deleted or retargeted during a network read", async () => {
    const w = setup();
    w.githubReader.mockImplementationOnce(async () => {
      w.store.save(draft({ id: w.rule.id, repo: "acme/other" }));
      return [pr()];
    });
    expect(await w.poller.tick()).toEqual([]);
    expect(w.wake).not.toHaveBeenCalled();
  });

  it("commits every event for a PR and its baseline atomically when queue persistence fails", async () => {
    const w = setup();
    w.set([pr({ reviewRequested: true })]);
    const enqueue = w.store.enqueuePending.bind(w.store);
    const spy = vi.spyOn(w.store, "enqueuePending").mockImplementationOnce(enqueue).mockImplementationOnce(() => { throw new Error("disk full"); });
    await w.poller.tick();
    expect(w.store.claimPending(10)).toEqual([]);
    expect(w.store.hasSeenPr(w.rule.id, 41)).toBe(false);
    expect(w.wake).not.toHaveBeenCalled();
    spy.mockRestore();
    expect((await w.poller.tick()).map((event) => event.trigger)).toEqual(["pr_opened", "review_requested"]);
  });
});

describe("RepoRulePoller reliable queue and turn-bound replies", () => {
  it("keeps a busy Bot's event pending across database reopen and appends its chat message only once", async () => {
    const directory = mkdtempSync(join(tmpdir(), "repo-rule-wake-"));
    const path = join(directory, "core.sqlite");
    let core = new CoreDatabase(path);
    try {
      let bots = new BotRepository(core);
      const { bot, conversation } = bots.createBot({ name: "Reviewer", avatar: "🔍", avatarKind: "emoji", responsibility: "Review", environment: "" });
      let store = new RepoRuleStore(core);
      store.save(draft({ botId: bot.id, conversationId: conversation.id, triggers: ["pr_opened"] }));
      const shutdown = new AbortController();
      const wake = vi.fn(async (_input: RepoRuleWake) => {});
      const options: RepoRulePollerOptions = { store, conversations: bots, botExists: (id) => !!bots.getBot(id),
        access: { check: () => ({ allowed: true, as: "repo" }) }, canAutoReply: () => false, githubReader: async () => [pr()], wake };
      const poller = new RepoRulePoller({ ...options, signal: shutdown.signal });
      const [event] = await poller.tick();
      await poller.tick();
      expect(wake).toHaveBeenCalledOnce();
      expect(store.claimPending(1)).toEqual([event]);
      const receipt = bots.findMessageByClientId(conversation.id, event.id)!;
      expect(receipt.text).toBe(wake.mock.calls[0][0].prompt);
      shutdown.abort();
      expect(wake.mock.calls[0][0].allowed()).toBe(false);
      core.close();

      core = new CoreDatabase(path);
      bots = new BotRepository(core);
      store = new RepoRuleStore(core);
      expect(store.claimPending(1)).toEqual([event]);
      wake.mockImplementation(async ({ allowed }) => { expect(allowed()).toBe(true); });
      const restarted = new RepoRulePoller({ ...options, store, conversations: bots });
      await restarted.tick();
      await restarted.tick();
      expect(wake.mock.calls.map(([input]) => input.event.id)).toEqual([event.id, event.id]);
      expect(bots.messages(conversation.id).filter((message) => message.text === receipt.text)).toEqual([receipt]);
      expect(store.claimPending(1)).toEqual([]);
    } finally { core.close(); rmSync(directory, { recursive: true, force: true }); }
  });

  it("retries a failed durable append before submitting the turn", async () => {
    const w = setup({}, { triggers: ["pr_opened"] });
    vi.spyOn(w.bots, "appendMessage").mockImplementationOnce(() => { throw new Error("disk full"); });
    const [event] = await w.poller.tick();
    expect(w.store.claimPending(1)).toEqual([event]);
    expect(w.wake).not.toHaveBeenCalled();
    await w.poller.tick();
    expect(w.wake.mock.calls[0][0].event.id).toBe(event.id);
    expect(w.store.claimPending(1)).toEqual([]);
  });

  it.each(["deleted", "Bot removed"])("checks the destination before dispatch when the group is %s", async (change) => {
    const w = setup({}, { triggers: ["pr_opened"] });
    w.store.enqueuePending({ id: "pending", ruleId: w.rule.id, source: "github", host: w.rule.host, repo: w.rule.repo,
      prNumber: 41, prTitle: "Fix", prUrl: pr().url, headSha: "head-1", trigger: "pr_opened", dedupeKey: "opened:41", detectedAt: "2026-12-01" });
    if (change === "deleted") w.conversations.delete("work");
    else w.conversations.get("work")!.memberIds = ["b2"];
    await w.poller.tick();
    expect(w.githubReader).not.toHaveBeenCalled();
    expect(w.wake).not.toHaveBeenCalled();
    expect(w.store.claimPending(1)).toEqual([]);
    expect(w.messages).toEqual([]);
  });

  it.each(["deleted", "Bot removed", "retargeted"])("rechecks the destination at turn start and before posting when the group is %s", async (change) => {
    const reply = vi.fn();
    const w = setup({ reply }, { triggers: ["pr_opened"], autoReply: true });
    // Queue a second turn behind the first one, which can still return a reply.
    w.wake.mockImplementationOnce(async ({ allowed }) => { expect(allowed()).toBe(true); }).mockResolvedValueOnce(undefined);
    w.set([pr(), pr({ number: 42 })]);
    await w.poller.tick();
    if (change === "deleted") w.conversations.delete("work");
    if (change === "Bot removed") w.conversations.get("work")!.memberIds = ["b2"];
    if (change === "retargeted") w.store.save({ ...w.rule, conversationId: "d1" });
    expect(w.wake.mock.calls[1][0].allowed()).toBe(false);
    await w.wake.mock.calls[0][0].onReply!("turn summary");
    expect(reply).not.toHaveBeenCalled();
  });

  it.each(["github", "gitlab"] as const)("applies %s listed access to mention authors and treats CI and PR changes as repository events", async (source) => {
    const w = setup({}, { source, host: "forge.example" });
    w.access.setPolicy("b1", { [source]: "listed" });
    w.set([pr({ author: "contributor", reviewRequested: true, failedChecks: [{ name: "unit", runId: "10" }],
      mentions: [{ id: "c1", author: "contributor", body: "@Bot" }] })]);
    await w.poller.tick();
    w.set([pr({ author: "contributor", headSha: "next-head", reviewRequested: true })]);
    await w.poller.tick();
    expect(w.wake.mock.calls.map(([{ event }]) => event.trigger)).toEqual(["pr_opened", "review_requested", "ci_failed", "head_updated"]);
    expect(w.wake.mock.calls.every(([{ event }]) => event.author === undefined)).toBe(true);
  });

  it.each(["github", "gitlab"] as const)("uses the effective %s replies setting for the prompt and the eventual post", async (source) => {
    const reply = vi.fn();
    let enabled = false;
    const w = setup({ reply, canAutoReply: (rule) => rule.autoReply && enabled }, {
      source, host: "forge.example", triggers: ["pr_opened"], autoReply: true,
    });
    await w.poller.tick();
    expect(w.wake.mock.calls[0][0].prompt).toContain("autoReply 已关闭");
    expect(w.wake.mock.calls[0][0].onReply).toBeUndefined();
    enabled = true;
    w.set([pr({ number: 42 })]);
    await w.poller.tick();
    const turn = w.wake.mock.calls[1][0];
    expect(turn.prompt).toContain("autoReply 已开启");
    enabled = false;
    await turn.onReply!("turn summary");
    expect(reply).not.toHaveBeenCalled();

    enabled = true;
    w.wake.mockResolvedValueOnce(undefined);
    w.set([pr({ number: 43 })]);
    await w.poller.tick();
    const queued = w.wake.mock.calls[2][0];
    enabled = false;
    expect(queued.allowed()).toBe(true);
    expect(queued.prompt).toContain("autoReply 已关闭");
    enabled = true;
    await queued.onReply!("keep this turn local");
    expect(reply).not.toHaveBeenCalled();
  });

  it("discards the rest of a claimed main-branch batch if the rule changes to release during delivery", async () => {
    const w = setup({}, { triggers: ["pr_opened"], targetBranch: "main" });
    w.set([pr(), pr({ number: 42 })]);
    w.wake.mockImplementationOnce(async () => { w.store.save({ ...w.rule, targetBranch: "release" }); });
    await w.poller.tick();
    expect(w.wake).toHaveBeenCalledOnce();
    expect(w.store.claimPending(10)).toEqual([]);
  });

  it.each(["github", "gitlab"] as const)("enforces %s author policies before waking, including missing mention authors", async (source) => {
    const w = setup({}, { source, host: "forge.example.com", triggers: ["mention"] });
    const mention = (id: string, author?: string) => pr({ author: "trusted-pr-author", mentions: [{ id, author, body: "@小助手 看一下" }] });
    w.access.setPolicy("b1", { [source]: "listed" });
    w.access.addPerson("b1", { source, host: w.rule.host, login: "dana" });
    w.set([mention("1", "mallory")]); await w.poller.tick();
    expect(w.wake).not.toHaveBeenCalled();
    w.set([mention("2", "dana")]); await w.poller.tick();
    expect(w.wake).toHaveBeenCalledOnce();
    w.access.setPolicy("b1", { [source]: "anyone" });
    w.set([mention("3", "mallory"), mention("4")]); await w.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(2);
    w.access.setPolicy("b1", { [source]: "off" });
    w.set([mention("5", "dana")]); await w.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(2);
    expect(w.store.claimPending(10)).toEqual([]);
  });

  it.each(["github", "gitlab"] as const)("blocks authorless repository events when %s is off", async (source) => {
    const w = setup({}, { source, host: "forge.example.com", triggers: ["pr_opened"] });
    w.access.setPolicy("b1", { [source]: "off" });
    await w.poller.tick();
    expect(w.wake).not.toHaveBeenCalled();
  });

  it.each(["person removed", "source off", "rule disabled", "branch changed", "Bot deleted"])("rechecks queued turns after %s", async (change) => {
    const w = setup({}, { triggers: ["mention"] });
    w.access.setPolicy("b1", { github: "listed" });
    w.access.addPerson("b1", { source: "github", host: w.rule.host, login: "dana" });
    w.set([pr({ mentions: [{ id: "1", author: "dana", body: "@小助手" }] })]);
    await w.poller.tick();
    const { allowed } = w.wake.mock.calls[0]![0];
    expect(allowed()).toBe(true);
    if (change === "person removed") w.access.removePerson("b1", { source: "github", host: w.rule.host, login: "dana" });
    if (change === "source off") w.access.setPolicy("b1", { github: "off" });
    if (change === "rule disabled") w.store.save({ ...w.rule, enabled: false });
    if (change === "branch changed") w.store.save({ ...w.rule, targetBranch: "release" });
    if (change === "Bot deleted") w.bots.list = w.bots.list.filter((bot) => bot.id !== "b1");
    expect(allowed()).toBe(false);
  });

  it("removes a deleted Bot's ten failed events before dispatching healthy work", async () => {
    const w = setup({}, { triggers: ["pr_opened"] });
    w.set(Array.from({ length: 10 }, (_, index) => pr({ number: index + 1 })));
    w.wake.mockRejectedValue(new Error("Bot 不存在"));
    await w.poller.tick();
    expect(w.store.claimPending(20)).toHaveLength(10);
    w.bots.list = w.bots.list.filter((bot) => bot.id !== "b1");
    const healthy = w.store.save(draft({ botId: "b2", triggers: ["pr_opened"] }));
    w.set([pr({ number: 11 })]);
    w.wake.mockImplementation(async ({ allowed }) => { allowed(); });
    await new RepoRulePoller(w.options).tick();
    expect(w.wake).toHaveBeenLastCalledWith(expect.objectContaining({ rule: expect.objectContaining({ id: healthy.id }), event: expect.objectContaining({ prNumber: 11 }) }));
    expect(w.store.list("b1")).toEqual([]);
    expect(w.store.claimPending(20)).toEqual([]);
  });

  it("moves ten poison events behind healthy work across ticks and poller restarts", async () => {
    const w = setup({}, { triggers: ["pr_opened"] });
    w.store.save(draft({ botId: "b2", triggers: ["pr_opened"] }));
    w.githubReader.mockImplementation(async (rule) => rule.botId === "b1"
      ? Array.from({ length: 10 }, (_, index) => pr({ number: index + 1 })) : [pr({ number: 11 })]);
    w.wake.mockImplementation(async ({ rule, allowed }) => { if (rule.botId === "b1") throw new Error("Bot 不存在"); allowed(); });
    await w.poller.tick();
    expect(w.wake).toHaveBeenCalledTimes(10);
    await new RepoRulePoller(w.options).tick();
    expect(w.wake.mock.calls[10]![0]).toMatchObject({ rule: { botId: "b2" }, event: { prNumber: 11 } });
  });

  it("persists every excess event and drains old work first under one shared tick budget", async () => {
    const w = setup({ wakesPerTick: 2 }, { triggers: ["pr_opened"] });
    w.set([pr({ number: 1 }), pr({ number: 2 }), pr({ number: 3 }), pr({ number: 4 }), pr({ number: 5 })]);
    await w.poller.tick();
    expect(w.wake.mock.calls.map(([input]) => input.event.prNumber)).toEqual([1, 2]);
    expect(w.store.claimPending(10).map((event) => event.prNumber)).toEqual([3, 4, 5]);
    w.set([pr({ number: 6 })]);
    const restarted = new RepoRulePoller(w.options);
    await restarted.tick();
    expect(w.wake.mock.calls.map(([input]) => input.event.prNumber)).toEqual([1, 2, 3, 4]);
    expect(w.store.claimPending(10).map((event) => event.prNumber)).toEqual([5, 6]);
    await restarted.tick();
    expect(w.wake.mock.calls.map(([input]) => input.event.prNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(w.store.claimPending(10)).toEqual([]);
  });

  it("keeps failed wakes for retry, accounts for attempts and does not redeliver them in the same tick", async () => {
    const w = setup({ wakesPerTick: 1 }, { triggers: ["pr_opened"] });
    w.wake.mockRejectedValueOnce(new Error("supervisor busy"));
    await w.poller.tick();
    expect(w.store.claimPending(10)).toHaveLength(1);
    expect(w.store.get(w.rule.id)?.lastError).toBe("supervisor busy");
    expect(w.wake).toHaveBeenCalledOnce();
    await new RepoRulePoller(w.options).tick();
    expect(w.wake).toHaveBeenCalledTimes(2);
    expect(w.store.claimPending(10)).toEqual([]);
    expect(w.store.get(w.rule.id)?.lastError).toBeUndefined();
  });

  it("coalesces concurrent ticks and serializes an immediate manual check without duplicating wakes", async () => {
    const w = setup({}, { triggers: ["pr_opened"] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    w.githubReader.mockImplementationOnce(async () => { await gate; return [pr()]; });
    const a = w.poller.tick(), b = w.poller.tick();
    expect(a).toBe(b);
    const manual = w.poller.runRuleNow(w.rule.id);
    release();
    await Promise.all([a, b, manual]);
    expect(w.githubReader).toHaveBeenCalledTimes(2);
    expect(w.wake).toHaveBeenCalledOnce();
  });

  it("runRuleNow checks and drains only its selected rule, without bypassing dedupe", async () => {
    const w = setup({ wakesPerTick: 1 }, { triggers: ["pr_opened"] });
    const other = w.store.save(draft({ botId: "b2", triggers: ["pr_opened"] }));
    await w.poller.runRuleNow(w.rule.id);
    expect(w.githubReader).toHaveBeenCalledOnce();
    expect(w.wake.mock.calls[0]![0].rule.id).toBe(w.rule.id);
    await w.poller.runRuleNow(other.id);
    expect(w.wake.mock.calls[1]![0].rule.id).toBe(other.id);
    expect(await w.poller.runRuleNow(w.rule.id)).toEqual([]);
  });

  it("uses only the matching wake's reply and rechecks autoReply before posting", async () => {
    const reply = vi.fn(async () => undefined);
    const w = setup({ reply }, { triggers: ["pr_opened"], autoReply: true });
    await w.poller.tick();
    const input = w.wake.mock.calls[0]![0];
    expect(input.prompt).toContain("autoReply 已开启");
    expect(input.prompt).toContain("head SHA");
    expect(reply).not.toHaveBeenCalled();
    await input.onReply!("本轮摘要");
    await input.onReply!("duplicate");
    expect(reply).toHaveBeenCalledOnce();
    expect(reply).toHaveBeenCalledWith(expect.objectContaining({ id: w.rule.id }), input.event, "本轮摘要\n\n<!-- moshi-bot-reply -->");
    w.set([pr({ number: 42 })]);
    await w.poller.tick();
    const second = w.wake.mock.calls[1]![0];
    w.store.save(draft({ id: w.rule.id, autoReply: false }));
    await second.onReply!("should stay local");
    expect(reply).toHaveBeenCalledOnce();
  });

  it("rejects invalid budgets", () => {
    const w = setup();
    expect(() => new RepoRulePoller({ ...w.options, wakesPerTick: 0 })).toThrow();
  });
});

describe("production GitHub reader (fake gh, no network)", () => {
  function checkRunApi(detailsUrl: string, job: Record<string, unknown>, runHead = "head-1") {
    let checkId = 101;
    const run = vi.fn(async (args: readonly string[]) => {
      const path = args[3]!;
      if (path.includes("/pulls?")) return ok(JSON.stringify([{ number: 41, head: { sha: "head-1" } }]));
      if (path.includes("/check-runs?")) return ok(JSON.stringify({ check_runs: [{
        id: checkId, name: "unit", status: "completed", conclusion: "failure", head_sha: "head-1",
        details_url: detailsUrl, output: { summary: "check output", text: "additional check text" },
      }] }));
      if (path.includes("/statuses?")) return ok(JSON.stringify([{ id: 5, context: "external", state: "failure", description: "external CI description" }]));
      if (path.endsWith("/logs")) return ok("actual job log");
      if (path.includes("/actions/jobs/")) return ok(JSON.stringify(job));
      if (path.includes("/actions/runs/")) return ok(JSON.stringify({ id: 10, head_sha: runHead }));
      throw new Error(`Unexpected path ${path}`);
    });
    return { run, paths: () => run.mock.calls.map(([args]) => args[3]!), rerun: () => { checkId++; } };
  }

  it.each([
    "https://github.com/other/app/actions/runs/10/job/101", "https://github.com/acme/other/actions/runs/10/job/101",
    "https://other.example/acme/app/actions/runs/10/job/101", "http://github.com/acme/app/actions/runs/10/job/101",
    "https://github.com/acme/app/actions/help?next=/actions/runs/10/job/101",
  ])("keeps only the check summary for an unbound details URL %s", async (url) => {
    const w = setup({}, { triggers: ["ci_failed"] });
    const api = checkRunApi(url, { id: 101, run_id: 10, head_sha: "head-1" });
    await new RepoRulePoller({ ...w.options, githubReader: createGitHubRepoRuleReader(api) }).tick();
    expect(api.paths().filter((path) => path.includes("/actions/"))).toEqual([]);
    const { event, prompt } = w.wake.mock.calls[0][0];
    expect(event.failedChecks![0]).toMatchObject({ name: "unit", summary: "check output" });
    expect(event.failedChecks![0].logExcerpt).toBeUndefined();
    expect(prompt).toContain("检查摘要：\ncheck output");
    expect(prompt).toContain("证据缺失");
    expect(prompt).not.toContain("日志摘录");
    const external = w.wake.mock.calls[1][0].event.failedChecks![0];
    expect(external.summary).toBe("external CI description");
    expect(external.logExcerpt).toBeUndefined();
  });

  it.each([
    [{ id: 101, run_id: 10, head_sha: "older" }, "head-1"],
    [{ id: 101, run_id: 99, head_sha: "head-1" }, "head-1"],
    [{ id: 101, run_id: 10 }, "older"],
    [{}, "head-1"],
  ] as const)("requires the job and its run to establish the watched head", async (job, runHead) => {
    const w = setup({}, { triggers: ["ci_failed"] });
    const api = checkRunApi("https://github.com/acme/app/actions/runs/10/job/101", job, runHead);
    const [result] = await createGitHubRepoRuleReader(api)(w.rule);
    expect(result.failedChecks![0].logExcerpt).toBeUndefined();
    expect(api.paths().some((path) => path.endsWith("/logs"))).toBe(false);
  });

  it("binds a mixed-case repo to the verified run head and fetches evidence only for unseen failures", async () => {
    const w = setup({}, { triggers: ["ci_failed"] });
    const api = checkRunApi("https://GitHub.com/AcMe/APP/actions/runs/10/job/101", { id: 101, run_id: 10 });
    const options = { ...w.options, githubReader: createGitHubRepoRuleReader(api) };
    await new RepoRulePoller(options).tick();
    await new RepoRulePoller(options).tick();
    expect(api.paths().filter((path) => path.includes("/actions/"))).toEqual([
      "repos/acme/app/actions/jobs/101", "repos/acme/app/actions/runs/10", "repos/acme/app/actions/jobs/101/logs",
    ]);
    const { prompt, event } = w.wake.mock.calls[0][0];
    expect(event.failedChecks![0]).toMatchObject({ summary: "check output", logExcerpt: "actual job log" });
    expect(prompt).toContain("检查摘要：\ncheck output");
    expect(prompt).toContain("日志摘录（有截断）：\nactual job log");
    api.rerun();
    expect((await new RepoRulePoller(options).tick()).map((entry) => entry.dedupeKey)).toEqual(["ci_failed:41:head-1:unit:102"]);
    expect(api.paths().filter((path) => path.endsWith("/logs"))).toHaveLength(2);
  });

  it("abandons a pending gh page on quit, skips queued scans and ignores a late response", async () => {
    const controller = new AbortController();
    const w = setup({ signal: controller.signal }, { triggers: ["pr_opened"] });
    let finish!: (value: ReturnType<typeof ok>) => void;
    const run = vi.fn(() => new Promise<ReturnType<typeof ok>>((resolve) => { finish = resolve; }));
    const poller = new RepoRulePoller({ ...w.options, githubReader: createGitHubRepoRuleReader({ run }) });
    const scanning = poller.tick();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    const manual = poller.runRuleNow(w.rule.id);
    controller.abort();
    await expect(scanning).resolves.toEqual([]);
    await expect(manual).rejects.toMatchObject({ name: "AbortError" });
    finish(ok(JSON.stringify(Array.from({ length: 100 }, () => ({ number: 41, head: { sha: "head-1" } })))));
    await poller.tick();
    expect(run).toHaveBeenCalledOnce();
    expect(w.store.get(w.rule.id)?.lastCheckedAt).toBeUndefined();
    expect(w.store.hasSeenPr(w.rule.id, 41)).toBe(false);
  });

  it("reads current-head failed checks, legacy statuses, review requests and literal Bot mentions with log evidence", async () => {
    const w = setup();
    const paths: string[] = [];
    const run = vi.fn(async (args: readonly string[]) => {
      const path = args[3]!; paths.push(path);
      if (path.includes("/pulls?")) return ok(JSON.stringify([{ number: 41, title: "Fix", html_url: pr().url, head: { sha: "head-1" }, base: { ref: "main" }, requested_reviewers: [{ login: "reviewer" }] }]));
      if (path.includes("check-runs")) return ok(JSON.stringify({ check_runs: [{ id: 101, name: "test", status: "completed", conclusion: "failure", details_url: "https://github.com/acme/app/actions/runs/10/job/101" }] }));
      if (path.endsWith("/jobs/101")) return ok(JSON.stringify({ id: 101, run_id: 10, head_sha: "head-1" }));
      if (path.includes("/logs")) return ok("\u001b[31mFAILED actual error\u001b[0m");
      if (path.includes("/statuses")) return ok(JSON.stringify([{ id: 2, context: "external", state: "success" }, { id: 1, context: "external", state: "failure" }]));
      if (path.includes("/issues/")) return ok(JSON.stringify([{ id: 77, body: "@小助手 请看", user: { login: "dana" } }, { id: 78, body: "@小助手-other no" }, { id: 79, body: "@小助手 <!-- moshi-bot-reply -->" }]));
      return ok("[]");
    });
    const reader = createGitHubRepoRuleReader({ run }, { accountFor: () => ({ host: "github.com", user: "reviewer" }), mentionFor: () => "小助手" });
    const result = await reader(w.rule);
    expect(result[0]).toMatchObject({ number: 41, headSha: "head-1", reviewRequested: true,
      failedChecks: [{ name: "test", runId: "101", logExcerpt: "FAILED actual error" }], mentions: [{ id: "issuecomment-77", author: "dana" }] });
    expect(paths.some((path) => path.includes("/commits/head-1/check-runs"))).toBe(true);
    expect(run.mock.calls.every(([args]) => args.slice(0, 3).join(" ") === "api --hostname github.com")).toBe(true);
    await expect(createGitHubRepoRuleReader({ run }, { accountFor: () => ({ host: "other.com", user: "reviewer" }) })(w.rule)).rejects.toThrow(/不能/u);
  });

  it("paginates open PRs, encodes the base filter, and routes Enterprise requests", async () => {
    const w = setup({}, { host: "ghe.example.com", targetBranch: "release/v2", triggers: ["pr_opened"] });
    const entries = Array.from({ length: 100 }, (_, i) => ({ number: i + 1, head: { sha: `h${i}` }, base: { ref: "release/v2" } }));
    const run = vi.fn(async (args: readonly string[]) => ok(JSON.stringify(args[3]!.endsWith("page=1") ? entries : [])));
    expect(await createGitHubRepoRuleReader({ run })(w.rule)).toHaveLength(100);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1]![0]).toEqual(["api", "--hostname", "ghe.example.com", "repos/acme/app/pulls?state=open&base=release%2Fv2&per_page=100&page=2"]);
  });

  it("retains failures without logs and surfaces API/auth errors", async () => {
    const w = setup({}, { triggers: ["ci_failed"] });
    const run = vi.fn(async (args: readonly string[]) => {
      const path = args[3]!;
      if (path.includes("/pulls?")) return ok(JSON.stringify([{ number: 41, head: { sha: "head-1" } }]));
      if (path.includes("check-runs")) return ok(JSON.stringify({ check_runs: [{ id: 1, name: "build", status: "completed", conclusion: "failure", details_url: "https://github.com/acme/app/actions/runs/1/job/1" }] }));
      if (path.endsWith("/jobs/1")) return ok(JSON.stringify({ id: 1, run_id: 1, head_sha: "head-1" }));
      if (path.includes("logs")) return failed("403");
      return ok("[]");
    });
    expect((await createGitHubRepoRuleReader({ run })(w.rule))[0]?.failedChecks?.[0]).toMatchObject({ name: "build", runId: "1", logExcerpt: undefined });
    await expect(createGitHubRepoRuleReader({ run: vi.fn(async () => failed("401")) })(w.rule)).rejects.toThrow();
  });

  it("keeps mentions distinct across GitHub comment namespaces and includes review summaries", async () => {
    const w = setup({}, { triggers: ["mention"] });
    const run = vi.fn(async (args: readonly string[]) => ok(JSON.stringify(args[3]!.includes("/pulls?")
      ? [{ number: 41, head: { sha: "head-1" } }]
      : [{ id: 77, body: "@小助手 请检查", user: { login: "dana" } }])));
    const result = await createGitHubRepoRuleReader({ run }, { mentionFor: () => "小助手" })(w.rule);
    expect(result[0]?.mentions?.map((entry) => entry.id)).toEqual(["issuecomment-77", "reviewcomment-77", "review-77"]);
  });

  it("does not present a capped log prefix as an actual tail", async () => {
    const w = setup({}, { triggers: ["ci_failed"] });
    const run = vi.fn(async (args: readonly string[]) => {
      const path = args[3]!;
      if (path.includes("/pulls?")) return ok(JSON.stringify([{ number: 41, head: { sha: "head-1" } }]));
      if (path.includes("check-runs")) return ok(JSON.stringify({ check_runs: [{ id: 1, name: "build", status: "completed", conclusion: "failure", details_url: "https://github.com/acme/app/actions/runs/1/job/1" }] }));
      if (path.endsWith("/jobs/1")) return ok(JSON.stringify({ id: 1, run_id: 1, head_sha: "head-1" }));
      if (path.includes("logs")) return { ...ok("first part of an enormous log"), truncated: true };
      return ok("[]");
    });
    expect((await createGitHubRepoRuleReader({ run })(w.rule))[0]?.failedChecks?.[0]?.logExcerpt).toBeUndefined();
  });
});

describe("production GitLab reader (real GitLabClient, fake fetch/Keychain)", () => {
  async function gitlabSetup(options: { traceError?: boolean; stalePipeline?: boolean; traceText?: string; fork?: boolean; inaccessibleFork?: boolean } = {}) {
    const w = connectorWorld(); cores.push(w.core);
    const store = new ConnectorStore(w.core);
    const token = "test-gitlab-abcdefghijklmnopqrst";
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetcher = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input); calls.push({ url, init });
      const path = url.split("/api/v4")[1]!;
      let body: unknown = [];
      if (path === "/user") body = { username: "reviewer" };
      else if (path.includes("/merge_requests?")) body = (options.inaccessibleFork ? [12, 13] : [12]).map((iid) => ({ iid, target_branch: "main" }));
      else if (path.endsWith("/merge_requests/12")) body = { iid: 12, title: "Fix", sha: "head-1", target_branch: "main", web_url: "https://code.example.com/gitlab/group/sub/app/-/merge_requests/12", reviewers: [{ username: "reviewer" }], head_pipeline: { id: 900, project_id: options.fork ? 202 : undefined, sha: options.stalePipeline ? "old-sha" : "head-1" } };
      else if (path.endsWith("/merge_requests/13")) body = { iid: 13, sha: "head-1", target_branch: "main", head_pipeline: { id: 910, sha: "head-1" } };
      else if (path.includes("/pipelines/910/jobs?")) body = [{ id: 911, name: "lint", status: "failed" }];
      else if (options.inaccessibleFork && path.includes("/pipelines/900/jobs?")) return new Response(null, { status: 404 });
      else if (path.includes("/pipelines/900/jobs?")) body = [{ id: 901, name: "unit", status: "failed", commit: { id: "head-1" }, web_url: "https://code.example.com/jobs/901" }];
      else if (path.endsWith("/trace")) return new Response(options.traceError ? "denied" : options.traceText ?? "\u001b[31mFAILED unit assertion\u001b[0m", { status: options.traceError ? 403 : 200 });
      else if (path.includes("/notes?")) body = [{ id: 77, body: "@小助手 请检查", author: { username: "dana" } }, { id: 78, system: true, body: "@小助手 system" }];
      return new Response(JSON.stringify(body));
    }) as unknown as typeof fetch;
    const clientOptions = { store, keychain: w.keychain, tokenReference: (base: string) => w.keychain.referenceForConnector("gitlab", base), fetch: fetcher };
    const client = new GitLabClient(clientOptions);
    await client.saveHost("https://code.example.com/gitlab", token);
    const ruleStore = new RepoRuleStore(w.core);
    const rule = ruleStore.save(draft({ source: "gitlab", host: "code.example.com", repo: "group/sub/app", targetBranch: "main" }));
    const reader = createGitLabRepoRuleReader({ ...clientOptions, client, mentionFor: () => "小助手", reviewerFor: () => "reviewer" });
    return { ...w, calls, token, rule, reader, clientOptions, client, ruleStore };
  }

  it("discovers nested-group MRs under an installation path and reads current-head failed job traces", async () => {
    const w = await gitlabSetup();
    const result = await w.reader(w.rule);
    expect(result[0]).toMatchObject({ number: 12, headSha: "head-1", reviewRequested: true,
      failedChecks: [{ name: "unit", runId: "901", logExcerpt: "FAILED unit assertion" }], mentions: [{ id: "77", author: "dana" }] });
    expect(w.calls.some(({ url }) => url.includes("/gitlab/api/v4/projects/group%2Fsub%2Fapp/merge_requests?state=opened&target_branch=main"))).toBe(true);
    expect(w.calls.every(({ url, init }) => new URL(url).origin === "https://code.example.com" && init.redirect === "error")).toBe(true);
    expect(w.calls.at(-1)!.init.headers).toMatchObject({ "PRIVATE-TOKEN": w.token });
    expect(JSON.stringify(result)).not.toContain(w.token);
    await expect(w.reader({ ...w.rule, host: "evil.example" })).rejects.toThrow(/登录/u);
  });

  it("preserves failed job metadata if a trace is unavailable and excludes stale-head pipelines", async () => {
    const w = await gitlabSetup({ traceError: true });
    expect((await w.reader(w.rule))[0]?.failedChecks).toEqual([{ name: "unit", runId: "901", url: "https://code.example.com/jobs/901", completedAt: undefined, logExcerpt: undefined }]);
    const stale = await gitlabSetup({ stalePipeline: true });
    expect((await stale.reader(stale.rule))[0]?.failedChecks).toEqual([]);
    expect(stale.calls.some(({ url }) => url.includes("/pipelines/"))).toBe(false);
  });

  it("reads fork jobs and traces from the pipeline owner and skips previously seen traces after restart", async () => {
    const w = await gitlabSetup({ fork: true });
    const wake = vi.fn(({ allowed }: RepoRuleWake) => { allowed(); });
    const options: RepoRulePollerOptions = { store: w.ruleStore, conversations: w.bots, botExists: () => true,
      access: { check: () => ({ allowed: true, as: "repo" }) }, canAutoReply: () => false, gitlabReader: w.reader, wake };
    await new RepoRulePoller(options).tick();
    await new RepoRulePoller(options).tick();
    const jobUrls = w.calls.map(({ url }) => url.split("/api/v4")[1]).filter((path) => path.includes("/jobs"));
    expect(jobUrls).toEqual([
      "/projects/202/pipelines/900/jobs?scope[]=failed&include_retried=false&per_page=100&page=1",
      "/projects/202/jobs/901/trace",
      "/projects/202/pipelines/900/jobs?scope[]=failed&include_retried=false&per_page=100&page=1",
    ]);
    expect(wake.mock.calls.find(([input]) => input.event.trigger === "ci_failed")![0].event.failedChecks![0].logExcerpt).toBe("FAILED unit assertion");
  });

  it("continues discovery and notes for the same and subsequent MRs after a fork jobs 404", async () => {
    const w = await gitlabSetup({ fork: true, inaccessibleFork: true });
    const result = await w.reader(w.rule);
    expect(result.map((mr) => [mr.number, mr.failedChecks?.map((check) => check.name), mr.mentions?.length])).toEqual([[12, [], 1], [13, ["lint"], 1]]);
    expect(w.calls.some(({ url }) => url.includes("/projects/group%2Fsub%2Fapp/jobs/911/trace"))).toBe(true);
  });

  it("uses the credential and API origin resolved together across an in-flight glab account switch", async () => {
    const w = setup({}, { source: "gitlab", host: "code.example", triggers: ["pr_opened"] });
    const webBaseUrl = "https://code.example/gitlab";
    let baseUrl = "https://old-api.example/gitlab";
    let token = "first-credential";
    let release!: (cred: GitLabAuthCredential) => void;
    const glab = {
      discover: async (): Promise<GitLabDiscoveryResult> => ({ glabAvailable: true, error: null, hosts: [{
        host: w.rule.host, baseUrl, webBaseUrl, user: "me", source: "glab", credential: { kind: "bearer", token },
      }] }),
      tokenFor: vi.fn(() => new Promise<GitLabAuthCredential>((resolve) => { release = resolve; })),
    };
    const calls: Array<{ origin: string; auth: string | null }> = [];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/user")) return Response.json({ username: "me" });
      calls.push({ origin: url.origin, auth: new Headers(init?.headers).get("Authorization") });
      return Response.json([]);
    };
    const client = new GitLabClient({ store: new ConnectorStore(w.core), keychain: w.keychain,
      tokenReference: (base) => base, now: () => w.clock.now, glab, fetch: fetcher });
    await client.readAccounts();
    w.clock.now += 10 * 60_000;
    const reader = createGitLabRepoRuleReader({ client, fetch: fetcher });
    const reading = reader(w.rule);
    await vi.waitFor(() => expect(glab.tokenFor).toHaveBeenCalledOnce());
    baseUrl = "https://new-api.example/gitlab";
    token = "second-credential";
    await client.readAccounts();
    release({ kind: "bearer", token });
    await reading;
    expect(calls).toEqual([{ origin: "https://new-api.example", auth: "Bearer second-credential" }]);

    // The CLI can also switch without a concurrent settings refresh in Moshi.
    w.clock.now += 10 * 60_000;
    baseUrl = "https://third-api.example/gitlab";
    token = "third-credential";
    glab.tokenFor.mockResolvedValueOnce({ kind: "bearer", token });
    await reader(w.rule);
    expect(calls.slice(1)).toEqual([{ origin: "https://third-api.example", auth: "Bearer third-credential" }]);
  });

  it("aborts the active GitLab HTTP request and leaves the scan unobserved", async () => {
    const w = await gitlabSetup();
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    const fetcher: typeof fetch = async (_url, init) => new Promise((_resolve, reject) => {
      requestSignal = init?.signal ?? undefined;
      requestSignal?.addEventListener("abort", () => reject(requestSignal!.reason), { once: true });
    });
    const poller = new RepoRulePoller({ store: w.ruleStore, conversations: w.bots, botExists: () => true, canAutoReply: () => false,
      signal: controller.signal, gitlabReader: createGitLabRepoRuleReader({ client: w.client, fetch: fetcher }),
      access: { check: () => ({ allowed: true, as: "repo" }) }, wake: vi.fn() });
    const reading = poller.tick();
    await vi.waitFor(() => expect(requestSignal).toBeDefined());
    controller.abort();
    await expect(reading).resolves.toEqual([]);
    expect(requestSignal!.aborted).toBe(true);
    expect(w.ruleStore.get(w.rule.id)?.lastCheckedAt).toBeUndefined();
  });

  it("retains the real trace tail for multi-megabyte job logs with bounded evidence", async () => {
    const w = await gitlabSetup({ traceText: `${"installing dependency\n".repeat(500_000)}FAILED: final assertion` });
    const excerpt = (await w.reader(w.rule))[0]?.failedChecks?.[0]?.logExcerpt;
    expect(excerpt).toContain("FAILED: final assertion");
    expect(Buffer.byteLength(excerpt!)).toBeLessThanOrEqual(16 * 1024);
  });
});
