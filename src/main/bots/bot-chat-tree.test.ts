import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import { BotScheduleStore } from "../schedules/BotScheduleStore";
import { BotRepository } from "./BotRepository";
import { BotChatTree } from "./bot-chat-tree";
import { chatFoldCounts, chatsTabWorkers, mergeShownFinished, botChatTreeCursor } from "../../shared/bot-chat-tree";

const draft = (name: string) => ({ name, avatar: "fox", avatarKind: "animal" as const, responsibility: `${name}的职责`, environment: "本机" });

function world() {
  const core = new CoreDatabase(":memory:");
  let clock = Date.parse("2026-11-20T08:00:00.000Z");
  const tick = () => new Date((clock += 1_000));
  const bots = new BotRepository(core);
  const executions = new ExecutionStore(core, tick);
  const schedules = new BotScheduleStore(core, tick);
  const replying: Array<{ conversationId: string; botId: string }> = [];
  const tree = new BotChatTree({ core, bots, executions, replying: () => replying });
  const run = (botId: string, conversationId: string, goal: string, finish?: "done" | "failed" | "cancelled", mode: "chat" | "supervised" = "supervised") => {
    const created = executions.create({ botId, conversationId, hostId: "h1", target: "dev", sessionId: "s1", goal, mode, agent: "codex" });
    if (!finish) return created;
    executions.transition(created.id, "running");
    if (finish === "done") executions.transition(created.id, mode === "chat" ? "done" : "verifying");
    if (finish === "done" && mode !== "chat") executions.transition(created.id, "done");
    if (finish !== "done") executions.transition(created.id, finish);
    return executions.get(created.id)!;
  };
  return { core, bots, executions, schedules, replying, tree, run };
}

describe("BotChatTree", () => {
  it("lists the Bot's single chat, its groups and their task threads, each with the workers the Bot started there", () => {
    const w = world();
    const { bot: helper, conversation: direct } = w.bots.createBot(draft("小助手"));
    const { bot: other } = w.bots.createBot(draft("审查员"));
    const group = w.bots.createGroup({ name: "发布小组", memberIds: [helper.id, other.id] });
    const { thread } = w.bots.createThread(direct.id, { id: "task-1", title: "修复登录" });
    w.bots.appendMessage({ conversationId: direct.id, sender: "me", text: "看看构建\n第二行" });

    const running = w.run(helper.id, direct.id, "跑一下构建");
    w.executions.transition(running.id, "running");
    const asking = w.run(helper.id, thread.id, "改登录页");
    w.executions.transition(asking.id, "running");
    w.executions.transition(asking.id, "waiting_approval");
    w.run(helper.id, direct.id, "旧的任务", "done");
    w.run(helper.id, direct.id, "失败的任务", "failed");
    w.run(helper.id, direct.id, "一轮对话", "done", "chat");
    // Another Bot's work in the group is not this Bot's.
    w.run(other.id, group.id, "别人的任务");

    const read = w.tree.read({ botId: helper.id });
    expect(read.chats.map((chat) => [chat.title, chat.origin])).toEqual([
      ["小助手", "direct"],
      ["修复登录", "thread"],
      ["发布小组", "group"],
    ]);
    const [single, threadChat, groupChat] = read.chats;
    expect(single.preview).toBe("看看构建");
    expect(single.running.map((worker) => [worker.title, worker.state])).toEqual([["跑一下构建", "running"]]);
    // A finished chat turn is history; supervised work stays listed.
    expect(single.finished.map((worker) => [worker.title, worker.state])).toEqual([["失败的任务", "failed"], ["旧的任务", "done"]]);
    expect([single.finishedTotal, single.failedTotal]).toEqual([2, 1]);
    expect(threadChat).toMatchObject({ parentId: direct.id, parentTitle: "小助手", taskId: "task-1", live: "needs-you" });
    expect(threadChat.running[0]).toMatchObject({ state: "needs-you", waitingFor: "approval", hostId: "h1", sessionId: "s1", target: "dev" });
    expect(groupChat.runningTotal).toBe(0);
    expect(chatFoldCounts(threadChat)).toEqual({ waiting: 1, running: 0 });
  });

  it("marks the chat the Bot is replying in, and names the automation that started a worker", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const schedule = w.schedules.save({ conversationId: conversation.id, name: "每日巡检", prompt: "巡检", kind: "daily", localTime: "09:00", enabled: true });
    const execution = w.run(bot.id, conversation.id, "巡检");
    w.schedules.claim(schedule.id, "2026-11-20", new Date(), new Date().toISOString());
    const pending = w.schedules.run(schedule.id, "2026-11-20")!;
    w.schedules.startRun(pending.id, new Date());
    w.schedules.dispatchRun(pending.id, [execution.id], new Date());
    w.replying.push({ conversationId: conversation.id, botId: bot.id });
    const [chat] = w.tree.read({ botId: bot.id }).chats;
    expect(chat.live).toBe("replying");
    expect(chat.running[0]).toMatchObject({ title: "巡检", automation: "每日巡检", queued: true });
  });

  it("pages a chat's finished workers past the last one shown, newest first", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    for (let index = 0; index < 11; index += 1) w.run(bot.id, conversation.id, `任务 ${index}`, "done");
    const [first] = w.tree.read({ botId: bot.id }).chats;
    expect(first.finished).toHaveLength(8);
    expect(first.finished[0].title).toBe("任务 10");
    const last = first.finished.at(-1)!;
    const [page] = w.tree.read({ botId: bot.id, chatId: conversation.id, finishedAfter: botChatTreeCursor(last) }).chats;
    expect(page.finished.map((worker) => worker.title)).toEqual(["任务 2", "任务 1", "任务 0"]);
    const merged = mergeShownFinished(first.finished, [...first.finished, ...page.finished]);
    expect(merged.map((worker) => worker.title)).toEqual(Array.from({ length: 11 }, (_, index) => `任务 ${10 - index}`));
    expect(chatsTabWorkers({ ...first, finished: merged }, 5)).toMatchObject({ more: 6, read: false });
    expect(chatsTabWorkers(first, 13).read).toBe(true);
  });

  it("searches chats by their name and last message, and workers by their goal", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("小助手"));
    const { thread } = w.bots.createThread(conversation.id, { id: "task-9", title: "发布 2.0" });
    w.run(bot.id, conversation.id, "检查 CI 失败原因", "done");
    w.run(bot.id, conversation.id, "更新文档", "done");
    const read = w.tree.read({ botId: bot.id, query: "ci" });
    expect(read.matches).toEqual([{ chatId: conversation.id, workerKeys: [expect.any(String)] }]);
    expect(read.chats[0].finished.map((worker) => worker.title)).toEqual(["检查 CI 失败原因"]);
    expect(w.tree.read({ botId: bot.id, query: "发布" }).matches).toEqual([{ chatId: thread.id, workerKeys: null }]);
    expect(w.tree.read({ botId: bot.id, query: "没有这个" }).chats).toEqual([]);
  });

  it("finds finished workers older than the first page even when the chat title also matches", () => {
    const w = world();
    const { bot, conversation } = w.bots.createBot(draft("CI Assistant"));
    const { thread } = w.bots.createThread(conversation.id, { id: "release", title: "Release checks" });
    const older = w.run(bot.id, thread.id, "Release: diagnose missing artifacts", "done");
    for (let index = 0; index < 8; index += 1) w.run(bot.id, thread.id, `Later check ${index}`, "done");
    expect(w.tree.read({ botId: bot.id }).chats.find((chat) => chat.chatId === thread.id)?.finished.map(({ key }) => key)).not.toContain(older.id);

    const found = w.tree.read({ botId: bot.id, query: "missing artifacts" });
    expect(found.matches).toEqual([{ chatId: thread.id, workerKeys: [older.id] }]);
    expect(found.chats[0].finished.map(({ key }) => key)).toEqual([older.id]);
    const chatMatch = w.tree.read({ botId: bot.id, query: "Release" });
    expect(chatMatch.matches).toEqual([{ chatId: thread.id, workerKeys: null }]);
    expect(chatMatch.chats[0].finished.map(({ key }) => key)).toContain(older.id);
  });

  it("refuses a Bot that does not exist", () => {
    expect(() => world().tree.read({ botId: "nobody" })).toThrow("Bot 不存在");
  });
});
