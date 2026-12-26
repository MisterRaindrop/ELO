// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotChatTreeChat, BotChatTreeRead, BotChatTreeWorker } from "../../../../shared/bot-chat-tree";
import type { BotConversationRecord, BotRecord } from "../../../../shared/bot-contracts";
import { botViewChannels } from "../../../../shared/bot-views";
import { ipcBotClient, type BotClient } from "../bot-client";
import { BotSidebarTree, type BotSidebarTreeProps } from "./BotSidebarTree";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const now = Date.now();
const fiveMinutesAgo = now - 5 * 60_000;

function bot(id: string, name: string, avatar: string): BotRecord {
  return { id, name, avatar, avatarKind: "emoji", responsibility: "", environment: "", createdAt: new Date(now).toISOString(), updatedAt: new Date(now).toISOString() };
}

function conversation(id: string, kind: BotConversationRecord["kind"], name: string, memberIds: string[], at: number, text: string): BotConversationRecord {
  const updatedAt = new Date(at).toISOString();
  return {
    id, kind, name, memberIds, updatedAt, createdAt: updatedAt, leadLevel: "readonly", reasoningEffort: "auto", brainProvider: "codex",
    approvalLevel: "readonly", linkedTargets: [], messageCount: 1,
    lastMessage: { id: `${id}-message`, conversationId: id, sender: "me", text, createdAt: updatedAt },
  };
}

function chat(chatId: string, title: string, extra: Partial<BotChatTreeChat> = {}): BotChatTreeChat {
  return { chatId, title, origin: "thread", live: "idle", lastActiveAt: fiveMinutesAgo, closed: false, running: [], runningTotal: 0, finished: [], finishedTotal: 0, failedTotal: 0, ...extra };
}

const builder = bot("builder", "构建助手", "🛠");
const reviewer = bot("reviewer", "评审助手", "🦉");
const direct = conversation("direct-builder", "direct", "构建助手", [builder.id], fiveMinutesAgo, "构建进度更新");
const otherDirect = conversation("direct-reviewer", "direct", "评审助手", [reviewer.id], now - 7 * 86_400_000, "检查变更");
const group = conversation("group-release", "group", "发布小组", [builder.id, reviewer.id], now, "今天发布");
const worker: BotChatTreeWorker = { key: "worker-build", title: "运行构建", state: "running", agent: "codex", startedAt: fiveMinutesAgo, hostId: "h1", transport: "native" };
const homeWorker = { ...worker, key: "worker-home", title: "运行主任务" };
const home = chat(direct.id, direct.name, { origin: "direct", running: [homeWorker], runningTotal: 1 });
const thread = chat("thread-build", "修复登录", { parentId: direct.id, running: [worker], runningTotal: 1 });
const groupChat = chat(group.id, group.name, { origin: "group" });
const groupThread = chat("group-thread", "小组任务", { parentId: group.id });

type TreeRequest = { botId: string; chatId?: string; query?: string; finishedAfter?: { key: string; at: number } };

function setup(read: (request: TreeRequest) => BotChatTreeRead | undefined | Promise<BotChatTreeRead | undefined> = ({ botId }) => ({
  chats: botId === builder.id ? [home, thread, groupChat, groupThread] : [],
})) {
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel !== botViewChannels.chatTree) throw new Error(`Unexpected channel: ${channel}`);
    return read(payload as TreeRequest);
  });
  const client: BotClient = { ...ipcBotClient(), invoke: <T,>(channel: string, payload?: unknown) => invoke(channel, payload) as Promise<T> };
  const onSelectConversation = vi.fn();
  const onOpenWorker = vi.fn();
  const props = { client, bots: [builder, reviewer], conversations: [otherDirect, direct, group], onSelectConversation, onOpenWorker } satisfies BotSidebarTreeProps;
  return { props, invoke, onSelectConversation, onOpenWorker };
}

const button = (name: string) => screen.getByRole("button", { name });
const item = (name: string) => screen.getByRole("treeitem", { name });

describe("BotSidebarTree", () => {
  it("orders Bot and group rows by recency, stacks group member avatars, and wires row actions", () => {
    const { props, invoke, onSelectConversation } = setup();
    const onEditBot = vi.fn();
    const onContextMenuConversation = vi.fn();
    render(<BotSidebarTree {...props} onEditBot={onEditBot} onContextMenuConversation={onContextMenuConversation}
      statusOf={(entry) => entry.id === group.id ? { tone: "waiting", unreadCount: 2 } : undefined} />);

    const tree = screen.getByRole("tree", { name: "Bots" });
    expect(within(tree).getAllByRole("treeitem")).toEqual([item(group.name), item(builder.name), item(reviewer.name)]);
    const faces = item(group.name).querySelector("[data-stacked=true]");
    expect(faces).toHaveTextContent("🛠🦉");
    expect(faces?.children).toHaveLength(2);
    expect(within(item(group.name)).getByText("今天发布")).toBeInTheDocument();
    expect(within(item(group.name)).getByText("刚刚")).toBeInTheDocument();
    expect(button(group.name)).toHaveAttribute("aria-description", expect.stringContaining("等你决定 · 2 条未读"));
    expect(within(item(builder.name)).getByText("构建进度更新")).toBeInTheDocument();
    expect(within(item(builder.name)).getByText("5m")).toBeInTheDocument();
    expect(within(item(reviewer.name)).getByText("7d")).toBeInTheDocument();
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "false");
    expect(item(group.name)).not.toHaveAttribute("aria-expanded");

    fireEvent.click(button(group.name));
    fireEvent.contextMenu(button(group.name));
    fireEvent.keyDown(button(builder.name), { key: "F2" });
    expect(onSelectConversation.mock.calls).toEqual([[group.id]]);
    expect(onContextMenuConversation).toHaveBeenCalledWith(expect.objectContaining({ defaultPrevented: true }), group);
    expect(onEditBot).toHaveBeenCalledWith(builder);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("loads only the expanded Bot, pins its home, and opens the exact chat, thread and worker", async () => {
    const { props, invoke, onSelectConversation, onOpenWorker } = setup();
    const statusOf: BotSidebarTreeProps["statusOf"] = (entry) => entry.id === thread.chatId ? { unreadCount: 1, tone: "waiting" } : undefined;
    const { rerender } = render(<BotSidebarTree {...props} activeConversationId={direct.id} statusOf={statusOf} />);
    expect(invoke).not.toHaveBeenCalled();

    fireEvent.click(button("展开 构建助手"));
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "true");
    expect(item("主聊天")).toHaveAttribute("aria-selected", "true");
    expect(onSelectConversation).not.toHaveBeenCalled();
    expect(invoke.mock.calls).toEqual([[botViewChannels.chatTree, { botId: builder.id }]]);

    expect(await screen.findByRole("treeitem", { name: thread.title })).toBeInTheDocument();
    expect(screen.queryByText(groupThread.title)).toBeNull();
    expect(within(item("主聊天")).getByTitle("1 个活跃任务")).toBeInTheDocument();
    expect(button(thread.title)).toHaveAttribute("aria-description", expect.stringContaining("等你决定 · 1 条未读"));
    expect(within(item(thread.title)).getByText("Codex")).toBeInTheDocument();
    expect(button(worker.title)).toHaveAttribute("aria-description", "Codex · 运行中");

    fireEvent.click(button("主聊天"));
    fireEvent.click(button(thread.title));
    fireEvent.click(button(worker.title));
    expect(onSelectConversation.mock.calls).toEqual([[direct.id], [direct.id, thread.chatId]]);
    expect(onOpenWorker.mock.calls).toEqual([[worker, thread, builder.id]]);

    rerender(<BotSidebarTree {...props} activeConversationId={direct.id} activeThreadId={thread.chatId} statusOf={statusOf} />);
    expect(item("主聊天")).toHaveAttribute("aria-selected", "false");
    expect(item(thread.title)).toHaveAttribute("aria-selected", "true");
    fireEvent.click(button(`收起 ${thread.title}`));
    expect(screen.queryByRole("button", { name: worker.title })).toBeNull();
    fireEvent.click(button(`展开 ${thread.title}`));
    expect(button(worker.title)).toBeInTheDocument();

    fireEvent.click(button("收起 构建助手"));
    expect(screen.queryByText("主聊天")).toBeNull();
    fireEvent.click(button(builder.name));
    expect(button(thread.title)).toBeInTheDocument();
    expect(onSelectConversation).toHaveBeenLastCalledWith(direct.id);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("keeps the main chat available when the IPC handler is missing or unimplemented", async () => {
    const { props, invoke, onSelectConversation } = setup(() => { throw new Error("No chat-tree handler"); });
    render(<BotSidebarTree {...props} />);
    fireEvent.click(button(builder.name));
    await act(async () => { await expect(invoke.mock.results[0]?.value).rejects.toThrow("No chat-tree handler"); });
    fireEvent.click(button("主聊天"));
    expect(onSelectConversation.mock.calls).toEqual([[direct.id], [direct.id]]);
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "true");
  });

  it("retries a failed tree at the same revision and retains the last good tasks during a failed refresh", async () => {
    const read = vi.fn<() => Promise<BotChatTreeRead>>()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ chats: [thread] })
      .mockRejectedValueOnce(new Error("offline again"))
      .mockResolvedValueOnce({ chats: [{ ...thread, title: "新任务" }] });
    const { props, invoke } = setup(read);
    const { rerender } = render(<BotSidebarTree {...props} />);
    fireEvent.click(button("展开 构建助手"));
    fireEvent.click(await screen.findByRole("button", { name: "重试加载任务" }));
    expect(await screen.findByRole("button", { name: thread.title })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试加载任务" })).toBeNull();
    rerender(<BotSidebarTree {...props} refreshByBot={new Map([[builder.id, 1]])} />);
    const retry = await screen.findByRole("button", { name: "重试加载任务" });
    expect(button(thread.title)).toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(3);
    fireEvent.click(retry);
    expect(await screen.findByRole("button", { name: "新任务" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重试加载任务" })).toBeNull();
    expect(invoke.mock.calls).toEqual(Array(4).fill([botViewChannels.chatTree, { botId: builder.id }]));
  });

  it("lets a failed Bot search retry with the same query when its matching task is still unknown", async () => {
    const builderRead = vi.fn<() => Promise<BotChatTreeRead>>()
      .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ chats: [thread] });
    const { props, invoke } = setup(({ botId }) => botId === builder.id ? builderRead() : { chats: [] });
    render(<BotSidebarTree {...props} searchQuery={thread.title} />);
    const retry = await screen.findByRole("button", { name: "重试加载任务" });
    expect(item(builder.name)).toContainElement(retry);
    expect(screen.queryByRole("treeitem", { name: reviewer.name })).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole("treeitem", { name: thread.title })).toBeInTheDocument();
    expect(invoke).toHaveBeenLastCalledWith(botViewChannels.chatTree, { botId: builder.id, query: thread.title });
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it("hides only the + menu when hideCreateMenu is set", () => {
    const { props } = setup();
    const compose = <button type="button">发起新对话</button>;
    render(<BotSidebarTree {...props} hideCreateMenu toolbarActions={compose} />);

    expect(button("搜索 Bots")).toBeInTheDocument();
    expect(button("筛选和折叠 Bot")).toBeInTheDocument();
    expect(button("发起新对话")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "新建 Bot 或群聊" })).toBeNull();
  });

  it("dispatches each + menu action and returns keyboard focus to its trigger", () => {
    const { props } = setup();
    const onOpenNewFromTemplate = vi.fn();
    const onOpenNewBlankBot = vi.fn();
    const onOpenNewGroup = vi.fn();
    const onOpenImportBot = vi.fn();
    render(<BotSidebarTree {...props} {...{ onOpenNewFromTemplate, onOpenNewBlankBot, onOpenNewGroup, onOpenImportBot }} />);

    const trigger = button("新建 Bot 或群聊");
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "从模板新建 Bot" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(screen.getByRole("menuitem", { name: "导入 Bot…" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();

    for (const [label, action] of [
      ["从模板新建 Bot", onOpenNewFromTemplate], ["空白 Bot", onOpenNewBlankBot],
      ["新建群聊", onOpenNewGroup], ["导入 Bot…", onOpenImportBot],
    ] as const) {
      fireEvent.click(trigger);
      fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem", { name: label }));
      expect(action).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("menu")).toBeNull();
      expect(trigger).toHaveFocus();
    }
  });

  it("keeps the + menu inside a narrow viewport and dismisses it on an outside press", () => {
    vi.stubGlobal("innerWidth", 320);
    vi.stubGlobal("innerHeight", 240);
    const { props } = setup();
    const styles = ["./bot-sidebar.css", "./bot-sidebar-tree.css"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
    render(<><style>{styles}</style><BotSidebarTree {...props} onOpenNewBlankBot={vi.fn()} /></>);
    const trigger = button("新建 Bot 或群聊");
    const buttonRect = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 216, 24, 24));
    vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 156, 112));

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "新建 Bot 或群聊" });
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveStyle({ position: "fixed", left: "8px", top: "100px", overflowY: "auto" });

    buttonRect.mockReturnValue(new DOMRect(296, 12, 24, 24));
    fireEvent.resize(window);
    expect(menu).toHaveStyle({ left: "156px", top: "40px" });
    fireEvent.pointerDown(within(menu).getByRole("menuitem", { name: "空白 Bot" }));
    fireEvent.pointerDown(trigger);
    expect(menu).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(menu).not.toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("filters through toolbar search, unfolds matching Bots, and restores their previous folds on clear", async () => {
    const { props, invoke } = setup();
    render(<BotSidebarTree {...props} />);
    fireEvent.click(button("搜索 Bots"));
    const search = screen.getByRole("searchbox");
    expect(search).toHaveFocus();
    expect(invoke).not.toHaveBeenCalled();

    fireEvent.change(search, { target: { value: " 构建助手 " } });
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("treeitem", { name: reviewer.name })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: group.name })).toBeNull();
    await screen.findByRole("treeitem", { name: thread.title });
    fireEvent.change(search, { target: { value: group.name } });
    expect(screen.getAllByRole("treeitem")).toEqual([item(group.name)]);
    await waitFor(() => expect(invoke.mock.calls.map(([, input]) => (input as TreeRequest).query)).toEqual([
      builder.name, builder.name, group.name, group.name,
    ]));

    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(button("搜索 Bots")).toHaveFocus();
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "false");
    expect(item(reviewer.name)).toBeInTheDocument();
  });

  it("debounces search and finds new threads and older workers through Core with a folded, cached Bot", async () => {
    const newerThread = chat("thread-new", "新建任务", { parentId: direct.id });
    const older = { ...worker, key: "older", title: "老版本异常", state: "done" as const, settledAt: fiveMinutesAgo };
    const { props, invoke } = setup(({ botId, query }) => {
      if (botId !== builder.id) return { chats: [], matches: [] };
      if (query === newerThread.title) return { chats: [newerThread], matches: [{ chatId: newerThread.chatId, workerKeys: null }] };
      if (query === older.title) return {
        chats: [{ ...home, running: [], runningTotal: 0, finished: [older], finishedTotal: 12 }],
        matches: [{ chatId: home.chatId, workerKeys: [older.key] }],
      };
      return { chats: [home, thread], ...(query ? { matches: [] } : {}) };
    });
    const { rerender } = render(<BotSidebarTree {...props} />);
    fireEvent.click(button("展开 构建助手"));
    await screen.findByRole("treeitem", { name: thread.title });
    fireEvent.click(button("收起 构建助手"));
    invoke.mockClear();

    rerender(<BotSidebarTree {...props} searchQuery="新建" />);
    rerender(<BotSidebarTree {...props} searchQuery={newerThread.title} />);
    expect(invoke).not.toHaveBeenCalled();
    expect(await screen.findByRole("treeitem", { name: newerThread.title })).toBeInTheDocument();
    expect(invoke.mock.calls).toEqual([
      [botViewChannels.chatTree, { botId: builder.id, query: newerThread.title }],
      [botViewChannels.chatTree, { botId: reviewer.id, query: newerThread.title }],
    ]);
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "true");
    expect(screen.queryByRole("treeitem", { name: reviewer.name })).toBeNull();
    expect(screen.queryByRole("treeitem", { name: thread.title })).toBeNull();

    rerender(<BotSidebarTree {...props} searchQuery={older.title} />);
    expect(screen.queryByRole("treeitem", { name: newerThread.title })).toBeNull();
    expect(await screen.findByRole("button", { name: older.title })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载更多历史记录" })).toBeNull();
    rerender(<BotSidebarTree {...props} searchQuery="未命中" />);
    await screen.findByText("没有匹配的 Bot 或对话");
    expect(screen.queryAllByRole("treeitem")).toHaveLength(0);

    rerender(<BotSidebarTree {...props} />);
    fireEvent.click(button("展开 构建助手"));
    expect(button(thread.title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: older.title })).toBeNull();
    expect(invoke.mock.calls.every(([, input]) => Boolean((input as TreeRequest).query))).toBe(true);
  });

  it("refreshes invalidated Bots on demand, including a cached Bot that was folded", async () => {
    let title = "旧任务";
    const { props, invoke } = setup(({ botId }) => ({ chats: [chat(`${botId}-thread`, title)] }));
    const { rerender } = render(<BotSidebarTree {...props} />);
    fireEvent.click(button("展开 评审助手"));
    await screen.findByRole("button", { name: title });
    fireEvent.click(button("收起 评审助手"));
    fireEvent.click(button("展开 构建助手"));
    await screen.findByRole("button", { name: title });

    title = "新任务";
    rerender(<BotSidebarTree {...props} refreshByBot={new Map([[builder.id, 1], [reviewer.id, 1]])} />);
    await screen.findByRole("button", { name: title });
    expect(invoke.mock.calls).toEqual([
      [botViewChannels.chatTree, { botId: reviewer.id }],
      [botViewChannels.chatTree, { botId: builder.id }],
      [botViewChannels.chatTree, { botId: builder.id }],
    ]);
    fireEvent.click(button("展开 评审助手"));
    await waitFor(() => expect(screen.getAllByRole("button", { name: title })).toHaveLength(2));
    expect(invoke).toHaveBeenLastCalledWith(botViewChannels.chatTree, { botId: reviewer.id });
  });

  it("allows one read per Bot and coalesces invalidations that arrive during it", async () => {
    let finishFirst: (tree: BotChatTreeRead) => void = () => undefined;
    const first = new Promise<BotChatTreeRead>((resolve) => { finishFirst = resolve; });
    let reads = 0;
    const { props, invoke } = setup(() => ++reads === 1 ? first : { chats: [chat(thread.chatId, "最新任务")] });
    const { rerender } = render(<BotSidebarTree {...props} />);
    fireEvent.click(button("展开 构建助手"));
    rerender(<BotSidebarTree {...props} refreshByBot={new Map([[builder.id, 1]])} />);
    rerender(<BotSidebarTree {...props} refreshByBot={new Map([[builder.id, 2]])} />);
    expect(invoke).toHaveBeenCalledTimes(1);
    await act(async () => { finishFirst({ chats: [chat(thread.chatId, "过期任务")] }); });
    expect(await screen.findByText("最新任务")).toBeInTheDocument();
    expect(screen.queryByText("过期任务")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("shows the Bot's aggregate state and the main chat's own state", async () => {
    const { props } = setup(() => ({
      chats: [{ ...home, running: [], runningTotal: 0 }, thread],
    }));
    render(<BotSidebarTree {...props} statusOf={(entry) => entry.id === direct.id ? { tone: "running", label: "工作中" } : undefined} />);
    fireEvent.click(button("展开 构建助手"));
    await screen.findByRole("button", { name: worker.title });
    expect(button(builder.name)).toHaveAttribute("aria-description", expect.stringContaining("工作中"));
    expect(button("主聊天")).toHaveAttribute("aria-description", expect.stringContaining("空闲"));
    expect(button("主聊天")).not.toHaveAttribute("aria-description", expect.stringContaining("工作中"));
  });

  it("loads finished history using the existing worker cursor and removes the action at the end", async () => {
    const newest = { ...worker, key: "newest", title: "近期任务", state: "done" as const, settledAt: now };
    const older = { ...worker, key: "older", title: "历史任务", state: "failed" as const, settledAt: fiveMinutesAgo };
    const finished = { ...thread, running: [], runningTotal: 0, finished: [newest], finishedTotal: 2 };
    const { props, invoke } = setup(({ chatId }) => ({ chats: [chatId ? { ...finished, finished: [older] } : finished] }));
    render(<BotSidebarTree {...props} />);
    fireEvent.click(button("展开 构建助手"));
    fireEvent.click(await screen.findByRole("button", { name: `展开 ${thread.title}` }));
    const more = button("加载更多历史记录");
    act(() => more.focus());
    fireEvent.click(more);
    expect(await screen.findByRole("button", { name: older.title })).toBeInTheDocument();
    expect(button(older.title)).toHaveAttribute("aria-description", "Codex · 失败");
    expect(invoke).toHaveBeenLastCalledWith(botViewChannels.chatTree, { botId: builder.id, chatId: thread.chatId, finishedAfter: { at: now, key: newest.key } });
    expect(button(newest.title)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "加载更多历史记录" })).toBeNull();
    expect(button(thread.title)).toHaveFocus();
  });

  it("navigates and expands by keyboard and can collapse all or filter groups from the toolbar", async () => {
    const { props, onSelectConversation } = setup();
    render(<BotSidebarTree {...props} />);
    expect(button(group.name)).toHaveAttribute("tabindex", "0");
    act(() => button(group.name).focus());
    fireEvent.keyDown(button(group.name), { key: "ArrowDown" });
    expect(button(builder.name)).toHaveFocus();
    fireEvent.keyDown(button(builder.name), { key: "ArrowRight" });
    fireEvent.keyDown(button(builder.name), { key: "ArrowRight" });
    expect(button("主聊天")).toHaveFocus();
    fireEvent.keyDown(button("主聊天"), { key: "ArrowLeft" });
    expect(button(builder.name)).toHaveFocus();
    expect(onSelectConversation).not.toHaveBeenCalled();
    await screen.findByRole("treeitem", { name: thread.title });

    fireEvent.click(button("筛选和折叠 Bot"));
    fireEvent.click(screen.getByRole("menuitem", { name: "收起全部 Bot" }));
    expect(item(builder.name)).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button("筛选和折叠 Bot"));
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "隐藏群聊" }));
    expect(screen.queryByRole("treeitem", { name: group.name })).toBeNull();

    fireEvent.click(button("Bots"));
    expect(button("Bots")).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("tree")).toBeNull();
  });
});
