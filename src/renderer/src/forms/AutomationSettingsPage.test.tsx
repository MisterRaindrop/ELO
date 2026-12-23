// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botChannels, type BotScheduleRecord, type BotWorkspaceSnapshot } from "../../../shared/bot-contracts";
import { pluginChannels, type PluginSummary } from "../../../shared/plugins/plugin-ipc";
import type { BotClient } from "../bot/bot-client";
import { defaultDisplaySettings } from "../display-settings";
import { SettingsWindow } from "./SettingsWindow";
import { KnowledgePage } from "./SettingsExtraPages";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, "moshi");
});

const schedule: BotScheduleRecord = {
  id: "s1", conversationId: "c1", name: "每天审核新 PR", prompt: "审核新 PR", kind: "daily", localTime: "09:00", timeZone: "Asia/Shanghai",
  enabled: true, retryLimit: 3, retryInitialMinutes: 1, retryMaxMinutes: 30, misfirePolicy: "run_once", misfireGraceMinutes: 60, notifyOnFailure: true,
  lastExecutionIds: [], nextRunAt: "2026-11-21T01:00:00.000Z", lastError: "上次没有关联会话", createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z",
};

const knowledge: PluginSummary = {
  key: "moshi.knowledge", id: "knowledge", name: "知识库", version: "0.1.0", enabled: true, workerState: "running", badge: 3,
  panels: [{ id: "wiki", title: "知识库", icon: "book" }], commands: [], settings: [], settingValues: {}, capabilities: [], remotePaths: [],
  schedules: [{ id: "collect", title: "增量收集", lastState: "succeeded", lastRunAt: "2026-11-20T08:00:00.000Z" }], mcpTools: [],
};

function client(schedules: BotScheduleRecord[] = [schedule], conversations?: Array<{ id: string; name: string }>) {
  let current = schedules;
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === botChannels.scheduleSave) {
      const draft = payload as BotScheduleRecord;
      if (current.some((item) => item.id === draft.id)) {
        current = current.map((item) => item.id === draft.id ? { ...item, ...draft } : item);
      } else {
        current = [...current, { ...schedule, ...draft, id: draft.id ?? `s-${current.length + 1}` }];
      }
      return current.find((item) => item.id === (draft.id ?? `s-${current.length}`));
    }
    if (channel === botChannels.scheduleDelete) current = current.filter((item) => item.id !== payload);
    return undefined;
  });
  const convList = conversations ?? [{ id: "c1", name: "代码审核" }];
  const snapshot = vi.fn(async (): Promise<BotWorkspaceSnapshot> => ({
    bots: [], schedules: current,
    conversations: convList.map((entry) => ({ id: entry.id, kind: "direct", name: entry.name, memberIds: [], leadLevel: "auto", reasoningEffort: "auto", brainProvider: "codex", approvalLevel: "auto", linkedTargets: [], createdAt: "", updatedAt: "" } as never)),
  }));
  return { invoke, snapshot, client: { invoke, snapshot, onChanged: () => () => undefined } as unknown as BotClient };
}

function open(bot: BotClient, extra: { onOpenBotConversation?(id: string): void; plugins?: PluginSummary[] } = {}) {
  const runSchedule = vi.fn(async () => [knowledge]);
  Object.defineProperty(window, "moshi", { configurable: true, value: { invoke: runSchedule } });
  render(<SettingsWindow language="zh-CN" value={defaultDisplaySettings} onChange={vi.fn()} onLanguageChange={vi.fn()} onClose={vi.fn()}
    initialPage="automation" renderCorePage={() => null} botClient={bot} onOpenBotConversation={extra.onOpenBotConversation}
    plugins={{ list: extra.plugins ?? [knowledge], hosts: [], onChange: vi.fn() }} />);
  return { runSchedule };
}

describe("设置 › 自动化", () => {
  it("lists every Bot plan with its conversation and timing, and runs, turns off and deletes it", async () => {
    const bot = client();
    const onOpenBotConversation = vi.fn();
    open(bot.client, { onOpenBotConversation });
    const plan = await screen.findByRole("group", { name: "每天审核新 PR" });
    expect(plan).toHaveTextContent("代码审核 · 每天 09:00 · Asia/Shanghai");
    expect(plan).toHaveTextContent("上次没有关联会话");
    // No conversation dropdown next to 新建计划 in the section header.
    expect(screen.queryByLabelText("在这个对话里新建")).toBeNull();

    fireEvent.click(within(plan).getByRole("button", { name: "立即运行" }));
    await waitFor(() => expect(bot.invoke).toHaveBeenCalledWith(botChannels.scheduleRun, "s1"));
    expect(await screen.findByText("已开始：每天审核新 PR")).toBeInTheDocument();

    fireEvent.click(within(plan).getByRole("button", { name: "每天审核新 PR 的操作" }));
    // Menu renders in a portal outside `.settings-box` so `overflow: hidden` never clips it.
    const menu = screen.getByRole("menu", { name: "每天审核新 PR 的操作" });
    expect(menu.closest(".settings-box")).toBeNull();
    expect(menu.closest(".settings-screen")).not.toBeNull();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "停用" }));
    await waitFor(() => expect(bot.invoke).toHaveBeenCalledWith(botChannels.scheduleSave, expect.objectContaining({ id: "s1", enabled: false, localTime: "09:00", timeZone: "Asia/Shanghai", prompt: "审核新 PR" })));
    expect(await within(screen.getByRole("group", { name: "每天审核新 PR" })).findByText("已停用")).toBeInTheDocument();

    fireEvent.click(within(screen.getByRole("group", { name: "每天审核新 PR" })).getByRole("button", { name: "每天审核新 PR 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "打开对话" }));
    expect(onOpenBotConversation).toHaveBeenCalledWith("c1");

    vi.spyOn(window, "confirm").mockReturnValue(true);
    fireEvent.click(within(screen.getByRole("group", { name: "每天审核新 PR" })).getByRole("button", { name: "每天审核新 PR 的操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "删除" }));
    await waitFor(() => expect(bot.invoke).toHaveBeenCalledWith(botChannels.scheduleDelete, "s1"));
    expect(await screen.findByText("还没有自动推进计划。")).toBeInTheDocument();
  });

  it("opens the Bot's own plan dialog for a conversation, and Escape closes only the dialog", async () => {
    const bot = client([]);
    open(bot.client);
    fireEvent.click(await screen.findByRole("button", { name: "新建计划" }));
    const dialog = screen.getByRole("dialog", { name: "自动推进" });
    fireEvent.change(within(dialog).getByPlaceholderText("例如：每天审核新 PR"), { target: { value: "夜间回归" } });
    fireEvent.change(within(dialog).getByPlaceholderText(/告诉 Bot 每次要完成什么/u), { target: { value: "跑回归" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(bot.invoke).toHaveBeenCalledWith(botChannels.scheduleSave, expect.objectContaining({ conversationId: "c1", name: "夜间回归", prompt: "跑回归" })));

    fireEvent.click(screen.getByRole("button", { name: "新建计划" }));
    const again = screen.getByRole("dialog", { name: "自动推进" });
    // Tab and ⌘F stay with the dialog while it is open.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    const name = within(again).getByPlaceholderText("例如：每天审核新 PR");
    name.focus();
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(name).toHaveFocus();
    const closeButton = within(again).getByRole("button", { name: "关闭" });
    closeButton.focus();
    fireEvent.keyDown(closeButton, { key: "Tab", shiftKey: true });
    expect(again.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(within(again).getByPlaceholderText("例如：每天审核新 PR"), { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "自动推进" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "设置" })).toBeInTheDocument();
  });

  it("lets the user pick the target Bot conversation inside the dialog when creating a plan, and hides dead actions for deleted conversations", async () => {
    const orphan: BotScheduleRecord = { ...schedule, id: "s-orphan", conversationId: "deleted-conv", name: "孤儿计划" };
    const bot = client([orphan], [{ id: "c1", name: "代码审核" }, { id: "c2", name: "发布助手" }]);
    open(bot.client);
    const orphanRow = await screen.findByRole("group", { name: "孤儿计划" });
    expect(within(orphanRow).getByRole("button", { name: "立即运行" })).toBeDisabled();
    fireEvent.click(within(orphanRow).getByRole("button", { name: "孤儿计划 的操作" }));
    const orphanMenu = screen.getByRole("menu", { name: "孤儿计划 的操作" });
    expect(within(orphanMenu).queryByRole("menuitem", { name: "编辑" })).toBeNull();
    expect(within(orphanMenu).queryByRole("menuitem", { name: "停用" })).toBeNull();
    expect(within(orphanMenu).queryByRole("menuitem", { name: "打开对话" })).toBeNull();
    const deleteItem = within(orphanMenu).getByRole("menuitem", { name: "删除" });
    expect(deleteItem).toBeInTheDocument();
    fireEvent.keyDown(deleteItem, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByRole("dialog", { name: "设置" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "新建计划" }));
    const dialog = screen.getByRole("dialog", { name: "自动推进" });
    fireEvent.change(within(dialog).getByLabelText("所属 Bot 对话"), { target: { value: "c2" } });
    fireEvent.change(within(dialog).getByPlaceholderText("例如：每天审核新 PR"), { target: { value: "每周发布检查" } });
    fireEvent.change(within(dialog).getByPlaceholderText(/告诉 Bot 每次要完成什么/u), { target: { value: "检查发布清单" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(bot.invoke).toHaveBeenCalledWith(botChannels.scheduleSave, expect.objectContaining({ conversationId: "c2", name: "每周发布检查", prompt: "检查发布清单" })));
  });

  it("runs a plugin's schedule now, and not while the plugin is off", async () => {
    const { runSchedule } = open(client([]).client);
    const row = await screen.findByRole("group", { name: "知识库 · 增量收集" });
    expect(row).toHaveTextContent("成功");
    fireEvent.click(within(row).getByRole("button", { name: "立即运行" }));
    await waitFor(() => expect(runSchedule).toHaveBeenCalledWith(pluginChannels.runSchedule, { key: "moshi.knowledge", scheduleId: "collect" }));
    cleanup();
    open(client([]).client, { plugins: [{ ...knowledge, enabled: false }] });
    expect(await within(await screen.findByRole("group", { name: "知识库 · 增量收集" })).findByText("插件已停用")).toBeInTheDocument();
  });
});

describe("设置 › 知识库", () => {
  it("opens the knowledge base and shows the plugin's own card, and cannot open it while the plugin is off", () => {
    const onOpenPanel = vi.fn();
    const view = render(<KnowledgePage language="zh-CN" plugins={[knowledge]} hosts={[]} onChange={vi.fn()} onOpenPanel={onOpenPanel} />);
    expect(screen.getByText("3 条待审核")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "知识库" }));
    expect(onOpenPanel).toHaveBeenCalledWith("moshi.knowledge", "wiki");
    expect(screen.getByRole("switch", { name: "启用知识库" })).toBeChecked();
    view.rerender(<KnowledgePage language="zh-CN" plugins={[{ ...knowledge, enabled: false }]} hosts={[]} onChange={vi.fn()} onOpenPanel={onOpenPanel} />);
    expect(screen.getByRole("button", { name: "知识库" })).toBeDisabled();
    expect(screen.getByText("插件启用后才能打开。")).toBeInTheDocument();
  });
});
