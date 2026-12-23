import { describe, expect, it, vi } from "vitest";
import { botViewChannels, type BotActivityRead } from "../../shared/bot-views";
import type { BoardStageRecord, HostSnapshot, SessionRecord, TaskRecord } from "../../shared/contracts";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { BotItemStore } from "./BotItemStore";
import { BotRepository } from "./BotRepository";
import { BotViews, type BotViewsDeps } from "./bot-views-service";

const draft = { name: "小助手", avatar: "fox", avatarKind: "animal" as const, responsibility: "帮忙", environment: "本机" };
const stages: BoardStageRecord[] = [{ id: "doing", labelZh: "进行中", labelEn: "Doing", color: "#000" }, { id: "done", labelZh: "完成", labelEn: "Done", color: "#000" }];

function world(readers: Pick<BotViewsDeps, "repoRules" | "webhooks" | "getLanguage"> = {}) {
  const core = new CoreDatabase(":memory:");
  const clock = { now: new Date(2026, 10, 23, 13, 0).getTime() };
  const bots = new BotRepository(core);
  const executions = new ExecutionStore(core);
  const schedules = new BotScheduleStore(core);
  const items = new BotItemStore(core, { botName: () => "小助手", conversation: () => ({ kind: "direct", title: "小助手" }), execution: () => undefined, task: () => undefined }, () => clock.now);
  const board: { tasks: TaskRecord[] } = { tasks: [] };
  const sessions: SessionRecord[] = [{ id: "s1", provider: "tmux", hostId: "h1", remoteSessionId: "dev", displayName: "后端", runtimeState: "working" }];
  const hosts = (): HostSnapshot[] => [{ host: { id: "h1" } as HostSnapshot["host"], runtimeState: "online", sessions }];
  const wake = vi.fn();
  const views = new BotViews({ core, bots, executions, schedules, ...readers, items, replying: () => [], hosts, board: () => ({ tasks: board.tasks, stages }), wake, now: () => clock.now });
  return { core, clock, bots, items, board, sessions, wake, views, handlers: views.handlers() };
}

const task = (stage: string): TaskRecord => ({ id: "t1", title: "登录页", stage, priority: "medium", checklist: [], createdAt: "", updatedAt: "" });

describe("BotViews", () => {
  it("passes optional automation readers through to the activity handler", () => {
    const repoRules = { list: vi.fn(() => []) };
    const receivedAt = Date.parse("2026-11-23T04:00:00Z");
    const w = world({
      repoRules,
      webhooks: {
        list: (botId) => [{ id: "release", botId, kind: "generic", name: "发布通知", enabled: true, filters: {}, createdAt: receivedAt, secretSetAt: receivedAt, lastCallAt: receivedAt, url: null }],
        recentCalls: () => [{ id: "call", hookId: "release", receivedAt, state: "woke", reason: null, contentType: null, subject: null, size: 0, sample: false, preview: "", headers: {} }],
      },
    });
    const { bot } = w.bots.createBot(draft);
    const activity = w.handlers[botViewChannels.activity]({ botId: bot.id }) as BotActivityRead;
    expect(repoRules.list).toHaveBeenCalledWith(bot.id);
    expect(activity.automations).toBe(1);
    expect(activity.automationRows).toEqual([
      expect.objectContaining({ id: "release", source: "webhook", lastState: "succeeded", lastRunAt: receivedAt }),
    ]);
    w.core.close();
  });

  it("looks at the Bot's thread tasks and linked sessions, and when one changed tells the Bot in its own chat", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft);
    w.bots.createThread(conversation.id, { id: "t1", title: "登录页" });
    w.bots.setConversationOptions(conversation.id, { linkedTargets: [{ hostId: "h1", sessionId: "s1" }] });
    w.board.tasks = [task("doing")];
    expect(Object.keys(w.views.facts(bot.id)).sort()).toEqual(["session:h1/s1", "task:t1"]);
    expect(w.handlers[botViewChannels.lookAroundNow]({ botId: bot.id })).toEqual({ started: true, changes: 0, posted: false });

    w.board.tasks = [task("done")];
    w.sessions[0] = { ...w.sessions[0], hookState: { paneId: "%1", state: "waiting_permission", seq: 3 } };
    w.clock.now += 60_000;
    expect(w.handlers[botViewChannels.lookAroundNow]({ botId: bot.id })).toEqual({ started: true, changes: 2, posted: true });
    expect(w.bots.messages(conversation.id).at(-1)?.text).toBe("四处看看：发现 2 处变化");
    expect(w.wake).toHaveBeenCalledWith(conversation.id, bot.id, {
      from: "Moshi（四处看看）",
      text: expect.stringContaining("- 看板任务「登录页」 从「进行中」移到了「完成」\n- 会话「后端」在等你批准或回答"),
    });
    const activity = w.handlers[botViewChannels.activity]({ botId: bot.id }) as { feed: Array<{ kind: string }> };
    expect(activity.feed.filter((entry) => entry.kind === "look")).toHaveLength(2);
  });

  it("formats the timestamp, board stages and handoff in English after a Chinese baseline", () => {
    let english = false;
    const w = world({ getLanguage: () => english ? "en" : "zh-CN" });
    const { bot, conversation } = w.bots.createBot({ ...draft, name: "Reviewer" });
    w.bots.createThread(conversation.id, { id: "t1", title: "Login" });
    w.board.tasks = [{ ...task("doing"), title: "Login" }];
    w.views.lookNow({ botId: bot.id });
    const baseline = w.clock.now;
    english = true;
    w.board.tasks[0] = { ...w.board.tasks[0], stage: "done" };
    w.clock.now += 60_000;
    expect(w.views.lookNow({ botId: bot.id })).toEqual({ started: true, changes: 1, posted: true });
    const note = w.wake.mock.calls[0][2].text;
    expect(note).toContain(new Intl.DateTimeFormat("en-US", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(baseline));
    expect(note).toContain('Board task "Login" moved from "Doing" to "Done"');
    w.views.handToBot({ botId: bot.id, label: "Backend", targets: [{ hostId: "h1", sessionId: "s1", label: "Backend" }] });
    expect(w.wake.mock.calls[1][2].text).toContain('handed you session "Backend"');
    expect(JSON.stringify(w.wake.mock.calls)).not.toMatch(/\p{Script=Han}/u);
    w.core.close();
  });

  it("saves the look-around setting field by field and refuses what it does not know", () => {
    const w = world();
    const { bot } = w.bots.createBot(draft);
    const view = w.handlers[botViewChannels.lookAroundSave]({ botId: bot.id, patch: { on: true, every: "twice-daily", focus: "PR 审核" } }) as { setting: object; nextAt?: number };
    expect(view.setting).toEqual({ on: true, every: "twice-daily", weekdaysOnly: true, focus: "PR 审核", since: w.clock.now });
    expect(view.nextAt).toBe(w.clock.now);
    expect(() => w.handlers[botViewChannels.lookAroundSave]({ botId: bot.id, patch: { every: "hourly" } })).toThrow("无效的查看频率");
    expect(() => w.handlers[botViewChannels.lookAroundSave]({ botId: "nobody", patch: {} })).toThrow("Bot 不存在");
    expect(() => w.handlers[botViewChannels.chatTree]({ botId: bot.id, finishedAfter: { at: "x", key: "k" } })).toThrow("无效的翻页位置");
    expect((w.handlers[botViewChannels.chatTree]({ botId: bot.id }) as { chats: unknown[] }).chats).toHaveLength(1);
  });

  it("hands sessions to the Bot from the window", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft);
    const result = w.handlers[botViewChannels.handToBot]({ botId: bot.id, label: "后端", targets: [{ hostId: "h1", sessionId: "s1", label: "后端" }] });
    expect(result).toMatchObject({ conversationId: conversation.id, linked: 1, item: { number: 1 } });
    expect(w.wake).toHaveBeenCalledWith(conversation.id, bot.id, expect.objectContaining({ from: "Moshi（交接）" }));
  });
});
