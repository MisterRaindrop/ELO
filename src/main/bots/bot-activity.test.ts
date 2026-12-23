import { describe, expect, it, vi } from "vitest";
import type { BotWebhookCall, BotWebhookView, WebhookCallState } from "../../shared/bot-connectors";
import type { RepoRuleRecord } from "../../shared/repo-rules";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { BotActivity, nextDailyRunAt, type BotActivityDeps } from "./bot-activity";
import { handToBot, parseHandToBot } from "./bot-hand-to-bot";
import { BotItemStore } from "./BotItemStore";
import { BotLookAroundStore } from "./bot-look-around-store";
import { BotRepository } from "./BotRepository";

const draft = (name: string) => ({ name, avatar: "fox", avatarKind: "animal" as const, responsibility: `${name}的职责`, environment: "本机" });

function world(readers: Pick<BotActivityDeps, "repoRules" | "webhooks"> = {}) {
  const core = new CoreDatabase(":memory:");
  const clock = { now: Date.parse("2026-11-23T04:00:00.000Z") };
  const date = () => new Date((clock.now += 1_000));
  const bots = new BotRepository(core);
  const executions = new ExecutionStore(core, date);
  const schedules = new BotScheduleStore(core, date);
  const items = new BotItemStore(core, { botName: () => "小助手", conversation: () => ({ kind: "direct", title: "小助手" }), execution: () => undefined, task: () => undefined }, () => clock.now);
  const lookStore = new BotLookAroundStore(core, () => clock.now);
  const activity = new BotActivity({ core, bots, executions, schedules, ...readers, lookAround: { store: lookStore, running: () => false }, now: () => clock.now });
  return { core, clock, bots, executions, schedules, items, lookStore, activity };
}

function webhook(botId: string, id: string, patch: Partial<BotWebhookView> = {}): BotWebhookView {
  return { id, botId, kind: "generic", name: "发布通知", enabled: true, filters: {}, createdAt: 0, secretSetAt: 0, lastCallAt: null, url: null, ...patch };
}

function webhookCall(hookId: string, receivedAt: number, state: WebhookCallState, reason: string | null = null): BotWebhookCall {
  return { id: `${hookId}-${receivedAt}`, hookId, receivedAt, state, reason, subject: null, contentType: null, size: 0, sample: false, preview: "", headers: {} };
}

describe("BotActivity", () => {
  it.each([
    ["2026-10-23T01:00:00Z", "Asia/Shanghai", "2026-10-23", "2026-10-26T01:00:00.000Z"],
    ["2026-10-23T22:00:00Z", "Asia/Shanghai", undefined, "2026-10-26T01:00:00.000Z"],
    ["2026-10-25T22:00:00Z", "Asia/Shanghai", undefined, "2026-10-26T01:00:00.000Z"],
    ["2026-10-26T01:00:00Z", "America/Los_Angeles", undefined, "2026-10-26T16:00:00.000Z"],
    ["2026-03-06T14:00:00Z", "America/New_York", "2026-03-06", "2026-03-09T13:00:00.000Z"],
    ["2026-10-30T13:00:00Z", "America/New_York", "2026-10-30", "2026-11-02T14:00:00.000Z"],
  ])("computes weekday daily runs from %s in %s", (at, timeZone, lastRunKey, expected) => {
    expect(new Date(nextDailyRunAt({ localTime: "09:00", timeZone, lastRunKey, weekdaysOnly: true }, Date.parse(at))).toISOString()).toBe(expected);
  });

  it.each([
    ["2026-03-08T05:00:00Z", "02:30", "2026-03-08T07:00:00.000Z"],
    ["2026-11-01T04:00:00Z", "01:30", "2026-11-01T05:30:00.000Z"],
    ["2026-11-01T06:10:00Z", "01:30", "2026-11-01T06:30:00.000Z"],
  ])("handles missing or repeated daily times from %s", (at, localTime, expected) => {
    expect(new Date(nextDailyRunAt({ localTime, timeZone: "America/New_York" }, Date.parse(at))).toISOString()).toBe(expected);
  });

  it("shows the same weekday deadline in the stored schedule, up next, and automation list", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("工作日助手"));
    w.clock.now = Date.parse("2026-10-23T01:00:00Z");
    const schedule = w.schedules.save({ conversationId: conversation.id, name: "工作日审核", prompt: "审核", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", weekdaysOnly: true, enabled: true });
    w.schedules.claim(schedule.id, "2026-10-23", new Date(w.clock.now));
    const expected = Date.parse("2026-10-26T01:00:00Z");
    expect(Date.parse(w.schedules.get(schedule.id)!.nextRunAt!)).toBe(expected);
    const read = w.activity.read(bot.id);
    expect(read.upcoming).toContainEqual(expect.objectContaining({ kind: "schedule", scheduleId: schedule.id, at: expected }));
    expect(read).toMatchObject({
      automations: 1,
      automationRows: [{ id: schedule.id, source: "schedule", triggerLabel: "工作日 09:00", nextRunAt: expected }],
    });
    w.core.close();
  });

  it("projects the Bot's schedules, repo rules, and webhook receipts in enabled, failed, deadline, and recency order", () => {
    const rules: RepoRuleRecord[] = [];
    const hooks: BotWebhookView[] = [];
    const calls: BotWebhookCall[] = [];
    const repoRules = { list: vi.fn((botId?: string) => rules.filter((rule) => botId === undefined || rule.botId === botId)) };
    const webhooks = { list: vi.fn((botId: string) => hooks.filter((hook) => hook.botId === botId)), recentCalls: vi.fn(() => calls) };
    const w = world({ repoRules, webhooks });
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const other = w.bots.createBot(draft("另一个 Bot"));
    const { thread } = w.bots.createThread(conversation.id, { id: "task-1", title: "测试发布" });
    const daily = w.schedules.save({ conversationId: conversation.id, name: "日报", prompt: "报告", kind: "daily", localTime: "13:00", enabled: true });
    const interval = w.schedules.save({ conversationId: thread.id, name: "轮询", prompt: "检查状态", kind: "interval", intervalMinutes: 30, enabled: true });
    w.schedules.save({ conversationId: other.conversation.id, name: "别人的计划", prompt: "报告", kind: "interval", intervalMinutes: 30, enabled: true });
    const checkedAt = "2026-11-23T03:30:00Z";
    const healthy: RepoRuleRecord = {
      id: "rule-healthy", botId: bot.id, conversationId: conversation.id, source: "github", host: "github.com", repo: "team/api",
      triggers: ["pr_opened"], autoReply: false, enabled: true, createdAt: checkedAt, updatedAt: checkedAt, lastCheckedAt: checkedAt,
    };
    rules.push(healthy, {
      ...healthy, id: "rule-failed", source: "gitlab", host: "gitlab.example.com", repo: "team/ops/api", targetBranch: "main",
      triggers: ["review_requested", "ci_failed"], autoReply: true, lastError: "授权已过期",
    }, { ...healthy, id: "other-rule", botId: other.bot.id, conversationId: other.conversation.id });
    hooks.push(webhook(bot.id, "release", {
      kind: "github",
      filters: { where: [{ path: "body.action", op: "exists" }], textContains: "release", subject: "published", subjectFrom: "body.event", pick: ["body.ref"] },
    }), webhook(bot.id, "paused", { kind: "gitlab", enabled: false }), webhook(other.bot.id, "other-hook"));
    const receivedAt = w.clock.now;
    calls.push(
      webhookCall("release", receivedAt - 10_000, "ignored", "动作不匹配"),
      webhookCall("paused", receivedAt, "refused", "Webhook 已暂停"),
      webhookCall("release", receivedAt - 1_000, "woke"),
      webhookCall("other-hook", receivedAt, "limited", "调用太频繁"),
    );

    const read = w.activity.read(bot.id);
    expect(repoRules.list).toHaveBeenCalledWith(bot.id);
    expect(webhooks.list).toHaveBeenCalledWith(bot.id);
    expect(webhooks.recentCalls).toHaveBeenCalledWith(bot.id);
    expect(read.automations).toBe(6);
    expect(read.automationRows).toEqual([
      {
        id: "rule-failed", source: "repo_rule", name: "GitLab · team/ops/api", target: "gitlab.example.com/team/ops/api (main)",
        enabled: true, conversationId: conversation.id, triggerLabel: "请求评审、CI 检查失败 (自动回帖)",
        lastRunAt: Date.parse(checkedAt), lastState: "failed", lastError: "授权已过期",
      },
      {
        id: interval.id, source: "schedule", name: "轮询", target: "测试发布", enabled: true, conversationId: thread.id,
        triggerLabel: "每 30 分钟", nextRunAt: Date.parse(interval.nextRunAt!), lastState: "idle",
      },
      {
        id: daily.id, source: "schedule", name: "日报", target: conversation.name, enabled: true, conversationId: conversation.id,
        triggerLabel: "每天 13:00", nextRunAt: Date.parse("2026-11-23T05:00:00Z"), lastState: "idle",
      },
      {
        id: "release", source: "webhook", name: "发布通知", target: "/hooks/release", enabled: true, triggerLabel: "GitHub · 3 条过滤条件",
        lastRunAt: receivedAt - 1_000, lastState: "succeeded",
      },
      {
        id: "rule-healthy", source: "repo_rule", name: "GitHub · team/api", target: "github.com/team/api", enabled: true,
        conversationId: conversation.id, triggerLabel: "新 PR / MR", lastRunAt: Date.parse(checkedAt), lastState: "succeeded",
      },
      {
        id: "paused", source: "webhook", name: "发布通知", target: "/hooks/paused", enabled: false, triggerLabel: "GitLab · 0 条过滤条件",
        lastRunAt: receivedAt, lastState: "failed", lastError: "Webhook 已暂停",
      },
    ]);
    w.core.close();
  });

  it("uses the latest schedule run receipt and falls back to a legacy schedule error", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const input = { conversationId: conversation.id, prompt: "检查状态", kind: "interval" as const, intervalMinutes: 30, retryLimit: 0 };
    const schedule = w.schedules.save({ ...input, name: "轮询", enabled: true });
    const legacy = w.schedules.save({ ...input, name: "旧计划", enabled: false });
    w.schedules.fail(legacy.id, "没有会话");
    const failedAt = w.clock.now + 3_000;
    w.schedules.claim(schedule.id, "failed", new Date(failedAt - 2_000), undefined, "manual");
    const failedRun = w.schedules.run(schedule.id, "failed")!;
    w.schedules.startRun(failedRun.id, new Date(failedAt - 1_000));
    w.schedules.failRun(failedRun.id, new Error("连接超时"), new Date(failedAt));
    expect(w.activity.read(bot.id).automationRows?.[0]).toMatchObject({
      id: schedule.id, lastState: "failed", lastRunAt: failedAt, lastError: "连接超时",
    });

    const succeededAt = failedAt + 3_000;
    w.schedules.claim(schedule.id, "succeeded", new Date(succeededAt - 2_000), undefined, "manual");
    const succeededRun = w.schedules.run(schedule.id, "succeeded")!;
    w.schedules.startRun(succeededRun.id, new Date(succeededAt - 1_000));
    w.schedules.completeRun(succeededRun.id, "succeeded", undefined, new Date(succeededAt));
    const deadline = Date.parse(schedule.nextRunAt!);
    w.clock.now = deadline + 60_000;
    const read = w.activity.read(bot.id);
    expect(read.automations).toBe(2);
    expect(read.automationRows).toEqual([
      expect.objectContaining({ id: schedule.id, nextRunAt: deadline, lastRunAt: succeededAt, lastState: "succeeded" }),
      expect.objectContaining({ id: legacy.id, enabled: false, lastState: "failed", lastError: "没有会话" }),
    ]);
    expect(read.automationRows?.[0]).not.toHaveProperty("lastError");
    expect(read.automationRows?.[1]).not.toHaveProperty("nextRunAt");
    w.core.close();
  });

  it("maps ignored and rate-limited webhook calls and leaves hooks without receipts idle", () => {
    const w = world({ webhooks: {
      list: (botId) => [webhook(botId, "ignored"), webhook(botId, "limited"), webhook(botId, "new")],
      recentCalls: () => [webhookCall("ignored", 1_000, "ignored", "过滤条件不匹配"), webhookCall("limited", 2_000, "limited", "调用太频繁")],
    } });
    const { bot } = w.bots.createBot(draft("小助手"));
    expect(w.activity.read(bot.id).automationRows).toEqual([
      expect.objectContaining({ id: "limited", lastRunAt: 2_000, lastState: "failed", lastError: "调用太频繁" }),
      expect.objectContaining({ id: "ignored", lastRunAt: 1_000, lastState: "skipped", lastError: "过滤条件不匹配" }),
      expect.objectContaining({ id: "new", lastState: "idle", triggerLabel: "通用 Webhook · 0 条过滤条件" }),
    ]);
    w.core.close();
  });

  it("accepts a webhook reader without a call reader", () => {
    const w = world({ webhooks: { list: (botId) => [webhook(botId, "listener", { lastCallAt: 1_000 })] } });
    const { bot } = w.bots.createBot(draft("小助手"));
    const read = w.activity.read(bot.id);
    expect(read.automations).toBe(1);
    expect(read.automationRows?.[0]).toMatchObject({ id: "listener", lastState: "idle" });
    expect(read.automationRows?.[0]).not.toHaveProperty("lastRunAt");
    w.core.close();
  });

  it("puts the Bot's executions, automation runs, item changes and looks in one feed, newest first", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const { bot: other } = w.bots.createBot(draft("别人"));
    const execution = w.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "跑测试" });
    w.executions.update(execution.id, { agent: "claude" });
    w.executions.create({ botId: other.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "别人的" });
    const schedule = w.schedules.save({ conversationId: conversation.id, name: "每日巡检", prompt: "巡检", kind: "interval", intervalMinutes: 60, enabled: true });
    w.schedules.claim(schedule.id, "k1", new Date(w.clock.now), new Date(w.clock.now).toISOString(), "manual");
    const run = w.schedules.run(schedule.id, "k1")!;
    w.schedules.startRun(run.id, new Date((w.clock.now += 1_000)));
    w.schedules.failRun(run.id, new Error("没有会话"), new Date((w.clock.now += 1_000)));
    const actor = { kind: "bot" as const, botId: bot.id, conversationId: conversation.id };
    w.clock.now += 1_000;
    const { uid } = w.items.add({ ownerBotId: bot.id, conversationId: conversation.id, title: "发布", status: "working" }, actor);
    w.clock.now += 1_000;
    w.items.set(uid, { title: "发布 2.0" }, actor);
    w.items.ownerStatus({ uids: [uid], to: "done" }, { kind: "owner", device: "desktop" });
    w.clock.now += 1_000;
    const look = w.lookStore.beginRun(bot.id, "manual");
    w.lookStore.endRun(look, { changes: 2, posted: true, lines: ["a", "b"], conversationId: conversation.id });

    const read = w.activity.read(bot.id);
    expect(read.feed.map((entry) => entry.kind === "item" ? `item:${entry.event}:${entry.by}${entry.to ? `:${entry.to}` : ""}` : entry.kind)).toEqual([
      "look", "item:status:owner:done", "item:made:bot", "run", "worker",
    ]);
    expect(read.feed.find((entry) => entry.kind === "worker")).toMatchObject({ executionId: execution.id, title: "跑测试", state: "running", agent: "claude" });
    expect(read.feed.find((entry) => entry.kind === "run")).toMatchObject({ name: "每日巡检", state: "retry_wait", trigger: "manual", error: "没有会话" });
    expect(read.history.map((run) => [run.kind, run.state])).toEqual([["look-around", "succeeded"], ["automation", "waiting"]]);
    expect(read.automations).toBe(1);
  });

  it("lists what comes up next: automation runs and retries, snoozed items coming back, and the next look", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const interval = w.schedules.save({ conversationId: conversation.id, name: "每小时", prompt: "看看", kind: "interval", intervalMinutes: 60, enabled: true });
    w.schedules.save({ conversationId: conversation.id, name: "关掉的", prompt: "看看", kind: "interval", intervalMinutes: 30, enabled: false });
    const actor = { kind: "bot" as const, botId: bot.id, conversationId: conversation.id };
    const { uid } = w.items.add({ ownerBotId: bot.id, conversationId: conversation.id, title: "回头看", status: "working" }, actor);
    const item = w.items.get(uid)!;
    w.items.ownerSnooze({ items: [{ uid, othersLastEventId: item.othersLastEventId }], until: w.clock.now + 2 * 60 * 60_000 }, { kind: "owner" });
    w.lookStore.saveSetting(bot.id, { on: true, weekdaysOnly: false });
    const read = w.activity.read(bot.id);
    expect(read.upcoming.map((row) => row.kind)).toEqual(expect.arrayContaining(["schedule", "snooze", "look-around"]));
    expect(read.upcoming.filter((row) => row.kind === "schedule")).toEqual([expect.objectContaining({ scheduleId: interval.id, name: "每小时" })]);
    expect(read.upcoming.find((row) => row.kind === "snooze")).toMatchObject({ uid, title: "回头看", at: w.clock.now + 2 * 60 * 60_000 });
    expect(read.lookAround.setting.on).toBe(true);
    // Soonest first.
    expect(read.upcoming.map((row) => row.at)).toEqual([...read.upcoming.map((row) => row.at)].sort((a, b) => a - b));
  });

  it("works out a daily automation's next run in its own time zone", () => {
    const at = Date.parse("2026-11-23T00:30:00.000Z"); // 08:30 in Shanghai
    expect(new Date(nextDailyRunAt({ localTime: "09:00", timeZone: "Asia/Shanghai" }, at)).toISOString()).toBe("2026-11-23T01:00:00.000Z");
    expect(new Date(nextDailyRunAt({ localTime: "09:00", timeZone: "Asia/Shanghai", lastRunKey: "2026-11-23" }, at)).toISOString()).toBe("2026-11-24T01:00:00.000Z");
    // Its time passed today without a run: the next check starts it.
    expect(nextDailyRunAt({ localTime: "08:00", timeZone: "Asia/Shanghai" }, at)).toBe(at);
  });
});

describe("handToBot", () => {
  it("links the sessions to the Bot's chat, records an item, notes it in the chat and tells the Bot", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const wake = vi.fn();
    const result = handToBot({ bots: w.bots, items: w.items, wake }, {
      botId: bot.id, label: "后端", goal: "让 CI 变绿", taskIds: ["task-1"],
      targets: [{ hostId: "h1", sessionId: "s1", label: "api" }, { hostId: "h1", sessionId: "s2", label: "worker" }, { hostId: "h1", sessionId: "s1" }],
    });
    expect(result).toEqual({ conversationId: conversation.id, item: { uid: expect.any(String), number: 1 }, linked: 2 });
    expect(w.bots.getConversation(conversation.id)?.linkedTargets).toEqual([{ hostId: "h1", sessionId: "s1" }, { hostId: "h1", sessionId: "s2" }]);
    const item = w.items.get(result.item!.uid)!;
    expect(item).toMatchObject({ title: "让 CI 变绿", status: "working", chat: { id: conversation.id } });
    expect(item.description).toContain("- api（h1）");
    expect(item.links).toEqual([{ kind: "task", ref: "task-1", title: null, completed: false }]);
    expect(w.bots.messages(conversation.id).at(-1)?.text).toBe("你把 2 个会话（api、worker）交给了 小助手：让 CI 变绿。已关联到这个对话，记为事项 #1。");
    expect(wake).toHaveBeenCalledWith(conversation.id, bot.id, expect.objectContaining({ from: "Moshi（交接）", text: expect.stringContaining("tool_search") }));

    // Handing the same session again links nothing new.
    const again = handToBot({ bots: w.bots, items: w.items }, { botId: bot.id, label: "api", targets: [{ hostId: "h1", sessionId: "s1", label: "api" }] });
    expect(again.linked).toBe(0);
    expect(w.items.get(again.item!.uid)?.title).toBe("接手会话「api」");
    expect(w.bots.messages(conversation.id).at(-1)?.text).toContain("这些会话已经关联在这个对话里");
  });

  it("refuses what it cannot hand over", () => {
    expect(() => parseHandToBot({ label: "x", targets: [{ hostId: "h", sessionId: "s" }] })).toThrow("请选择一个 Bot");
    expect(() => parseHandToBot({ botId: "b", label: "x", targets: [] })).toThrow("没有要交出去的会话");
    expect(() => parseHandToBot({ botId: "b", label: "x", goal: "长".repeat(501), targets: [{ hostId: "h", sessionId: "s" }] })).toThrow("最多 500");
    const w = world();
    expect(() => handToBot({ bots: w.bots }, { botId: "nobody", label: "x", targets: [{ hostId: "h", sessionId: "s" }] })).toThrow("Bot 不存在");
  });
});
