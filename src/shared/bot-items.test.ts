import { describe, expect, it } from "vitest";
import {
  botItemAnswersText,
  botItemGroupOf,
  botItemNamedAnswers,
  botItemQuestionLine,
  botItemQuestionShape,
  botItemSnoozePresets,
  groupBotItems,
  isBotItemStale,
  normalizeBotItemLink,
  parseBotItemAsk,
  parseBotItemRef,
  parseMergeRequestRef,
  parsePullRequestRef,
} from "./bot-items";
import { botItemFixture } from "./bot-items.test-fixture";
import { buildNeedsYou, needsYouFold, needsYouSummary } from "./needs-you";
import type { ExecutionRecord } from "./execution-contracts";
import type { SessionRecord } from "./contracts";

const DAY = 24 * 60 * 60_000;

const item = botItemFixture;

describe("bot item links", () => {
  it("reads pull requests and merge requests as people write them", () => {
    expect(parsePullRequestRef("acme/app#41")).toEqual({ repo: "acme/app", number: 41, url: "https://github.com/acme/app/pull/41" });
    expect(parsePullRequestRef("https://ghe.corp.example/acme/app/pull/7/files")).toEqual({ repo: "acme/app", number: 7, url: "https://ghe.corp.example/acme/app/pull/7" });
    expect(parsePullRequestRef("https://gitlab.com/acme/app/pull/7")).toBeNull();
    expect(parseMergeRequestRef("group/sub/app!12")?.url).toBe("https://gitlab.com/group/sub/app/-/merge_requests/12");
    expect(parseMergeRequestRef("https://git.corp/group/app/-/merge_requests/3#note_1")).toEqual({ project: "group/app", number: 3, url: "https://git.corp/group/app/-/merge_requests/3" });
  });

  it("turns what a Bot passes into a stored link, a PR named as a URL staying a PR", () => {
    expect(normalizeBotItemLink({ ref: "acme/app#41" })).toEqual({ kind: "pr", ref: "https://github.com/acme/app/pull/41" });
    expect(normalizeBotItemLink({ kind: "url", ref: "https://github.com/acme/app/pull/41" })).toEqual({ kind: "pr", ref: "https://github.com/acme/app/pull/41" });
    expect(normalizeBotItemLink({ kind: "url", ref: "https://example.com/doc" })).toEqual({ kind: "url", ref: "https://example.com/doc" });
    expect(normalizeBotItemLink({ kind: "url", ref: "javascript:alert(1)" })).toBeNull();
    expect(normalizeBotItemLink({ kind: "execution", ref: "x-1" })).toEqual({ kind: "execution", ref: "x-1" });
    expect(normalizeBotItemLink({ kind: "task", ref: "bad ref" })).toBeNull();
  });

  it("names an item by number or uid", () => {
    expect(parseBotItemRef("#12")).toEqual({ number: 12 });
    expect(parseBotItemRef(7)).toEqual({ number: 7 });
    expect(parseBotItemRef("7f0c2d1e-0000-4000-8000-000000000000")).toEqual({ uid: "7f0c2d1e-0000-4000-8000-000000000000" });
    expect(parseBotItemRef("drop table")).toBeNull();
  });
});

describe("bot item asks", () => {
  it("checks an ask and keeps its quick replies", () => {
    const ask = parseBotItemAsk({ context: " 选一下 ", questions: [{ prompt: "环境？", options: [{ label: "预发" }, { label: "生产", detail: "要审批" }], recommended: 1 }] });
    expect(ask).toEqual({ context: "选一下", questions: [{ prompt: "环境？", options: [{ label: "预发" }, { label: "生产", detail: "要审批" }], recommended: 1 }] });
    expect(() => parseBotItemAsk({ questions: [] })).toThrow(/at least one/u);
    expect(() => parseBotItemAsk({ questions: [{ prompt: "a", options: [{ label: "x" }, { label: "x" }] }] })).toThrow(/own label/u);
  });

  it("writes several answers as one comment and reads them back by question", () => {
    const shape = botItemQuestionShape({ ask: { questions: [{ prompt: "**部署**到哪里？", options: [{ label: "预发" }] }, { prompt: "通知谁？", options: [] }] } });
    expect(botItemQuestionLine("**部署**到哪里？")).toBe("部署到哪里？");
    const text = botItemAnswersText(shape, ["预发", "alice"]);
    expect(text).toBe("部署到哪里？ → 预发\n通知谁？ → alice");
    expect(botItemNamedAnswers(shape, text)).toEqual(["预发", "alice"]);
    expect(botItemAnswersText(shape, [null, "bob"])).toBe("通知谁？ → bob");
  });
});

describe("bot item snooze and groups", () => {
  it("offers later today, tomorrow, Monday and a week out", () => {
    // Wednesday 10:30 local.
    const now = new Date(2026, 10, 25, 10, 30).getTime();
    const presets = botItemSnoozePresets(now);
    expect(presets.map((preset) => preset.id)).toEqual(["later", "tomorrow", "monday", "week"]);
    expect(new Date(presets[0].at).getHours()).toBe(18);
    expect(new Date(presets[2].at).getDay()).toBe(1);
    // Monday evening: later is three hours on, and Monday folds into In a week.
    const monday = botItemSnoozePresets(new Date(2026, 10, 23, 17, 10).getTime());
    expect(monday.map((preset) => preset.id)).toEqual(["later", "tomorrow", "week"]);
    expect(monday[0].inHours).toBe(3);
  });

  it("groups by status, with snoozed, stale and closed apart", () => {
    const now = 100 * DAY;
    const items = [
      item({ uid: "a", number: 1, status: "needs_you", lastActivityAt: now - DAY }),
      item({ uid: "b", number: 2, status: "needs_you", lastActivityAt: now - 10 * DAY }),
      item({ uid: "c", number: 3, status: "working", snoozedUntil: now + DAY }),
      item({ uid: "d", number: 4, status: "waiting", wait: { reason: "ci", text: "CI", at: now }, lastActivityAt: now }),
      item({ uid: "e", number: 5, status: "done", closedAt: now }),
      item({ uid: "f", number: 6, status: "working", lastActivityAt: now - 10 * DAY, links: [{ kind: "execution", ref: "x", title: null, state: "working" }] }),
    ];
    const groups = groupBotItems(items, 5, now, "e0");
    expect(groups.needs_you.map((entry) => entry.uid)).toEqual(["a"]);
    expect(groups.stale.map((entry) => entry.uid)).toEqual(["b"]);
    expect(groups.snoozed.map((entry) => entry.uid)).toEqual(["c"]);
    expect(groups.waiting.map((entry) => entry.uid)).toEqual(["d"]);
    expect(groups.closed.map((entry) => entry.uid)).toEqual(["e"]);
    // A live execution keeps an old In progress item out of Stale.
    expect(groups.working.map((entry) => entry.uid)).toEqual(["f"]);
    expect(isBotItemStale(items[1], null, now)).toBe(false);
    expect(botItemGroupOf(item({ status: "planned", lastActivityAt: now - 10 * DAY }), 5, now)).toBe("planned");
  });
});

describe("needs you", () => {
  const execution = (overrides: Partial<ExecutionRecord>): ExecutionRecord => ({
    id: "x1", botId: "b1", conversationId: "c1", hostId: "h1", target: "s", goal: "修复登录", state: "running", acceptance: [], rounds: 0, maxRounds: 1,
    deadlineAt: "", createdAt: "2026-11-23T00:00:00.000Z", updatedAt: "2026-11-23T01:00:00.000Z", ...overrides,
  });

  it("gathers approvals, questions, plans, items and waiting sessions, approvals first", () => {
    const rows = buildNeedsYou({
      executions: [
        execution({ id: "x1", state: "waiting_approval", sessionId: "s1" }),
        execution({ id: "x2", state: "waiting_user", waitingFor: "plan", plan: "1. 改代码\n2. 跑测试", updatedAt: "2026-11-23T03:00:00.000Z" }),
        execution({ id: "x3", state: "waiting_user", waitingFor: "paused" }),
        execution({ id: "x4", state: "running" }),
      ],
      approvals: [{ id: "a1", executionId: "x1", command: "rm -rf build", risk: "high", requestedAt: "2026-11-23T02:00:00.000Z" }],
      bots: [{ id: "b1", name: "小助手" }],
      items: [
        item({ uid: "i1", number: 9, title: "选方案", status: "needs_you", lastActivityAt: Date.parse("2026-11-23T04:00:00.000Z"),
          question: { eventId: "e3", text: "选哪个？", gist: "选哪个？", decisions: [{ question: "选哪个？", replies: [{ label: "A", recommended: true }, { label: "B", recommended: false }] }] } }),
        item({ uid: "i2", status: "needs_you", snoozedUntil: Date.parse("2026-11-24T00:00:00.000Z") }),
      ],
      sessions: [
        { id: "s1", hostId: "h1", provider: "tmux", remoteSessionId: "work", runtimeState: "waiting", attentionType: "permission" } as SessionRecord,
        { id: "s2", hostId: "h1", provider: "tmux", remoteSessionId: "dev", displayName: "dev", runtimeState: "waiting", attentionType: "question" } as SessionRecord,
      ],
      now: Date.parse("2026-11-23T05:00:00.000Z"),
    });
    expect(rows.map((row) => row.key)).toEqual(["approval:a1", "item:i1", "plan:x2", "session:h1:s2"]);
    expect(rows[0]).toMatchObject({ kind: "approval", approval: true, detail: "rm -rf build", botName: "小助手", approvalId: "a1" });
    expect(rows[1]).toMatchObject({ kind: "item", itemNumber: 9, detail: "选哪个？", lines: ["#9 选方案", "选哪个？：A / B"] });
    expect(rows[2]).toMatchObject({ kind: "plan", detail: "1. 改代码 2. 跑测试" });
    expect(needsYouSummary(rows, "zh-CN")).toBe("1 个批准 · 2 个问题 · 1 个事项");
  });

  it("gives a worker's ask its item's title", () => {
    const rows = buildNeedsYou({
      executions: [execution({ id: "x9", state: "waiting_user", waitingFor: "question", question: "用哪个库？" })],
      approvals: [], bots: [], now: 0,
      items: [item({ uid: "i9", number: 4, title: "换 HTTP 库", links: [{ kind: "execution", ref: "x9", title: null, state: "waiting" }] })],
    });
    expect(rows).toEqual([expect.objectContaining({ kind: "question", title: "换 HTTP 库", itemNumber: 4, detail: "用哪个库？" })]);
  });

  it("folds past five rows but never hides an approval", () => {
    const rows = Array.from({ length: 8 }, (_, index) => ({ key: `r${index}`, approval: index === 7 }));
    const fold = needsYouFold(rows, { expanded: false });
    expect(fold.ordered[0].key).toBe("r7");
    expect(fold.visible).toEqual(["r7", "r0", "r1", "r2", "r3"]);
    expect(fold.hidden).toBe(3);
    expect(needsYouFold(rows.slice(0, 6), { expanded: false }).folds).toBe(false);
    expect(needsYouFold(rows, { expanded: true }).hidden).toBe(0);
  });
});
