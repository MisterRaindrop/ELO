// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { defaultDisplaySettings } from "../display-settings";
import { localBotClient } from "../bot/local-bot-client.test-support";
import { defaultCoreSettings, executionChannels } from "../../../shared/execution-contracts";
import { floatingWorkspaceChannels as ch } from "../../../shared/settings/floating-workspace-channels";
import { SettingsWindow, type SettingsWindowProps } from "./SettingsWindow";
import * as catalog from "./settings-catalog";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });
const props = (extra: Partial<SettingsWindowProps> = {}): SettingsWindowProps => ({ language: "zh-CN", value: defaultDisplaySettings, onChange: vi.fn(), onLanguageChange: vi.fn(), onClose: vi.fn(), ...extra });
const nav = () => screen.getByRole("navigation");
/** The line above a page under another one, such as "Bots/连接器"; empty on the pages in the list. */
const crumb = () => document.querySelector(".settings-screen__crumb")?.textContent;
const currentPage = () => nav().querySelector('[aria-current="page"] .settings-screen__item-label')?.firstChild?.textContent;

it("gives every page in the list its own icon", () => {
  const icons = catalog.settingsPageIds.map((id) => catalog.settingsPageInfo(id).icon);
  expect(icons.filter((icon, index) => icons.indexOf(icon) !== index)).toEqual([]);
});

it("orders the supported pages under the plan's groups in both languages", () => {
  const full = props({ renderCorePage: () => null, botClient: localBotClient(), invoke: vi.fn(async () => undefined) as never, plugins: { list: [], hosts: [], onChange: vi.fn() }, hosts: { hosts: [], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() } });
  const view = render(<SettingsWindow {...full} />);
  expect(within(nav()).getAllByRole("group").map((g) => [g.getAttribute("aria-label"), within(g).getAllByRole("button").map((b) => b.textContent)])).toEqual([
    ["AI 能力", ["Agent Client", "AI 提供商账户可选"]],
    ["准备", ["Agent 环境与分发", "Bots", "手机", "Worktree 清理"]],
    ["工作流", ["自动化", "终端", "代码编辑器", "Git", "知识库", "插件", "会话搜索", "浮动工作区"]],
    ["界面", ["个人资料", "外观", "Chat", "侧边栏", "通知", "快捷键", "统计和使用情况"]],
    ["远程主机", ["SSH 主机"]], ["高级", ["网络", "孤立 worktree 清理"]],
  ]);
  view.rerender(<SettingsWindow {...full} language="en" />);
  expect(within(nav()).getAllByRole("group").map((g) => g.getAttribute("aria-label"))).toEqual(["AI capabilities", "Set up", "Workflows", "Interface", "Remote hosts", "Advanced"]);
  expect(within(nav()).getByRole("button", { name: "Agent Client" })).toBeInTheDocument();
  expect(within(nav()).getByRole("button", { name: /AI provider accounts.*Optional/ })).toBeInTheDocument();
  expect(within(nav()).getByRole("button", { name: "Agent environment & sync" })).toBeInTheDocument();
  expect(within(nav()).getByRole("button", { name: "Bots" })).toBeInTheDocument();
});

it("redirects descriptive links and maps legacy bot sections into unified Bots subpages", async () => {
  for (const id of [
    "agents",
    "agentLaunch",
    "providerAccounts",
    "bots",
    "bots:progress",
    "bots:runtime",
    "bots:connectors",
    "bots:connector:slack",
    "bots:connector:discord",
    "bots:connector:linear",
    "bots:connector:github",
    "bots:connector:gitlab",
    "bots:connector:webhooks",
  ]) {
    expect(catalog.resolveSettingsPage(id)).toBe(id);
  }
  for (const [alias, id] of [
    ["agentAccess", "agents"],
    ["models", "providerAccounts"],
    ["pluginModels", "providerAccounts"],
    ["providers", "providerAccounts"],
    ["provider-accounts", "providerAccounts"],
    ["progress", "bots:progress"],
    ["spec", "bots"],
    ["bots:spec", "bots"],
    ["runtime", "bots:runtime"],
    ["connectors", "bots:connectors"],
    ["botProgress", "bots:progress"],
    ["botVerification", "bots"],
    ["botRuntime", "bots:runtime"],
    ["floating-workspace", "floatingWorkspace"],
    ["terminalAppearance", "appearance"],
  ]) expect(catalog.resolveSettingsPage(alias)).toBe(id);
  for (const [alias, subpage] of [
    ["progress", "progress"],
    ["botProgress", "progress"],
    ["bots:progress", "progress"],
    ["runtime", "runtime"],
    ["botRuntime", "runtime"],
    ["bots:runtime", "runtime"],
    ["connectors", "connectors"],
    ["bots:connectors", "connectors"],
  ]) expect(catalog.resolveBotsInitialSubpage(alias)).toBe(subpage);
  expect(catalog.resolveBotsInitialSubpage("spec")).toBeUndefined();
  expect(catalog.resolveBotsInitialSubpage("bots")).toBeUndefined();
  expect(catalog.resolveSettingsPage("bot:%broken")).toBeUndefined();
  expect(catalog.resolveSettingsPage("missing")).toBeUndefined();
  const onPageChange = vi.fn();
  const full = props({ renderCorePage: (page) => <p>core:{page}</p>, onPageChange });
  const view = render(<SettingsWindow {...full} initialPage="agentAccess" />);
  expect(await screen.findByText("core:agents")).toBeInTheDocument();
  expect(currentPage()).toBe("Agent 环境与分发");
  expect(crumb()).toBe("");
  view.rerender(<SettingsWindow {...full} initialPage="agentLaunch" />);
  // This window has no IPC bridge, so launching Agents is not offered.
  expect(screen.getByRole("heading", { level: 1, name: "外观" })).toBeInTheDocument();
});

it.each(["磁吸", "多方向停靠", "workbench docking", "window snap"])("finds legacy docking under Sidebar for %s", (query) => {
  for (const language of ["zh-CN", "en"] as const) {
    expect(catalog.searchSettings(query, new Set(catalog.settingsPageIds), language).map(hit => hit.page)).toContain("sidebar");
  }
});

it("finds terminal appearance, behavior, and Bot rules on their exact subpages in either language", () => {
  const offered = new Set(catalog.settingsPageIds);
  expect(catalog.searchSettings("terminal font", offered, "zh-CN").map((h) => h.page)).toEqual(["appearance"]);
  expect(catalog.searchSettings("滚动速度", offered, "en").map((h) => h.page)).toEqual(["terminal"]);
  expect(catalog.searchSettings("regenerate", offered, "zh-CN").map((h) => h.page)).toEqual(["agents"]);
  expect(catalog.searchSettings("保持 Mac 唤醒", offered, "zh-CN").map((h) => h.page)).toEqual(["bots:runtime"]);
  expect(catalog.searchSettings("restart recovery", offered, "zh-CN").map((h) => h.page)).toEqual(["bots:runtime"]);
  expect(catalog.searchSettings("任务边界", offered, "zh-CN").map((h) => h.page)).toEqual(["bots:progress"]);
  expect(catalog.searchSettings("Webhook", offered, "zh-CN").map((h) => h.page)).toEqual(["bots:connectors"]);
  expect(catalog.searchSettings("glab", offered, "zh-CN").map((h) => h.page)).toEqual(["bots:connectors"]);
  expect(catalog.searchSettings("代理", offered, "zh-CN").map((h) => h.page)).toContain("agentLaunch");
  expect(catalog.searchSettings("快速打开文件", offered, "zh-CN").map((h) => h.page)).toEqual(["codeEditor"]);
  expect(catalog.searchSettings("查找所有引用", offered, "zh-CN").map((h) => h.page)).toEqual(["codeEditor"]);
  expect(catalog.searchSettings("跳转行", offered, "zh-CN").map((h) => h.page)).toEqual(["codeEditor"]);
  expect(catalog.searchSettings("代码编辑器快捷键", offered, "zh-CN").map((h) => h.page)).toEqual(["codeEditor"]);
  expect(catalog.searchSettings("Quick Open", offered, "en").map((h) => h.page)).toEqual(["codeEditor"]);
  expect(catalog.searchSettings("Find all references", offered, "en").map((h) => h.page)).toEqual(["codeEditor"]);
  expect(catalog.searchSettings("Go to line", offered, "en").map((h) => h.page)).toEqual(["codeEditor"]);
});

it("navigates directly to Bots subpages from search Enter and re-navigates on openRequest", async () => {
  const onPageChange = vi.fn();
  const renderCorePage = vi.fn((page: string) => <p>core:{page}</p>);
  const invoke = vi.fn(async () => undefined);
  const full = props({ renderCorePage, invoke: invoke as never, onPageChange });
  const view = render(<SettingsWindow {...full} initialPage="appearance" openRequest={1} />);
  const search = screen.getByRole("searchbox", { name: "搜索设置" });

  for (const [query, expectedPage, expectedCrumb] of [
    ["保持 Mac 唤醒", "bots:runtime", "Bots/运行与恢复"],
    ["restart recovery", "bots:runtime", "Bots/运行与恢复"],
    ["任务边界", "bots:progress", "Bots/推进与预算"],
    ["Webhook", "bots:connectors", "Bots/连接器"],
  ] as const) {
    fireEvent.change(search, { target: { value: query } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onPageChange).toHaveBeenLastCalledWith(expectedPage);
    expect(crumb()).toBe(expectedCrumb);
    expect(currentPage()).toBe("Bots");
  }

  // Repeated deep-link with same initialPage re-navigates when openRequest increments.
  fireEvent.click(await screen.findByRole("button", { name: /返回 Bots/ }));
  expect(onPageChange).toHaveBeenLastCalledWith("bots");
  expect(currentPage()).toBe("Bots");
  expect(crumb()).toBe("");
  view.rerender(<SettingsWindow {...full} initialPage="bots:connectors" openRequest={2} />);
  expect(crumb()).toBe("Bots/连接器");
  fireEvent.click(await screen.findByRole("button", { name: /返回 Bots/ }));
  expect(currentPage()).toBe("Bots");
  expect(crumb()).toBe("");
  view.rerender(<SettingsWindow {...full} initialPage="bots:connectors" openRequest={3} />);
  expect(crumb()).toBe("Bots/连接器");
});

it("renders the global runtime builder via Bots deep link and the floating settings through the supplied bridge", async () => {
  const client = localBotClient(undefined, { [executionChannels.settingsGet]: () => defaultCoreSettings });
  const invoke = vi.fn(async (channel: string) => channel === ch.get ? { settings: { enabled: false, directory: "", triggerLocation: "floating-button" }, notesDirectory: "/private/notes" } : undefined);
  const full = props({ botClient: client, invoke: invoke as never });
  const view = render(<SettingsWindow {...full} initialPage="runtime" />);
  expect(await screen.findByRole("switch", { name: "重启后继续工作" })).toBeInTheDocument();
  expect(crumb()).toBe("Bots/运行与恢复");
  view.rerender(<SettingsWindow {...full} initialPage="floating-workspace" />);
  expect(await screen.findByRole("switch", { name: "启用浮动工作区" })).toBeInTheDocument();
  expect(invoke).toHaveBeenCalledWith(ch.get);
  expect(currentPage()).toBe("浮动工作区");
  expect(crumb()).toBe("");
});

it("hides the bottom Bots shortcut group and renders only the Enable Bots toggle when botsEnabled is false", async () => {
  const client = localBotClient();
  client.repository.createBot({ name: "发布助手", avatar: "fox", avatarKind: "animal", responsibility: "", environment: "本机" });
  const renderCorePage = vi.fn((page: string) => <p>core:{page}</p>);
  const view = render(<SettingsWindow {...props({ botClient: client, renderCorePage, initialPage: "bots" })} />);
  expect(await within(nav()).findByRole("group", { name: "Bots" })).toBeInTheDocument();
  view.rerender(<SettingsWindow {...props({ botClient: client, renderCorePage, initialPage: "bots:runtime", value: { ...defaultDisplaySettings, botsEnabled: false } })} />);
  expect(within(nav()).queryByRole("group", { name: "Bots" })).toBeNull();
  expect(await screen.findByRole("switch", { name: "启用 Bots" })).not.toBeChecked();
  expect(screen.queryByText("core:runtime")).toBeNull();
  expect(currentPage()).toBe("Bots");
  expect(crumb()).toBe("");
});

it("loads remembered Bot ids, searches across languages, refreshes names and falls back after deletion", async () => {
  const client = localBotClient();
  const bot = client.repository.createBot({ name: "发布助手", avatar: "fox", avatarKind: "animal", responsibility: "", environment: "本机" }).bot;
  const onPageChange = vi.fn();
  const id = `bot:${encodeURIComponent(bot.id)}`;
  render(<SettingsWindow {...props({ botClient: client, initialPage: id, onPageChange })} />);
  const group = await within(nav()).findByRole("group", { name: "Bots" });
  expect(within(nav()).getAllByRole("group").at(-1)).toBe(group);
  expect(await screen.findByRole("heading", { level: 1, name: "发布助手" })).toBeInTheDocument();
  expect(currentPage()).toBe("发布助手");
  expect(crumb()).toBe("");
  const search = screen.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "memory" } });
  expect(within(group).getByRole("button", { name: /发布助手/ })).toBeInTheDocument();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(onPageChange).toHaveBeenLastCalledWith(id);
  await act(async () => { await client.updateBot(bot.id, { ...bot, name: "发布检查" }); });
  expect(await within(group).findByRole("button", { name: /发布检查/ })).toBeInTheDocument();
  fireEvent.change(search, { target: { value: "" } });
  await act(async () => { await client.deleteBot(bot.id); });
  await waitFor(() => expect(screen.getByRole("heading", { level: 1, name: "外观" })).toBeInTheDocument());
  expect(onPageChange).toHaveBeenLastCalledWith("appearance");
  expect(within(nav()).queryByRole("group", { name: "Bots" })).toBeNull();
});

it("eagerly loads sidebar Bot avatar styles even when Settings opens on a non-Bot page", async () => {
  const client = localBotClient();
  client.repository.createBot({ name: "兔助手", avatar: "rabbit", avatarKind: "animal", responsibility: "", environment: "本机" });
  client.repository.createBot({ name: "猫助手", avatar: "cat", avatarKind: "animal", responsibility: "", environment: "本机" });
  render(<SettingsWindow {...props({ botClient: client, initialPage: "appearance" })} />);
  const group = await within(nav()).findByRole("group", { name: "Bots" });
  const avatars = group.querySelectorAll(".bot-settings-entry-avatar");
  expect(avatars).toHaveLength(2);
  expect(group.querySelectorAll(".bot-settings-entry-avatar img.bot-avatar__image")).toHaveLength(2);

  // Guard against moving .bot-settings-entry-avatar back into lazy-only bot-settings.css.
  const navModuleSource = readFileSync(resolve(__dirname, "../bot/settings/bot-settings-navigation.tsx"), "utf8");
  expect(navModuleSource).toContain('import "./bot-settings-navigation.css";');
  const navCssSource = readFileSync(resolve(__dirname, "../bot/settings/bot-settings-navigation.css"), "utf8");
  expect(navCssSource).toMatch(/\.bot-settings-entry-avatar\s*\{[^}]*width:\s*20px;[^}]*height:\s*20px;[^}]*overflow:\s*hidden;/s);
  expect(navCssSource).toMatch(/\.bot-settings-entry-avatar img\s*\{[^}]*width:\s*100%;[^}]*height:\s*100%;[^}]*object-fit:\s*cover;/s);
});
