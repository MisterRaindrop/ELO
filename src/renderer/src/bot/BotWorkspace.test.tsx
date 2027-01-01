// @vitest-environment jsdom
import { resolve } from "node:path";
import { act, cleanup, configure, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type ComponentProps } from "react";
import { BotWorkspace, mentionAt } from "./BotWorkspace";
import { localBotClient } from "./local-bot-client.test-support";
import { coreHostId, executionChannels, type ExecutionRecord } from "../../../shared/execution-contracts";
import { ipcChannels } from "../../../shared/contracts";
import { botItemChannels, type BotItem } from "../../../shared/bot-items";
import { LOOK_AROUND_DEFAULTS } from "../../../shared/bot-look-around";
import { botViewChannels, type BotActivityRead } from "../../../shared/bot-views";
import type { BotChatTreeChat, BotChatTreeRead, BotChatTreeWorker } from "../../../shared/bot-chat-tree";
import { connectorChannels, defaultBotAccessPolicy, defaultBotConnectorSettings, DEFAULT_WEBHOOK_SERVER, type BotConnectorsView } from "../../../shared/bot-connectors";
import { chatConnectorChannels } from "../../../shared/chat-connectors";
import { BotConnectorsPanel } from "../connectors/BotConnectorsPanel";
import type { ConnectorInvoke } from "../connectors/connector-copy";
import { resetToasts, Toaster } from "../Toasts";
import type { RepoRuleDraft, RepoRuleRecord } from "../../../shared/repo-rules";
import { botCoreChannels, type NewBotInput } from "../../../shared/bot-core-contracts";
import { botTemplate } from "../../../shared/bot-templates";
import { botChannels, brainProviderLabels, brainProviders, type BotConversationRecord, type BotScheduleRecord, type BrainModelOption, type QueuedBotMessage } from "../../../shared/bot-contracts";
import { CoreDatabase } from "../../../main/core/database";
import { BotRepository } from "../../../main/bots/BotRepository";
import { BotScheduleStore } from "../../../main/schedules/BotScheduleStore";
import { RepoRuleStore } from "../../../main/connectors/repo-rule-store";

/** Core answered: the conversation list shows the default conversation. */
const workspaceLoaded = (): Promise<void> => waitFor(() => expect(document.querySelector(".bot-conversation")).not.toBeNull());

// These views are heavy; under a full parallel run the default 1 s wait is too short.
configure({ asyncUtilTimeout: 5_000 });

type LocalClient = ReturnType<typeof localBotClient>;

function providerModels(): BrainModelOption[] {
  return brainProviders.map((provider) => ({
    provider,
    id: provider === "openai" || provider === "custom" ? "shared-model" : `${provider}-model`,
    label: provider === "openai" || provider === "custom" ? "Shared model" : `${provider} model`,
    isDefault: true,
    supportedEfforts: provider === "deepseek" ? ["high"] : [],
    ...(provider === "claude" ? { accountLabel: "Work" } : {}),
    ...(provider === "custom" ? { providerLabel: "Custom OpenAI-compatible" } : {}),
  }));
}

function openModelMenu(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "模型" }));
  return document.querySelector<HTMLElement>(".bot-composer__choice-menu--model")!;
}

/** Renderer contract stub: the main repository may still be migrating its provider parser. */
function multiProviderClient(models: BrainModelOption[], initial: Partial<BotConversationRecord> = {}): LocalClient {
  const choices = new Map<string, Partial<BotConversationRecord>>();
  const client = localBotClient(undefined, {
    [botChannels.modelOptions]: () => models,
    [botChannels.setConversationOptions]: (payload) => {
      const { id, ...options } = payload as Partial<BotConversationRecord> & { id: string };
      choices.set(id, { ...choices.get(id), ...options });
      client.emit([id]);
      return { ...client.repository.getConversation(id), ...initial, ...choices.get(id) };
    },
  }, (snapshot) => ({ ...snapshot, conversations: snapshot.conversations.map((conversation) => ({ ...conversation, ...initial, ...choices.get(conversation.id) })) }));
  return client;
}

function runtimeExecution(conversationId: string): ExecutionRecord {
  return {
    id: "runtime-one", botId: "personal-assistant", conversationId, hostId: "moshi-core", target: "runner",
    sessionId: "s1", goal: "检查", state: "running", acceptance: [], rounds: 0, maxRounds: 2,
    deadlineAt: "", createdAt: "2026-10-01T00:00:00Z", updatedAt: "2026-10-01T00:00:00Z",
  };
}

function fileItem(chat: BotItem["chat"], links: BotItem["links"] = []): BotItem {
  return {
    uid: "linked-item", number: 1, owner: { botId: "personal-assistant", name: "个人助手" }, title: "检查改动", status: "working",
    chat, links: [...links, { kind: "file", ref: "src/login.ts" }],
    description: null, doneMeans: null, madeBy: null, question: null, closeNote: null, wait: null, snoozedUntil: null,
    version: 1, lastEventId: "e1", othersLastEventId: "e1", lastActivityAt: Date.now(), createdAt: Date.now(), updatedAt: Date.now(), closedAt: null,
  };
}

async function openFileItem(): Promise<void> {
  fireEvent.click(document.querySelector<HTMLElement>(".bot-items-toggle")!);
  fireEvent.click(await screen.findByRole("button", { name: "#1 检查改动" }));
}

function queuedMessage(conversationId: string, overrides: Partial<QueuedBotMessage> = {}): QueuedBotMessage {
  return {
    id: "queue-one", clientMessageId: "client-queue-one", conversationId, targetExecutionId: "runtime-one",
    targetAgentId: "antigravity", text: "排队的消息", revision: 7, order: 1, state: "queued",
    submittedAt: "2026-11-30T00:00:00Z", ...overrides,
  };
}

async function renderWorkspace(client: LocalClient = localBotClient(), props: Partial<ComponentProps<typeof BotWorkspace>> = {}): Promise<LocalClient> {
  render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} {...props} />);
  await workspaceLoaded();
  return client;
}

/** Opens 创建 Bot and skips to its identity card. */
function openNewBot(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
  fireEvent.click(screen.getByRole("button", { name: /创建 Bot/ }));
  const editor = screen.getByRole("dialog", { name: "创建 Bot" });
  fireEvent.click(within(editor).getByRole("button", { name: "直接填写" }));
  return editor;
}

async function createBot(name: string): Promise<void> {
  const editor = openNewBot();
  fireEvent.change(within(editor).getByLabelText("Bot 名称"), { target: { value: name } });
  fireEvent.click(within(editor).getByRole("button", { name: "创建" }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建 Bot" })).toBeNull());
}

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value),
    clear: () => store.clear(),
  });
});

afterEach(() => {
  cleanup();
  resetToasts();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("BotWorkspace renderer integration", () => {
  it.each([
    ["zh-CN", "思考深度", ["自动", "低", "中", "高", "极高", "最高"], "权限模式", ["只读", "自动", "完全访问"]],
    ["en", "Reasoning effort", ["Auto", "Low", "Medium", "High", "XHigh", "Max"], "Permission mode", ["Read-only", "Auto", "Full access"]],
  ] as const)("uses %s for all effort and permission choices", async (language, effort, levels, permission, modes) => {
    const client = localBotClient(undefined, {
      [botChannels.modelOptions]: () => [{
        provider: "codex", id: "", label: "Codex", isDefault: true,
        supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
      }],
    });
    await renderWorkspace(client, { language });
    const effortButton = screen.getByRole("button", { name: effort });
    expect(effortButton.textContent).toBe(levels[0]);
    fireEvent.click(effortButton);
    const menu = await screen.findByRole("menu", { name: effort });
    await waitFor(() => expect(within(menu).getAllByRole("menuitemradio")
      .map((item) => item.textContent?.replace("✓", ""))).toEqual(levels));
    fireEvent.click(screen.getByRole("button", { name: permission }));
    expect(Array.from(document.querySelectorAll(".bot-composer__choice-menu--left strong"), (node) => node.textContent)).toEqual(modes);
    fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Bot settings" : "Bot 设置" }));
    const editor = screen.getByRole("dialog", { name: language === "en" ? "Bot settings" : "Bot 设置" });
    const options = within(within(editor).getByLabelText(effort)).getAllByRole("option");
    expect(options.slice(1).map((item) => item.textContent)).toEqual(levels);
  });

  it("disables unavailable fallback backends and blocks saving a Bot with a stale selection", async () => {
    const client = localBotClient(undefined, {
      [botChannels.agentBackends]: () => [
        { id: "deepseek", label: "DeepSeek (OpenCode)", availability: { ok: false, reason: "Missing CLI" } },
      ],
    });
    client.repository.initialize(null);
    const bot = client.repository.getBot("personal-assistant")!;
    client.repository.updateBot(bot.id, { ...bot, defaultAgent: "deepseek" });
    const update = vi.spyOn(client, "updateBot");
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    const editor = within(screen.getByRole("dialog", { name: "Bot 设置" }));
    const select = editor.getByLabelText("模型") as HTMLSelectElement;
    const disabled = await within(select).findByRole("option", { name: /DeepSeek.*暂不可用/ });
    expect(disabled).toHaveProperty("disabled", true);
    expect(select.value).toBe("deepseek|");
    expect(editor.getByText(/当前模型或 Agent 暂不可用/)).toBeTruthy();
    const save = editor.getByRole("button", { name: "保存" });
    expect(save).toHaveProperty("disabled", true);
    fireEvent.click(save);
    expect(update).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: "|" } });
    expect(save).toHaveProperty("disabled", false);
    fireEvent.change(select, { target: { value: "deepseek|" } });
    expect(select.value).toBe("|");
    fireEvent.click(save);
    await waitFor(() => expect(update).toHaveBeenCalledOnce());
    expect(client.repository.getBot(bot.id)?.defaultAgent).toBeUndefined();
  });

  it("keeps creation and import in the embedded options menu without adding a header button", async () => {
    const slots = render(<><div data-testid="list" /><div data-testid="actions" /></>);
    const sidebar = { list: slots.getByTestId("list"), actions: slots.getByTestId("actions") };
    await renderWorkspace(localBotClient(), { sidebar });
    const actions = within(sidebar.actions);
    expect(actions.getAllByRole("button")).toHaveLength(3);
    fireEvent.click(actions.getByRole("button", { name: "Bot 选项" }));
    const menu = within(screen.getByRole("menu", { name: "Bot 选项" }));
    for (const name of ["从模板新建 Bot", "空白 Bot", "新建群聊", "导入 Bot…"]) {
      expect(menu.getByRole("menuitem", { name })).toHaveProperty("disabled", false);
    }
    fireEvent.click(menu.getByRole("menuitem", { name: "导入 Bot…" }));
    expect(screen.queryByRole("menu", { name: "Bot 选项" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "导入 Bot" })).toBeTruthy();
  });

  it("opens import directly from the English conversation picker", async () => {
    await renderWorkspace(localBotClient(), { language: "en" });
    fireEvent.click(screen.getByRole("button", { name: "New chat" }));
    const picker = within(screen.getByRole("dialog", { name: "New chat" }));
    expect(picker.getByRole("button", { name: "Create Bot" })).toBeTruthy();
    fireEvent.click(picker.getByRole("button", { name: "Import Bot" }));
    expect(screen.queryByRole("dialog", { name: "New chat" })).toBeNull();
    expect(await screen.findByRole("dialog", { name: "Import Bot" })).toBeTruthy();
  });

  it.each([
    ["允许一次", { approve: true }],
    ["总是允许", { approve: true, always: true }],
    ["拒绝", { approve: false }],
  ])("projects an Antigravity turn and routes %s to its approval", async (label, decision) => {
    const client = localBotClient(undefined, { [executionChannels.decideApproval]: () => true }, (snapshot) => {
      const execution = { ...runtimeExecution(snapshot.conversations[0].id), mode: "chat" as const, agent: "antigravity", state: "waiting_approval" as const };
      return { ...snapshot, executions: [execution], pendingApprovals: [
        { id: "approval-one", executionId: execution.id, command: "npm test", risk: "low", requestedAt: "", canAlwaysAllow: true },
        { id: "approval-other", executionId: "other-execution", command: "wrong approval", risk: "low", requestedAt: "" },
      ] };
    });
    const invoke = vi.spyOn(client, "invoke");
    await renderWorkspace(client);
    const card = document.querySelector<HTMLElement>(".bot-messages .bot-turn-card")!;
    expect(card.textContent).toContain("Antigravity");
    expect(card.textContent).not.toContain("Codex");
    expect(within(card).getByText("等待批准")).toBeTruthy();
    expect(within(card).queryByText("wrong approval")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: label }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(executionChannels.decideApproval, { approvalId: "approval-one", ...decision }));
  });

  it("stops every active execution in the open chat with one click and restores idle Send", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    let executions: ExecutionRecord[] = [];
    const cancel = vi.fn((id: unknown) => {
      executions = executions.map((execution) => execution.id === id ? { ...execution, state: "cancelled" } : execution);
    });
    const client = localBotClient(undefined, { [executionChannels.cancel]: cancel }, (snapshot) => ({ ...snapshot, executions }));
    client.repository.initialize(null);
    const run = runtimeExecution(client.repository.snapshot().conversations[0].id);
    executions = [
      { ...run, mode: "chat" }, { ...run, id: "queued", state: "queued" },
      { ...run, id: "finished", state: "done" }, { ...run, id: "other-run", conversationId: "another-chat" },
    ];
    await renderWorkspace(client);
    const composer = within(screen.getByLabelText("消息").closest("footer")!);
    const stop = composer.getByRole("button", { name: "停止当前运行" });
    expect(stop.classList.contains("bot-send--stop")).toBe(true);
    expect(composer.queryByRole("button", { name: "发送消息" })).toBeNull();
    fireEvent.click(stop);
    expect(await composer.findByRole("button", { name: "发送消息" })).toHaveProperty("disabled", true);
    expect(cancel.mock.calls).toEqual([[run.id], ["queued"]]);
    expect(confirm).not.toHaveBeenCalled();
    expect(composer.queryByRole("button", { name: "停止当前运行" })).toBeNull();
  });

  it("targets the selected task thread from the composer and only the clicked turn from its card", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    let executions: ExecutionRecord[] = [];
    const cancel = vi.fn((id: unknown) => { executions = executions.filter((execution) => execution.id !== id); });
    const client = localBotClient(undefined, { [executionChannels.cancel]: cancel }, (snapshot) => ({ ...snapshot, executions }));
    client.repository.initialize(null);
    const parent = client.repository.snapshot().conversations[0];
    const { thread } = client.repository.createThread(parent.id, { id: "review", title: "审核" });
    const run = runtimeExecution(thread.id);
    executions = [
      { ...run, mode: "chat" }, { ...run, id: "thread-task" },
      { ...run, id: "parent-run", conversationId: parent.id, mode: "chat" },
    ];
    await renderWorkspace(client, { focusRequest: { conversationId: thread.id, request: 1 } });
    const threadView = await screen.findByRole("region", { name: "当前任务：审核" });
    fireEvent.click(within(threadView).getByRole("button", { name: "停止本轮运行" }));
    await waitFor(() => expect(within(threadView).queryByRole("button", { name: "停止本轮运行" })).toBeNull());
    expect(cancel.mock.calls).toEqual([[run.id]]);
    fireEvent.click(screen.getByRole("button", { name: "停止当前运行" }));
    await waitFor(() => expect(cancel.mock.calls).toEqual([[run.id], ["thread-task"]]));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("stops the group from its room composer and a single member from the turn card", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const stop = vi.fn(() => ({ failed: [] }));
    let conversationId: string;
    const client = localBotClient(undefined, { [botChannels.groupStop]: stop }, (snapshot) => ({
      ...snapshot, executions: [{ ...runtimeExecution(conversationId), mode: "chat", agent: "gemini" }],
    }));
    client.repository.initialize(null);
    client.repository.createBot({ name: "协作助手", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" });
    const group = client.repository.createGroup({ name: "协作", memberIds: client.repository.snapshot().bots.slice(0, 2).map((bot) => bot.id) });
    conversationId = group.id;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", group.id);
    await renderWorkspace(client, { focusRequest: { conversationId, request: 1 } });
    await screen.findByRole("button", { name: "停止当前运行" });
    const card = document.querySelector<HTMLElement>(".bot-turn-card")!;
    expect(card.textContent).toContain("Gemini");
    fireEvent.click(within(card).getByRole("button", { name: "停止 个人助手" }));
    await waitFor(() => expect(stop).toHaveBeenCalledWith({ conversationId: group.id, botId: "personal-assistant" }));
    fireEvent.click(screen.getByRole("button", { name: "停止当前运行" }));
    await waitFor(() => expect(stop).toHaveBeenLastCalledWith({ conversationId: group.id }));
    expect(confirm).not.toHaveBeenCalled();
  });

  it("stops only the displayed group task from its composer and keeps Stop All scoped to the room", async () => {
    let executions: ExecutionRecord[] = [];
    const cancel = vi.fn((id: unknown) => { executions = executions.filter((entry) => entry.id !== id); });
    const stopGroup = vi.fn(() => ({ failed: [] }));
    const client = localBotClient(undefined, { [executionChannels.cancel]: cancel, [botChannels.groupStop]: stopGroup },
      (snapshot) => ({ ...snapshot, executions }));
    client.repository.initialize(null);
    const helper = client.repository.createBot({ name: "协作助手", avatar: "X", avatarKind: "emoji", responsibility: "", environment: "本机" });
    const group = client.repository.createGroup({ name: "协作", memberIds: ["personal-assistant", helper.bot.id] });
    const { thread } = client.repository.createThread(group.id, { id: "review", title: "本次审核" });
    const sibling = client.repository.createThread(group.id, { id: "build", title: "并行构建" }).thread;
    const run = runtimeExecution(thread.id);
    executions = [
      { ...run, mode: "chat" }, { ...run, id: "queued", state: "queued" }, { ...run, id: "finished", state: "done" },
      { ...run, id: "sibling", conversationId: sibling.id }, { ...run, id: "parent", conversationId: group.id },
    ];
    await renderWorkspace(client, { focusRequest: { conversationId: thread.id, request: 1 } });
    await screen.findByRole("region", { name: "当前任务：本次审核" });
    fireEvent.click(screen.getByRole("button", { name: "停止当前运行" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "停止当前运行" })).toBeNull());
    expect(cancel.mock.calls).toEqual([[run.id], ["queued"]]);
    expect(stopGroup).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /全部停止/u }));
    await waitFor(() => expect(stopGroup).toHaveBeenCalledExactlyOnceWith({ conversationId: group.id }));
  });

  it.each([
    ["删除", botChannels.queueCancel, 0, { id: "queue-one", expectedRevision: 7 }],
    ["上移", botChannels.queueMove, 1, { id: "queue-two", expectedRevision: 8, beforeId: "queue-one" }],
    ["下移", botChannels.queueMove, 0, { id: "queue-one", expectedRevision: 7, beforeId: null }],
    ["立即发送", botChannels.queueSendNow, 0, { id: "queue-one", expectedRevision: 7 }],
    ["继续队列", botChannels.queueResume, -1, undefined],
  ] as const)("refreshes the persistent tray after %s with the exact IPC contract", async (label, channel, index, payload) => {
    let items: QueuedBotMessage[] = [];
    let finish!: () => void;
    const mutate = vi.fn(() => new Promise<void>((resolve) => { finish = () => { items = []; resolve(); }; }));
    const client = localBotClient(undefined, { [botChannels.queueList]: () => items, [channel]: mutate });
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    items = [queuedMessage(conversationId, channel === botChannels.queueResume ? { state: "paused" } : {}), queuedMessage(conversationId, { id: "queue-two", order: 2, revision: 8, text: "第二条" })];
    await renderWorkspace(client);
    const tray = await screen.findByRole("region", { name: "待发送消息队列" });
    expect(tray.parentElement?.className).toBe("bot-composer");
    expect(tray.nextElementSibling?.className).toBe("bot-composer__box");
    expect(document.querySelector(".bot-messages")?.contains(tray)).toBe(false);
    const target = index < 0 ? tray : within(tray).getAllByRole("listitem")[index];
    fireEvent.click(within(target).getByRole("button", { name: label }));
    await waitFor(() => expect(mutate).toHaveBeenCalledWith(payload ?? { conversationId }));
    expect((within(tray).getAllByRole("button", { name: "编辑" })[0] as HTMLButtonElement).disabled).toBe(true);
    await act(async () => finish());
    await waitFor(() => expect(screen.queryByRole("region", { name: "待发送消息队列" })).toBeNull());
  });

  it("preserves queue edits and their revision on IPC failure and refreshes after retry", async () => {
    let items: QueuedBotMessage[] = [];
    const update = vi.fn(({ text }: { text: string }) => {
      if (update.mock.calls.length === 1) throw new Error("revision conflict");
      items = [{ ...items[0], text, revision: 8 }];
      return items[0];
    });
    const client = localBotClient(undefined, { [botChannels.queueList]: () => items, [botChannels.queueUpdate]: (payload) => update(payload as { text: string }) });
    client.repository.initialize(null);
    items = [queuedMessage(client.repository.snapshot().conversations[0].id)];
    await renderWorkspace(client);
    const tray = await screen.findByRole("region", { name: "待发送消息队列" });
    fireEvent.click(within(tray).getByRole("button", { name: "编辑" }));
    const input = within(tray).getByLabelText("编辑第 1 条待发送消息") as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: "修改后的消息" } });
    fireEvent.click(within(tray).getByRole("button", { name: "保存" }));
    expect((await within(tray).findByRole("alert")).textContent).toContain("revision conflict");
    expect(input.value).toBe("修改后的消息");
    expect(screen.queryByText("revision conflict", { selector: ".bot-action-error" })).toBeNull();
    fireEvent.click(within(tray).getByRole("button", { name: "保存" }));
    await within(tray).findByText("修改后的消息");
    expect(update).toHaveBeenLastCalledWith({ id: "queue-one", expectedRevision: 7, text: "修改后的消息" });
    expect(within(tray).queryByRole("textbox")).toBeNull();
    expect(within(tray).queryByRole("alert")).toBeNull();
  });

  it("refreshes the queue on matching and workspace-wide notifications", async () => {
    let items: QueuedBotMessage[] = [];
    const list = vi.fn(() => items);
    const client = localBotClient(undefined, { [botChannels.queueList]: list });
    await renderWorkspace(client);
    const conversationId = client.repository.snapshot().conversations[0].id;
    await waitFor(() => expect(list).toHaveBeenCalledWith({ conversationId }));
    list.mockClear();
    await act(async () => client.emit(["another-chat"]));
    expect(list).not.toHaveBeenCalled();
    items = [queuedMessage(conversationId)];
    await act(async () => client.emit([conversationId]));
    const tray = await screen.findByRole("region", { name: "待发送消息队列" });
    fireEvent.click(within(tray).getByRole("button", { name: /待发送（1 条）/ }));
    items = [{ ...items[0], text: "通知后的消息" }];
    await act(async () => client.emit([]));
    expect(within(tray).getByText("通知后的消息")).toBeTruthy();
    expect(within(tray).getByRole("button", { name: /待发送（1 条）/ }).getAttribute("aria-expanded")).toBe("false");
  });

  it("shows Stop and Send together for a follow-up and clears the draft after queuing it", async () => {
    let items: QueuedBotMessage[] = [];
    const client = localBotClient(undefined, { [botChannels.queueList]: () => items }, (snapshot) => ({
      ...snapshot, executions: [{ ...runtimeExecution(snapshot.conversations[0].id), mode: "chat" }],
    }));
    vi.spyOn(client, "sendMessage").mockImplementation(async (input) => {
      const item = queuedMessage(input.conversationId, { text: input.text });
      items = [item];
      return item;
    });
    await renderWorkspace(client);
    const composer = within(screen.getByLabelText("消息").closest("footer")!);
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "忙碌时发送" } });
    expect(composer.getByRole("button", { name: "停止当前运行" })).toHaveProperty("disabled", false);
    const send = composer.getByRole("button", { name: "发送消息" });
    expect(send).toHaveProperty("disabled", false);
    fireEvent.click(send);
    const tray = await screen.findByRole("region", { name: "待发送消息队列" });
    expect(within(tray).getByText("忙碌时发送")).toBeTruthy();
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("");
    expect(composer.queryByRole("button", { name: "发送消息" })).toBeNull();
    expect(composer.getByRole("button", { name: "停止当前运行" })).toBeTruthy();
  });

  it.each(["switch", "refresh"])("ignores a stale queue response after a conversation %s", async (scenario) => {
    let resolve!: (items: QueuedBotMessage[]) => void;
    const list = vi.fn().mockImplementationOnce(() => new Promise<QueuedBotMessage[]>((done) => { resolve = done; }))
      .mockImplementation(({ conversationId }: { conversationId: string }) => [queuedMessage(conversationId, { text: "当前队列" })]);
    const client = localBotClient(undefined, { [botChannels.queueList]: list });
    client.repository.initialize(null);
    const first = client.repository.snapshot().conversations[0];
    const second = client.repository.createBot({ name: "第二个 Bot", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", first.id);
    await renderWorkspace(client);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    if (scenario === "switch") fireEvent.click(document.querySelector(`[data-conversation-id="${second.id}"]`)!);
    else await act(async () => client.emit([first.id]));
    await screen.findByText("当前队列");
    await act(async () => resolve([queuedMessage(first.id, { text: "过期队列" })]));
    expect(screen.queryByText("过期队列")).toBeNull();
    expect(screen.getByText("当前队列")).toBeTruthy();
  });

  it("loads the selected task thread's queue and returns to the parent's queue", async () => {
    const list = vi.fn(({ conversationId }: { conversationId: string }) => [queuedMessage(conversationId, { text: `queue:${conversationId}` })]);
    const client = localBotClient(undefined, { [botChannels.queueList]: (payload) => list(payload as { conversationId: string }) });
    client.repository.initialize(null);
    const parent = client.repository.snapshot().conversations[0];
    const { thread } = client.repository.createThread(parent.id, { id: "queue-task", title: "队列任务" });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", parent.id);
    const view = render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
    await screen.findByText(`queue:${parent.id}`);
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} focusRequest={{ conversationId: thread.id, request: 1 }} />);
    await screen.findByText(`queue:${thread.id}`);
    expect(list).toHaveBeenCalledWith({ conversationId: thread.id });
    expect(screen.queryByText(`queue:${parent.id}`)).toBeNull();
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} focusRequest={{ conversationId: parent.id, request: 2 }} />);
    await screen.findByText(`queue:${parent.id}`);
    expect(screen.queryByText(`queue:${thread.id}`)).toBeNull();
  });

  it.each([undefined, {}, "unsupported"])("ignores an unsupported queue-list result %s", async (result) => {
    const client = localBotClient(undefined, { [botChannels.queueList]: () => {
      if (result === "unsupported") throw new Error("unknown channel");
      return result;
    } });
    await renderWorkspace(client);
    expect(screen.queryByRole("region", { name: "待发送消息队列" })).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("saves a cleared Codex model after switching the Bot to Claude", async () => {
    const client = localBotClient(undefined, { [botChannels.modelOptions]: providerModels });
    client.repository.initialize(null);
    const bot = client.repository.getBot("personal-assistant")!;
    client.repository.updateBot(bot.id, { ...bot, defaultAgent: "codex", model: "codex-model", agentModels: { claude: "claude-model" } });
    const update = vi.spyOn(client, "updateBot");
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    const editor = screen.getByRole("dialog", { name: "Bot 设置" });
    const select = within(editor).getByLabelText("模型") as HTMLSelectElement;
    await within(select).findByRole("option", { name: "codex model" });
    fireEvent.change(select, { target: { value: "codex|" } });
    expect(select.value).toBe("codex|");
    fireEvent.change(select, { target: { value: "claude|" } });
    expect(select.value).toBe("claude|claude-model");
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bot 设置" })).toBeNull());
    expect(update).toHaveBeenLastCalledWith(bot.id, expect.objectContaining({ defaultAgent: "claude", agentModels: { codex: "", claude: "claude-model" } }));
    expect(client.repository.getBot(bot.id)?.agentModels).toEqual({ claude: "claude-model" });
    expect(client.repository.updateBot(bot.id, { ...client.repository.getBot(bot.id)!, defaultAgent: "codex", model: undefined }).model).toBeUndefined();
  });

  it("recalls and saves each Agent's model, and removes empty remembered entries", async () => {
    const client = localBotClient(undefined, { [botChannels.modelOptions]: providerModels });
    client.repository.initialize(null);
    const bot = client.repository.getBot("personal-assistant")!;
    client.repository.updateBot(bot.id, { ...bot, defaultAgent: "codex", model: "codex-model", agentModels: { antigravity: "antigravity-model" } });
    const update = vi.spyOn(client, "updateBot");
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    let editor = screen.getByRole("dialog", { name: "Bot 设置" });
    let select = within(editor).getByLabelText("模型") as HTMLSelectElement;
    await within(select).findByRole("option", { name: "antigravity model" });
    fireEvent.change(select, { target: { value: "antigravity|" } });
    expect(select.value).toBe("antigravity|antigravity-model");
    fireEvent.change(select, { target: { value: "codex|" } });
    expect(select.value).toBe("codex|codex-model");
    fireEvent.change(select, { target: { value: "claude|" } });
    expect(select.value).toBe("claude|");
    fireEvent.change(select, { target: { value: "claude|claude-model" } });
    fireEvent.change(select, { target: { value: "antigravity|" } });
    expect(select.value).toBe("antigravity|antigravity-model");
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bot 设置" })).toBeNull());
    expect(update).toHaveBeenLastCalledWith(bot.id, expect.objectContaining({ agentModels: { codex: "codex-model", antigravity: "antigravity-model", claude: "claude-model" } }));
    expect(document.querySelector(".bot-composer__model-mark--antigravity")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    editor = screen.getByRole("dialog", { name: "Bot 设置" });
    select = within(editor).getByLabelText("模型") as HTMLSelectElement;
    fireEvent.change(select, { target: { value: "claude|" } });
    expect(select.value).toBe("claude|claude-model");
    fireEvent.change(select, { target: { value: "claude|" } });
    expect(select.value).toBe("claude|");
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bot 设置" })).toBeNull());
    expect(update).toHaveBeenLastCalledWith(bot.id, expect.objectContaining({ agentModels: { codex: "codex-model", antigravity: "antigravity-model", claude: "" } }));
    expect(client.repository.getBot(bot.id)?.model).toBeUndefined();
    expect(client.repository.getBot(bot.id)?.agentModels).toEqual({ codex: "codex-model", antigravity: "antigravity-model" });
  });
});

describe("BotWorkspace", () => {
  it("creates a custom Bot and lets the user delete it", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await renderWorkspace();

    const editor = openNewBot();
    fireEvent.change(within(editor).getByLabelText("Bot 名称"), {
      target: { value: "发布检查" },
    });
    fireEvent.change(within(editor).getByLabelText("主要职责"), {
      target: { value: "检查发布清单" },
    });
    fireEvent.click(within(editor).getByRole("button", { name: "创建" }));

    // Role queries over the editor's avatar grid are slow when the whole suite runs in parallel.
    expect(await screen.findByRole("button", { name: "Bot 设置" }, { timeout: 5_000 })).toBeTruthy();
    expect(screen.getAllByText("发布检查").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    const settings = screen.getByRole("dialog", { name: "Bot 设置" });
    fireEvent.click(within(settings).getByRole("button", { name: "删除 Bot" }));

    expect(window.confirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByText("发布检查")).toBeNull(), { timeout: 5_000 });
  });

  it("deletes a Bot from its sidebar row after a two-finger sideways swipe", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const client = await renderWorkspace();
    await createBot("发布检查");
    const row = () => document.querySelector<HTMLElement>(`.bot-conversation-shell[data-swipe-id="${client.repository.snapshot().conversations.find((conversation) => conversation.name === "发布检查")!.id}"]`)!;
    const swipe = (deltaX: number): void => {
      for (let step = 0; step < 6; step += 1) fireEvent.wheel(row().querySelector(".bot-conversation")!, { deltaX, deltaY: 0 });
    };

    // Up-and-down scrolling leaves the row alone.
    for (let step = 0; step < 6; step += 1) fireEvent.wheel(row().querySelector(".bot-conversation")!, { deltaX: 1, deltaY: 12 });
    expect(row().classList.contains("bot-conversation-shell--revealed")).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 250));
    swipe(12);
    await waitFor(() => expect(row().classList.contains("bot-conversation-shell--revealed")).toBe(true));
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(row().classList.contains("bot-conversation-shell--revealed")).toBe(false));

    // A swipe right leaves a shut row where it is.
    await new Promise((resolve) => setTimeout(resolve, 250));
    swipe(-12);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(row().classList.contains("bot-conversation-shell--revealed")).toBe(false);

    swipe(12);
    await waitFor(() => expect(row().classList.contains("bot-conversation-shell--revealed")).toBe(true));
    fireEvent.click(within(row()).getByRole("button", { name: "删除" }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("删除 Bot“发布检查”"));
    await waitFor(() => expect(client.repository.snapshot().bots.some((bot) => bot.name === "发布检查")).toBe(false));
  });

  it("opens a Bot's settings from its row after a press-and-drag, without opening the chat", async () => {
    // jsdom has no PointerEvent; without one the drag would lose its clientX.
    if (!("PointerEvent" in window)) vi.stubGlobal("PointerEvent", class extends MouseEvent {});
    const client = await renderWorkspace();
    await createBot("发布检查");
    const conversationId = client.repository.snapshot().conversations.find((conversation) => conversation.name === "发布检查")!.id;
    const shell = document.querySelector<HTMLElement>(`.bot-conversation-shell[data-swipe-id="${conversationId}"]`)!;
    const row = shell.querySelector<HTMLElement>(".bot-conversation")!;
    fireEvent.click(document.querySelector<HTMLElement>(".bot-conversation:not([data-conversation-id=\"" + conversationId + "\"])")!);

    fireEvent.pointerDown(row, { button: 0, clientX: 200 });
    fireEvent.pointerUp(row, { button: 0, clientX: 120 });
    fireEvent.click(row);
    await waitFor(() => expect(shell.classList.contains("bot-conversation-shell--revealed")).toBe(true));
    expect(row.classList.contains("active")).toBe(false);

    fireEvent.click(within(shell).getByRole("button", { name: "编辑" }));
    expect(await screen.findByRole("dialog", { name: "Bot 设置" })).toBeTruthy();
    expect((screen.getByLabelText("Bot 名称") as HTMLInputElement).value).toBe("发布检查");
    expect(shell.classList.contains("bot-conversation-shell--revealed")).toBe(false);
  });

  it("offers 编辑 and 删除 on right-click for Bots and groups", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    const client = await renderWorkspace();
    await createBot("代码审核");
    const group = client.repository.createGroup({ name: "发布小组", memberIds: client.repository.snapshot().bots.map((bot) => bot.id) });
    await waitFor(() => expect(document.querySelector(`[data-conversation-id="${group.id}"]`)).not.toBeNull());

    fireEvent.contextMenu(document.querySelector(`[data-conversation-id="${group.id}"]`)!, { clientX: 40, clientY: 40 });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "修改群聊名称" })).toBeTruthy();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "删除群聊" }));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("删除群聊“发布小组”"));
    await waitFor(() => expect(client.repository.getConversation(group.id)).toBeUndefined());

    const direct = client.repository.snapshot().conversations.find((conversation) => conversation.name === "代码审核")!;
    fireEvent.contextMenu(document.querySelector(`[data-conversation-id="${direct.id}"]`)!, { clientX: 40, clientY: 40 });
    const botMenu = await screen.findByRole("menu");
    fireEvent.click(within(botMenu).getByRole("menuitem", { name: "编辑 Bot 资料" }));
    expect(await screen.findByRole("dialog", { name: "Bot 设置" })).toBeTruthy();
  });

  it("keeps the right-click menu inside a 320×400 viewport at every edge and repositions it on resize", async () => {
    vi.stubGlobal("innerWidth", 320);
    vi.stubGlobal("innerHeight", 400);
    await renderWorkspace();
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 128));
    const row = document.querySelector<HTMLElement>(".bot-conversation")!;
    const openAt = (x: number, y: number): HTMLElement => {
      fireEvent.contextMenu(row, { clientX: x, clientY: y });
      return screen.getByRole("menu");
    };
    for (const [x, y, left, top] of [[0, 0, 8, 8], [319, 0, 112, 8], [0, 399, 8, 264]]) {
      const menu = openAt(x, y);
      expect([menu.style.left, menu.style.top]).toEqual([`${left}px`, `${top}px`]);
      fireEvent.keyDown(document, { key: "Escape" });
    }
    const menu = openAt(319, 399);
    expect([menu.style.left, menu.style.top]).toEqual(["112px", "264px"]);
    vi.stubGlobal("innerWidth", 260);
    vi.stubGlobal("innerHeight", 280);
    fireEvent(window, new Event("resize"));
    expect([menu.style.left, menu.style.top]).toEqual(["52px", "144px"]);
    vi.stubGlobal("innerWidth", 640);
    vi.stubGlobal("innerHeight", 600);
    fireEvent(window, new Event("resize"));
    expect([menu.style.left, menu.style.top]).toEqual(["319px", "399px"]);
  });

  it("imports the pre-Core localStorage workspace once and keeps the backup", async () => {
    const legacy = JSON.stringify({
      bots: [null, { id: "ok-bot", name: "巡检", avatar: "🧭", responsibility: "r", environment: "本机", status: "idle" }, { id: 7 }],
      conversations: [
        { id: "broken", kind: "group", name: "坏数据" },
        { id: "chat-ok", kind: "direct", name: "巡检", memberIds: ["ok-bot"], messages: [{ id: "m", sender: "bot", senderId: "ok-bot", text: "hi", createdAt: "2026-10-13T08:00:00.000Z" }, "junk"], updatedAt: "2026-10-13T08:00:00.000Z" },
      ],
      activeConversationId: "broken",
    });
    window.localStorage.setItem("moshi-hub.bot-workspace.v1", legacy);

    const client = await renderWorkspace();

    expect(screen.queryByText("坏数据")).toBeNull();
    expect(screen.getAllByText("巡检").length).toBeGreaterThan(0);
    expect((await screen.findAllByText("hi")).length).toBeGreaterThan(0);
    expect(window.localStorage.getItem("moshi-hub.bot-workspace.v1")).toBe(legacy);
    expect(client.repository.initialize(JSON.parse(legacy))).toBe(false);
  });

  it("shows messages stored by Core and sends new ones through it", async () => {
    const client = await renderWorkspace();
    const conversationId = client.repository.snapshot().conversations[0].id;

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "接管 test 会话" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });

    expect((await screen.findAllByText("接管 test 会话")).length).toBeGreaterThan(0);
    expect(client.repository.messages(conversationId).map((message) => message.text)).toContain("接管 test 会话");

    client.repository.appendMessage({ conversationId, sender: "bot", senderBotId: "personal-assistant", text: "收到，先了解进展" });
    expect((await screen.findAllByText("收到，先了解进展")).length).toBeGreaterThan(0);
  });

  it("pages older messages from Core", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    for (let index = 0; index < 60; index += 1) {
      client.repository.appendMessage({ conversationId, sender: "me", text: `第 ${index} 条` });
    }
    await renderWorkspace(client);

    expect(await screen.findByText("第 10 条")).toBeTruthy();
    expect(screen.queryByText("第 5 条")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "加载更早的 50 条消息" }));
    expect(await screen.findByText("第 5 条")).toBeTruthy();
    expect(screen.getByText(/每个对话保留最近 10,000 条/)).toBeTruthy();
  });

  it("keeps the new-Bot dialog open when Escape only cancels an IME candidate", async () => {
    await renderWorkspace();
    fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
    fireEvent.click(screen.getByRole("button", { name: /创建 Bot/ }));
    const editor = screen.getByRole("dialog", { name: "创建 Bot" });

    fireEvent.keyDown(within(editor).getByLabelText("它是做什么的？"), { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "创建 Bot" })).toBeTruthy();

    fireEvent.keyDown(within(editor).getByLabelText("它是做什么的？"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "创建 Bot" })).toBeNull();
  });

  it("dresses a new Bot as an animal nobody else wears, offers every animal, and draws a group from its members", async () => {
    const client = await renderWorkspace();
    const editor = openNewBot();
    const animals = within(editor).getAllByRole("button", { name: /^选择动物 / });
    expect(animals).toHaveLength(24);
    // Already chosen: one that the personal assistant (the owl) does not wear, which it cannot take.
    const chosen = animals.filter((button) => button.getAttribute("aria-pressed") === "true");
    expect(chosen).toHaveLength(1);
    expect(chosen[0].getAttribute("aria-label")).not.toBe("选择动物 猫头鹰");
    expect((within(editor).getByRole("button", { name: "选择动物 猫头鹰" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(within(editor).getByRole("button", { name: "选择动物 章鱼" }));
    fireEvent.change(within(editor).getByLabelText("Bot 名称"), { target: { value: "章鱼" } });
    fireEvent.click(within(editor).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(client.repository.snapshot().bots.find((bot) => bot.name === "章鱼")).toMatchObject({ avatar: "octopus", avatarKind: "animal" }));

    const group = client.repository.createGroup({ name: "两只", memberIds: client.repository.snapshot().bots.map((bot) => bot.id) });
    await waitFor(() => expect(document.querySelector(`[data-conversation-id="${group.id}"]`)).not.toBeNull());
    const row = document.querySelector(`[data-conversation-id="${group.id}"]`)!;
    const members = row.querySelectorAll(".bot-group-avatar--pair .bot-group-avatar__member img.bot-avatar__image");
    expect(members).toHaveLength(2);
    expect([...members].map((image) => image.getAttribute("src"))).toEqual([
      expect.stringContaining("owl"), expect.stringContaining("octopus"),
    ]);
  });

  it("saves a symbol avatar with its background colour", async () => {
    const client = await renderWorkspace();
    await createBot("数据巡检");
    // A new Bot starts as an animal; its settings offer every other kind.
    fireEvent.click(await screen.findByRole("button", { name: "Bot 设置" }));
    const editor = screen.getByRole("dialog", { name: "Bot 设置" });
    fireEvent.click(within(editor).getByRole("button", { name: "符号" }));
    fireEvent.click(within(editor).getByRole("button", { name: "选择符号 数据库" }));
    fireEvent.click(within(editor).getByRole("button", { name: "背景颜色 紫色" }));
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));

    await waitFor(() => expect(client.repository.snapshot().bots.find((bot) => bot.name === "数据巡检")).toMatchObject({
      avatar: "database",
      avatarKind: "symbol",
      avatarColor: "purple",
    }));
  });

  it("saves a picture from the Mac as the Bot's avatar, cropped to its middle square", async () => {
    const picture = `data:image/webp;base64,${"QUJD".repeat(40)}`;
    const drawImage = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 800, height: 600, close: vi.fn() })));
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(picture);
    const client = await renderWorkspace();
    await createBot("猫头鹰");
    fireEvent.click(await screen.findByRole("button", { name: "Bot 设置" }));
    const editor = screen.getByRole("dialog", { name: "Bot 设置" });
    fireEvent.click(within(editor).getByRole("button", { name: "自定义" }));
    // Nothing chosen yet: the Bot cannot be saved with an empty picture.
    expect((within(editor).getByRole("button", { name: "保存" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(editor).getByLabelText("选择图片"), { target: { files: [new File(["x"], "notes.txt", { type: "text/plain" })] } });
    expect(await within(editor).findByText("请选择 PNG、JPG、GIF 或 WebP 图片")).toBeTruthy();

    fireEvent.change(within(editor).getByLabelText("选择图片"), { target: { files: [new File(["x"], "owl.png", { type: "image/png" })] } });
    expect(await within(editor).findByRole("button", { name: "选择自定义图片 1" })).toBeTruthy();
    expect(drawImage).toHaveBeenCalledWith(expect.anything(), 100, 0, 600, 600, 0, 0, 256, 256);
    expect(within(editor).queryByRole("group", { name: "背景颜色" })).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));

    await waitFor(() => expect(client.repository.snapshot().bots.find((bot) => bot.name === "猫头鹰")).toMatchObject({ avatarKind: "image", avatar: picture }));
    await waitFor(() => expect(document.querySelector(`.bot-conversation img.bot-avatar__image[src="${picture}"]`)).not.toBeNull());
    // Another Bot can wear the same picture without choosing the file again.
    await createBot("第二只");
    fireEvent.click(await screen.findByRole("button", { name: "Bot 设置" }));
    const next = screen.getByRole("dialog", { name: "Bot 设置" });
    fireEvent.click(within(next).getByRole("button", { name: "自定义" }));
    expect(within(next).getByRole("button", { name: "选择自定义图片 1" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("lets selected contacts be removed before creating a group", async () => {
    await renderWorkspace();
    await createBot("代码审核");
    fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
    const dialog = screen.getByRole("dialog", { name: "发起新对话" });

    fireEvent.click(within(dialog).getByRole("checkbox", { name: /个人助手/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /代码审核/ }));
    expect(within(dialog).getByText("已选择 2 个 Bot")).toBeTruthy();

    fireEvent.click(within(dialog).getByRole("button", { name: "移除 代码审核" }));
    expect(within(dialog).getByText("已选择 1 个 Bot")).toBeTruthy();
  });

  it("creates, renames, and deletes a group chat", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    await renderWorkspace();
    await createBot("代码审核");
    fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
    const dialog = screen.getByRole("dialog", { name: "发起新对话" });

    fireEvent.click(within(dialog).getByRole("checkbox", { name: /个人助手/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /代码审核/ }));
    fireEvent.change(within(dialog).getByLabelText("群聊名称"), {
      target: { value: "审核协作组" },
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "创建群聊" }));

    expect((await screen.findAllByText("审核协作组")).length).toBeGreaterThan(0);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "修改群聊名称" }));

    const renameDialog = screen.getByRole("dialog", { name: "修改群聊名称" });
    fireEvent.change(within(renameDialog).getByLabelText("群聊名称"), {
      target: { value: "发布前审核" },
    });
    fireEvent.click(within(renameDialog).getByRole("button", { name: "保存" }));
    expect((await screen.findAllByText("发布前审核")).length).toBeGreaterThan(0);

    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "删除群聊" }));
    expect(window.confirm).toHaveBeenCalledOnce();
    await waitFor(() => expect(screen.queryByText("发布前审核")).toBeNull());
  });

  it("sets a lead Bot for a group, defaulting to Auto, without a row of member buttons", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const helper = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
    const groupId = client.repository.createGroup({ name: "发布小组", memberIds: ["personal-assistant", helper.id] }).id;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", groupId);
    await renderWorkspace(client);
    expect(await screen.findByText(/主管：我/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /管理成员和主管/u }));
    const dialog = screen.getByRole("dialog", { name: "管理成员" });
    fireEvent.change(within(dialog).getByLabelText("主管"), { target: { value: helper.id } });
    expect((within(dialog).getByRole("radio", { name: /^自动/ }) as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getConversation(groupId)).toMatchObject({ leadBotId: helper.id, leadLevel: "auto" }));
    expect(await screen.findByText(/主管：代码审核（自动）/)).toBeTruthy();

    expect(screen.queryByLabelText("@ 成员")).toBeNull();
  });

  it("opens the group blackboard from the conversation menu", async () => {
    const requests: unknown[] = [];
    const client = localBotClient(undefined, {
      "bot:group-board": (payload) => {
        requests.push(payload);
        return [
          { handoffId: "h1", member: "代码审核", task: "审核登录模块", state: "completed", outcome: "token 过期没有处理", updatedAt: "t" },
          { handoffId: "h2", member: "测试", task: "补登录测试", state: "waiting", waitingFor: ["代码审核"], updatedAt: "t" },
        ];
      },
    });
    client.repository.initialize(null);
    const helper = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
    const groupId = client.repository.createGroup({ name: "发布小组", memberIds: ["personal-assistant", helper.id] }).id;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", groupId);
    await renderWorkspace(client);
    await screen.findByText(/主管：我/);

    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "群黑板" }));
    const board = await screen.findByRole("dialog", { name: "群黑板" });
    expect(requests).toEqual([{ conversationId: groupId }]);
    expect(within(board).getByText("token 过期没有处理")).toBeTruthy();
    expect(within(board).getByText("等待前置：等 代码审核")).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "群黑板" })).toBeNull());
  });

  it("starts or declines a Bot's work offer from its buttons", async () => {
    const answers: unknown[] = [];
    const client = localBotClient(undefined, { "bot:work-offer-answer": (payload) => { answers.push(payload); } });
    client.repository.initialize(null);
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.name === "个人助手")!;
    const offer = client.repository.appendMessage({ conversationId: assistant.id, sender: "bot", senderBotId: "personal-assistant", text: "我来写这个脚本。",
      meta: { kind: "work_offer", botId: "personal-assistant", goal: "写 hello.py", state: "open" } }).message;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", assistant.id);
    await renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: "开始" }));
    await waitFor(() => expect(answers).toEqual([{ messageId: offer.id, accept: true }]));
    client.repository.updateMessageMeta(offer.id, { kind: "work_offer", botId: "personal-assistant", goal: "写 hello.py", state: "started", executionId: "e1" });
    await screen.findByText("已开始");
    expect(screen.queryByRole("button", { name: "开始" })).toBeNull();
  });

  it("finds the @name the caret is in", () => {
    expect(mentionAt("@", 1)).toEqual({ start: 0, query: "" });
    expect(mentionAt("帮我 @代码", 6)).toEqual({ start: 3, query: "代码" });
    expect(mentionAt("a@b", 3)).toBeUndefined();
    expect(mentionAt("@代码审核 看看", 8)).toBeUndefined();
    expect(mentionAt("没有", 2)).toBeUndefined();
  });

  it("completes @mentions of group members from the keyboard and the mouse", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const reviewer = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "审代码", environment: "本机" }).bot;
    const testa = client.repository.createBot({ name: "testa", avatar: "🧪", avatarKind: "emoji", responsibility: "通用", environment: "本机" }).bot;
    const groupId = client.repository.createGroup({ name: "发布小组", memberIds: ["personal-assistant", reviewer.id, testa.id] }).id;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", groupId);
    await renderWorkspace(client);
    const input = screen.getByLabelText("消息") as HTMLTextAreaElement;
    const type = (value: string) => fireEvent.change(input, { target: { value, selectionStart: value.length } });

    type("请 @");
    const menu = await screen.findByRole("listbox", { name: "提到成员" });
    expect(within(menu).getAllByRole("option").map((option) => option.textContent)).toEqual([expect.stringContaining("个人助手"), expect.stringContaining("代码审核"), expect.stringContaining("testa")]);
    type("请 @代");
    expect(within(screen.getByRole("listbox", { name: "提到成员" })).getAllByRole("option")).toHaveLength(1);
    // Enter picks the member instead of sending the message.
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input.value).toBe("请 @代码审核 ");
    expect(screen.queryByRole("listbox", { name: "提到成员" })).toBeNull();
    expect(client.repository.messages(groupId).some((message) => message.sender === "me")).toBe(false);

    type("请 @代码审核 和 @t");
    fireEvent.click(within(await screen.findByRole("listbox", { name: "提到成员" })).getByRole("option", { name: /testa/u }));
    expect(input.value).toBe("请 @代码审核 和 @testa ");
    type("请 @x");
    expect(screen.queryByRole("listbox", { name: "提到成员" })).toBeNull();
    type("@");
    await screen.findByRole("listbox", { name: "提到成员" });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("listbox", { name: "提到成员" })).toBeNull();
  });

  it("folds an answered approval card into one line", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.name === "个人助手")!;
    client.repository.appendMessage({ conversationId: assistant.id, sender: "bot", senderBotId: "personal-assistant",
      text: "Agent 请求执行（高风险）：\n```\nBash · gh pr diff 1979 -R example-org/example-repo\n{\"command\":\"gh pr diff 1979\"}\n```",
      meta: { kind: "approval", executionId: "e1", approvalId: "a1", decision: "approved" } });
    client.repository.appendMessage({ conversationId: assistant.id, sender: "bot", senderBotId: "personal-assistant",
      text: "Agent 请求执行（必须由你决定）：\n```\n确认新建定时计划 · 每日对比\n```",
      meta: { kind: "approval", executionId: "e1", approvalId: "a-expired", decision: "expired" } });
    client.repository.appendMessage({ conversationId: assistant.id, sender: "bot", senderBotId: "personal-assistant",
      text: "Agent 请求执行（必须由你决定）：\n```\n确认删除定时计划 · 旧计划\n```",
      meta: { kind: "approval", executionId: "e1", approvalId: "a-stale" } });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", assistant.id);
    await renderWorkspace(client);
    const folded = await screen.findByText("Agent 请求执行：Bash · gh pr diff 1979 -R example-org/example-repo");
    expect(folded.closest("article")?.textContent).not.toContain('"command"');
    expect(screen.getByText("已允许")).toBeTruthy();
    expect(screen.getAllByText("已过期")).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "允许" })).toBeNull();
    expect(screen.queryByRole("button", { name: "拒绝" })).toBeNull();
  });

  it("offers to retry a handoff held for lack of a workspace or Agent", async () => {
    const retries: unknown[] = [];
    const client = localBotClient(undefined, { "bot:handoff-retry": (payload) => { retries.push(payload); return 1; } });
    client.repository.initialize(null);
    const helper = client.repository.createBot({ name: "代码审核", avatar: "🔎", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
    const groupId = client.repository.createGroup({ name: "发布小组", memberIds: ["personal-assistant", helper.id] }).id;
    client.repository.appendMessage({ conversationId: groupId, sender: "system", text: "接力暂停：个人助手 → 代码审核。没有可用执行环境：没有可用的 Agent。解决后点“继续派活”。",
      meta: { kind: "handoff", handoffId: "h1", state: "pending", fromBotId: "personal-assistant", toBotId: helper.id, hop: 1, held: true } });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", groupId);
    await renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: "继续派活" }));
    await waitFor(() => expect(retries).toEqual([{ conversationId: groupId }]));
    // A later report on the same handoff replaces the button.
    client.repository.appendMessage({ conversationId: groupId, sender: "system", text: "接力：个人助手 → 代码审核（第 1 跳）",
      meta: { kind: "handoff", handoffId: "h1", state: "dispatched", fromBotId: "personal-assistant", toBotId: helper.id, hop: 1 } });
    await waitFor(() => expect(screen.queryByRole("button", { name: "继续派活" })).toBeNull());
  });

  it("picks the conversation's workspace from the composer's + menu", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.name === "个人助手")!;
    // Another chat's project shows up as a recent one.
    const other = client.repository.createBot({ name: "别的 Bot", avatar: "🧪", avatarKind: "emoji", responsibility: "r", environment: "本机" });
    client.repository.setConversationOptions(other.conversation.id, { workspace: { kind: "project", hostId: "moshi-core", path: "/Users/me/moshihub" } });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", assistant.id);
    await renderWorkspace(client);
    await waitFor(() => expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe("个人助手"));
    // Not in the header or the conversation menu.
    expect(screen.queryByRole("button", { name: /工作区：/u })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    expect(screen.queryByRole("menuitem", { name: /工作区/u })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));

    const openPicker = async () => {
      fireEvent.click(screen.getByTitle("关联任务、主机或文件"));
      fireEvent.click(await screen.findByRole("menuitem", { name: /^工作区/u }));
      return screen.findByRole("menu", { name: "工作区" });
    };
    let picker = await openPicker();
    expect(within(picker).getByRole("menuitemradio", { name: /临时工作区/u }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(picker).getByRole("menuitemradio", { name: /moshihub/u }));
    await waitFor(() => expect(client.repository.getConversation(assistant.id)?.workspace).toEqual({ kind: "project", hostId: "moshi-core", path: resolve("/Users/me/moshihub") }));
    expect(screen.queryByRole("menu", { name: "工作区" })).toBeNull();

    picker = await openPicker();
    expect(within(picker).getByRole("menuitemradio", { name: /moshihub/u }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(within(picker).getByRole("menuitemcheckbox", { name: /独立 worktree/u }));
    await waitFor(() => expect(client.repository.getConversation(assistant.id)?.workspace?.isolate).toBe(false));
    picker = await screen.findByRole("menu", { name: "工作区" });
    fireEvent.click(within(picker).getByRole("menuitemradio", { name: /临时工作区/u }));
    await waitFor(() => expect(client.repository.getConversation(assistant.id)?.workspace).toBeUndefined());
  });

  it("saves a Bot's own model and thinking depth, or leaves them to the conversation", async () => {
    const client = localBotClient(undefined, {
      "bot:agent-backends": () => [
        { id: "claude", label: "Claude Code", capabilities: {}, availability: { ok: true } },
        { id: "codex", label: "Codex", capabilities: {}, availability: { ok: true } },
      ],
      "bot:model-options": () => [
        { provider: "claude", id: "", label: "Claude（默认）", isDefault: true, supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
        { provider: "claude", id: "opus", label: "Opus", supportedEfforts: ["low", "medium", "high", "xhigh", "max"] },
      ],
    });
    client.repository.initialize(null);
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.name === "个人助手")!;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", assistant.id);
    await renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: "Bot 设置" }));
    let editor = await screen.findByRole("dialog", { name: "Bot 设置" });
    await within(editor).findByRole("option", { name: "Opus" });
    // Codex lists no models here, so it is one choice with its default model.
    expect(within(editor).getByRole("option", { name: "Codex" })).toBeTruthy();
    fireEvent.change(within(editor).getByLabelText("模型"), { target: { value: "claude|opus" } });
    fireEvent.change(within(editor).getByLabelText("思考深度"), { target: { value: "high" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getBot("personal-assistant")).toMatchObject({ defaultAgent: "claude", model: "opus", reasoningEffort: "high" }));

    fireEvent.click(await screen.findByRole("button", { name: "Bot 设置" }));
    editor = await screen.findByRole("dialog", { name: "Bot 设置" });
    expect((within(editor).getByLabelText("模型") as HTMLSelectElement).value).toBe("claude|opus");
    fireEvent.change(within(editor).getByLabelText("模型"), { target: { value: "|" } });
    fireEvent.change(within(editor).getByLabelText("思考深度"), { target: { value: "" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(client.repository.getBot("personal-assistant")?.model).toBeUndefined());
    const bot = client.repository.getBot("personal-assistant")!;
    expect(bot.defaultAgent).toBeUndefined();
    expect(bot.reasoningEffort).toBeUndefined();
  });

  it("groups every configured provider in shared order, with account labels and unknown providers last", async () => {
    const options = providerModels();
    const extra = { provider: "future-provider", id: "future", label: "Future model", supportedEfforts: [] } as unknown as BrainModelOption;
    await renderWorkspace(localBotClient(undefined, { [botChannels.modelOptions]: () => [extra, ...[...options].reverse()] }));
    const menu = openModelMenu();
    await within(menu).findByRole("menuitemradio", { name: "Future model" });

    const labels = brainProviders.map((provider) => provider === "custom" ? "Custom OpenAI-compatible" : brainProviderLabels[provider].zh);
    expect(within(menu).getAllByRole("group").map((group) => group.getAttribute("aria-label"))).toEqual([...labels, "future-provider"]);
    const claude = within(menu).getByRole("group", { name: "Claude Code" });
    expect(claude.querySelector(".bot-composer__model-group-head")?.textContent).toBe("Claude CodeWork");
    expect(claude.querySelector(".bot-composer__model-account")?.textContent).toBe("Work");
    expect(within(menu).getAllByRole("menuitemradio").filter((option) => option.getAttribute("aria-checked") === "true")).toHaveLength(1);
  });

  it.each(["antigravity", "deepseek", "gemini", "openai", "custom"] as const)("selects a %s model with its provider and supported thinking depths", async (provider) => {
    const options = providerModels();
    const client = multiProviderClient(options, { reasoningEffort: "high" });
    client.repository.initialize(null);
    const conversation = client.repository.snapshot().conversations[0];
    const invoke = vi.spyOn(client, "invoke");
    await renderWorkspace(client);

    const menu = openModelMenu();
    const groupLabel = provider === "custom" ? "Custom OpenAI-compatible" : brainProviderLabels[provider].zh;
    const group = await within(menu).findByRole("group", { name: groupLabel });
    const model = options.find((option) => option.provider === provider)!;
    fireEvent.click(within(group).getByRole("menuitemradio", { name: model.label }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.setConversationOptions, {
      id: conversation.id, brainProvider: provider, brainModel: model.id,
      reasoningEffort: "auto",
    }));
    await waitFor(() => expect(screen.getByRole("button", { name: "模型" }).textContent).toContain(model.label));
    expect(document.querySelector(`.bot-composer__model-mark--${provider}`)).not.toBeNull();

    const reopened = openModelMenu();
    expect(within(reopened).getAllByRole("menuitemradio").filter((option) => option.getAttribute("aria-checked") === "true")).toEqual([
      within(within(reopened).getByRole("group", { name: groupLabel })).getByRole("menuitemradio", { name: model.label }),
    ]);
    fireEvent.click(screen.getByRole("button", { name: "思考深度" }));
    const effortMenu = document.querySelector<HTMLElement>(".bot-composer__choice-menu--effort")!;
    expect(within(effortMenu).getAllByRole("menuitemradio").map((option) => option.textContent?.replace("✓", ""))).toEqual(provider === "deepseek" ? ["自动", "高"] : ["自动"]);
  });

  it("marks the saved AGY tier as its family and sends a canonical model when changing the tier", async () => {
    const models: BrainModelOption[] = [...providerModels(), {
      provider: "antigravity", id: "neon", label: "Neon", supportedEfforts: ["high", "xhigh"],
      variants: { xhigh: "neon-xhigh", high: "neon-high" },
    }];
    const client = multiProviderClient(models, { brainProvider: "antigravity", brainModel: "neon-xhigh", reasoningEffort: "high" });
    const invoke = vi.spyOn(client, "invoke");
    await renderWorkspace(client);
    await waitFor(() => expect(screen.getByRole("button", { name: "模型" }).textContent).toContain("Neon"));
    expect(within(openModelMenu()).getByRole("menuitemradio", { name: "Neon" }).getAttribute("aria-checked")).toBe("true");
    const effort = screen.getByRole("button", { name: "思考深度" });
    expect(effort.textContent).toContain("极高");
    fireEvent.click(effort);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "高" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.setConversationOptions,
      expect.objectContaining({ brainModel: "neon", reasoningEffort: "high" })));
  });

  it("distinguishes same-named models from OpenAI and Custom without duplicate React keys", async () => {
    const client = await renderWorkspace(multiProviderClient(providerModels()));
    const invoke = vi.spyOn(client, "invoke");
    const errors = vi.spyOn(console, "error");
    for (const [provider, label] of [["openai", "OpenAI API"], ["custom", "Custom OpenAI-compatible"]] as const) {
      const menu = openModelMenu();
      const group = await within(menu).findByRole("group", { name: label });
      expect(within(menu).getAllByRole("menuitemradio", { name: "Shared model" })).toHaveLength(2);
      fireEvent.click(within(group).getByRole("menuitemradio", { name: "Shared model" }));
      await waitFor(async () => expect((await client.snapshot()).conversations[0]).toMatchObject({ brainProvider: provider, brainModel: "shared-model" }));
      expect(invoke).toHaveBeenCalledWith(botChannels.setConversationOptions, expect.objectContaining({ brainProvider: provider, brainModel: "shared-model" }));
    }
    expect(errors.mock.calls.flat().join(" ")).not.toMatch(/same key|unique.*key/i);
  });

  it("disables unavailable models and explains missing keys and CLI installs", async () => {
    const options = providerModels().map((option) => ({ ...option,
      ...(option.provider === "openai" ? { unavailableReason: "Add an OpenAI API key" } : {}),
      ...(option.provider === "gemini" ? { unavailableReason: "Install Gemini CLI" } : {}),
    }));
    const client = await renderWorkspace(localBotClient(undefined, { [botChannels.modelOptions]: () => options }));
    const invoke = vi.spyOn(client, "invoke");
    const menu = openModelMenu();
    for (const reason of ["Add an OpenAI API key", "Install Gemini CLI"]) {
      const explanation = await within(menu).findByText(reason);
      const option = explanation.closest("button")!;
      expect(option.disabled).toBe(true);
      expect(explanation.classList.contains("bot-composer__model-unavailable")).toBe(true);
      fireEvent.click(option);
    }
    expect(invoke.mock.calls.some(([channel]) => channel === botChannels.setConversationOptions)).toBe(false);
    expect(screen.getByRole("button", { name: "模型" }).getAttribute("aria-expanded")).toBe("true");
  });

  it("refreshes on each model menu open and immediately lists newly configured providers", async () => {
    let options = providerModels().filter((option) => option.provider === "codex");
    const fetchModels = vi.fn(() => options);
    await renderWorkspace(localBotClient(undefined, { [botChannels.modelOptions]: fetchModels }));
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(1));
    let menu = openModelMenu();
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
    expect(within(menu).getAllByRole("group")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "模型" }));

    options = providerModels();
    menu = openModelMenu();
    await within(menu).findByRole("group", { name: "Gemini" });
    expect(fetchModels).toHaveBeenCalledTimes(3);
    expect(within(menu).getAllByRole("group")).toHaveLength(brainProviders.length);
  });

  it("deduplicates concurrent refreshes, refreshes on focus and account/settings updates, and cleans up listeners", async () => {
    let resolve!: (options: BrainModelOption[]) => void;
    const fetchModels = vi.fn((): Promise<BrainModelOption[]> => new Promise((done) => { resolve = done; }));
    let accountChanged!: () => void;
    const unsubscribe = vi.fn();
    vi.stubGlobal("moshi", { onRateLimitsUpdated: (listener: () => void) => { accountChanged = listener; return unsubscribe; } });
    const client = await renderWorkspace(localBotClient(undefined, { [botChannels.modelOptions]: fetchModels }));
    const menu = openModelMenu();
    fireEvent(window, new Event("focus"));
    act(() => { accountChanged(); client.emit([]); });
    expect(fetchModels).toHaveBeenCalledTimes(1);
    await act(async () => resolve(providerModels()));
    expect(within(menu).getAllByRole("group")).toHaveLength(brainProviders.length);

    fireEvent(window, new Event("focus"));
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
    await act(async () => resolve(providerModels().map((option) => ({ ...option, accountLabel: "Personal" }))));
    act(() => accountChanged());
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(3));
    await act(async () => resolve(providerModels()));
    act(() => client.emit([]));
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(4));

    cleanup();
    expect(unsubscribe).toHaveBeenCalledOnce();
    fireEvent(window, new Event("focus"));
    expect(fetchModels).toHaveBeenCalledTimes(4);
    await act(async () => resolve([]));
  });

  it("updates an open menu from a push and rechecks after expiry even if the first IPC never returned", async () => {
    let push!: (options: BrainModelOption[]) => void;
    const invoke = vi.fn().mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(providerModels().filter((row) => row.provider === "gemini"));
    const catalogBridge = {
      invoke, onModelOptionsUpdated: (listener: typeof push) => { push = listener; return vi.fn(); },
    } as unknown as Window["moshi"];
    await renderWorkspace(Object.assign(localBotClient(), { catalogBridge }));
    const menu = openModelMenu();
    act(() => push(providerModels()));
    expect(within(menu).getByRole("group", { name: "DeepSeek" })).toBeTruthy();
    expect(invoke).toHaveBeenCalledOnce();
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 16_000);
    try {
      fireEvent(window, new Event("focus"));
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
      expect(within(menu).queryByRole("group", { name: "DeepSeek" })).toBeNull();
      expect(within(menu).getByRole("group", { name: "Gemini" })).toBeTruthy();
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the last catalogue after a failed refresh and retries on reopening", async () => {
    const fetchModels = vi.fn().mockResolvedValueOnce(providerModels()).mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(providerModels());
    await renderWorkspace(localBotClient(undefined, { [botChannels.modelOptions]: fetchModels }));
    const menu = openModelMenu();
    await within(menu).findByRole("group", { name: "DeepSeek" });
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    openModelMenu();
    await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(3));
  });

  it("reuses an in-flight catalogue request when StrictMode replays mount effects", async () => {
    let resolve!: (options: BrainModelOption[]) => void;
    const fetchModels = vi.fn(() => new Promise<BrainModelOption[]>((done) => { resolve = done; }));
    const client = localBotClient(undefined, { [botChannels.modelOptions]: fetchModels });
    render(<StrictMode><BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} /></StrictMode>);
    await workspaceLoaded();
    const menu = openModelMenu();
    expect(fetchModels).toHaveBeenCalledTimes(1);
    await act(async () => resolve(providerModels()));
    expect(within(menu).getAllByRole("group")).toHaveLength(brainProviders.length);
  });

  it("ignores stale catalogue responses after replacing the client", async () => {
    let resolveOld!: (options: BrainModelOption[]) => void;
    let resolveNew!: (options: BrainModelOption[]) => void;
    const previous = localBotClient(undefined, { [botChannels.modelOptions]: () => new Promise<BrainModelOption[]>((done) => { resolveOld = done; }) });
    const fetchNew = vi.fn(() => new Promise<BrainModelOption[]>((done) => { resolveNew = done; }));
    const next = localBotClient(undefined, { [botChannels.modelOptions]: fetchNew });
    const view = render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={previous} />);
    await workspaceLoaded();
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={next} />);
    await waitFor(() => expect(fetchNew).toHaveBeenCalledOnce());
    const menu = openModelMenu();
    await act(async () => resolveNew(providerModels().filter((option) => option.provider === "gemini")));
    expect(within(menu).getByRole("group", { name: "Gemini" })).toBeTruthy();
    await act(async () => resolveOld(providerModels().filter((option) => option.provider === "codex")));
    expect(within(menu).queryByRole("group", { name: "Codex / GPT" })).toBeNull();
    expect(within(menu).getByRole("group", { name: "Gemini" })).toBeTruthy();
  });

  it("uses the provider default model and its efforts even when it is not the first catalogue entry", async () => {
    const options: BrainModelOption[] = [
      { provider: "deepseek", id: "other", label: "Other DeepSeek", supportedEfforts: ["low"] },
      ...providerModels(),
    ];
    await renderWorkspace(multiProviderClient(options, { brainProvider: "deepseek" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "模型" }).textContent).toBe("deepseek model"));
    const menu = openModelMenu();
    expect(within(menu).getByRole("menuitemradio", { name: "deepseek model" }).getAttribute("aria-checked")).toBe("true");
    expect(within(menu).getByRole("menuitemradio", { name: "Other DeepSeek" }).getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "思考深度" }));
    expect(screen.getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual(["自动✓", "高"]);
  });

  it.each(["gemini", "opencode", "deepseek", "openai", "custom"] as const)("uses a provider-specific fallback for %s before its catalogue is available", async (provider) => {
    const client = multiProviderClient([], { brainProvider: provider });
    await renderWorkspace(client);
    expect(screen.getByRole("button", { name: "模型" }).textContent).toBe(brainProviderLabels[provider].zh);
    fireEvent.click(screen.getByRole("button", { name: "思考深度" }));
    expect(screen.getAllByRole("menuitemradio").map((option) => option.textContent)).toEqual(["自动✓"]);
  });

  it("lists all catalogue providers and account labels in Bot settings, saves the chosen model, and shows it in the composer", async () => {
    const options = providerModels().map((option) => option.provider === "gemini" ? { ...option, unavailableReason: "Install Gemini CLI" } : option);
    const client = await renderWorkspace(localBotClient(undefined, { [botChannels.modelOptions]: () => options }));
    const updateBot = vi.spyOn(client, "updateBot");
    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    const editor = screen.getByRole("dialog", { name: "Bot 设置" });
    const select = within(editor).getByLabelText("模型");
    await waitFor(() => expect(select.querySelectorAll("optgroup")).toHaveLength(brainProviders.length));
    expect(select.querySelector('optgroup[label="Claude Code · Work"]')).not.toBeNull();
    expect((within(select).getByRole("option", { name: "gemini model — Install Gemini CLI" }) as HTMLOptionElement).disabled).toBe(true);
    fireEvent.change(select, { target: { value: "deepseek|deepseek-model" } });
    fireEvent.change(within(editor).getByLabelText("思考深度"), { target: { value: "high" } });
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(updateBot).toHaveBeenCalledWith("personal-assistant", expect.objectContaining({ defaultAgent: "deepseek", model: "deepseek-model", reasoningEffort: "high" })));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bot 设置" })).toBeNull());
    expect(screen.getByRole("button", { name: "模型" }).textContent).toContain("deepseek model");
    fireEvent.click(screen.getByRole("button", { name: "模型" }));
    const modelMenu = screen.getByRole("menu", { name: "模型" });
    expect(within(modelMenu).getByRole("menuitemradio", { name: "deepseek model" }).getAttribute("aria-checked")).toBe("true");
  });

  it("preserves a Bot's provider-default selection when the catalogue uses a nonempty default model id", async () => {
    const client = localBotClient(undefined, { [botChannels.modelOptions]: providerModels });
    client.repository.initialize(null);
    const bot = client.repository.getBot("personal-assistant")!;
    client.repository.updateBot(bot.id, { ...bot, defaultAgent: "deepseek", reasoningEffort: "high" });
    await renderWorkspace(client);
    await waitFor(() => expect(screen.getByRole("button", { name: "模型" }).textContent).toBe("deepseek model"));
    fireEvent.click(screen.getByRole("button", { name: "Bot 设置" }));
    const editor = screen.getByRole("dialog", { name: "Bot 设置" });
    const select = within(editor).getByLabelText("模型") as HTMLSelectElement;
    expect(select.value).toBe("deepseek|");
    expect(select.selectedOptions[0].textContent).toBe("DeepSeek（默认）");
    expect((within(editor).getByLabelText("思考深度") as HTMLSelectElement).value).toBe("high");
    expect(within(editor).queryByRole("option", { name: "低" })).toBeNull();
    fireEvent.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Bot 设置" })).toBeNull());
    expect(client.repository.getBot(bot.id)?.model).toBeUndefined();
  });

  it("lets a direct chat switch the Bot's own model and depth directly from the composer", async () => {
    const client = localBotClient(undefined, {
      "bot:agent-backends": () => [{ id: "claude", label: "Claude Code", capabilities: {}, availability: { ok: true } }],
      "bot:model-options": () => [
        { provider: "codex", id: "", label: "Codex（默认）", isDefault: true, supportedEfforts: ["low", "medium"] },
        { provider: "claude", id: "opus", label: "Opus", supportedEfforts: ["low", "medium", "high"] },
      ],
    });
    client.repository.initialize(null);
    const bot = client.repository.getBot("personal-assistant")!;
    client.repository.updateBot(bot.id, { ...bot, defaultAgent: "claude", model: "opus", reasoningEffort: "high" });
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.name === "个人助手")!;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", assistant.id);
    await renderWorkspace(client);
    const model = await screen.findByRole("button", { name: "模型" });
    await waitFor(() => expect(model.textContent).toContain("Opus"));
    expect(screen.getByRole("button", { name: "思考深度" }).textContent).toContain("高");
    fireEvent.click(model);
    const menu = await screen.findByRole("menu", { name: "模型" });
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Codex（默认）" }));
    await waitFor(() => expect(client.repository.getBot(bot.id)?.defaultAgent).toBe("codex"));
    expect(client.repository.getBot(bot.id)?.model).toBeUndefined();
    expect(client.repository.getConversation(assistant.id)?.brainProvider).toBe("codex");
    fireEvent.click(screen.getByRole("button", { name: "思考深度" }));
    const effortMenu = await screen.findByRole("menu", { name: "思考深度" });
    fireEvent.click(within(effortMenu).getByRole("menuitemradio", { name: "低" }));
    await waitFor(() => expect(client.repository.getBot(bot.id)?.reasoningEffort).toBe("low"));
    expect(client.repository.getConversation(assistant.id)?.reasoningEffort).toBe("low");
  });

  it("stays in the open conversation when a Bot posts in another one", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const other = client.repository.createBot({ name: "别的 Bot", avatar: "🧪", avatarKind: "emoji", responsibility: "r", environment: "本机" });
    const assistant = client.repository.snapshot().conversations.find((conversation) => conversation.name === "个人助手")!;
    // The newest conversation (the new Bot's) opens by default.
    await renderWorkspace(client);
    const openName = () => document.querySelector(".bot-chat__identity strong")?.textContent;
    await waitFor(() => expect(openName()).toBe("别的 Bot"));
    // A message in the other conversation moves it to the top of the list.
    client.repository.appendMessage({ conversationId: assistant.id, sender: "bot", senderBotId: "personal-assistant", text: "进度更新" });
    await screen.findAllByText("进度更新");
    expect(openName()).toBe("别的 Bot");
    expect(other.conversation.id).toBeTruthy();
  });

  it("shows Core errors instead of losing the draft", async () => {
    const client = await renderWorkspace();
    vi.spyOn(client, "sendMessage").mockRejectedValue(new Error("Error invoking remote method 'bot:send-message': Error: 消息过长"));

    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "很长的消息" } });
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });

    expect((await screen.findByRole("alert")).textContent).toBe("消息过长");
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("很长的消息");
  });

  it("sends an image without text from the send button and releases its preview after success", async () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:one"), revokeObjectURL: revoke });
    const client = localBotClient(undefined, { "bot:save-image": () => ({ kind: "image", id: "img-one", label: "图片" }) });
    await renderWorkspace(client);
    fireEvent.paste(screen.getByLabelText("消息"), { clipboardData: { files: [new File(["abc"], "pic.png", { type: "image/png" })] } });
    await screen.findByRole("button", { name: "去掉图片 图片 1" });
    const send = screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement;
    expect(send.disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(client.repository.messages(client.repository.snapshot().conversations[0].id).at(-1)?.text).toBe("（图片）"));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith("blob:one"));
  });

  it("releases a rejected image preview when a new draft prevents restoring attachments", async () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:rejected"), revokeObjectURL: revoke });
    const client = localBotClient(undefined, { "bot:save-image": () => ({ kind: "image", id: "img-rejected", label: "图片" }) });
    let reject!: (reason: Error) => void;
    vi.spyOn(client, "sendMessage").mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await renderWorkspace(client);
    fireEvent.paste(screen.getByLabelText("消息"), { clipboardData: { files: [new File(["abc"], "pic.png", { type: "image/png" })] } });
    await screen.findByRole("button", { name: "去掉图片 图片 1" });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).title).toBe("发送消息"));
    fireEvent.keyDown(screen.getByLabelText("消息"), { key: "Enter" });
    await waitFor(() => expect(reject).toBeTypeOf("function"));
    fireEvent.change(screen.getByLabelText("消息"), { target: { value: "新的草稿" } });
    await act(async () => reject(new Error("发送失败")));
    expect((screen.getByLabelText("消息") as HTMLTextAreaElement).value).toBe("新的草稿");
    expect(screen.queryByRole("button", { name: "去掉图片 图片 1" })).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:rejected");
  });

  it("releases a rejected image preview after the user switches conversations", async () => {
    const revoke = vi.fn();
    vi.stubGlobal("URL", { ...URL, createObjectURL: vi.fn(() => "blob:other-chat"), revokeObjectURL: revoke });
    const client = localBotClient(undefined, { "bot:save-image": () => ({ kind: "image", id: "img-switch", label: "图片" }) });
    client.repository.initialize(null);
    const first = client.repository.snapshot().conversations[0];
    const second = client.repository.createBot({ name: "第二个", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", first.id);
    let reject!: (reason: Error) => void;
    vi.spyOn(client, "sendMessage").mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
    await renderWorkspace(client);
    fireEvent.paste(screen.getByLabelText("消息"), { clipboardData: { files: [new File(["abc"], "pic.png", { type: "image/png" })] } });
    await screen.findByRole("button", { name: "去掉图片 图片 1" });
    await waitFor(() => expect((screen.getByRole("button", { name: "发送消息" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "发送消息" }));
    await waitFor(() => expect(reject).toBeTypeOf("function"));
    fireEvent.click(document.querySelector(`[data-conversation-id="${second.id}"]`)!);
    await act(async () => reject(new Error("发送失败")));
    expect(screen.queryByRole("button", { name: "去掉图片 图片 1" })).toBeNull();
    expect(revoke).toHaveBeenCalledWith("blob:other-chat");
  });

  it("shows a blackboard failure separately from an empty blackboard and can retry", async () => {
    let failures = 1;
    const client = localBotClient(undefined, { "bot:group-board": () => {
      if (failures--) throw new Error("读取黑板失败");
      return [{ handoffId: "h1", member: "检查", task: "重试成功", state: "waiting", updatedAt: "t" }];
    } });
    client.repository.initialize(null);
    const helper = client.repository.createBot({ name: "检查", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" }).bot;
    const group = client.repository.createGroup({ name: "检查群", memberIds: ["personal-assistant", helper.id] });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", group.id);
    await renderWorkspace(client);
    await waitFor(() => expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe("检查群"));
    fireEvent.click(screen.getByRole("button", { name: "更多对话操作" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "群黑板" }));
    const dialog = await screen.findByRole("dialog", { name: "群黑板" });
    expect((await within(dialog).findByRole("alert", {}, { timeout: 2_000 })).textContent).toContain("读取黑板失败");
    expect(within(dialog).queryByText("还没有派出的任务。")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: "重试" }));
    expect(await within(dialog).findByText("重试成功")).toBeTruthy();
  });

  it("keeps the terminal chip when handing the Agent back fails", async () => {
    const target = { hostId: "moshi-core", sessionId: "native-one", transport: "native" as const, provider: "codex" as const, cwd: "/tmp/project" };
    const client = localBotClient(undefined, {
      "bot:terminal-sessions": () => [target.sessionId],
      "bot:terminal-return": () => { throw new Error("交还失败"); },
    });
    client.repository.initialize(null);
    client.repository.setConversationOptions(client.repository.snapshot().conversations[0].id, { linkedTargets: [target] });
    await renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: "交还 Bot" }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("交还失败"));
    expect(screen.getByRole("button", { name: "交还 Bot" })).toBeTruthy();
  });

  it("does not create a second Bot when refreshing after the first creation fails", async () => {
    const client = await renderWorkspace();
    const invoke = vi.spyOn(client, "invoke");
    const creates = () => invoke.mock.calls.filter(([channel]) => channel === botCoreChannels.createBot);
    const snapshot = vi.spyOn(client, "snapshot").mockRejectedValue(new Error("刷新失败"));
    const editor = openNewBot();
    fireEvent.change(within(editor).getByLabelText("Bot 名称"), { target: { value: "只创建一次" } });
    fireEvent.click(within(editor).getByRole("button", { name: "创建" }));
    await waitFor(() => expect(creates()).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建 Bot" })).toBeNull());
    expect((await screen.findByRole("alert")).textContent).toContain("刷新失败");
    expect(client.repository.snapshot().bots.filter((bot) => bot.name === "只创建一次")).toHaveLength(1);
    snapshot.mockRestore();
  });

  it("locks Bot creation while its first request is pending", async () => {
    const client = await renderWorkspace();
    const original = client.invoke.bind(client);
    let complete!: () => void;
    let creates = 0;
    vi.spyOn(client, "invoke").mockImplementation(<T,>(channel: string, payload?: unknown) => {
      if (channel !== botCoreChannels.createBot) return original<T>(channel, payload);
      creates += 1;
      return new Promise<T>((resolve) => { complete = () => { void original<T>(channel, payload).then(resolve); }; });
    });
    const editor = openNewBot();
    fireEvent.change(within(editor).getByLabelText("Bot 名称"), { target: { value: "只写一次" } });
    fireEvent.click(within(editor).getByRole("button", { name: "创建" }));
    fireEvent.click(within(editor).getByRole("button", { name: /创建/u }));
    expect(creates).toBe(1);
    await act(async () => complete());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "创建 Bot" })).toBeNull());
  });

  it("ignores a picker confirmation that completes after switching conversations", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const first = client.repository.snapshot().conversations[0];
    const second = client.repository.createBot({ name: "第二个", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation;
    const target = { hostId: "moshi-core", sessionId: "native-first", transport: "native" as const, provider: "codex" as const, cwd: "/tmp/project" };
    client.repository.setConversationOptions(first.id, { linkedTargets: [target] });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", first.id);
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = await screen.findByRole("dialog", { name: "选择要接管的会话" });
    fireEvent.click(within(picker).getByRole("button", { name: "选择" }));
    fireEvent.click(document.querySelector(`[data-conversation-id="${second.id}"]`)!);
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "选择要接管的会话" })).toBeNull());
    expect(client.repository.getConversation(second.id)?.linkedTargets ?? []).toEqual([]);
    expect(screen.queryByText(/接管 .*native-first/)).toBeNull();
  });

  it("does not apply a delayed native target to another conversation", async () => {
    let resolve!: (value: unknown) => void;
    const client = localBotClient(undefined, {
      "bot:agent-backends": () => [{ id: "codex", label: "Codex", capabilities: { locations: ["local"] }, availability: { ok: true } }],
      "bot:native-target-pick": () => new Promise((done) => { resolve = done; }),
    });
    client.repository.initialize(null);
    const first = client.repository.snapshot().conversations[0];
    const second = client.repository.createBot({ name: "第二个", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", first.id);
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "添加关联" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /接管会话/ }));
    const picker = await screen.findByRole("dialog", { name: "选择要接管的会话" });
    fireEvent.click(await within(picker).findByRole("button", { name: /Codex/ }));
    await waitFor(() => expect(resolve).toBeTypeOf("function"));
    fireEvent.click(document.querySelector(`[data-conversation-id="${second.id}"]`)!);
    await act(async () => resolve({ hostId: "moshi-core", sessionId: "late", transport: "native", provider: "codex", cwd: "/tmp/project" }));
    expect(client.repository.getConversation(first.id)?.linkedTargets ?? []).toEqual([]);
    expect(client.repository.getConversation(second.id)?.linkedTargets ?? []).toEqual([]);
    expect(screen.queryByText(/接管 .*late/)).toBeNull();
  });

  it("lets a failed notification thread lookup be retried without switching chats", async () => {
    let fail = true;
    let originalId = "";
    const client = localBotClient(undefined, { "bot:thread-parent": () => {
      if (fail) throw new Error("网络暂时中断");
      return originalId;
    } });
    client.repository.initialize(null);
    const original = client.repository.snapshot().conversations[0];
    originalId = original.id;
    const other = client.repository.createBot({ name: "别的 Bot", avatar: "X", avatarKind: "emoji", responsibility: "r", environment: "本机" }).conversation;
    window.localStorage.setItem("moshi-hub.bot-active-conversation", other.id);
    render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} focusRequest={{ conversationId: "thread-notification", request: 1 }} />);
    await workspaceLoaded();
    expect((await screen.findByRole("alert")).textContent).toContain("网络暂时中断");
    expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe("别的 Bot");
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "重试打开" }));
    await waitFor(() => expect(document.querySelector(".bot-chat__identity strong")?.textContent).toBe(original.name));
    expect(screen.queryByRole("alert")).toBeNull();
  }, 12_000);

  it("keeps the runtime center open and explains a failed thread lookup", async () => {
    const client = localBotClient(undefined, { "bot:thread-parent": () => { throw new Error("找不到父会话"); } },
      (snapshot) => ({ ...snapshot, executions: [runtimeExecution("thread-missing")] }));
    await renderWorkspace(client, { runtimeCenterRequest: { request: 1 } });
    const dialog = await screen.findByRole("dialog", { name: "运行中心" });
    fireEvent.click(within(dialog).getByRole("button", { name: "打开对话" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("找不到父会话");
    expect(screen.getByRole("dialog", { name: "运行中心" })).toBeTruthy();
  });

  it("keeps the last event list during a failed runtime poll", async () => {
    let calls = 0;
    const client = localBotClient(undefined, { "execution:runtime-events": () => {
      if (calls++ > 0) throw new Error("事件暂不可用");
      return [{ id: "event-one", executionId: "runtime-one", source: "codex", type: "tool_started", at: "2026-10-01T00:00:00Z", title: "保留这一条" }];
    } }, (snapshot) => ({ ...snapshot, executions: [runtimeExecution(snapshot.conversations[0].id)] }));
    await renderWorkspace(client, { runtimeCenterRequest: { request: 1 } });
    const dialog = await screen.findByRole("dialog", { name: "运行中心" });
    fireEvent.click(within(dialog).getByRole("button", { name: /runner/ }));
    expect(await within(dialog).findByText("保留这一条")).toBeTruthy();
    expect((await within(dialog).findByRole("alert")).textContent).toContain("事件暂不可用");
    expect(within(dialog).getByText("保留这一条")).toBeTruthy();
  });

  it("reports a runtime event failure inside the dialog", async () => {
    const client = localBotClient(undefined, { "execution:runtime-events": () => { throw new Error("事件读取失败"); } },
      (snapshot) => ({ ...snapshot, executions: [runtimeExecution(snapshot.conversations[0].id)] }));
    await renderWorkspace(client, { runtimeCenterRequest: { request: 1 } });
    const dialog = await screen.findByRole("dialog", { name: "运行中心" });
    fireEvent.click(within(dialog).getByRole("button", { name: /runner/ }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("事件读取失败");
  });

  it("does not claim a terminal command was copied when clipboard writing fails", async () => {
    const target = { hostId: "moshi-core", sessionId: "native-one", transport: "native" as const, provider: "codex" as const, cwd: "/tmp/project" };
    const client = localBotClient(undefined, { "bot:terminal-sessions": () => [], "bot:terminal-continue": () => ({ command: "codex resume native-one" }) });
    client.repository.initialize(null);
    client.repository.setConversationOptions(client.repository.snapshot().conversations[0].id, { linkedTargets: [target] });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error("写入被拒")) } });
    await renderWorkspace(client);
    fireEvent.click(await screen.findByRole("button", { name: "终端" }));
    await screen.findByText("codex resume native-one");
    expect(screen.queryByText(/已复制，在终端运行/)).toBeNull();
    expect(screen.getByText(/手动复制/)).toBeTruthy();
  });
});


describe("Wave-2 workspace integration", () => {
  it.each(["no Bots", "no conversations"])("offers a sidebar toggle in the empty header with %s", async (emptyState) => {
    const client = localBotClient(undefined, {}, (snapshot) => ({
      ...snapshot,
      bots: emptyState === "no Bots" ? [] : snapshot.bots,
      conversations: [],
    }));
    const onToggle = vi.fn();
    const onSummaryChange = vi.fn();
    render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} onSummaryChange={onSummaryChange}
      sidebarToggle={<button type="button" onClick={onToggle}>Show sidebar</button>} />);
    await waitFor(() => expect(onSummaryChange).toHaveBeenLastCalledWith(expect.objectContaining({
      status: "已保存到本机 ELO Core",
    })));

    const toggle = screen.getByRole("button", { name: "Show sidebar" });
    expect(toggle.closest(".bot-workspace__empty-header")).not.toBeNull();
    expect(screen.getByRole("heading", { name: "选择一个 Bot 开始工作" })).toBeTruthy();
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("puts the sidebar toggle before the chat identity and preserves both sidebar portals", async () => {
    const slots = render(<><div data-testid="bot-list-slot" /><div data-testid="bot-actions-slot" /></>);
    const sidebar = { list: slots.getByTestId("bot-list-slot"), actions: slots.getByTestId("bot-actions-slot") };
    const client = localBotClient();
    const onToggle = vi.fn();
    const workspace = (hidden: boolean) => (
      <div className={hidden ? "hub-layout--sidebar-hidden" : ""}>
        <BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} sidebar={sidebar}
          sidebarToggle={<button type="button" onClick={onToggle}>Show sidebar</button>} />
      </div>
    );
    const view = render(workspace(false));
    await workspaceLoaded();
    const row = sidebar.list.querySelector(".bot-conversation");
    const actions = within(sidebar.actions);
    const action = actions.getByRole("button", { name: "发起新对话" });
    expect(actions.queryByRole("button", { name: "新建 Bot 或群聊" })).toBeNull();
    expect(actions.getAllByRole("button")).toEqual([
      actions.getByRole("button", { name: "搜索 Bot 和对话" }),
      actions.getByRole("button", { name: "Bot 选项" }),
      action,
    ]);

    view.rerender(workspace(true));
    const toggle = screen.getByRole("button", { name: "Show sidebar" });
    const identity = view.container.querySelector(".bot-chat__header .bot-chat__identity");
    expect(identity?.firstElementChild?.contains(toggle)).toBe(true);
    expect(sidebar.list.querySelector(".bot-conversation")).toBe(row);
    expect(actions.getByRole("button", { name: "发起新对话" })).toBe(action);
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledOnce();
  });

  it("defers the full snapshot refresh while hidden and refreshes as soon as it becomes visible", async () => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    const snapshot = vi.spyOn(client, "snapshot");
    const view = render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active={false} />);
    await workspaceLoaded();
    snapshot.mockClear();

    act(() => client.emit([conversationId]));
    await Promise.resolve();
    expect(snapshot).not.toHaveBeenCalled();

    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} active />);
    await waitFor(() => expect(snapshot).toHaveBeenCalledOnce());
  });

  it("keeps the empty chat free of any overview controls or extra row", async () => {
    const client = localBotClient(undefined, {}, (snapshot) => ({ ...snapshot, conversations: [] }));
    render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} />);
    await screen.findByText("选择一个 Bot 开始工作");
    expect(screen.queryByRole("button", { name: "概览" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Bot 任务概览" })).toBeNull();
    expect(document.querySelector(".bot-chat")?.children).toHaveLength(1);
  });

  it("keeps the chat header first and omits the 运行中心 button even when work is pending", async () => {
    let busy = false;
    const worktree = { requested: true as const, cwd: "/worktrees/fix", branch: "fix/login" };
    const client = localBotClient(undefined, {}, (snapshot) => {
      const conversationId = snapshot.conversations[0].id;
      if (!busy) return snapshot;
      return {
        ...snapshot,
        executions: [
          { ...runtimeExecution(conversationId), worktree },
          { ...runtimeExecution(conversationId), id: "waiting", state: "waiting_approval" },
        ],
        pendingApprovals: [{ id: "approval", executionId: "waiting", command: "npm test", risk: "low", requestedAt: "" }],
        schedules: [{
          id: "daily", conversationId, name: "晨间检查", prompt: "检查项目", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai", enabled: true,
          retryLimit: 0, retryInitialMinutes: 1, retryMaxMinutes: 10, misfirePolicy: "skip", misfireGraceMinutes: 5,
          notifyOnFailure: true, lastExecutionIds: [], createdAt: "", updatedAt: "",
        }],
      };
    });
    const onOpenDiff = vi.fn();
    const view = render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} onOpenDiff={onOpenDiff} />);
    await workspaceLoaded();
    const expectCleanChat = (): void => {
      expect(screen.queryByRole("button", { name: /运行中心/ })).toBeNull();
      expect(screen.queryByRole("button", { name: "概览" })).toBeNull();
      expect(screen.queryByRole("region", { name: "Bot 任务概览" })).toBeNull();
      const chat = document.querySelector<HTMLElement>(".bot-chat");
      expect(chat?.firstElementChild?.classList.contains("bot-chat__header")).toBe(true);
      expect(chat?.style.gridTemplateRows).toBe("");
    };
    expectCleanChat();
    busy = true;
    act(() => client.emit([client.repository.snapshot().conversations[0].id]));
    await screen.findByRole("button", { name: "停止当前运行" });
    expectCleanChat();
    view.rerender(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} onOpenDiff={onOpenDiff} runtimeCenterRequest={{ request: 1 }} />);
    const dialog = screen.getByRole("dialog", { name: "运行中心" });
    expect(within(dialog).getByText("npm test")).toBeTruthy();
    expect(within(dialog).getByText("晨间检查")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "查看 Diff" }));
    expect(onOpenDiff).toHaveBeenCalledWith({ cwd: "/worktrees/fix", hostId: coreHostId, branch: "fix/login" });
  });

  it("runs and toggles automations from the activity panel and opens their settings", async () => {
    let schedule: BotScheduleRecord;
    let rule: RepoRuleRecord;
    let webhookEnabled = true;
    const runSchedule = vi.fn();
    const runRule = vi.fn(() => []);
    const toggleHook = vi.fn(({ enabled }: { enabled: boolean }) => { webhookEnabled = enabled; });
    const saveSchedule = vi.fn((record: BotScheduleRecord) => {
      schedule = record;
      client.emit([record.conversationId]);
      return record;
    });
    const saveRule = vi.fn((record: RepoRuleRecord) => { rule = record; return record; });
    const client = localBotClient(undefined, {
      [botViewChannels.activity]: (input): BotActivityRead => ({
        botId: (input as { botId: string }).botId, feed: [], upcoming: [], history: [],
        lookAround: { setting: LOOK_AROUND_DEFAULTS, running: false, runs: [] },
        automations: 3,
        automationRows: [
          { id: schedule.id, name: schedule.name, target: "审核助手", conversationId: schedule.conversationId, enabled: schedule.enabled, source: "schedule", triggerLabel: "每天 09:00" },
          { id: rule.id, name: "GitHub · team/hub", target: "github.com/team/hub", enabled: rule.enabled, source: "repo_rule", triggerLabel: "新 PR / MR" },
          { id: "release-hook", name: "发布通知", target: "/hooks/release-hook", enabled: webhookEnabled, source: "webhook", triggerLabel: "GitHub" },
        ],
      }),
      [botChannels.scheduleList]: () => [schedule],
      [botChannels.scheduleRun]: runSchedule,
      [botChannels.scheduleSave]: (input) => saveSchedule(input as BotScheduleRecord),
      [botChannels.repoRulesList]: () => [rule],
      [botChannels.repoRulesRunNow]: runRule,
      [botChannels.repoRulesSave]: (input) => saveRule(input as RepoRuleRecord),
      [connectorChannels.webhookUpdate]: (input) => toggleHook(input as { enabled: boolean }),
    }, (snapshot) => ({ ...snapshot, schedules: [schedule] }));
    client.repository.initialize(null);
    const reviewer = client.repository.createBot({ name: "审核助手", avatar: "X", avatarKind: "emoji", responsibility: "审查", environment: "本机", defaultAgent: "claude" });
    client.repository.setConversationOptions(reviewer.conversation.id, { workspace: { kind: "project", hostId: coreHostId, path: "/projects/review" }, brainProvider: "codex" });
    schedule = {
      id: "morning", conversationId: reviewer.conversation.id, name: "晨间检查", prompt: "检查项目", kind: "daily", localTime: "09:00",
      timeZone: "Asia/Shanghai", enabled: false, retryLimit: 0, retryInitialMinutes: 1, retryMaxMinutes: 10,
      misfirePolicy: "skip", misfireGraceMinutes: 5, notifyOnFailure: true, lastExecutionIds: [], createdAt: "", updatedAt: "",
    };
    rule = {
      id: "rule", botId: reviewer.bot.id, conversationId: reviewer.conversation.id, source: "github", repo: "team/hub",
      host: "github.com", triggers: ["pr_opened"], targetBranch: "main", autoReply: true, enabled: true, createdAt: "", updatedAt: "",
    };
    const originalSchedule = schedule;
    const originalRule = rule;
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "审核助手" }));
    fireEvent.click(screen.getByRole("button", { name: "打开对话与动态" }));
    fireEvent.click(screen.getByRole("tab", { name: "动态" }));
    const automations = await screen.findByRole("region", { name: "自动化" });
    const row = (name: string) => within(within(automations).getByRole("article", { name }));
    fireEvent.click(row(schedule.name).getByRole("button", { name: "立即运行" }));
    await waitFor(() => expect(runSchedule).toHaveBeenCalledWith(schedule.id));
    await waitFor(() => expect((row(schedule.name).getByRole("button", { name: "启用" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(row(schedule.name).getByRole("button", { name: "启用" }));
    await row(schedule.name).findByRole("button", { name: "停用" });
    expect(saveSchedule).toHaveBeenCalledWith({ ...originalSchedule, enabled: true });

    fireEvent.click(row("GitHub · team/hub").getByRole("button", { name: "立即检查" }));
    await waitFor(() => expect(runRule).toHaveBeenCalledWith({ id: rule.id }));
    await waitFor(() => expect((row("GitHub · team/hub").getByRole("button", { name: "停用" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(row("GitHub · team/hub").getByRole("button", { name: "停用" }));
    await row("GitHub · team/hub").findByRole("button", { name: "启用" });
    expect(saveRule).toHaveBeenCalledWith({ ...originalRule, enabled: false });

    expect(row("发布通知").queryByRole("button", { name: /立即/ })).toBeNull();
    fireEvent.click(row("发布通知").getByRole("button", { name: "停用" }));
    await row("发布通知").findByRole("button", { name: "启用" });
    expect(toggleHook).toHaveBeenCalledWith({ hookId: "release-hook", enabled: false });

    fireEvent.click(within(automations).getByRole("button", { name: "计划设置" }));
    const dialog = screen.getByRole("dialog", { name: "自动推进" });
    fireEvent.click(within(dialog).getByRole("button", { name: /新建/ }));
    const preview = within(dialog).getByRole("region", { name: "在哪跑与结果去哪" });
    expect(preview.textContent).toContain(resolve("/projects/review"));
    expect(preview.textContent).toContain("Agent：Claude");
    expect(preview.textContent).toContain("审核助手");
    fireEvent.click(within(dialog).getByRole("button", { name: "关闭" }));
    fireEvent.click(within(automations).getByRole("button", { name: "连接器设置" }));
    const editor = screen.getByRole("dialog", { name: "Bot 设置" });
    expect(within(editor).getByRole("tab", { name: "连接器" }).getAttribute("aria-selected")).toBe("true");
    expect((within(editor).getByLabelText("Bot 名称") as HTMLInputElement).value).toBe("审核助手");
  });

  it.each(["group", "thread"] as const)("edits a schedule in its %s from another chat's Activity panel", async (kind) => {
    const client = localBotClient();
    client.repository.initialize(null);
    const initial = client.repository.snapshot();
    const direct = initial.conversations[0];
    const other = client.repository.createBot({ name: "发布助手", avatar: "R", avatarKind: "monogram", responsibility: "", environment: "" });
    const group = client.repository.createGroup({ name: "发布小组", memberIds: [direct.memberIds[0], other.bot.id] });
    const target = kind === "thread"
      ? client.repository.createThread(group.id, { id: "check", title: "发布任务" }).thread
      : group;
    const schedule: BotScheduleRecord = {
      id: "release-check", conversationId: target.id, name: "发布巡检", prompt: "检查发布", kind: "daily", localTime: "09:00",
      timeZone: "Asia/Shanghai", enabled: false, retryLimit: 0, retryInitialMinutes: 1, retryMaxMinutes: 10,
      misfirePolicy: "skip", misfireGraceMinutes: 5, notifyOnFailure: true, lastExecutionIds: [], createdAt: "", updatedAt: "",
    };
    const activity: BotActivityRead = {
      botId: direct.memberIds[0], feed: [], upcoming: [], history: [],
      lookAround: { setting: LOOK_AROUND_DEFAULTS, running: false, runs: [] }, automations: 1,
      automationRows: [
        { id: schedule.id, source: "schedule", name: schedule.name, target: target.name, conversationId: target.id, enabled: false, triggerLabel: "每天 09:00" },
      ],
    };
    const invoke = client.invoke;
    client.invoke = <T,>(channel: string, input?: unknown) => channel === botViewChannels.activity ? Promise.resolve(activity as T) : invoke<T>(channel, input);
    const snapshot = client.snapshot;
    client.snapshot = async () => ({ ...await snapshot(), schedules: [schedule] });
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: direct.name }));
    fireEvent.click(screen.getByRole("button", { name: "打开对话与动态" }));
    fireEvent.click(screen.getByRole("tab", { name: "动态" }));
    const row = await screen.findByRole("article", { name: schedule.name });
    fireEvent.click(within(row).getByRole("button", { name: "编辑" }));
    const dialog = within(await screen.findByRole("dialog", { name: "自动推进" }));
    expect(dialog.getByText(schedule.name)).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "编辑" }));
    expect(dialog.getByRole("region", { name: "在哪跑与结果去哪" }).textContent).toContain(target.name);
  });

  it("focuses the first displayed nested hit when Enter has no top-level search match", async () => {
    const worker: BotChatTreeWorker = {
      key: "old-run", title: "Legacy checkout check", state: "done", startedAt: 1, settledAt: 2, hostId: coreHostId, transport: "native",
    };
    const task: BotChatTreeChat = {
      chatId: "thread-release", title: "Artifact cleanup", origin: "thread", live: "idle", lastActiveAt: 2, closed: false,
      running: [], runningTotal: 0, finished: [worker], finishedTotal: 12, failedTotal: 0,
    };
    const search = vi.fn(({ query }: { query?: string }): BotChatTreeRead => {
      if (query === task.title) return { chats: [task], matches: [{ chatId: task.chatId, workerKeys: null }] };
      if (query === worker.title) return { chats: [task], matches: [{ chatId: task.chatId, workerKeys: [worker.key] }] };
      return { chats: [] };
    });
    await renderWorkspace(localBotClient(undefined, { [botViewChannels.chatTree]: (input) => search(input as { query?: string }) }));
    fireEvent.click(screen.getByRole("button", { name: "搜索 Bot 和对话" }));
    const field = screen.getByRole("searchbox", { name: "搜索 Bot 和对话" });
    for (const query of [task.title, worker.title]) {
      fireEvent.change(field, { target: { value: query } });
      const hit = await screen.findByRole("button", { name: query });
      fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
      expect(document.activeElement).toBe(hit);
    }
    expect(search.mock.calls.map(([input]) => input.query)).toEqual([task.title, worker.title]);
  });

  it("coalesces conversation changes and only re-reads the affected expanded Bot tree", async () => {
    const read = vi.fn(() => ({ chats: [] }));
    const client = localBotClient(undefined, { [botViewChannels.chatTree]: read });
    client.repository.initialize(null);
    const first = client.repository.snapshot().conversations[0];
    const other = client.repository.createBot({ name: "巡检助手", avatar: "R", avatarKind: "monogram", responsibility: "", environment: "" });
    const { thread } = client.repository.createThread(other.conversation.id, { id: "report", title: "巡检报告" });
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: `展开 ${first.name}` }));
    fireEvent.click(screen.getByRole("button", { name: "展开 巡检助手" }));
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    read.mockClear();

    vi.useFakeTimers();
    try {
      act(() => {
        client.emit([thread.id]);
        client.emit([other.conversation.id]);
        client.emit([thread.id]);
        client.emit([]);
      });
      expect(read).not.toHaveBeenCalled();
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(read).toHaveBeenCalledExactlyOnceWith({ botId: other.bot.id });
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses connector overview data while leaving a reconnecting connector without a disconnected badge", async () => {
    const client = localBotClient(undefined, {
      [chatConnectorChannels.overview]: () => ({
        slack: [{ state: "connected" }], discord: [{ state: "reconnecting" }], linear: [{ name: "Engineering" }],
      }),
    });
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "新建 Bot 或群聊" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "从模板新建 Bot" }));
    fireEvent.click(screen.getByRole("button", { name: "预览 事故记录" }));
    const preview = within(screen.getByRole("region", { name: "模板预览" }));
    const connector = (name: string) => within(preview.getByText(name).closest("li")!);
    expect(await connector("Slack").findByText("已连接")).toBeTruthy();
    expect(connector("Discord").getByText("创建后配置")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "预览 反馈汇总" }));
    expect(connector("Linear").getByText("已连接")).toBeTruthy();
  });

  it.each([
    { template: "代码审查", source: "github", triggers: ["pr_opened", "review_requested", "head_updated", "ci_failed"] },
    { template: "CI 失败", source: "gitlab", triggers: ["ci_failed"] },
  ])("persists $template setup on create without running an automatic trial", async ({ template, source, triggers }) => {
    const order: string[] = [];
    const saveOptions = vi.fn((payload: unknown) => {
      order.push("workspace");
      const { id, ...options } = payload as { id: string; workspace: unknown };
      return client.repository.setConversationOptions(id, options);
    });
    const saveRule = vi.fn((draft: unknown) => { order.push("rule"); return { ...(draft as object), id: "new-rule" }; });
    const runRule = vi.fn(() => { order.push("trial"); return []; });
    const pick = vi.fn(() => "/projects/picked");
    const client = localBotClient(undefined, {
      [connectorChannels.overview]: () => ({ github: { ghAvailable: true, accounts: [
        { active: false, host: "github.com", user: "other" }, { active: true, host: "github.enterprise.test", user: "reviewer" },
      ] }, gitlab: [{ host: "code.example.com", tokenSaved: true }] }),
      [botChannels.setConversationOptions]: saveOptions, [botChannels.repoRulesSave]: saveRule, [botChannels.repoRulesRunNow]: runRule,
      [botChannels.scheduleList]: () => [],
      [ipcChannels.localDirectoryPick]: pick,
    });
    client.repository.initialize(null);
    client.repository.setConversationOptions(client.repository.snapshot().conversations[0].id, { workspace: { kind: "project", hostId: coreHostId, path: "/projects/recent" } });
    const send = vi.spyOn(client, "sendMessage");
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "新建 Bot 或群聊" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "从模板新建 Bot" }));
    expect(screen.getByRole("region", { name: "模板列表" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "模板预览" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: template }));
    await screen.findByRole("region", { name: "运行配置" });
    expect(screen.getByText(/GitHub \(gh\) 已连接 · reviewer/)).toBeTruthy();
    expect(screen.getByText(/GitLab 已连接 · code.example.com/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("最近项目"), { target: { value: "/projects/recent" } });
    fireEvent.click(screen.getByRole("button", { name: "选择本地目录" }));
    await screen.findByText(/工作区：\/projects\/picked/);
    expect(pick).toHaveBeenCalledOnce();
    fireEvent.change(screen.getByLabelText("仓库来源"), { target: { value: source } });
    fireEvent.change(screen.getByLabelText("仓库（owner/repo）"), { target: { value: "team/hub" } });
    expect(screen.queryByRole("button", { name: "创建并试跑一次" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(saveRule).toHaveBeenCalledOnce());
    expect(runRule).not.toHaveBeenCalled();
    expect(order).toEqual(["workspace", "rule"]);
    const draft = saveRule.mock.calls[0][0] as RepoRuleDraft;
    expect(saveOptions).toHaveBeenCalledWith({ id: draft.conversationId, workspace: { kind: "project", hostId: coreHostId, path: "/projects/picked" } });
    expect(draft).toEqual({ botId: expect.any(String), conversationId: expect.any(String), source, repo: "team/hub", triggers, enabled: true,
      host: source === "gitlab" ? "code.example.com" : "github.enterprise.test" });
    expect(client.repository.getConversation(draft.conversationId!)?.workspace?.path).toBe(resolve("/projects/picked"));
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { source: "github", slug: "team/service", host: "github.com", target: "GitHub · github.com/team/service" },
    { source: "github", slug: "team/service", host: "github.enterprise.test", target: "GitHub · github.enterprise.test/team/service" },
    { source: "gitlab", slug: "team/platform/service", host: "code.example.com", target: "GitLab · code.example.com/team/platform/service" },
  ])("binds the CI template schedule to $target without a local folder", async ({ source, slug, host, target }) => {
    const core = new CoreDatabase(":memory:");
    const repository = new BotRepository(core);
    const schedules = new BotScheduleStore(core, () => new Date("2026-10-20T01:00:00Z"));
    const rules = new RepoRuleStore(core);
    const spec = botTemplate("ci-failures")!.schedules![0];
    const listSchedules = vi.fn(({ conversationId }: { conversationId: string }) => schedules.list(conversationId));
    const saveSchedule = vi.fn((draft: BotScheduleRecord) => schedules.save(draft));
    let finishOverview!: () => void;
    const overviewReady = new Promise<void>((resolve) => { finishOverview = resolve; });
    const client = localBotClient(repository, {
      [connectorChannels.overview]: () => overviewReady.then(() => ({ github: { ghAvailable: true, accounts: [
        { host: "other.example.com", user: "other", active: false },
        { host: source === "github" ? host : "github.com", user: "reviewer", active: true },
      ] }, gitlab: [] })),
      [botCoreChannels.createBot]: (input) => {
        const created = repository.createBot((input as NewBotInput).draft);
        const draft = { conversationId: created.conversation.id, name: spec.name["zh-CN"], prompt: spec.prompt["zh-CN"],
          kind: "daily" as const, localTime: "09:00", timeZone: "America/New_York", weekdaysOnly: true, enabled: false };
        schedules.save(draft);
        schedules.save({ ...draft, name: "自定义计划", prompt: "保持这个目标" });
        return created;
      },
      [botChannels.scheduleList]: (input) => listSchedules(input as { conversationId: string }),
      [botChannels.scheduleSave]: (input) => saveSchedule(input as BotScheduleRecord),
      [botChannels.repoRulesSave]: (input) => rules.save(input as RepoRuleDraft),
    });
    await renderWorkspace(client);
    const original = repository.snapshot().conversations[0];
    const existing = schedules.save({ conversationId: original.id, name: "异地计划", prompt: "原仓库", kind: "daily", localTime: "09:00", enabled: false });
    fireEvent.click(screen.getByRole("button", { name: "新建 Bot 或群聊" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "从模板新建 Bot" }));
    fireEvent.click(screen.getByRole("button", { name: "CI 失败" }));
    await screen.findByRole("region", { name: "运行配置" });
    fireEvent.change(screen.getByLabelText("仓库来源"), { target: { value: source } });
    if (source === "gitlab") fireEvent.change(screen.getByLabelText("GitLab 主机"), { target: { value: host } });
    fireEvent.change(screen.getByLabelText("仓库（owner/repo）"), { target: { value: slug } });
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(repository.snapshot().bots).toHaveLength(2));
    await act(async () => { finishOverview(); });

    await waitFor(() => expect(saveSchedule).toHaveBeenCalledOnce());
    const saved = rules.list()[0];
    expect(saved).toMatchObject({ source, host, repo: slug });
    expect(listSchedules).toHaveBeenCalledExactlyOnceWith({ conversationId: saved.conversationId });
    expect(repository.getConversation(saved.conversationId)?.workspace).toBeUndefined();
    expect(schedules.list(saved.conversationId)).toMatchObject([
      { name: spec.name["zh-CN"], prompt: `${spec.prompt["zh-CN"]}\n\n目标仓库：${target}`, timeZone: "America/New_York", enabled: false, weekdaysOnly: true },
      { name: "自定义计划", prompt: "保持这个目标" },
    ]);
    expect(schedules.get(existing.id)).toEqual(existing);
  });

  it("saves the selected workspace without sending a trial message when no repository rule is set", async () => {
    const saveOptions = vi.fn((payload: unknown) => {
      const { id, ...options } = payload as { id: string; workspace: unknown };
      return client.repository.setConversationOptions(id, options);
    });
    const client = localBotClient(undefined, {
      [ipcChannels.localDirectoryPick]: () => "/projects/local",
      [botChannels.setConversationOptions]: saveOptions,
    });
    const send = vi.spyOn(client, "sendMessage");
    const invoke = vi.spyOn(client, "invoke");
    await renderWorkspace(client);
    fireEvent.click(screen.getByRole("button", { name: "发起新对话" }));
    fireEvent.click(screen.getByRole("button", { name: /创建 Bot/ }));
    fireEvent.click(screen.getByRole("button", { name: "CI 失败" }));
    fireEvent.click(await screen.findByRole("button", { name: "选择本地目录" }));
    await screen.findByText(/工作区：\/projects\/local/);
    expect(screen.queryByRole("button", { name: "创建并试跑一次" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "创建" }));
    await waitFor(() => expect(saveOptions).toHaveBeenCalledWith(expect.objectContaining({
      workspace: { kind: "project", hostId: coreHostId, path: "/projects/local" },
    })));
    expect(send).not.toHaveBeenCalled();
    expect(invoke.mock.calls.some(([channel]) => channel === botChannels.repoRulesRunNow || channel === botChannels.repoRulesSave)).toBe(false);
  });

  it.each(["file", "diff"] as const)("opens an item %s chip with the linked execution's workspace", async (action) => {
    const client = localBotClient();
    client.repository.initialize(null);
    const conversationId = client.repository.snapshot().conversations[0].id;
    const worker = client.repository.createBot({ name: "执行助手", avatar: "X", avatarKind: "emoji", responsibility: "执行", environment: "本机" });
    window.localStorage.setItem("moshi-hub.bot-active-conversation", conversationId);
    const execution = { ...runtimeExecution(worker.conversation.id), botId: worker.bot.id, cwd: "/repo", goal: "修复登录", worktree: { requested: true as const, path: "/worktrees/login", branch: "fix/login" } };
    const item = fileItem({ id: conversationId, kind: "direct", title: "个人助手" },
      [{ kind: "execution", ref: execution.id, state: "working", title: execution.goal }]);
    const original = client.invoke;
    vi.spyOn(client, "invoke").mockImplementation(async <T,>(channel: string, payload?: unknown): Promise<T> => {
      if (channel === botItemChannels.list) return { items: [item], seen: {} } as T;
      if (channel === botItemChannels.show) return { item, events: [] } as T;
      if (channel === botItemChannels.seen) return undefined as T;
      return original<T>(channel, payload);
    });
    const originalSnapshot = client.snapshot;
    vi.spyOn(client, "snapshot").mockImplementation(async () => ({ ...await originalSnapshot(), executions: [execution] }));
    const open = vi.fn();
    render(<BotWorkspace tasks={[]} stages={[]} hosts={[]} client={client} {...(action === "file" ? { onOpenFile: open } : { onOpenDiff: open })} />);
    await workspaceLoaded();
    await openFileItem();
    fireEvent.click(await screen.findByRole("button", { name: `${action === "file" ? "打开文件" : "查看 Diff"} src/login.ts` }));
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ filePath: "src/login.ts", cwd: "/worktrees/login", hostId: coreHostId }));
    fireEvent.click(screen.getByRole("button", { name: "打开执行记录 修复登录" }));
    expect(screen.queryByRole("dialog", { name: "运行中心" })).toBeNull();
    await waitFor(() => expect(screen.getByLabelText("消息").getAttribute("placeholder")).toContain("执行助手"));
  });

  it("resolves an unlinked file from a sibling task by chat ID and explains a missing workspace", async () => {
    let item: BotItem;
    let executions: ExecutionRecord[] = [];
    const history = vi.fn<() => ExecutionRecord[]>().mockReturnValue([]);
    const client = localBotClient(undefined, {
      [botItemChannels.list]: () => ({ items: [item], seen: {} }),
      [botItemChannels.show]: () => ({ item, events: [] }),
      [executionChannels.list]: history,
    }, (snapshot) => ({ ...snapshot, executions }));
    client.repository.initialize(null);
    const parent = client.repository.snapshot().conversations[0];
    client.repository.setConversationOptions(parent.id, { workspace: { kind: "project", hostId: coreHostId, path: "/projects/parent" } });
    const shown = client.repository.createThread(parent.id, { id: "other", title: "另一个任务" }).thread;
    const owner = client.repository.createThread(parent.id, { id: "login", title: "修复登录" }).thread;
    item = fileItem({ id: owner.id, kind: "thread", title: owner.name });
    executions = [{ ...runtimeExecution(shown.id), cwd: "/worktrees/other" }];
    const open = vi.fn();
    await renderWorkspace(client, { onOpenFile: open, focusRequest: { conversationId: shown.id, request: 1 } });
    await screen.findByRole("region", { name: "当前任务：另一个任务" });
    await openFileItem();
    const file = await screen.findByRole("button", { name: "打开文件 src/login.ts" });
    fireEvent.click(file);
    expect((await screen.findByRole("alert")).textContent).toMatch(/此事项所在任务的工作区.*src\/login\.ts/u);
    expect(history).toHaveBeenCalledExactlyOnceWith({ conversationId: owner.id });
    expect(open).not.toHaveBeenCalled();

    const ownExecution = { ...runtimeExecution(owner.id), id: "login-execution", hostId: "build-mac", cwd: "/worktrees/login" };
    history.mockReturnValue([ownExecution]);
    fireEvent.click(file);
    await waitFor(() => expect(open).toHaveBeenCalledWith(expect.objectContaining({ filePath: "src/login.ts", cwd: "/worktrees/login", hostId: "build-mac" })));

    history.mockClear();
    executions = [...executions, { ...ownExecution, cwd: "/worktrees/current-login" }];
    await act(async () => { client.emit([owner.id]); });
    fireEvent.click(file);
    expect(open).toHaveBeenLastCalledWith(expect.objectContaining({ cwd: "/worktrees/current-login", hostId: "build-mac" }));
    expect(history).not.toHaveBeenCalled();
  });

  it("opens an item diff in its own conversation's worktree subdirectory", async () => {
    let item: BotItem;
    const client = localBotClient(undefined, {
      [botItemChannels.list]: () => ({ items: [item], seen: {} }), [botItemChannels.show]: () => ({ item, events: [] }),
    });
    client.repository.initialize(null);
    const parent = client.repository.snapshot().conversations[0];
    const helper = client.repository.createBot({ name: "项目助手", avatar: "X", avatarKind: "emoji", responsibility: "", environment: "本机" });
    const group = client.repository.createGroup({ name: "项目群", memberIds: [parent.memberIds[0], helper.bot.id] });
    client.repository.setConversationOptions(group.id, { workspace: { kind: "project", hostId: coreHostId, path: "/projects/group",
      worktree: { repo: "/projects/group", path: "/worktrees/group", cwd: "/worktrees/group/app", branch: "fix/login", base: "abcd" } } });
    item = fileItem({ id: group.id, kind: "group", title: group.name });
    const open = vi.fn();
    await renderWorkspace(client, { onOpenDiff: open, focusRequest: { conversationId: parent.id, request: 1 } });
    await openFileItem();
    fireEvent.click(await screen.findByRole("button", { name: "查看 Diff src/login.ts" }));
    expect(open).toHaveBeenCalledWith({ filePath: "src/login.ts", cwd: "/worktrees/group/app", hostId: coreHostId });
  });
});


function repoConnectorView(): BotConnectorsView {
  return {
    botId: "repo-bot", settings: defaultBotConnectorSettings("repo-bot"), policy: defaultBotAccessPolicy("repo-bot"), hooks: [], requests: [], approvalLevel: "readonly",
    server: { settings: DEFAULT_WEBHOOK_SERVER, listening: false, addresses: [], error: null },
    github: { ghAvailable: true, accounts: [{ host: "github.com", user: "reviewer", active: true, source: "keyring", scopes: ["repo"] }], orgs: [], error: null, checkedAt: null },
    gitlab: [{ host: "code.example.com", baseUrl: "https://code.example.com", username: "reviewer", tokenSaved: true, addedAt: 0, lastError: null }],
  };
}

describe("Wave-2 repository connector integration", () => {
  it("refreshes this Bot's rules after save, run and delete with the exact IPC payloads", async () => {
    let rules: RepoRuleRecord[] = [];
    const invoke = vi.fn(async <T,>(channel: string, payload?: unknown): Promise<T> => {
      if (channel === connectorChannels.bot) return repoConnectorView() as T;
      if (channel === botChannels.repoRulesList) return rules as T;
      if (channel === botChannels.repoRulesSave) {
        rules = [{ ...(payload as RepoRuleDraft), id: "saved-rule", conversationId: "repo-conversation", host: "github.com", autoReply: false, createdAt: "", updatedAt: "" }];
        return rules[0] as T;
      }
      if (channel === botChannels.repoRulesRunNow) { rules = [{ ...rules[0], lastCheckedAt: "2026-12-01T00:00:00Z" }]; return [] as T; }
      if (channel === botChannels.repoRulesDelete) { rules = []; return undefined as T; }
      throw new Error(`unsupported: ${channel}`);
    });
    render(<BotConnectorsPanel botId="repo-bot" invoke={invoke as ConnectorInvoke} section="connectors" />);
    const card = await screen.findByRole("region", { name: "仓库规则" });
    expect(within(card).getByText("GitHub · 已连接")).toBeTruthy();
    expect(within(card).getByText("GitLab · code.example.com")).toBeTruthy();
    fireEvent.click(within(card).getByRole("button", { name: "添加规则" }));
    fireEvent.change(within(card).getByLabelText("仓库路径"), { target: { value: "team/hub" } });
    fireEvent.click(within(card).getByRole("button", { name: "保存规则" }));
    await within(card).findByText("team/hub");
    await waitFor(() => expect(within(card).queryByRole("form")).toBeNull());
    expect(invoke).toHaveBeenCalledWith(botChannels.repoRulesSave, expect.objectContaining({ botId: "repo-bot", repo: "team/hub", source: "github" }));
    fireEvent.click(within(card).getByRole("button", { name: "立即检查" }));
    await within(card).findByText(/上次检查/);
    expect(invoke).toHaveBeenCalledWith(botChannels.repoRulesRunNow, { id: "saved-rule" });
    await waitFor(() => expect((within(card).getByRole("button", { name: "删除" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(within(card).getByRole("button", { name: "删除" }));
    await within(card).findByText(/还没有仓库规则/);
    expect(invoke).toHaveBeenCalledWith(botChannels.repoRulesDelete, { id: "saved-rule" });
    expect(invoke.mock.calls.filter(([channel]) => channel.startsWith("bot:repo-rules-")).map(([channel]) => channel)).toEqual([
      botChannels.repoRulesList, botChannels.repoRulesSave, botChannels.repoRulesList,
      botChannels.repoRulesRunNow, botChannels.repoRulesList, botChannels.repoRulesDelete, botChannels.repoRulesList,
    ]);
  });

  it.each(["unsupported", "empty"] as const)("renders connectors when repository-rule IPC is %s", async (response) => {
    const invoke = async <T,>(channel: string): Promise<T> => {
      if (channel === connectorChannels.bot) return repoConnectorView() as T;
      if (response === "empty" && channel === botChannels.repoRulesList) return undefined as T;
      throw new Error("unsupported");
    };
    render(<BotConnectorsPanel botId="repo-bot" invoke={invoke as ConnectorInvoke} section="connectors" />);
    expect(await screen.findByRole("region", { name: "仓库规则" })).toBeTruthy();
    expect(screen.getByText(/还没有仓库规则/)).toBeTruthy();
  });
});
