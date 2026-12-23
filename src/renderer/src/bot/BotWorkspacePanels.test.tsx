// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BotRepository } from "../../../main/bots/BotRepository";
import { CoreDatabase } from "../../../main/core/database";
import { publicExecution } from "../../../main/executions/ExecutionStore";
import { BotWorkspace } from "./BotWorkspace";
import { localBotClient } from "./local-bot-client.test-support";
import { panelWorld } from "./panel/panel.test-support";

configure({ asyncUtilTimeout: 5_000 });

const draft = (name: string, responsibility = `${name}的职责`) => ({ name, avatar: "fox", avatarKind: "animal" as const, responsibility, environment: "本机" });

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    removeItem: (key: string) => store.delete(key),
    clear: () => store.clear(),
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function setup() {
  const repository = new BotRepository(new CoreDatabase(":memory:"));
  const world = panelWorld({ repository });
  const client = localBotClient(repository, world.handlers, (snapshot) => ({ ...snapshot, executions: world.executions.list().map(publicExecution) }));
  return { repository, world, client };
}

async function renderWorkspace(client: ReturnType<typeof localBotClient>, onOpenSession?: (hostId: string, sessionId: string) => boolean): Promise<void> {
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} {...(onOpenSession ? { onOpenSession } : {})} />);
  await waitFor(() => expect(document.querySelector(".bot-conversation")).not.toBeNull());
}

const rowNames = (): string[] => [...document.querySelectorAll(".bot-conversation__title strong")].map((element) => element.textContent ?? "");

describe("a Bot chat's side panel", () => {
  it("lists the Bot's chats with their workers, opens a worker's terminal, and shows its activity", async () => {
    const { repository, world, client } = setup();
    const { bot, conversation } = repository.createBot(draft("小助手"));
    const execution = world.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", sessionId: "s1", goal: "跑一下构建" });
    world.executions.transition(execution.id, "running");
    const onOpenSession = vi.fn(() => true);
    await renderWorkspace(client, onOpenSession);
    fireEvent.click(screen.getAllByText("小助手")[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "打开对话与动态" }));
    const panel = await screen.findByRole("complementary", { name: "Bot 动态 · 小助手" });
    expect(await within(panel).findByText("1 个运行中")).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "展开 小助手" }));
    fireEvent.click(await within(panel).findByRole("button", { name: /^跑一下构建/ }));
    expect(onOpenSession).toHaveBeenCalledWith("h1", "s1");

    fireEvent.click(within(panel).getByRole("tab", { name: "动态" }));
    expect(await within(panel).findByRole("region", { name: "接下来" })).toBeInTheDocument();
    expect(within(panel).getByRole("region", { name: "四处看看" })).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "关闭" }));
    expect(screen.queryByRole("complementary", { name: "Bot 动态 · 小助手" })).toBeNull();

    // The items toggle brings the items panel forward over it.
    fireEvent.click(screen.getByRole("button", { name: "打开对话与动态" }));
    expect(await screen.findByRole("complementary", { name: "Bot 动态 · 小助手" })).toBeInTheDocument();
    fireEvent.click(document.querySelector<HTMLElement>(".bot-items-toggle")!);
    expect(screen.queryByRole("complementary", { name: "Bot 动态 · 小助手" })).toBeNull();
    expect(document.querySelector(".bot-items-panel")).not.toBeNull();
    // With the items panel open under it, the items toggle only brings the items forward.
    fireEvent.click(screen.getByRole("button", { name: "打开对话与动态" }));
    expect(await screen.findByRole("complementary", { name: "Bot 动态 · 小助手" })).toBeInTheDocument();
    fireEvent.click(document.querySelector<HTMLElement>(".bot-items-toggle")!);
    expect(screen.queryByRole("complementary", { name: "Bot 动态 · 小助手" })).toBeNull();
    expect(document.querySelector(".bot-items-panel")).not.toBeNull();
  });

  it("opens a worker in its chat when its terminal is not in the sidebar", async () => {
    const { repository, world, client } = setup();
    const { bot, conversation } = repository.createBot(draft("小助手"));
    const { thread } = repository.createThread(conversation.id, { id: "task-1", title: "修复登录" });
    world.executions.create({ botId: bot.id, conversationId: thread.id, hostId: "h1", target: "dev", sessionId: "gone", goal: "改登录页" });
    const onOpenSession = vi.fn(() => false);
    await renderWorkspace(client, onOpenSession);
    fireEvent.click(screen.getAllByText("小助手")[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "打开对话与动态" }));
    const panel = await screen.findByRole("complementary", { name: "Bot 动态 · 小助手" });
    fireEvent.click(await within(panel).findByRole("button", { name: "展开 修复登录" }));
    fireEvent.click(await within(panel).findByRole("button", { name: /^改登录页/ }));
    expect(onOpenSession).toHaveBeenCalledWith("h1", "gone");
    // The task's thread opens inside its conversation.
    await waitFor(() => expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe("小助手"));
  });

  it("shows a group's members one at a time", async () => {
    const { repository, client } = setup();
    const { bot: first } = repository.createBot(draft("甲"));
    const { bot: second } = repository.createBot(draft("乙"));
    repository.createGroup({ name: "发布小组", memberIds: [first.id, second.id] });
    await renderWorkspace(client);
    fireEvent.click(screen.getAllByText("发布小组")[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "打开对话与动态" }));
    const panel = await screen.findByRole("complementary", { name: "Bot 动态 · 甲" });
    fireEvent.change(within(panel).getByRole("combobox", { name: "成员" }), { target: { value: second.id } });
    expect(await screen.findByRole("complementary", { name: "Bot 动态 · 乙" })).toBeInTheDocument();
  });
});

describe("the sidebar Bot group's search and arrangement", () => {
  it("opens exact task threads and their workers from the tree and refreshes expanded Bots", async () => {
    const { repository, world, client } = setup();
    const other = repository.createBot(draft("监看"));
    const { bot, conversation } = repository.createBot(draft("小助手"));
    const { thread } = repository.createThread(conversation.id, { id: "task-1", title: "修复登录" });
    const execution = world.executions.create({ botId: bot.id, conversationId: thread.id, hostId: "h1", target: "dev", sessionId: "s1", goal: "改登录页" });
    world.executions.transition(execution.id, "running");
    window.localStorage.setItem("moshi-hub.bot-active-conversation", other.conversation.id);
    const openSession = vi.fn(() => true);
    await renderWorkspace(client, openSession);
    const tree = within(screen.getByRole("tree", { name: "Bots" }));
    fireEvent.click(tree.getByRole("button", { name: "展开 小助手" }));
    const worker = await tree.findByRole("button", { name: "改登录页" });
    fireEvent.click(worker);
    expect(openSession).toHaveBeenCalledWith("h1", "s1");
    expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe("监看");

    openSession.mockReturnValueOnce(false);
    fireEvent.click(worker);
    expect(await screen.findByRole("region", { name: "当前任务：修复登录" })).toBeInTheDocument();
    expect(tree.getByRole("treeitem", { name: "修复登录" })).toHaveAttribute("aria-selected", "true");
    repository.createThread(conversation.id, { id: "task-2", title: "发布检查" });
    fireEvent.click(await tree.findByRole("button", { name: "发布检查" }));
    expect(await screen.findByRole("region", { name: "当前任务：发布检查" })).toBeInTheDocument();
    fireEvent.click(tree.getByRole("button", { name: "主聊天" }));
    expect(screen.queryByRole("region", { name: /^当前任务/ })).toBeNull();
  });

  it("says what a Bot is doing in its row while it works, work waiting on the user first", async () => {
    const { repository, world, client } = setup();
    const { bot, conversation } = repository.createBot(draft("小助手"));
    repository.appendMessage({ conversationId: conversation.id, sender: "me", text: "最后一句话" });
    const running = world.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "跑一下构建\n细节" });
    world.executions.transition(running.id, "running");
    await renderWorkspace(client);
    const row = (): string => document.querySelector(`[data-conversation-id="${conversation.id}"] .bot-conversation__copy > span:last-child`)?.textContent ?? "";
    await waitFor(() => expect(row()).toBe("运行中 · 跑一下构建"));
    const asking = world.executions.create({ botId: bot.id, conversationId: conversation.id, hostId: "h1", target: "dev", goal: "改登录页" });
    world.executions.transition(asking.id, "running");
    world.executions.transition(asking.id, "waiting_approval");
    client.emit([conversation.id]);
    await waitFor(() => expect(row()).toBe("等你批准 · 改登录页 · 另有 1 个"));
    world.executions.transition(running.id, "cancelled");
    world.executions.transition(asking.id, "cancelled");
    client.emit([conversation.id]);
    await waitFor(() => expect(row()).toBe("最后一句话"));
  });

  it("searches Bots by name and purpose, marks what matched, and ends with Esc", async () => {
    const { repository, client } = setup();
    repository.createBot(draft("发布检查", "看 changelog"));
    repository.createBot(draft("代码审查", "审 PR"));
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "搜索 Bot 和对话" }));
    const field = screen.getByRole("searchbox", { name: "搜索 Bot 和对话" });
    fireEvent.change(field, { target: { value: "审查" } });
    expect(rowNames()).toEqual(["代码审查"]);
    expect(document.querySelector(".bot-sidebar-mark")?.textContent).toBe("审查");
    fireEvent.change(field, { target: { value: "changelog" } });
    expect(rowNames()).toEqual(["发布检查"]);
    expect(document.querySelector(".bot-conversation .bot-sidebar-mark")?.textContent).toBe("changelog");
    fireEvent.change(field, { target: { value: "没有这个" } });
    expect(await screen.findByText("没有匹配的 Bot 或对话")).toBeInTheDocument();
    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "搜索 Bot 和对话" })).toBeNull();
    expect(rowNames()).toHaveLength(2);
  });

  it("sorts by name or by hand, and hides group chats when asked", async () => {
    const { repository, client } = setup();
    const { bot: a } = repository.createBot(draft("Alpha"));
    const { bot: b } = repository.createBot(draft("Beta"));
    repository.createGroup({ name: "Crew", memberIds: [a.id, b.id] });
    await renderWorkspace(client);
    const choose = (name: string): void => {
      fireEvent.click(screen.getByRole("button", { name: /^Bot 选项/ }));
      fireEvent.click(within(screen.getByRole("menu", { name: "Bot 选项" })).getByRole(/menuitem/u.test(name) ? "menuitem" : "menuitemradio", { name: new RegExp(`^${name}`) }));
    };
    choose("名称");
    const latin = (): string[] => rowNames().filter((name) => /^[A-Z]/u.test(name));
    expect(latin()).toEqual(["Alpha", "Beta", "Crew"]);

    choose("手动");
    fireEvent.contextMenu(screen.getAllByText("Beta")[0]!);
    fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: "上移" }));
    expect(latin()).toEqual(["Beta", "Alpha", "Crew"]);

    fireEvent.click(screen.getByRole("button", { name: /^Bot 选项/ }));
    fireEvent.click(within(screen.getByRole("menu", { name: "Bot 选项" })).getByRole("menuitemcheckbox", { name: "隐藏群聊" }));
    expect(latin()).toEqual(["Beta", "Alpha"]);
    expect(screen.getByRole("button", { name: "Bot 选项（1 个筛选生效）" })).toBeInTheDocument();
    // The options are kept for the next window.
    expect(JSON.parse(localStorage.getItem("moshi-hub.bot-sidebar-view")!)).toMatchObject({ sortBy: "manual", hideGroups: true });
  });
});
