// @vitest-environment jsdom
import { cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import type { ApprovalRecord, ExecutionRecord } from "../../../shared/execution-contracts";
import { BotWorkspace } from "./BotWorkspace";
import { boundedTaskContext, readTextFile } from "./attachments";
import { RichText, RuntimeCenterDialog, ScheduleDialog } from "./ExecutionViews";
import { localBotClient } from "./local-bot-client.test-support";
import { resetToasts, Toaster } from "../Toasts";

/** Core answered: the conversation list shows the default conversation. */
const workspaceLoaded = (): Promise<void> => waitFor(() => expect(document.querySelector(".bot-conversation")).not.toBeNull());

// These views are heavy; under a full parallel run the default 1 s wait is too short.
configure({ asyncUtilTimeout: 5_000 });

const hosts: HostSnapshot[] = [{
  host: { id: "h1", displayName: "host-a", address: "10.0.0.1", sshPort: 22, username: "root", authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "" },
  runtimeState: "online",
  sessions: [
    { id: "s1", provider: "tmux", hostId: "h1", remoteSessionId: "build-demo", runtimeState: "idle", agentType: "codex", hookState: { paneId: "%1", state: "idle", seq: 3 } },
    { id: "s2", provider: "shell", hostId: "h1", remoteSessionId: "shell:1", runtimeState: "ready" },
  ],
}];

function execution(overrides: Partial<ExecutionRecord>): ExecutionRecord {
  return {
    id: "e1", botId: "personal-assistant", conversationId: "", hostId: "h1", target: "build-demo", sessionId: "s1",
    goal: "跑通 TPC-DI", state: "running", acceptance: [], rounds: 2, maxRounds: 30, deadlineAt: "", createdAt: "", updatedAt: "",
    ...overrides,
  };
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) });
});

afterEach(() => {
  cleanup();
  resetToasts();
  vi.unstubAllGlobals();
});

describe("Bot execution UI", () => {
  it("picks tmux sessions to take over and sends the goal as a new execution", async () => {
    const create = vi.fn(() => []);
    const client = localBotClient(undefined, { "execution:create": create, "tmux:list": () => [{ name: "build-demo", windows: 1, attachedClients: 1 }] });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();

    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = screen.getByRole("dialog", { name: "选择要接管的会话" });
    // A plain shell connection is listed but cannot be picked.
    expect((within(picker).getByLabelText("host-a shell:1") as HTMLInputElement).disabled).toBe(true);
    expect(within(picker).getByText("普通 shell 连接，Bot 只能接管 tmux 或后台进程会话")).toBeTruthy();
    fireEvent.click(within(picker).getByLabelText("host-a build-demo"));
    fireEvent.click(within(picker).getByRole("button", { name: "选择" }));

    expect(await screen.findByText(/接管 host-a \/ build-demo/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "把 TPC-DI 跑通" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });

    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]).toEqual([expect.objectContaining({ mode: "chat", goal: "把 TPC-DI 跑通", targets: [{ hostId: "h1", sessionId: "s1" }] })]);
    expect(screen.getByText(/接管 host-a/)).toBeTruthy();
    expect(client.repository.getConversation(client.repository.snapshot().conversations[0].id)?.linkedTargets).toEqual([{ hostId: "h1", sessionId: "s1" }]);
  });

  it("lists tmux sessions running on the host and adds a picked one as a connection first", async () => {
    const create = vi.fn(() => []);
    const added = { id: "s9", provider: "tmux" as const, hostId: "h1", remoteSessionId: "fresh", tmuxPane: "fresh", runtimeState: "ready" as const };
    const sessionCreate = vi.fn(() => ({ hosts: [{ ...hosts[0], sessions: [...hosts[0].sessions, added] }] }));
    const client = localBotClient(undefined, {
      "execution:create": create,
      "tmux:list": () => [{ name: "build-demo", windows: 1, attachedClients: 1 }, { name: "fresh", windows: 1, attachedClients: 0 }],
      "session:create": sessionCreate,
    });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = screen.getByRole("dialog", { name: "选择要接管的会话" });
    // The already-added tmux connection is not listed twice.
    fireEvent.click(await within(picker).findByLabelText("host-a fresh"));
    expect(within(picker).getAllByText("build-demo")).toHaveLength(1);
    fireEvent.click(within(picker).getByRole("button", { name: "选择" }));
    expect(await screen.findByText(/接管 host-a \/ fresh/)).toBeTruthy();
    expect(sessionCreate).toHaveBeenCalledWith({ hostId: "h1", kind: "tmux", name: "fresh", tmuxTarget: "fresh" });

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "继续" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(create).toHaveBeenCalledOnce());
    expect(create.mock.calls[0]).toEqual([expect.objectContaining({ targets: [{ hostId: "h1", sessionId: "s9" }] })]);
  });

  it("keeps a session added before a later one failed, and does not add it twice on retry", async () => {
    const create = vi.fn(() => []);
    const added = (name: string, id: string) => ({ id, provider: "tmux" as const, hostId: "h1", remoteSessionId: name, tmuxPane: name, runtimeState: "ready" as const });
    let failSecond = true;
    const sessionCreate = vi.fn((payload: { name: string }) => {
      if (payload.name === "second" && failSecond) {
        failSecond = false;
        throw new Error("连接断开");
      }
      return { hosts: [{ ...hosts[0], sessions: [...hosts[0].sessions, added("first", "s-first"), added("second", "s-second")] }] };
    });
    const client = localBotClient(undefined, {
      "execution:create": create,
      "tmux:list": () => [{ name: "first", windows: 1, attachedClients: 0 }, { name: "second", windows: 1, attachedClients: 0 }],
      "session:create": sessionCreate as never,
    });
    const { rerender } = render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = screen.getByRole("dialog", { name: "选择要接管的会话" });
    fireEvent.click(await within(picker).findByLabelText("host-a first"));
    fireEvent.click(within(picker).getByLabelText("host-a second"));
    fireEvent.click(within(picker).getByRole("button", { name: "选择 2 个会话" }));
    expect(await within(picker).findByText("连接断开")).toBeTruthy();
    // App now lists "first" as a connection (the snapshot broadcast after session:create).
    rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[{ ...hosts[0], sessions: [...hosts[0].sessions, added("first", "s-first")] }]} client={client} />);
    expect((within(picker).getByLabelText("host-a first") as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(picker).getByRole("button", { name: "选择 2 个会话" }));
    expect(await screen.findByText(/接管 host-a \/ second/)).toBeTruthy();
    expect(screen.getByText(/接管 host-a \/ first/)).toBeTruthy();
    expect(sessionCreate.mock.calls.filter(([payload]) => payload.name === "first")).toHaveLength(1);
  });

  it("says why a host's tmux sessions could not be listed", async () => {
    const client = localBotClient(undefined, { "tmux:list": () => { throw new Error("Error invoking remote method 'tmux:list': Error: 连接超时"); } });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    expect(await screen.findByText("读取 host-a 的 tmux 会话失败：连接超时")).toBeTruthy();
  });

  it("shows that a Bot is replying, and its status colour, until the reply arrives", async () => {
    let replying: Array<{ conversationId: string; botId: string }> = [];
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, replying }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    const header = document.querySelector(".bot-chat__header .bot-status-dot")!;
    expect(header.className).toContain("bot-status-dot--idle");
    expect(screen.getByText(/空闲 ·/)).toBeTruthy();
    expect(document.querySelector(".bot-conversation .bot-status-dot--idle")).toBeTruthy();

    replying = [{ conversationId, botId: "personal-assistant" }];
    client.repository.appendMessage({ conversationId, sender: "me", text: "你好" });
    expect(await screen.findByText("正在回复…")).toBeTruthy();
    // Like the replies themselves: no bubble, a quiet line under the sender.
    expect(screen.getByText("正在回复…").closest(".bot-message")!.className).toContain("bot-message--doc");
    // What was there before the conversation opened shows at once.
    expect(document.querySelector(".bot-message--fresh")).toBeNull();
    expect(document.querySelector(".bot-chat__header .bot-status-dot")!.className).toContain("bot-status-dot--replying");
    expect(screen.getByText(/正在回复 ·/)).toBeTruthy();

    replying = [];
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "你好！" });
    await waitFor(() => expect(screen.queryByText("正在回复…")).toBeNull());
    expect(document.querySelector(".bot-chat__header .bot-status-dot")!.className).toContain("bot-status-dot--idle");
    // The reply that just arrived is revealed block by block.
    const reply = [...document.querySelectorAll(".bot-message")].find((message) => message.textContent?.includes("你好！"));
    expect(reply?.className).toContain("bot-message--fresh");
  });

  it("does not fade a reply in again after going to another conversation and back", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    const other = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation.id;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", conversationId);
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    // The open conversation's messages have loaded; what arrives now is new.
    await waitFor(() => expect(document.querySelector(".bot-markdown")).not.toBeNull());
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "刚到的回复" });
    // The sidebar previews the same text; look in the conversation itself.
    const reply = (): HTMLElement | undefined => [...document.querySelectorAll<HTMLElement>(".bot-messages .bot-message")].find((message) => message.textContent?.includes("刚到的回复"));
    await waitFor(() => expect(reply()?.className).toContain("bot-message--fresh"));

    const row = (id: string) => document.querySelector<HTMLElement>(`[data-conversation-id="${id}"]`)!;
    fireEvent.click(row(other));
    await waitFor(() => expect(reply()).toBeUndefined());
    fireEvent.click(row(conversationId));
    await waitFor(() => expect(reply()).toBeDefined());
    expect(reply()!.className).not.toContain("bot-message--fresh");
  });

  it("keeps the chat where the user scrolled up to read, until they jump back or send", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    try {
      render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
      await workspaceLoaded();
      // The conversation opens at its end first.
      await waitFor(() => expect(scrolled).toHaveBeenCalled());
      const list = document.querySelector(".bot-messages") as HTMLElement;
      const at = (top: number): void => {
        Object.defineProperties(list, { scrollHeight: { value: 2_000, configurable: true }, clientHeight: { value: 500, configurable: true } });
        list.scrollTop = top;
        fireEvent.scroll(list);
      };
      at(600);
      scrolled.mockClear();
      client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "第一段输出" });
      await waitFor(() => expect(list.textContent).toContain("第一段输出"));
      expect(scrolled).not.toHaveBeenCalled();
      fireEvent.click(await screen.findByRole("button", { name: "↓ 回到最新" }));
      expect(scrolled).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("button", { name: "↓ 回到最新" })).toBeNull();

      // At the bottom it follows again; a message the user sends always goes to the end.
      at(1_480);
      scrolled.mockClear();
      client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "第二段输出" });
      await waitFor(() => expect(scrolled).toHaveBeenCalled());
      at(100);
      scrolled.mockClear();
      client.repository.appendMessage({ conversationId, sender: "me", text: "我发的" });
      await waitFor(() => expect(scrolled).toHaveBeenCalled());
      // Sending from further up goes to the end even when a receipt lands with the message, as Core writes it.
      at(100);
      scrolled.mockClear();
      client.sendMessage = (input) => Promise.resolve().then(() => {
        const sent = client.repository.appendMessage({ conversationId: input.conversationId, clientMessageId: input.clientMessageId, sender: "me", text: input.text }).message;
        client.repository.appendMessage({ conversationId: input.conversationId, sender: "system", text: "收到，准备接管会话" });
        return sent;
      });
      fireEvent.change(screen.getByLabelText("消息"), { target: { value: "帮我修复测试" } });
      fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
      await waitFor(() => expect(list.textContent).toContain("收到，准备接管会话"));
      expect(scrolled).toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "↓ 回到最新" })).toBeNull();
      // What follows the user's message, read from further up, stays put.
      at(100);
      scrolled.mockClear();
      client.repository.appendMessage({ conversationId, sender: "system", text: "Agent 进度：读文件" });
      await waitFor(() => expect(list.textContent).toContain("Agent 进度：读文件"));
      expect(scrolled).not.toHaveBeenCalled();

      // Switching to another conversation jumps directly to the bottom and stays pinned if height grows before the queued scroll event.
      const other = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation.id;
      client.repository.appendMessage({ conversationId: other, sender: "bot", text: "另一个会话的最新消息" });
      await waitFor(() => expect(document.querySelector(`[data-conversation-id="${other}"]`)).toBeTruthy());
      let listHeight = 3_000;
      Object.defineProperties(list, {
        scrollHeight: { get: () => listHeight, configurable: true },
        clientHeight: { value: 500, configurable: true },
      });
      list.scrollTop = 0;
      fireEvent.click(document.querySelector<HTMLElement>(`[data-conversation-id="${other}"]`)!);
      await waitFor(() => expect(list.textContent).toContain("另一个会话的最新消息"));
      expect(list.scrollTop).toBe(3_000);
      listHeight = 3_600;
      fireEvent.scroll(list);
      expect(list.scrollTop).toBe(3_600);
      expect(screen.queryByRole("button", { name: "↓ 回到最新" })).toBeNull();
    } finally {
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it("closes the takeover picker on a click outside it", async () => {
    const client = localBotClient(undefined, { "tmux:list": () => [] });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = screen.getByRole("dialog", { name: "选择要接管的会话" });
    fireEvent.mouseDown(picker);
    expect(screen.getByRole("dialog", { name: "选择要接管的会话" })).toBeTruthy();
    fireEvent.mouseDown(picker.parentElement!);
    expect(screen.queryByRole("dialog", { name: "选择要接管的会话" })).toBeNull();
  });

  it("links several tasks as threads of their own and switches between them in one conversation", async () => {
    const tasks = [
      { id: "t1", title: "修复导入", description: "CSV 导入报错", stage: "develop", priority: "medium", checklist: [], createdAt: "", updatedAt: "" },
      { id: "t2", title: "补文档", stage: "develop", priority: "low", checklist: [], createdAt: "", updatedAt: "" },
      { id: "t3", title: "早就做完", stage: "develop", priority: "low", checklist: [], completed: true, createdAt: "", updatedAt: "" },
    ] as never[];
    const stages = [{ id: "develop", labelZh: "开发" }] as never[];
    const client = localBotClient(undefined, { "tmux:list": () => [] }, undefined, { t1: "修复导入", t2: "补文档" });
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    render(<BotWorkspace tasks={tasks} stages={stages} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /关联任务/ }));
    const dialog = screen.getByRole("dialog", { name: "关联任务" });
    // Finished tasks are not offered.
    expect(within(dialog).queryByText("早就做完")).toBeNull();
    fireEvent.click(within(dialog).getByLabelText(/修复导入/));
    fireEvent.click(within(dialog).getByLabelText(/补文档/));
    fireEvent.click(within(dialog).getByRole("button", { name: "关联 2 个任务" }));
    await waitFor(() => expect(client.repository.threads(conversationId).map((thread) => thread.title)).toEqual(["修复导入", "补文档"]));
    // Linking did not post the tasks into the conversation's own chat.
    expect(client.repository.messages(conversationId).some((message) => message.text.includes("看板任务"))).toBe(false);

    // The bar opened; its list has the conversation itself and both tasks.
    fireEvent.click(await screen.findByRole("button", { name: /关联任务/, expanded: false }));
    const list = screen.getByRole("listbox", { name: "关联任务" });
    expect(within(list).getAllByRole("option").map((option) => option.querySelector(".bot-thread-row__title")?.textContent)).toEqual(["主对话", "修复导入", "补文档"]);
    const current = (): string | null | undefined => document.querySelector(".bot-thread-focus__label")?.textContent?.replace(/^任务「(.*)」$/u, "$1");
    fireEvent.click(within(list).getByRole("option", { name: /补文档/ }));
    expect(await screen.findByText("已关联看板任务「补文档」。在这里说要做什么，Bot 会按这个任务来做。")).toBeTruthy();
    // Still one conversation: the header stays, the task unfolds at the end and the other one stays folded.
    expect(current()).toBe("补文档");
    expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe("个人助手");
    expect([...document.querySelectorAll(".bot-thread-card strong")].map((node) => node.textContent)).toEqual(["修复导入"]);
    // What the user types goes to the current task.
    const [fixThread, docsThread] = client.repository.threads(conversationId);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "顺便补上 API 部分" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(client.repository.messages(docsThread.id).some((message) => message.text === "顺便补上 API 部分")).toBe(true));
    expect(client.repository.messages(conversationId).some((message) => message.text === "顺便补上 API 部分")).toBe(false);
    expect(client.repository.messages(fixThread.id).some((message) => message.text === "顺便补上 API 部分")).toBe(false);

    // 修复导入 finishes: it joins the queue, and 下一个任务 goes there.
    const [fix] = client.repository.threads(conversationId);
    client.repository.appendMessage({ conversationId: fix.id, sender: "system", text: "改完了，测试通过。", meta: { kind: "report", executionId: "e1" } });
    fireEvent.click(await screen.findByRole("button", { name: /下一个任务\s*1 待审/ }));
    expect(await screen.findByText("改完了，测试通过。")).toBeTruthy();
    expect(screen.getByText("等你审核")).toBeTruthy();
    await waitFor(() => expect(client.repository.thread(fix.id)?.readAt).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "收尾" }));
    await waitFor(() => expect(client.repository.thread(fix.id)?.reviewState).toBe("closed"));
    await waitFor(() => expect(document.querySelector(".bot-thread-chip--state")?.textContent).toBe("已收尾"));
    // A toast confirms it, then leaves on its own.
    render(<Toaster label="通知" dismissLabel="好" />);
    expect(screen.getByRole("region", { name: "通知" }).textContent).toContain("「修复导入」已收尾");

    // Shortcuts work outside the composer: T opens the list, Escape closes it; 上一个任务 goes back.
    fireEvent.keyDown(document.body, { key: "t" });
    expect(screen.getByRole("listbox", { name: "关联任务" })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "关联任务" })).toBeNull();
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "t" });
    expect(screen.queryByRole("listbox", { name: "关联任务" })).toBeNull();
    fireEvent.keyDown(document.body, { key: " ", shiftKey: true });
    await waitFor(() => expect(current()).toBe("补文档"));
    // A folded task's card switches to it; 主对话 in the list goes back to the conversation.
    expect(screen.getByLabelText("消息").getAttribute("placeholder")).toBe("发给任务「补文档」");
    fireEvent.click(screen.getByRole("button", { name: /修复导入/ }));
    await waitFor(() => expect(current()).toBe("修复导入"));
    fireEvent.click(screen.getByRole("button", { name: /关联任务/ }));
    fireEvent.click(within(screen.getByRole("listbox", { name: "关联任务" })).getByRole("option", { name: /主对话/ }));
    await waitFor(() => expect(current()).toBeUndefined());
    // The sidebar opens the conversation with no task current.
    fireEvent.keyDown(document.body, { key: " ", shiftKey: true });
    await waitFor(() => expect(current()).toBe("修复导入"));
    fireEvent.click(document.querySelector(".bot-conversation")!);
    await waitFor(() => expect(current()).toBeUndefined());

    // A task can be unlinked from the list after confirming; 保留 backs out, and 主对话 has no ×.
    fireEvent.click(screen.getByRole("button", { name: /关联任务/ }));
    const linked = screen.getByRole("listbox", { name: "关联任务" });
    expect(within(linked).queryByRole("button", { name: /取消关联「主对话」/ })).toBeNull();
    fireEvent.click(within(linked).getByRole("button", { name: "取消关联「补文档」" }));
    fireEvent.click(within(screen.getByRole("alertdialog", { name: "取消关联「补文档」" })).getByRole("button", { name: "保留" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(within(linked).getByRole("button", { name: "取消关联「补文档」" }));
    expect(screen.getByRole("alertdialog").textContent).toContain("看板任务卡和 worktree 保留");
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "取消关联" }));
    await waitFor(() => expect(client.repository.threads(conversationId).map((thread) => thread.title)).toEqual(["修复导入"]));
    await waitFor(() => expect(within(screen.getByRole("listbox", { name: "关联任务" })).getAllByRole("option")).toHaveLength(2));
  });

  it("links every open task of a column, and refuses a column bigger than the room left", async () => {
    const tasks = [
      ...Array.from({ length: 3 }, (_, index) => ({ id: `d${index}`, title: `开发${index}`, stage: "develop", priority: "medium", checklist: [], createdAt: "", updatedAt: "", ...(index === 2 ? { completed: true } : {}) })),
      ...Array.from({ length: 60 }, (_, index) => ({ id: `h${index}`, title: `大列${index}`, stage: "huge", priority: "low", checklist: [], createdAt: "", updatedAt: "" })),
    ] as never[];
    const link = vi.fn(() => []);
    const client = localBotClient(undefined, { "bot:link-tasks": link });
    client.repository.initialize(null);
    render(<BotWorkspace tasks={tasks} stages={[{ id: "develop", labelZh: "开发" }, { id: "huge", labelZh: "大列" }] as never[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /关联整列/ }));
    const dialog = screen.getByRole("dialog", { name: "关联整列" });
    expect((within(dialog).getByText(/超过还能关联的 50 个/).closest("button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(dialog).getByText("关联 2 个任务"));
    await waitFor(() => expect(link).toHaveBeenCalledWith({ conversationId: client.repository.snapshot().conversations[0].id, taskIds: ["d0", "d1"] }));
  });

  it("attaches text files as removable chips the Bot reads, and refuses other binary files", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    const { container } = render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
    const pick = (...files: File[]) => fireEvent.change(input, { target: { files } });
    pick(
      new File(["错误：连接超时\nretry 3"], "server.log", { type: "text/plain" }),
      new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0, 0, 0])], "spec.pdf", { type: "application/pdf" }),
    );
    expect(await screen.findByRole("button", { name: "去掉文件 server.log" })).toBeTruthy();
    expect(screen.getByText(/“spec.pdf”：不是文本或图片/)).toBeTruthy();
    // Two different files that share name, size and time are both attached.
    pick(new File(["a"], "same.txt", { lastModified: 1 }), new File(["b"], "same.txt", { lastModified: 1 }));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "去掉文件 same.txt" })).toHaveLength(2));
    for (const button of screen.getAllByRole("button", { name: "去掉文件 same.txt" })) fireEvent.click(button);
    pick(new File(["x"], "other.md"));
    fireEvent.click(await screen.findByRole("button", { name: "去掉文件 other.md" }));
    expect(screen.queryByRole("button", { name: "去掉文件 other.md" })).toBeNull();
    // Nothing goes into the chat until the message is sent.
    expect(client.repository.messages(conversationId).some((message) => message.text.includes("已添加文件"))).toBe(false);

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "看下日志" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(client.repository.messages(conversationId).at(-1)?.meta).toMatchObject({ kind: "attachments", items: [{ kind: "file", label: "server.log", context: "错误：连接超时\nretry 3" }] }));
    expect(await screen.findByText("文件 · server.log")).toBeTruthy();
  });

  it("reads files picked in a row against one budget and sends only after they are read", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    const { container } = render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "看这两个" } });
    // Two picks before the first read finishes, each nearly the whole budget.
    fireEvent.change(input, { target: { files: [new File(["a".repeat(15_000)], "one.log")] } });
    fireEvent.change(input, { target: { files: [new File(["b".repeat(15_000)], "two.log")] } });
    // Sending now would leave the files out: it waits.
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    expect(client.repository.messages(conversationId).some((message) => message.text === "看这两个")).toBe(false);
    expect(await screen.findByRole("button", { name: "去掉文件 one.log" })).toBeTruthy();
    await waitFor(() => expect(screen.getByRole("button", { name: "发送消息" })).toHaveProperty("disabled", false));
    expect(screen.getByRole("button", { name: "去掉文件 two.log" })).toBeTruthy();
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(client.repository.messages(conversationId).at(-1)?.meta?.kind).toBe("attachments"));
    // The second read saw the first file's chip: it got only what was left, so the message stays in budget.
    const items = (client.repository.messages(conversationId).at(-1)?.meta as { items: Array<{ label: string; context: string }> }).items;
    expect(items.map((item) => item.label)).toEqual(["one.log", "two.log"]);
    expect(items[1].context).toContain("后面的内容已截断");
    expect(items.reduce((total, item) => total + item.context.length, 0)).toBeLessThanOrEqual(16_000);
  });

  it("shows what the user typed as typed, and only Bot replies as Markdown", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    client.repository.appendMessage({ conversationId, sender: "me", text: "1. ccc\n1\n**不加粗**" });
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "1. 第一\n2. **第二**" });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    const mine = await screen.findByText(/\*\*不加粗\*\*/);
    expect(mine.closest(".bot-message__bubble")?.textContent).toBe("1. ccc\n1\n**不加粗**");
    expect(mine.closest(".bot-message")?.querySelector("ol, strong")).toBeNull();
    expect(screen.getByText("第二").tagName).toBe("STRONG");
  });

  it("renders a collapsed turn_receipt card with expandable tool activity and falls back when execution is absent", async () => {
    const executions: ExecutionRecord[] = [];
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, executions }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    executions.push(execution({
      id: "exec-silent",
      mode: "chat",
      botId: "personal-assistant",
      conversationId,
      agent: "codex",
      target: "Codex · demo-repo",
      state: "done",
      activities: [
        { seq: 1, at: "2026-12-18T06:57:39.000Z", event: "tool_completed", kind: "tool", callId: "c1", tool: "item_show", summary: "调用 item_show", detail: "item_show #3", status: "done" },
        { seq: 2, at: "2026-12-18T06:57:51.000Z", event: "tool_completed", kind: "tool", callId: "c2", tool: "github.search_prs", summary: "调用 github.search_prs", detail: "is:open is:pr", status: "done" },
      ],
    }));
    client.repository.appendMessage({
      conversationId,
      sender: "system",
      text: "已完成 · 无最终回复",
      meta: { kind: "turn_receipt", executionId: "exec-silent", botId: "personal-assistant" },
    });
    client.repository.appendMessage({
      conversationId,
      sender: "system",
      text: "已完成 · 无最终回复",
      meta: { kind: "turn_receipt", executionId: "exec-missing", botId: "personal-assistant" },
    });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    const toggle = await screen.findByRole("button", { name: /已完成 · 无最终回复 · 2 项操作/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list", { name: "工具调用" })).toBeNull();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("调用 item_show")).toBeTruthy();
    expect(screen.getByText("调用 github.search_prs")).toBeTruthy();
    // Missing execution falls back cleanly to a plain system receipt line.
    const fallback = within(document.querySelector<HTMLElement>(".bot-messages")!).getByText("已完成 · 无最终回复");
    expect(fallback.className).toContain("bot-system-message");
  });

  it("pastes images into the composer and sends them with the message, even without text", async () => {
    const saved: Uint8Array[] = [];
    const client = localBotClient(undefined, {
      "bot:save-image": (payload) => {
        saved.push((payload as { data: Uint8Array }).data);
        return { kind: "image", id: `${String(saved.length).repeat(32)}.png`, label: "图片" };
      },
      "bot:image": () => "data:image/png;base64,iVBORw0KGgo=",
    });
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    const input = screen.getByLabelText("消息");
    const shot = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });
    fireEvent.paste(input, { clipboardData: { files: [shot] } });
    expect(await screen.findByRole("button", { name: "去掉图片 图片 1" })).toBeTruthy();
    expect([...saved[0]]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // Plain text pastes as usual.
    fireEvent.paste(input, { clipboardData: { files: [] } });
    expect(saved).toHaveLength(1);
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() => expect(client.repository.messages(conversationId).at(-1)).toMatchObject({ text: "（图片）", meta: { kind: "attachments", items: [{ kind: "image", id: `${"1".repeat(32)}.png`, label: "图片 1" }] } }));
    const thumbnail = await screen.findByRole("button", { name: "查看大图" });
    await waitFor(() => expect(thumbnail.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo="));
    fireEvent.click(thumbnail);
    expect(screen.getByRole("dialog", { name: "图片" })).toBeTruthy();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "图片" })).toBeNull();
  });

  it("frees a pasted image's preview once it is removed or sent", async () => {
    let made = 0;
    const revoked: string[] = [];
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = () => `blob:preview-${++made}`;
    URL.revokeObjectURL = (url: string) => { revoked.push(url); };
    try {
      let saved = 0;
      const client = localBotClient(undefined, {
        "bot:save-image": () => ({ kind: "image", id: `${String(++saved).repeat(32)}.png`, label: "图片" }),
        "bot:image": () => "data:image/png;base64,iVBORw0KGgo=",
      });
      client.repository.initialize(null);
      const conversationId = client.repository.snapshot().conversations[0].id;
      render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
      await workspaceLoaded();
      const input = screen.getByLabelText("消息");
      const shot = (): File => new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", { type: "image/png" });

      fireEvent.paste(input, { clipboardData: { files: [shot()] } });
      fireEvent.click(await screen.findByRole("button", { name: "去掉图片 图片 1" }));
      expect(revoked).toEqual(["blob:preview-1"]);

      fireEvent.paste(input, { clipboardData: { files: [shot()] } });
      expect(await screen.findByRole("button", { name: "去掉图片 图片 1" })).toBeTruthy();
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(client.repository.messages(conversationId).at(-1)).toMatchObject({ text: "（图片）" }));
      await waitFor(() => expect(revoked).toEqual(["blob:preview-1", "blob:preview-2"]));
    } finally {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
    }
  });

  it("stops at 50 attachments", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const { container } = render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    const input = container.querySelector<HTMLInputElement>("input[type=file]")!;
    // 51 small files: the 51st has no slot left (Core takes 50 per message).
    fireEvent.change(input, { target: { files: Array.from({ length: 51 }, (_, index) => new File(["x"], `f${index}.txt`)) } });
    expect(await screen.findByText(/“f50.txt”：这条消息附带的内容已经很多了/)).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /^去掉文件 / })).toHaveLength(50);
  });

  it("drops a pick whose tmux session disappeared from the host's refreshed list", async () => {
    let listed = [{ name: "gone", windows: 1, attachedClients: 0 }];
    const client = localBotClient(undefined, { "tmux:list": () => listed });
    const { rerender } = render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = screen.getByRole("dialog", { name: "选择要接管的会话" });
    fireEvent.click(await within(picker).findByLabelText("host-a gone"));
    expect(within(picker).getByRole("button", { name: "选择" })).toBeTruthy();
    // The host's list is asked again (its sessions changed) and no longer has it.
    listed = [];
    rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[{ ...hosts[0], host: { ...hosts[0].host, id: "h1" } }, { ...hosts[0], host: { ...hosts[0].host, id: "h3", displayName: "third" }, sessions: [] }]} client={client} />);
    await waitFor(() => expect(within(picker).queryByLabelText("host-a gone")).toBeNull());
    expect((within(picker).getByRole("button", { name: "选择" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("saves a Bot with many long-named default hosts, edited from the contact list", async () => {
    const many: HostSnapshot[] = Array.from({ length: 8 }, (_, index) => ({ ...hosts[0], host: { ...hosts[0].host, id: `h${index}`, displayName: `生产环境数据库主机名称很长的第${index}台服务器` }, sessions: [] }));
    const client = localBotClient();
    client.repository.initialize(null);
    render(<BotWorkspace tasks={[]} stages={[]} hosts={many} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 个人助手" }));
    const editor = screen.getByRole("dialog", { name: /Bot/ });
    for (const index of Array.from({ length: 8 }, (_, i) => i)) fireEvent.click(within(editor).getByLabelText(`生产环境数据库主机名称很长的第${index}台服务器`));
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getBot("personal-assistant")?.hostIds).toHaveLength(8));
    expect(client.repository.getBot("personal-assistant")?.environment).toContain("等 8 台主机");
  });

  it("does not offer a host's old tmux list while it is being read again", async () => {
    let release: (value: unknown) => void = () => undefined;
    let calls = 0;
    const client = localBotClient(undefined, {
      "tmux:list": () => {
        calls += 1;
        return calls === 1 ? [{ name: "ended", windows: 1, attachedClients: 0 }] : new Promise((resolve) => { release = resolve; });
      },
    });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    const open = () => {
      fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
      fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
      return screen.getByRole("dialog", { name: "选择要接管的会话" });
    };
    expect(await within(open()).findByLabelText("host-a ended")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择要接管的会话" })).getByRole("button", { name: "取消" }));
    const again = open();
    await waitFor(() => expect(within(again).getByText(/正在读取 host-a/)).toBeTruthy());
    expect(within(again).queryByLabelText("host-a ended")).toBeNull();
    release([]);
    await waitFor(() => expect(within(again).queryByText(/正在读取 host-a/)).toBeNull());
    expect(within(again).queryByLabelText("host-a ended")).toBeNull();
  });

  it("keeps an older Bot's environment text when only its name changes", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    client.repository.updateBot("personal-assistant", { name: "个人助手", avatar: "🧭", avatarKind: "emoji", responsibility: "r", environment: "公司内网 GPU 机器" });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
    fireEvent.click(screen.getByRole("button", { name: "编辑 个人助手" }));
    const editor = screen.getByRole("dialog", { name: /Bot/ });
    fireEvent.change(within(editor).getByDisplayValue("个人助手"), { target: { value: "助手" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getBot("personal-assistant")).toMatchObject({ name: "助手", environment: "公司内网 GPU 机器" }));
  });

  it("reads every host when the picker opens, so a pick on a hidden host is checked", async () => {
    const twoHosts: HostSnapshot[] = [...hosts, { ...hosts[0], host: { ...hosts[0].host, id: "h2", displayName: "other" }, sessions: [] }];
    const asked: string[] = [];
    const client = localBotClient(undefined, { "tmux:list": (payload) => { asked.push((payload as { hostId: string }).hostId); return []; } });
    client.repository.initialize(null);
    client.repository.updateBot("personal-assistant", { name: "个人助手", avatar: "🧭", avatarKind: "emoji", responsibility: "r", environment: "host-a", hostIds: ["h1"] });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={twoHosts} client={client} />);
    await workspaceLoaded();
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    await waitFor(() => expect(asked.sort()).toEqual(["h1", "h2"]));
  });

  it("sets thinking depth and permission mode for the conversation", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    await screen.findByRole("button", { name: "思考深度" });
    fireEvent.click(screen.getByRole("button", { name: "思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    await waitFor(() => expect(client.repository.getConversation(conversationId)).toMatchObject({ reasoningEffort: "high" }));
    fireEvent.click(screen.getByRole("button", { name: "权限模式" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /^自动/ }));
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Claude Sonnet" }));
    await waitFor(() => expect(client.repository.getConversation(conversationId)).toMatchObject({ reasoningEffort: "auto", approvalLevel: "auto", brainProvider: "claude", brainModel: "sonnet" }));
    fireEvent.click(screen.getByRole("button", { name: "思考深度" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    await waitFor(() => expect(client.repository.getConversation(conversationId)).toMatchObject({ reasoningEffort: "high", approvalLevel: "auto", brainProvider: "claude", brainModel: "sonnet" }));
  });

  it("edits a Bot from the sidebar, including its default hosts, which scope the takeover picker", async () => {
    const twoHosts: HostSnapshot[] = [...hosts, { ...hosts[0], host: { ...hosts[0].host, id: "h2", displayName: "other" }, sessions: [{ ...hosts[0].sessions[0], id: "s9", hostId: "h2", remoteSessionId: "far" }] }];
    const client = localBotClient(undefined, { "tmux:list": () => [] });
    client.repository.initialize(null);
    render(<BotWorkspace tasks={[]} stages={[]} hosts={twoHosts} client={client} />);
    await workspaceLoaded();
    const entry = screen.getAllByRole("button").find((button) => button.className.includes("bot-conversation") && button.textContent?.includes("个人助手"))!;
    fireEvent.contextMenu(entry);
    fireEvent.click(screen.getByRole("menuitem", { name: /编辑 Bot 资料/ }));
    const editor = screen.getByRole("dialog", { name: /Bot/ });
    fireEvent.change(within(editor).getByDisplayValue("个人助手"), { target: { value: "助手二号" } });
    fireEvent.click(within(editor).getByLabelText("host-a"));
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getBot("personal-assistant")).toMatchObject({ name: "助手二号", hostIds: ["h1"], environment: "host-a" }));

    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = screen.getByRole("dialog", { name: "选择要接管的会话" });
    expect(within(picker).queryByLabelText("other far")).toBeNull();
    fireEvent.click(within(picker).getByRole("button", { name: "全部主机" }));
    expect(within(picker).getByLabelText("other far")).toBeTruthy();
    // Picks on both hosts survive switching back to the default hosts.
    fireEvent.click(within(picker).getByLabelText("other far"));
    fireEvent.click(within(picker).getByLabelText("host-a build-demo"));
    fireEvent.click(within(picker).getByRole("button", { name: /只看/ }));
    expect(within(picker).getByText(/另有 1 个已选的会话/)).toBeTruthy();
    fireEvent.click(within(picker).getByRole("button", { name: "选择 2 个会话" }));
    expect(await screen.findByText(/接管 other \/ far/)).toBeTruthy();
    expect(screen.getByText(/接管 host-a \/ build-demo/)).toBeTruthy();

    // Reopening with only the default host shown keeps the earlier pick on the other host.
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const again = screen.getByRole("dialog", { name: "选择要接管的会话" });
    expect(within(again).getByText(/另有 1 个已选的会话/)).toBeTruthy();
    fireEvent.click(within(again).getByRole("button", { name: "选择 2 个会话" }));
    expect(await screen.findByText(/接管 other \/ far/)).toBeTruthy();
  });

  it("shows plan and approval buttons while they apply and a status strip with controls", async () => {
    const confirm = vi.fn();
    const decide = vi.fn();
    const pause = vi.fn();
    let current: ExecutionRecord[] = [];
    let approvals: ApprovalRecord[] = [];
    const client = localBotClient(undefined, {
      "execution:confirm-plan": confirm,
      "execution:decide-approval": decide,
      "execution:pause": pause,
    }, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: approvals }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [execution({ id: "e1", conversationId, state: "waiting_user", waitingFor: "plan" })];
    approvals = [{ id: "a1", executionId: "e1", command: "curl x", risk: "high", requestedAt: "" }];
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "**方案**\n1. 跑测试", meta: { kind: "plan", executionId: "e1" } });
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "Agent 请求执行：\n```\ncurl x\n```", meta: { kind: "approval", executionId: "e1", approvalId: "a1" } });

    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "确认执行" }));
    await waitFor(() => expect(confirm).toHaveBeenCalledWith("e1"));
    fireEvent.click(screen.getByRole("button", { name: "允许" }));
    await waitFor(() => expect(decide).toHaveBeenCalledWith({ approvalId: "a1", approve: true }));
    expect(screen.getByText("方案").tagName).toBe("STRONG");
    expect(screen.getAllByText("curl x").some((element) => element.closest("pre") !== null)).toBe(true);
    expect(screen.getByLabelText("推进中的任务").textContent).toContain("等待确认方案");

    current = [execution({ id: "e1", conversationId, state: "running" })];
    approvals = [];
    client.emit([conversationId]);
    await waitFor(() => expect(screen.queryByRole("button", { name: "确认执行" })).toBeNull());
    expect(screen.queryByRole("button", { name: "允许" })).toBeNull();
    expect(screen.getByLabelText("推进中的任务").textContent).toContain("第 2/30 轮");
    expect(within(screen.getByLabelText("推进中的任务")).getByRole("img", { name: "正在运行" })).toBeTruthy();
    fireEvent.click(within(screen.getByLabelText("推进中的任务")).getByRole("button", { name: "暂停" }));
    await waitFor(() => expect(pause).toHaveBeenCalledWith("e1"));
  });

  it("fills single and multiple Agent choices back through the execution channel", async () => {
    const answerChoice = vi.fn();
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, { "execution:answer-choice": answerChoice }, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [execution({ id: "choice-exec", mode: "chat", conversationId, state: "waiting_user", waitingFor: "choice" })];
    client.repository.appendMessage({
      conversationId, sender: "bot", senderBotId: "personal-assistant", text: "Agent 需要你选择：\nChoose model",
      meta: { kind: "choice", executionId: "choice-exec", choiceId: "choice-1", multiple: false, options: [{ id: "1", label: "Keep current" }, { id: "2", label: "Use reserve" }] },
    });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    fireEvent.click(await screen.findByRole("button", { name: "Use reserve" }));
    await waitFor(() => expect(answerChoice).toHaveBeenCalledWith({ executionId: "choice-exec", choiceId: "choice-1", optionIds: ["2"] }));

    client.repository.appendMessage({
      conversationId, sender: "bot", senderBotId: "personal-assistant", text: "Agent 需要你选择：\nSelect checks",
      meta: { kind: "choice", executionId: "choice-exec", choiceId: "choice-2", multiple: true, options: [{ id: "1", label: "Unit tests", selected: true }, { id: "2", label: "Typecheck" }, { id: "3", label: "Build" }] },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Build" }));
    fireEvent.click(screen.getByRole("button", { name: "确认选择" }));
    await waitFor(() => expect(answerChoice).toHaveBeenLastCalledWith({ executionId: "choice-exec", choiceId: "choice-2", optionIds: ["1", "3"] }));
  });

  it("keeps ordinary Agent chat out of the supervised task strip", async () => {
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [execution({
      id: "chat",
      mode: "chat",
      conversationId,
      state: "running",
      agent: "codex",
      activities: [
        { seq: 4, event: "UserPromptSubmit", at: "2026-01-01T00:00:00Z" },
        { seq: 5, event: "PreToolUse", detail: "rg -n TODO src", at: "2026-01-01T00:00:01Z" },
      ],
    })];

    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await workspaceLoaded();
    expect(screen.queryByLabelText("推进中的任务")).toBeNull();
    expect(screen.getByLabelText("消息").getAttribute("placeholder")).toContain("继续对话");
    const progress = screen.getByRole("status");
    expect(progress.textContent).toContain("正在处理");
    expect(progress.querySelector(".bot-turn-card__icon--running")).toBeTruthy();
    const turnCard = progress.closest(".bot-turn-card");
    expect(turnCard?.querySelector(".bot-turn-card__tools")?.textContent).toContain("rg -n TODO src");

    current = [execution({ id: "chat", mode: "chat", conversationId, state: "done" })];
    client.emit([conversationId]);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("shows paused Agent chat in the task strip and lets the user resume or cancel it", async () => {
    const resume = vi.fn();
    const cancel = vi.fn();
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, {
      "execution:resume": resume,
      "execution:cancel": cancel,
    }, (snapshot) => ({ ...snapshot, executions: current }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [execution({ id: "paused-chat", conversationId, mode: "chat", state: "waiting_user", waitingFor: "paused" })];
    vi.stubGlobal("confirm", () => true);

    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    const strip = within(await screen.findByLabelText("推进中的任务"));
    expect(strip.getByText(/已暂停/u)).toBeTruthy();
    fireEvent.click(strip.getByRole("button", { name: "继续推进" }));
    await waitFor(() => expect(resume).toHaveBeenCalledWith("paused-chat"));

    const cancelButton = strip.getByRole<HTMLButtonElement>("button", { name: "取消" });
    await waitFor(() => expect(cancelButton.disabled).toBe(false));
    fireEvent.click(cancelButton);
    await waitFor(() => expect(cancel).toHaveBeenCalledWith("paused-chat"));
  });

  it("shows the running task before queued work and keeps queued tasks static", async () => {
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [
      execution({ id: "queued-1", conversationId, target: "queued one", state: "queued", createdAt: "2026-01-01T00:00:02Z" }),
      execution({ id: "running", conversationId, target: "running now", state: "understanding", rounds: 0, createdAt: "2026-01-01T00:00:01Z" }),
      execution({ id: "queued-2", conversationId, target: "queued two", state: "queued", createdAt: "2026-01-01T00:00:03Z" }),
    ];
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    const strip = await screen.findByLabelText("推进中的任务");
    const cards = [...strip.querySelectorAll(".bot-execution")];
    expect(cards.map((card) => card.querySelector("strong")?.textContent)).toEqual(["running now", "queued one", "queued two"]);
    expect(cards[0].textContent).toContain("正在了解上下文");
    expect(within(cards[0] as HTMLElement).getByRole("img", { name: "正在运行" })).toBeTruthy();
    expect(cards[1].querySelector(".bot-execution__spinner")).toBeNull();
  });

  it("sends an action once on a double click and forgets picked sessions when switching chats", async () => {
    let release!: () => void;
    const confirm = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, { "execution:confirm-plan": confirm }, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const first = client.repository.snapshot().conversations[0].id;
    const other = client.repository.createBot({ name: "第二个", avatar: "🧪", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation.id;
    current = [execution({ id: "e1", conversationId: first, state: "waiting_user", waitingFor: "plan" })];
    client.repository.appendMessage({ conversationId: first, sender: "bot", senderBotId: "personal-assistant", text: "方案", meta: { kind: "plan", executionId: "e1" } });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", first);
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    const button = await screen.findByRole("button", { name: "确认执行" });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    release();
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    expect(confirm).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "选择要接管的会话" })).getByLabelText("host-a build-demo"));
    fireEvent.click(screen.getByRole("button", { name: "选择" }));
    expect(await screen.findByText(/接管 host-a \/ build-demo/)).toBeTruthy();
    fireEvent.click(screen.getAllByText("第二个")[0].closest("button")!);
    await waitFor(() => expect(screen.queryByText(/接管 host-a \/ build-demo/)).toBeNull());
    expect(other).toBeTruthy();
  });

  it("queues every linked message as another chat execution while an earlier turn is active", async () => {
    let current: ExecutionRecord[] = [];
    const create = vi.fn();
    const client = localBotClient(undefined, { "execution:create": create }, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    client.repository.setConversationOptions(conversationId, { linkedTargets: [{ hostId: "h1", sessionId: "s1" }] });
    current = [execution({ id: "running", mode: "chat", conversationId, state: "running" })];
    const sent = vi.spyOn(client, "sendMessage");
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await screen.findByText(/接管 host-a \/ build-demo/);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "下一步先看日志" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      conversationId,
      mode: "chat",
      goal: "下一步先看日志",
      targets: [{ hostId: "h1", sessionId: "s1" }],
    })));
    expect(sent).not.toHaveBeenCalled();
  });
});

describe("replies addressed to one task", () => {
  it("sends a reply and a done confirmation to the chosen execution", async () => {
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [
      execution({ id: "e1", conversationId, target: "one", state: "waiting_user", waitingFor: "plan" }),
      execution({ id: "e2", conversationId, target: "two", state: "waiting_user", waitingFor: "question" }),
    ];
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "方案一", meta: { kind: "plan", executionId: "e1" } });
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "完成了吗", meta: { kind: "question", executionId: "e2", confirmDone: true } });
    const sent = vi.spyOn(client, "sendMessage");
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    const replies = await screen.findAllByRole("button", { name: "回复" });
    fireEvent.click(replies[0]);
    expect(screen.getByText(/回复 one/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "先修第一个" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(sent).toHaveBeenCalledWith(expect.objectContaining({ text: "先修第一个", replyToExecutionId: "e1" })));
    expect(screen.queryByText(/回复 one/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "确认完成" }));
    await waitFor(() => expect(sent).toHaveBeenCalledWith(expect.objectContaining({ text: "确认完成", replyToExecutionId: "e2" })));
  });
});

describe("card actions", () => {
  it("keeps buttons only on the latest card of a task and drops a stale reply target", async () => {
    let current: ExecutionRecord[] = [];
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, executions: current, pendingApprovals: [] }));
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    current = [execution({ id: "e1", conversationId, target: "one", state: "waiting_user", waitingFor: "question" })];
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "旧的验收问题", meta: { kind: "question", executionId: "e1", confirmDone: true } });
    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "新的问题", meta: { kind: "question", executionId: "e1" } });
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    expect(await screen.findAllByRole("button", { name: "回复" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "确认完成" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "回复" }));
    expect(screen.getByText(/回复 one/)).toBeTruthy();
    current = [execution({ id: "e1", conversationId, target: "one", state: "running" })];
    client.emit([conversationId]);
    await waitFor(() => expect(screen.queryByText(/回复 one/)).toBeNull());
  });

  it("applies a notification focus once, not again after switching modes", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const other = client.repository.createBot({ name: "第二个", avatar: "🧪", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation;
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.id !== other.id)!;
    const handled = vi.fn();
    const openName = () => document.querySelector(".bot-chat__identity strong")?.textContent;
    const view = render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} focusRequest={{ conversationId: assistant.id, request: 1 }} onFocusHandled={handled} />);
    await waitFor(() => expect(openName()).toBe("个人助手"));
    expect(handled).toHaveBeenCalledOnce();
    fireEvent.click(screen.getAllByText("第二个")[0].closest("button")!);
    await waitFor(() => expect(openName()).toBe("第二个"));
    view.unmount();
    render(<BotWorkspace tasks={[]} stages={[]} hosts={hosts} client={client} />);
    await waitFor(() => expect(openName()).toBe("第二个"));
  });
});

describe("lead dialog", () => {
  it("starts a newly chosen lead Bot at Auto even when the previous lead had full access", async () => {
    const { LeadDialog } = await import("./ExecutionViews");
    const onSave = vi.fn();
    render(<LeadDialog members={[{ id: "a", name: "甲" } as never, { id: "b", name: "乙" } as never]} leadBotId="a" leadLevel="full" onCancel={vi.fn()} onSave={onSave} />);
    fireEvent.change(screen.getByLabelText("主管"), { target: { value: "b" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenCalledWith("b", "auto");
  });
});

describe("RichText", () => {
  it("handles language tags with symbols and leaves an inline fence as text", () => {
    render(<RichText text={"看：\n```c++\nint x;\n```\n然后 ```python 没有结束"} />);
    const pre = screen.getByText("int x;").closest("pre");
    expect(pre).toBeTruthy();
    expect(pre?.textContent).not.toContain("c++");
    expect(screen.getByText("c++").className).toBe("bot-code__lang");
    expect(screen.getByText(/```python 没有结束/)).toBeTruthy();
  });

  it("renders headings, lists, tables and links, and keeps single line breaks", () => {
    const { container } = render(<RichText text={"## 概述\n第一行\n第二行\n\n- **甲**：`a`\n- 乙\n\n| 命令 | 结果 |\n|---|---|\n| npm test | 放行 |\n\n[README](https://github.com/x/y)"} />);
    expect(screen.getByRole("heading", { level: 2, name: "概述" })).toBeTruthy();
    expect(container.querySelector("p br")).toBeTruthy();
    expect(container.querySelectorAll("li")).toHaveLength(2);
    expect(screen.getByText("甲").tagName).toBe("STRONG");
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("link", { name: "README" }).getAttribute("target")).toBe("_blank");
  });
});

describe("attachment content limits", () => {
  const task = (id: string, description = "") => ({ id, title: `任务${id}`, description, stage: "develop", priority: "medium", checklist: [], createdAt: "", updatedAt: "" }) as never;

  it("lists every title of a column first and stays within the limit", () => {
    const tasks = [...[1, 2, 3, 4, 5].map((index) => task(`d${index}`, "字".repeat(3_970))), ...Array.from({ length: 30 }, (_, index) => task(`s${index}`))];
    const text = boundedTaskContext(tasks)!;
    expect(text.length).toBeLessThanOrEqual(16_000);
    for (const index of Array.from({ length: 30 }, (_, i) => i)) expect(text).toContain(`任务s${index}`);
    expect(text).toContain("已截断");
  });

  it("keeps a long title list whole when the column fits, and says when details were left out", () => {
    const many = Array.from({ length: 200 }, (_, index) => ({ id: `x${index}`, title: `比较长的任务标题第${index}个任务名称`, description: "说明".repeat(15), stage: "develop", priority: "medium", checklist: [], createdAt: "", updatedAt: "" })) as never[];
    const text = boundedTaskContext(many)!;
    expect(text.length).toBeLessThanOrEqual(16_000);
    for (const index of [0, 99, 199]) expect(text).toContain(`第${index}个任务名称`);
    // Fits exactly: nothing is cut or reserved for a note.
    const snug = [task("p", "甲".repeat(7_900)), task("q", "乙".repeat(8_000))];
    const whole = boundedTaskContext(snug)!;
    expect(whole.length).toBeLessThanOrEqual(16_000);
    expect(whole).not.toContain("已截断");
    expect(whole).toContain("乙".repeat(8_000));
    const crowded = [task("big", "大".repeat(17_000)), task("next", "小")];
    const out = boundedTaskContext(crowded)!;
    expect(out.length).toBeLessThanOrEqual(16_000);
    expect(out).toContain("已省略");
  });

  it("keeps a single task whole when it fits and cuts it with a marker when it does not", () => {
    expect(boundedTaskContext([task("a", "短说明")])).toContain("短说明");
    const long = boundedTaskContext([task("b", "长".repeat(30_000))])!;
    expect(long.length).toBeLessThanOrEqual(16_000);
    expect(long.endsWith("…（已截断）")).toBe(true);
  });
});

describe("schedule dialog", () => {
  it("creates a daily supervised plan without exposing a separate task form", () => {
    const onSave = vi.fn();
    render(<ScheduleDialog conversationId="conversation-1" schedules={[]} onCancel={() => undefined} onDelete={() => undefined} onRun={() => undefined} onSave={onSave} />);
    fireEvent.change(screen.getByPlaceholderText(/每天审核新 PR/u), { target: { value: "晨间审核" } });
    fireEvent.change(screen.getByPlaceholderText(/告诉 Bot/u), { target: { value: "审核五个新的 PR，并逐个汇报" } });
    fireEvent.change(screen.getByLabelText("时间"), { target: { value: "09:30" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({
      conversationId: "conversation-1", name: "晨间审核", kind: "daily", localTime: "09:30", enabled: true,
    }));
  });
});

describe("runtime center", () => {
  it("lets the user resume paused work and cancel queued messages when idle", () => {
    const onResume = vi.fn();
    const onStop = vi.fn();
    const props = {
      executions: [
        execution({ id: "paused", mode: "chat", state: "waiting_user", waitingFor: "paused", target: "paused chat" }),
        execution({ id: "queued", mode: "chat", state: "queued", target: "queued chat" }),
      ],
      schedules: [],
      runs: [],
      onCancel: () => undefined,
      onEdit: () => undefined,
      onMove: () => undefined,
      onRunNext: () => undefined,
      onLoadEvents: async () => [],
      onExport: () => undefined,
      onResume,
      onStop,
    };
    const { rerender } = render(<RuntimeCenterDialog {...props} busy />);
    const dialog = within(screen.getByRole("dialog", { name: "运行中心" }));
    const resumeButton = dialog.getByRole<HTMLButtonElement>("button", { name: "继续推进" });
    const cancelButton = dialog.getByRole<HTMLButtonElement>("button", { name: "取消" });
    expect(resumeButton.disabled).toBe(true);
    expect(cancelButton.disabled).toBe(true);

    rerender(<RuntimeCenterDialog {...props} />);
    fireEvent.click(resumeButton);
    fireEvent.click(cancelButton);
    expect(onResume).toHaveBeenCalledExactlyOnceWith("paused");
    expect(onStop).toHaveBeenCalledExactlyOnceWith("queued");
  });

  it("shows global status and exposes queue controls, native events and exports", async () => {
    const onRunNext = vi.fn();
    const onExport = vi.fn();
    const onLoadEvents = vi.fn(async () => [{ id: "event-1", executionId: "queued", source: "codex" as const, type: "tool_started" as const, at: "2026-10-21T01:00:00Z", title: "正在运行命令", detail: "npm test" }]);
    render(<RuntimeCenterDialog
      executions={[execution({ id: "queued", state: "queued", queueOrder: 10, target: "review", goal: "审核 PR" })]}
      schedules={[]}
      runs={[]}
      onCancel={() => undefined}
      onEdit={() => undefined}
      onMove={() => undefined}
      onRunNext={onRunNext}
      onLoadEvents={onLoadEvents}
      onExport={onExport}
    />);
    expect(screen.getByRole("dialog", { name: "运行中心" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /review/u }));
    expect(await screen.findByText("正在运行命令")).toBeTruthy();
    expect(screen.getByText(/npm test/u)).toBeTruthy();
  });
});

describe("reading text files for attachments", () => {
  it("reads only what fits, says when it cut, and keeps characters whole", async () => {
    expect(await readTextFile(new File(["﻿hello"], "a.txt"), 100)).toBe("hello");
    const long = await readTextFile(new File(["汉".repeat(5_000)], "big.log"), 1_000);
    expect(long!.length).toBeLessThanOrEqual(1_000);
    expect(long).toMatch(/^汉+\n…（文件太长，后面的内容已截断）$/u);
    expect(await readTextFile(new File([new Uint8Array([0xff, 0xfe, 0x41])], "bad.bin"), 100)).toBeUndefined();
    // ASCII-only binary formats are refused by their header, their type, or their control characters.
    expect(await readTextFile(new File(["%PDF-1.4\n1 0 obj << /Type /Catalog >>"], "doc.pdf"), 100)).toBeUndefined();
    expect(await readTextFile(new File(["abc"], "x.pdf", { type: "application/pdf" }), 100)).toBeUndefined();
    // Ambiguous types are judged by content: Chromium reports TypeScript files as MPEG transport streams.
    expect(await readTextFile(new File(["export const a = 1;\n"], "a.ts", { type: "video/mp2t" }), 100)).toBe("export const a = 1;\n");
    expect(await readTextFile(new File(["plain"], "x", { type: "application/octet-stream" }), 100)).toBe("plain");
    expect(await readTextFile(new File(["\u0001\u0002\u0003".repeat(10) + "abc"], "blob.dat"), 100)).toBeUndefined();
    expect(await readTextFile(new File(["\u001b[31mred\u001b[0m\tok\r\n"], "colors.log", { type: "text/plain" }), 100)).toBe("\u001b[31mred\u001b[0m\tok\r\n");
  });
});
