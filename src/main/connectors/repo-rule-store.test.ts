import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RepoRuleDraft, RepoRuleEvent, RepoRuleRecord } from "../../shared/repo-rules";
import { CoreDatabase } from "../core/database";
import { RepoRuleStore } from "./repo-rule-store";

const cores: CoreDatabase[] = [];
const dirs: string[] = [];
afterEach(() => { cores.splice(0).forEach((core) => core.close()); dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })); });
const draft = (extra: Partial<RepoRuleDraft> = {}): RepoRuleDraft => ({ botId: "b1", source: "github", repo: "acme/app", triggers: ["pr_opened"], enabled: true, ...extra });
function setup(path = ":memory:") {
  const core = new CoreDatabase(path); cores.push(core);
  const clock = { now: Date.parse("2026-12-01T00:00:00Z") };
  return { core, clock, store: new RepoRuleStore(core, () => clock.now) };
}
function event(rule: RepoRuleRecord, id = "e1"): RepoRuleEvent {
  return { id, ruleId: rule.id, source: rule.source, host: rule.host, repo: rule.repo, prNumber: 41,
    prTitle: "Fix", prUrl: "https://github.com/acme/app/pull/41", headSha: "head1", trigger: "pr_opened",
    dedupeKey: `opened:41:${id}`, detectedAt: "2026-12-01T00:00:00Z" };
}

describe("RepoRuleStore", () => {
  it("normalizes repositories and hosts, filters by Bot, and preserves creation/check metadata on edit", () => {
    const { store, clock } = setup();
    const rule = store.save(draft({ repo: " https://github.com/acme/app.git ", host: " GitHub.COM ", triggers: ["pr_opened", "pr_opened"], conversationId: "work" }));
    store.save(draft({ botId: "b2" }));
    expect(rule).toMatchObject({ repo: "acme/app", host: "github.com", conversationId: "work", autoReply: false, triggers: ["pr_opened"] });
    store.recordCheck(rule.id, { at: "2026-12-01T00:00:01Z", error: "offline" });
    clock.now += 5_000;
    const edited = store.save(draft({ id: rule.id, autoReply: true, enabled: false }));
    expect(edited).toMatchObject({ createdAt: rule.createdAt, updatedAt: "2026-12-01T00:00:05.000Z", lastError: "offline", conversationId: "work" });
    expect(store.list("b1")).toEqual([edited]);
    expect(store.list()).toHaveLength(2);
    store.recordCheck(rule.id, { at: "2026-12-01T00:00:06Z" });
    expect(store.get(rule.id)?.lastError).toBeUndefined();
  });

  it("accepts GitLab nested groups and requires its host", () => {
    const { store } = setup();
    expect(store.save(draft({ source: "gitlab", host: " GitLab.Example.com ", repo: "/group/subgroup/project/" }))).toMatchObject({ host: "gitlab.example.com", repo: "group/subgroup/project" });
    expect(() => store.save(draft({ source: "gitlab" }))).toThrow(/主机/u);
  });

  it.each([
    ["GitLab.Example:8443", "gitlab.example:8443"], ["localhost:1", "localhost:1"],
    ["code.example:65535", "code.example:65535"], ["code.example:443", "code.example"],
  ])("accepts and canonicalizes the GitLab HTTPS authority %s", (host, expected) => {
    expect(setup().store.save(draft({ source: "gitlab", host })).host).toBe(expected);
  });

  it.each(["code.example:0", "code.example:65536", "code.example:-1", "code.example:", "code.example:12:34",
    "code.example: 80", "git lab.example:80", "https://code.example:80", "name@code.example:80", "code.example:80/path",
    "code.example:80?x", "bad-.example:80", "a..example:80", "127.0.0.999:80"])("rejects the malformed GitLab authority %s", (host) => {
    expect(() => setup().store.save(draft({ source: "gitlab", host }))).toThrow();
  });

  it("recognizes pre-upgrade opened and review-requested markers on subsequent heads", () => {
    const { store, core } = setup();
    const rule = store.save(draft());
    for (const headSha of ["old-head", "second-head"]) {
      store.enqueuePending({ ...event(rule, headSha), dedupeKey: `opened:41:${headSha}`, headSha });
      store.markSeen(rule.id, `review_requested:41:${headSha}`, 41, headSha);
    }
    const reopened = new RepoRuleStore(core);
    expect(reopened.hasSeen(rule.id, "opened:41")).toBe(true);
    expect(reopened.hasSeen(rule.id, "review_requested:41")).toBe(true);
    expect(reopened.hasSeen(rule.id, "head:41:new-head")).toBe(false);
    expect(reopened.claimPending(10)).toEqual([{ ...event(rule, "old-head"), dedupeKey: "opened:41", headSha: "old-head" }]);
  });

  it("preserves pending GitHub CI events across upgrade without forwarding an unverified legacy excerpt", () => {
    const { store, core } = setup();
    const rule = store.save(draft({ triggers: ["ci_failed"] }));
    const queued: RepoRuleEvent = { ...event(rule), dedupeKey: "ci_failed:41:head1:test:4", trigger: "ci_failed",
      author: "contributor", failedChecks: [{ name: "test", runId: "4", logExcerpt: "old unverified output" }] };
    store.enqueuePending(queued);
    core.db.prepare("UPDATE repo_rule_pending_events SET payload_json = ? WHERE id = ?").run(JSON.stringify(queued), queued.id);
    const [restored] = new RepoRuleStore(core).claimPending(1);
    expect(restored.id).toBe(queued.id);
    expect(restored.author).toBeUndefined();
    expect(restored.failedChecks).toEqual([{ name: "test", runId: "4" }]);
  });

  it.each([
    { source: "bitbucket" }, { repo: "app" }, { repo: "a/b/c" }, { repo: "a/../b" }, { repo: "a/-b" },
    { repo: "a/b?x=y" }, { repo: "a//b" }, { triggers: [] }, { triggers: ["unknown"] },
    { host: "https://github.com" }, { host: "github.com/path" }, { host: "good.com@evil.com" },
    { host: "--hostname" }, { host: "a..com" }, { host: "bad-.com" }, { host: "github.com:443" },
    { enabled: "yes" }, { autoReply: "yes" }, { botId: "" }, { targetBranch: "main\n--foo" },
  ])("rejects malformed rule input %j", (extra) => {
    const { store } = setup();
    expect(() => store.save(draft(extra as Partial<RepoRuleDraft>))).toThrow();
    expect(store.list()).toEqual([]);
  });

  it("prevents cross-Bot edits and unknown IDs", () => {
    const { store } = setup();
    const rule = store.save(draft());
    expect(() => store.save(draft({ id: rule.id, botId: "b2" }))).toThrow(/其他 Bot/u);
    expect(() => store.save(draft({ id: "missing" }))).toThrow(/不存在/u);
  });

  it("keeps dedupe and pending payloads across database reopen, and claims non-destructively until acknowledged", () => {
    const dir = mkdtempSync(join(tmpdir(), "repo-rules-")); dirs.push(dir);
    const path = join(dir, "core.sqlite");
    const first = setup(path);
    const rule = first.store.save(draft());
    const queued = event(rule);
    first.store.enqueuePending(queued);
    first.store.enqueuePending({ ...queued, id: "duplicate" });
    first.store.markSeen(rule.id, "head:41:head1", 41, "head1");
    first.core.close();
    const { store, core } = setup(path);
    new RepoRuleStore(core); // Idempotent schema initialization.
    expect(store.hasSeen(rule.id, queued.dedupeKey)).toBe(true);
    expect(store.hasSeen(rule.id, "head:41:head1")).toBe(true);
    expect(store.hasSeenPr(rule.id, 41)).toBe(true);
    expect(store.claimPending(1)).toEqual([queued]);
    expect(store.claimPending(1)).toEqual([queued]);
    store.deletePending(queued.id);
    store.enqueuePending({ ...queued, id: "rediscovered" });
    expect(store.claimPending(10)).toEqual([]);
  });

  it("rolls back dedupe when enqueue fails, discards work on pause, and cascades delete", () => {
    const { store, core } = setup();
    const rule = store.save(draft());
    store.enqueuePending(event(rule));
    expect(() => store.enqueuePending({ ...event(rule), dedupeKey: "other-key" })).toThrow();
    expect(store.hasSeen(rule.id, "other-key")).toBe(false);
    store.save(draft({ id: rule.id, enabled: false }));
    expect(store.claimPending(10)).toEqual([]);
    store.save(draft({ id: rule.id }));
    expect(store.claimPending(10)).toHaveLength(0);
    store.delete(rule.id);
    expect(store.get(rule.id)).toBeUndefined();
    expect(core.db.prepare("SELECT * FROM repo_rule_seen_events").all()).toEqual([]);
    expect(core.db.prepare("SELECT * FROM repo_rule_pending_events").all()).toEqual([]);
  });

  it("discards queued main events when the target branch changes to release", () => {
    const { store } = setup();
    const rule = store.save(draft({ targetBranch: "main" }));
    store.enqueuePending(event(rule));
    const other = store.save(draft({ botId: "b2" }));
    store.enqueuePending(event(other, "other"));
    store.save({ ...rule, targetBranch: "release" });
    expect(store.claimPending(10)).toEqual([event(other, "other")]);
    expect(store.hasSeen(rule.id, event(rule).dedupeKey)).toBe(true);
  });

  it("drops only removed triggers and keeps compatible pending events on unrelated edits", () => {
    const { store } = setup();
    const rule = store.save(draft({ triggers: ["pr_opened", "mention"] }));
    const opened = event(rule);
    store.enqueuePending(opened);
    store.enqueuePending({ ...event(rule, "mention"), trigger: "mention" });
    store.save({ ...rule, autoReply: true });
    expect(store.claimPending(10)).toHaveLength(2);
    store.save({ ...rule, triggers: ["pr_opened"] });
    expect(store.claimPending(10)).toEqual([opened]);
  });

  it("deletes every rule, pending event and dedupe marker belonging to a Bot only", () => {
    const { store, core } = setup();
    const deleted = [store.save(draft()), store.save(draft({ repo: "acme/other" }))];
    const healthy = store.save(draft({ botId: "b2" }));
    for (const [index, rule] of [...deleted, healthy].entries()) store.enqueuePending(event(rule, String(index)));
    store.deleteByBot("b1");
    store.deleteByBot("b1");
    expect(store.list()).toEqual([healthy]);
    expect(store.claimPending(10)).toEqual([event(healthy, "2")]);
    expect(core.db.prepare("SELECT rule_id FROM repo_rule_seen_events").all()).toEqual([{ rule_id: healthy.id }]);
  });

  it("claims FIFO across rules, supports targeted runs and clears obsolete events when retargeted", () => {
    const { store } = setup();
    const a = store.save(draft()), b = store.save(draft({ botId: "b2" }));
    store.enqueuePending(event(b, "first"));
    store.enqueuePending(event(a, "second"));
    expect(store.claimPending(1).map((entry) => entry.id)).toEqual(["first"]);
    expect(store.claimPending(1, a.id).map((entry) => entry.id)).toEqual(["second"]);
    expect(store.claimPending(0)).toEqual([]);
    expect(() => store.claimPending(-1)).toThrow();
    store.save(draft({ id: a.id, repo: "acme/other" }));
    expect(store.claimPending(10).map((entry) => entry.id)).toEqual(["first"]);
    expect(store.hasSeenPr(a.id, 41)).toBe(false);
  });
});
