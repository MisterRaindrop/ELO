// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotScheduler } from "../../../../main/schedules/BotScheduler";
import { botViewChannels } from "../../../../shared/bot-views";
import { BotActivityPanel } from "./BotActivityPanel";
import { BotChatsPanel } from "./BotChatsPanel";
import type { BotChatRowActions } from "./BotChatTreeRows";
import { panelWorld } from "./panel.test-support";

configure({ asyncUtilTimeout: 5_000 });
afterEach(cleanup);

const draft = (name: string) => ({ name, avatar: "fox", avatarKind: "animal" as const, responsibility: `${name}的职责`, environment: "本机" });

function chatActions(): BotChatRowActions & { [K in keyof BotChatRowActions]: ReturnType<typeof vi.fn> } {
  return { openChat: vi.fn(), openWorker: vi.fn(), stopWorker: vi.fn(), hostName: vi.fn((hostId: string) => (hostId === "h1" ? "开发机" : undefined)) } as never;
}

describe("BotChatsPanel", () => {
  it("lists the Bot's chats folded, with live counts, and unfolds a chat into the workers it started", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    const { thread } = w.repository.createThread(conversation.id, { id: "task-1", title: "修复登录" });
    const running = w.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", sessionId: "s1", goal: "跑一下构建" });
    w.executions.transition(running.id, "running");
    const asking = w.executions.create({ botId: bot.id, conversationId: thread.id, hostId: "moshi-core", target: "native", transport: "native", goal: "改登录页" });
    w.executions.transition(asking.id, "running");
    w.executions.transition(asking.id, "waiting_approval");
    const actions = chatActions();
    render(<BotChatsPanel client={w.client} botId={bot.id} actions={actions} />);
    await screen.findByText("修复登录");
    expect(screen.getByText("1 个运行中")).toBeInTheDocument();
    expect(screen.getByText("1 个等你")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "展开 小助手" }));
    const worker = await screen.findByRole("button", { name: /^跑一下构建/ });
    expect(worker).toHaveAttribute("title", "打开终端 · 跑一下构建");
    expect(within(worker.closest(".bot-panel-worker")!).getByText(/在 开发机/)).toBeInTheDocument();
    fireEvent.click(worker);
    expect(actions.openWorker).toHaveBeenCalledWith(expect.objectContaining({ key: running.id, sessionId: "s1", hostId: "h1" }), conversation.id);
    fireEvent.click(screen.getByRole("button", { name: "停止：跑一下构建" }));
    expect(actions.stopWorker).toHaveBeenCalledWith(expect.objectContaining({ key: running.id }));

    fireEvent.click(screen.getByRole("button", { name: "任务线程 · 小助手 › 修复登录" }));
    expect(actions.openChat).toHaveBeenCalledWith(thread.id);
    fireEvent.click(screen.getByRole("button", { name: "展开 修复登录" }));
    expect(await screen.findByText("等你批准")).toBeInTheDocument();
  });

  it("reads more finished workers from Core as a chat steps past what it has", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    for (let index = 0; index < 12; index += 1) {
      const execution = w.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: `任务 ${String(index).padStart(2, "0")}` });
      w.executions.transition(execution.id, "running");
      w.executions.transition(execution.id, "failed", { failure: "测试没过" });
    }
    render(<BotChatsPanel client={w.client} botId={bot.id} actions={chatActions()} />);
    fireEvent.click(await screen.findByRole("button", { name: "展开 小助手" }));
    expect(await screen.findAllByText(/^任务 \d\d$/)).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", { name: "再显示 7 个" }));
    // Eight came with the list; the step to twelve asks Core for the rest.
    await waitFor(() => expect(screen.getAllByText(/^任务 \d\d$/)).toHaveLength(12));
    expect(w.calls.some((call) => call.channel === botViewChannels.chatTree && (call.payload as { finishedAfter?: unknown }).finishedAfter)).toBe(true);
    expect(screen.getAllByText(/失败 · 测试没过/).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "收起" }));
    expect(screen.getAllByText(/^任务 \d\d$/)).toHaveLength(5);
  });

  it("searches chats by their words and workers by their goal", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    const execution = w.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "检查 CI 失败原因" });
    render(<BotChatsPanel client={w.client} botId={bot.id} actions={chatActions()} />);
    await screen.findByText("小助手");
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索对话和 Agent 任务" }), { target: { value: "CI" } });
    expect(await screen.findByRole("heading", { name: "Agent 任务" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^检查 CI 失败原因/ })).toBeInTheDocument();
    expect(w.calls.some((call) => (call.payload as { query?: string }).query === "CI")).toBe(true);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "没有的东西" } });
    expect(await screen.findByText("没有匹配的对话或 Agent 任务。")).toBeInTheDocument();
    void execution;
  });

  it("reads again when Bot data changes", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    render(<BotChatsPanel client={w.client} botId={bot.id} actions={chatActions()} />);
    await screen.findByText("小助手");
    expect(screen.queryByText("1 个运行中")).toBeNull();
    const execution = w.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "新的" });
    w.executions.transition(execution.id, "running");
    act(() => w.emit());
    expect(await screen.findByText("1 个运行中")).toBeInTheDocument();
  });
});

describe("BotActivityPanel", () => {
  it("refreshes an open Activity after a scheduled run is skipped without dispatching an execution", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    const schedule = w.schedules.save({
      conversationId: conversation.id, name: "晨间巡检", prompt: "检查发布", kind: "daily", timeZone: "UTC", localTime: "00:00",
      misfirePolicy: "skip", misfireGraceMinutes: 5, enabled: true,
    });
    const now = new Date();
    now.setUTCHours(12, 0, 0, 0);
    const createExecutions = vi.fn();
    const scheduler = new BotScheduler(w.schedules, w.repository, { createExecutions }, () => now);
    const off = scheduler.onChange((conversationId) => w.emit([conversationId]));
    try {
      render(<BotActivityPanel client={w.client} botId={bot.id} actions={{ openConversation: vi.fn(), openItem: vi.fn() }} />);
      const row = within(await screen.findByRole("article", { name: schedule.name }));
      expect(row.getByText("尚未运行")).toBeInTheDocument();
      await act(async () => { await scheduler.tick(); });
      expect(await row.findByText(/^上次执行：跳过/)).toBeInTheDocument();
      expect(createExecutions).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it("shows what comes up next, the recent feed, background runs, and changes look around field by field", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    w.schedules.save({ conversationId: conversation.id, name: "每小时巡检", prompt: "看看", kind: "interval", intervalMinutes: 60, enabled: true });
    const execution = w.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "跑测试" });
    const actions = { openConversation: vi.fn(), openItem: vi.fn() };
    render(<BotActivityPanel client={w.client} botId={bot.id} actions={actions} />);
    const upNext = await screen.findByRole("region", { name: "接下来" });
    fireEvent.click(within(upNext).getByRole("button", { name: /自动推进「每小时巡检」/ }));
    expect(actions.openConversation).toHaveBeenCalledWith(conversation.id);
    const recent = screen.getByRole("region", { name: "最近" });
    expect(within(recent).getByRole("button", { name: /^跑测试/ })).toBeInTheDocument();
    void execution;

    const look = screen.getByRole("region", { name: "四处看看" });
    expect(within(look).getByText(/已关闭/)).toBeInTheDocument();
    fireEvent.click(within(look).getByRole("checkbox", { name: "开启" }));
    await waitFor(() => expect(w.calls.find((call) => call.channel === botViewChannels.lookAroundSave)?.payload).toEqual({ botId: bot.id, patch: { on: true } }));
    fireEvent.change(within(look).getByRole("combobox", { name: "频率" }), { target: { value: "mornings" } });
    fireEvent.change(within(look).getByRole("textbox", { name: "特别留意" }), { target: { value: "CI 失败" } });
    fireEvent.blur(within(look).getByRole("textbox", { name: "特别留意" }));
    await waitFor(() => expect(w.views.lookStore.setting(bot.id)).toMatchObject({ on: true, every: "mornings", focus: "CI 失败" }));

    // Saved, the panel reads again: the next look shows.
    await waitFor(() => expect(within(look).getByText(/下次：/)).toBeInTheDocument());
    fireEvent.click(within(look).getByRole("button", { name: "现在看看" }));
    expect(await within(look).findByText("没有变化")).toBeInTheDocument();
    const history = await screen.findByRole("region", { name: "后台运行" });
    await waitFor(() => expect(within(history).getByText(/第一次查看/)).toBeInTheDocument());
  });

  it("opens a snoozed item from up next in its chat", async () => {
    const w = panelWorld();
    const { bot, conversation } = w.repository.createBot(draft("小助手"));
    const { uid } = w.items.add({ ownerBotId: bot.id, conversationId: conversation.id, title: "回头再看", status: "working" }, { kind: "bot", botId: bot.id, conversationId: conversation.id });
    w.items.ownerSnooze({ items: [{ uid, othersLastEventId: w.items.get(uid)!.othersLastEventId }], until: Date.now() + 3 * 60 * 60_000 }, { kind: "owner" });
    const actions = { openConversation: vi.fn(), openItem: vi.fn() };
    render(<BotActivityPanel client={w.client} botId={bot.id} actions={actions} />);
    fireEvent.click(await screen.findByRole("button", { name: /事项 #1「回头再看」回来/ }));
    expect(actions.openItem).toHaveBeenCalledWith({ botId: bot.id, uid, conversationId: conversation.id });
  });
});
