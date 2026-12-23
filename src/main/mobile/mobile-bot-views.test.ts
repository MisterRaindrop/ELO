import { describe, expect, it } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { BotRepository } from "../bots/BotRepository";
import { BotViews } from "../bots/bot-views-service";
import { CoreDatabase } from "../core/database";
import type { BotSupervisor } from "../executions/BotSupervisor";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { MobileBots } from "./mobile-bots";
import { mobileCommands, mobileReadCommands } from "./protocol";

function setup(withViews = true) {
  const core = new CoreDatabase(":memory:");
  const bots = new BotRepository(core);
  const executions = new ExecutionStore(core);
  const schedules = new BotScheduleStore(core);
  const workspace = () => ({ hosts: [], tasks: [], stages: [], language: "zh-CN" }) as unknown as AppSnapshot;
  const views = new BotViews({ core, bots, executions, schedules, replying: () => [], hosts: () => [], board: () => ({ tasks: [], stages: [] }) });
  const supervisor = { replying: () => [] } as unknown as BotSupervisor;
  const bridge = new MobileBots(bots, supervisor, executions, schedules, workspace, async () => "GPT", async () => [], undefined, undefined, undefined, undefined, withViews ? views : undefined);
  return { bots, executions, schedules, bridge };
}

describe("phone Bot chats, activity and up next", () => {
  it("reads a Bot's chats with their workers as the Mac's panel does", () => {
    const t = setup();
    const { bot, conversation } = t.bots.createBot({ name: "小助手", avatar: "fox", avatarKind: "animal", responsibility: "帮忙", environment: "Mac" });
    const execution = t.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "跑测试" });
    const read = t.bridge.chatTree({ botId: bot.id });
    expect(read.chats).toEqual([expect.objectContaining({ chatId: conversation.id, origin: "direct", runningTotal: 1 })]);
    expect(read.chats[0].running[0]).toMatchObject({ key: execution.id, title: "跑测试", state: "running", queued: true });
    expect(t.bridge.chatTree({ botId: bot.id, query: "跑" }).matches).toEqual([{ chatId: conversation.id, workerKeys: [execution.id] }]);
  });

  it("reads its activity, and what comes up next on its own", () => {
    const t = setup();
    const { bot, conversation } = t.bots.createBot({ name: "小助手", avatar: "fox", avatarKind: "animal", responsibility: "帮忙", environment: "Mac" });
    t.schedules.save({ conversationId: conversation.id, name: "每小时", prompt: "看看", kind: "interval", intervalMinutes: 60, enabled: true });
    const activity = t.bridge.activity({ botId: bot.id });
    expect(activity).toMatchObject({ botId: bot.id, automations: 1, lookAround: { setting: { on: false }, running: false } });
    expect(t.bridge.upNext({ botId: bot.id })).toEqual({ botId: bot.id, upcoming: activity.upcoming, lookAround: activity.lookAround });
    expect(activity.upcoming).toEqual([expect.objectContaining({ kind: "schedule", name: "每小时" })]);
    expect(() => t.bridge.activity({ botId: "nobody" })).toThrow("Bot 不存在");
  });

  it("is listed in the phone protocol as reads", () => {
    for (const command of ["mobile:bot-chat-tree", "mobile:bot-activity", "mobile:bot-up-next"]) {
      expect(mobileCommands.has(command), command).toBe(true);
      expect(mobileReadCommands.has(command), command).toBe(true);
    }
  });

  it("says so on a Mac without them", () => {
    expect(() => setup(false).bridge.chatTree({ botId: "b" })).toThrow("当前 Mac 不支持 Bot 动态");
  });
});
