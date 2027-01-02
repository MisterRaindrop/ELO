// @vitest-environment jsdom
import { TerminalAppearanceSection } from "./TerminalAppearanceSection";
import { TerminalSettingsContext } from "./terminal-settings/TerminalSessionsSection";

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsWindow, type SettingsWindowProps } from "./SettingsWindow";
import { defaultDisplaySettings } from "../display-settings";
import { allowsAppShortcut } from "../focus-scope";
import { VOICE_ASSISTANT_PLUGIN_KEY } from "../plugins/PluginsSettingsPage";
import { mobileSettingsChannels, type MobileSettingsStatus } from "../../../shared/mobile-settings";
import { searchSettings, settingsPageIds } from "./settings-catalog";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const base = (overrides: Partial<SettingsWindowProps> = {}): SettingsWindowProps => ({
  language: "zh-CN",
  value: defaultDisplaySettings,
  onChange: vi.fn(),
  onLanguageChange: vi.fn(),
  onClose: vi.fn(),
  ...overrides,
});

const nav = () => screen.getByRole("navigation", { name: "设置页面" });

describe("SettingsWindow", () => {
  it("brings a deep-linked active page into the navigation viewport on open and page change", async () => {
    const original = HTMLElement.prototype.scrollIntoView;
    const scroll = vi.fn();
    HTMLElement.prototype.scrollIntoView = scroll;
    try {
      const hosts = { hosts: [], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() };
      const props = base({ hosts, initialPage: "hosts" });
      const view = render(<SettingsWindow {...props} />);
      expect(scroll).toHaveBeenLastCalledWith({ block: "nearest" });
      expect(scroll.mock.contexts.at(-1)).toBe(nav().querySelector('[aria-current="page"]'));
      view.rerender(<SettingsWindow {...props} initialPage="appearance" />);
      await waitFor(() => expect(scroll.mock.contexts.at(-1)).toBe(nav().querySelector('[aria-current="page"]')));
      expect(scroll).toHaveBeenCalledTimes(2);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it.each([
    ["zh-CN", "moshi-hub-dev", "测试版 · moshi-hub-dev"],
    ["en", "moshi-hub-dev2", "Dev build · moshi-hub-dev2"],
    ["zh-CN", "moshi-hub-focus-dev", "测试版 · moshi-hub-focus-dev"],
    ["en", "moshi-hub-voice-test", "Dev build · moshi-hub-voice-test"],
  ] as const)("keeps %s profile %s visible in the sidebar and host list and editor headers", async (language, profile, label) => {
    const invoke = vi.fn(async (channel: string) => channel === "runtime-profile:get" ? profile : undefined);
    const hosts = { hosts: [], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() };
    await act(async () => { render(<SettingsWindow {...base({ language, initialPage: "hosts", hosts, invoke: invoke as never })} />); });
    const navigation = screen.getByRole("navigation", { name: language === "en" ? "Settings pages" : "设置页面" });
    expect(within(navigation).getByText(label)).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector(".ssh-hosts .settings-page-title")).toHaveTextContent(label));
    fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Add host" : "添加主机" }));
    expect(document.querySelector(".ssh-hosts--detail .settings-page-title")).toHaveTextContent(label);
    fireEvent.click(within(navigation).getByRole("button", { name: language === "en" ? "Appearance" : "外观" }));
    expect(within(navigation).getByText(label)).toBeInTheDocument();
    expect(invoke.mock.calls.filter(([channel]) => channel === "runtime-profile:get")).toHaveLength(1);
  });

  it.each(["zh-CN", "en"] as const)("shows no runtime badge for the formal profile in %s", async (language) => {
    const invoke = vi.fn(async (channel: string) => channel === "runtime-profile:get" ? "moshi-hub" : undefined);
    const hosts = { hosts: [], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() };
    await act(async () => { render(<SettingsWindow {...base({ language, initialPage: "hosts", hosts, invoke: invoke as never })} />); });
    expect(invoke).toHaveBeenCalledWith("runtime-profile:get");
    expect(screen.queryByText(/(?:测试版|Dev build) ·/u)).toBeNull();
    expect(document.querySelector(".settings-profile-badge")).toBeNull();
  });

  it("keeps terminal themes and typography inside Appearance without hardcoded Skin Studio controls", () => {
    const value = { ...defaultDisplaySettings, terminalTheme: "tokyo-night" as const, terminalThemeDark: "tokyo-night", terminalFont: "jetbrains-mono" as const, terminalFontSize: 17 };
    const props = base({ value, initialPage: "appearance" });
    render(<TerminalAppearanceSection {...props} />);
    expect(screen.queryByRole("switch", { name: "终端跟随皮肤" })).toBeNull();
    expect(screen.queryByRole("button", { name: /外观工作室/ })).toBeNull();
    expect(screen.getByRole("radio", { name: "Tokyo Night" })).toBeChecked();
    expect(screen.getByRole("button", { name: "从 Ghostty 导入" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "从 Kitty 导入" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "从 Warp 导入" })).toBeInTheDocument();
  });

  it("moves Skin Studio management to Plugins and exposes Orca Appearance controls in English", async () => {
    const onOpenSkinStudio = vi.fn();
    render(
      <TerminalSettingsContext.Provider value={{ hosts: [], skinName: "Spring", invoke: vi.fn(), onOpen: vi.fn(), onCloseView: vi.fn() }}>
        <SettingsWindow
          {...base({
            language: "en",
            initialPage: "appearance",
            onOpenSkinStudio,
            plugins: {
              list: [{
                key: "moshi.skin-studio",
                id: "skin-studio",
                name: "自定义外观",
                nameEn: "Custom Appearance",
                description: "外观工作室插件",
                descriptionEn: "Skin Studio plugin",
                version: "1.0.0",
                enabled: true,
                workerState: "running",
                badge: 0,
                commands: [{ id: "studio.open", title: "打开外观工作室", titleEn: "Open Skin Studio" }],
                panels: [],
                settings: [],
                settingValues: {},
                capabilities: [],
                remotePaths: [],
                schedules: [],
                mcpTools: [],
              }],
              hosts: [],
              onChange: vi.fn(),
            },
          })}
        />
      </TerminalSettingsContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: /Skin studio/i })).toBeNull();
    expect(await screen.findByRole("heading", { level: 3, name: "Interface" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 3, name: "Window & sidebar" })).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Settings pages" })).getByRole("button", { name: "Plugins" }));
    fireEvent.click(await screen.findByRole("button", { name: "Open Skin Studio" }));
    expect(onOpenSkinStudio).toHaveBeenCalledOnce();
  });

  it("sets conversation text size, line height and width inside Advanced, previews them, and resets to the defaults", async () => {
    const onChange = vi.fn();
    const view = render(<SettingsWindow {...base({ onChange })} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "高级" }))[0]!);
    expect(screen.getByRole("button", { name: "恢复默认" })).toBeDisabled();
    fireEvent.change(screen.getByRole("slider", { name: "行距" }), { target: { value: "1.85" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, messageLineHeight: 1.85 });
    fireEvent.change(screen.getByRole("slider", { name: "字号" }), { target: { value: "15" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, messageFontSize: 15 });

    const changed = { ...defaultDisplaySettings, messageFontSize: 15, messageLineHeight: 1.85, messageWidth: 800 };
    view.rerender(<SettingsWindow {...base({ onChange, value: changed })} />);
    expect(screen.getByText("1.85")).toBeInTheDocument();
    expect(screen.getByText("800px")).toBeInTheDocument();
    expect(document.querySelector(".display-settings__message-sample")).toHaveStyle({ fontSize: "15px", lineHeight: "1.85" });
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(onChange).toHaveBeenLastCalledWith(defaultDisplaySettings);
  });

  it("keeps the back button free of an Esc badge while Escape still closes Settings", () => {
    const onClose = vi.fn();
    render(<SettingsWindow {...base({ onClose })} />);
    const back = within(nav()).getByRole("button", { name: "返回应用" });
    expect(back).toHaveClass("settings-screen__back");
    expect(back.querySelector("kbd")).toBeNull();
    expect(back).not.toHaveTextContent("Esc");
    fireEvent.keyDown(back, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("ignores Escape during composition and goes back from 返回应用", () => {
    const onClose = vi.fn();
    render(<SettingsWindow {...base({ onClose })} />);
    fireEvent.keyDown(screen.getByRole("dialog", { name: "设置" }), { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "返回应用" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("changes the window and terminal appearance independently", async () => {
    const onChange = vi.fn();
    const onLanguageChange = vi.fn();
    render(<SettingsWindow {...base({ onChange, onLanguageChange, value: { ...defaultDisplaySettings, appearance: "system", terminalTheme: "follow-window" } })} />);

    const appAppearanceGroup = await screen.findByRole("radiogroup", { name: "窗口外观" });
    fireEvent.click(within(appAppearanceGroup).getByRole("radio", { name: "浅色" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ appearance: "light", terminalTheme: "follow-window" }));
    fireEvent.change(screen.getByRole("combobox", { name: "界面语言" }), { target: { value: "en" } });
    expect(onLanguageChange).toHaveBeenCalledWith("en");

    fireEvent.click(within(nav()).getByRole("button", { name: "外观" }));
    fireEvent.click(screen.getByRole("radio", { name: "Tokyo Night" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ appearance: "system", terminalThemeDark: "tokyo-night" }));
    fireEvent.change(screen.getByRole("combobox", { name: "字体家族" }), { target: { value: "JetBrains Mono" } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ terminalFontFamily: "JetBrains Mono" }));
    fireEvent.change(screen.getByRole("spinbutton", { name: "字体大小" }), { target: { value: "17" } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ terminalFontSize: 17 }));
  });

  it("renders English copy and names the page once, without a path above it", () => {
    render(<SettingsWindow {...base({ language: "en" })} />);
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "Appearance" })).toBeInTheDocument();
    expect(document.querySelector(".settings-screen__crumb")).toBeEmptyDOMElement();
    expect(within(screen.getByRole("navigation")).getByRole("button", { name: "Appearance" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Back to app" })).toBeInTheDocument();
  });

  it("populates font family autocomplete suggestions from installed monospace fonts", async () => {
    render(<SettingsWindow {...base({ initialPage: "appearance" })} />);
    const fontInput = await screen.findByRole("combobox", { name: "字体家族" });
    const listId = fontInput.getAttribute("list");
    expect(listId).toBeTruthy();
    const datalist = document.getElementById(listId!)!;
    const options = [...datalist.querySelectorAll("option")].map((opt) => opt.getAttribute("value"));
    expect(options).toContain("JetBrains Mono");
    expect(options).toContain("SF Mono");
  });

  it("turns revealing in the sidebar off for terminals and Bots separately", async () => {
    const onChange = vi.fn();
    render(<SettingsWindow {...base({ onChange })} />);
    fireEvent.click(within(nav()).getByRole("button", { name: "侧边栏" }));
    expect(await screen.findByRole("switch", { name: "终端会话" })).toBeChecked();
    expect(screen.getByRole("switch", { name: "Bot 对话" })).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "终端会话" }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, revealSessions: false });
    fireEvent.click(screen.getByRole("switch", { name: "Bot 对话" }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, revealBots: false });
  });

  it("lists every way to go back and forward on 快捷键, and turns the trackpad swipe off", async () => {
    const onChange = vi.fn();
    render(<SettingsWindow {...base({ onChange })} />);
    fireEvent.click(within(nav()).getByRole("button", { name: "快捷键" }));
    const section = await screen.findByRole("region", { name: "后退和前进" });
    expect(within(section).getByText("⌘[ / ⌘]")).toBeInTheDocument();
    expect(within(section).getByText("后退键 / 前进键")).toBeInTheDocument();
    const swipe = within(section).getByRole("switch", { name: "触控板两指左右滑动" });
    expect(swipe).toBeChecked();
    fireEvent.click(swipe);
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, trackpadSwipeNavigation: false });
  });

  it("keeps the terminal's reminders and the session notices on 通知 and says which notifications always go out", async () => {
    const onChange = vi.fn();
    render(<SettingsWindow {...base({ onChange, initialPage: "notifications" })} />);
    fireEvent.change(await screen.findByRole("combobox", { name: "长命令跑完提醒" }), { target: { value: "60" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, terminalCommandNotifySeconds: 60 });
    fireEvent.click(screen.getByRole("switch", { name: "响铃时也弹通知" }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, terminalBellNotify: !defaultDisplaySettings.terminalBellNotify });
    fireEvent.click(screen.getByRole("switch", { name: "会话停下来时提醒" }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, sessionDoneNotify: false });
    fireEvent.click(screen.getByRole("switch", { name: "程序坞图标显示待处理数" }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, dockBadge: true });
    expect(screen.getByText("Bot 任务需要你时")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "Agent 完成或等你确认时通知" }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, agentSessionNotify: false });
    // No switch pretends to control what has no setting.
    expect(screen.getAllByRole("switch")).toHaveLength(4);
  });

  it("shows Bot Core's pages inside unified Bots and top-level AI 提供商账户, opening on the one asked for", async () => {
    const renderCorePage = vi.fn((page: string) => <p>core:{page}</p>);
    const onClose = vi.fn();
    const onPageChange = vi.fn();
    render(<SettingsWindow {...base({ initialPage: "runtime", renderCorePage, onClose, onPageChange })} />);
    expect(await screen.findByText("core:runtime", {}, { timeout: 4000 })).toBeInTheDocument();
    expect(within(nav()).getByRole("button", { name: "Bots" })).toHaveAttribute("aria-current", "page");
    expect(document.querySelector(".settings-screen__crumb")).toHaveTextContent(/^Bots\/运行与恢复$/);
    // Escape returns from the Bots subpage to the Bots root instead of closing SettingsWindow, and reports onPageChange("bots").
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(onPageChange).toHaveBeenLastCalledWith("bots");
    expect(document.querySelector(".settings-screen__crumb")).toBeEmptyDOMElement();
    fireEvent.click(screen.getByRole("button", { name: /推进与预算/ }));
    expect(screen.getByText("core:progress")).toBeInTheDocument();
    expect(onPageChange).toHaveBeenLastCalledWith("bots:progress");
    fireEvent.click(within(nav()).getByRole("button", { name: /AI 提供商账户/ }));
    expect(await screen.findByText("core:models")).toBeInTheDocument();
    fireEvent.click(within(nav()).getByRole("button", { name: "外观" }));
    expect(screen.queryByText(/^core:/u)).toBeNull();
    expect(within(await screen.findByRole("radiogroup", { name: "窗口外观" })).getByRole("radio", { name: "浅色" })).toBeInTheDocument();
  });

  it("has 插件 and 知识库 only when plugins are offered", async () => {
    const view = render(<SettingsWindow {...base({ initialPage: "plugins" })} />);
    expect(within(nav()).queryByRole("button", { name: "插件" })).toBeNull();
    expect(within(nav()).getByRole("button", { name: "外观" })).toHaveAttribute("aria-current", "page");
    view.unmount();
    render(<SettingsWindow {...base({ initialPage: "plugins", plugins: { list: [], hosts: [], onChange: vi.fn() } })} />);
    expect(within(nav()).getByRole("button", { name: "插件" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("region", { name: "语音助手" })).toBeInTheDocument();
    fireEvent.click(within(nav()).getByRole("button", { name: "知识库" }));
    expect(await screen.findByText("没有找到知识库插件。")).toBeInTheDocument();
  });

  it("groups the pages as in the design, leaving out those this window cannot offer", () => {
    const botClient = { snapshot: vi.fn(async () => ({ bots: [], conversations: [] })), onChanged: () => () => undefined, invoke: vi.fn() };
    const view = render(<SettingsWindow {...base({
      renderCorePage: () => null,
      invoke: vi.fn(async () => undefined) as never,
      plugins: { list: [], hosts: [], onChange: vi.fn() },
      hosts: { hosts: [], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() },
      botClient: botClient as never,
    })} />);
    const groups = () => within(nav()).getAllByRole("group").map((group) => [group.getAttribute("aria-label"), within(group).getAllByRole("button").map((button) => button.textContent)]);
    expect(groups()).toEqual([
      ["AI 能力", ["Agent Client", "AI 提供商账户可选"]],
      ["准备", ["Agent 环境与分发", "Bots", "手机", "Worktree 清理"]],
      ["工作流", ["自动化", "终端", "代码编辑器", "Git", "知识库", "插件", "会话搜索", "浮动工作区"]],
      ["界面", ["个人资料", "外观", "Chat", "侧边栏", "通知", "快捷键", "统计和使用情况"]],
      ["远程主机", ["SSH 主机"]],
      ["高级", ["网络", "孤立 worktree 清理"]],
    ]);
    view.unmount();
    // Without Bot Core, plugins, hosts or a bridge, only the window's own pages are left.
    render(<SettingsWindow {...base()} />);
    expect(groups()).toEqual([
      ["工作流", ["终端", "代码编辑器"]],
      ["界面", ["个人资料", "外观", "Chat", "侧边栏", "通知", "快捷键"]],
    ]);
  });

  it("finds the local profile by name or avatar, edits the display name and opens provider accounts", async () => {
    const onChange = vi.fn();
    const onPageChange = vi.fn();
    render(<SettingsWindow {...base({ onChange, onPageChange, renderCorePage: () => null })} />);
    const navigation = within(nav());
    const search = navigation.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.change(search, { target: { value: "个人资料" } });
    expect(navigation.getByRole("button", { name: "个人资料" })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "头像" } });
    fireEvent.click(navigation.getByRole("button", { name: /个人资料.*含「头像」/ }));
    expect(onPageChange).toHaveBeenLastCalledWith("profile");
    expect(screen.getByRole("heading", { level: 1, name: "个人资料" })).toBeInTheDocument();
    fireEvent.change(await screen.findByRole("textbox", { name: "用户名" }), { target: { value: "小雨" } });
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultDisplaySettings, profileDisplayName: "小雨" });

    fireEvent.click(screen.getByRole("button", { name: "管理 AI 提供商账户" }));
    expect(onPageChange).toHaveBeenLastCalledWith("providerAccounts");
    expect(screen.getByRole("heading", { level: 1, name: "AI 提供商账户" })).toBeInTheDocument();
  });

  it("offers Profile without a bridge and hides the unavailable provider accounts link", async () => {
    render(<SettingsWindow {...base({ language: "en", initialPage: "profile" })} />);
    expect(screen.getByRole("button", { name: "Profile" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("textbox", { name: "Display name" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Manage AI provider accounts" })).toBeNull();
  });

  it("finds voice under Plugins and launches the assistant from its card", async () => {
    const onOpenVoice = vi.fn();
    render(<SettingsWindow {...base({ onOpenVoice, plugins: { list: [], hosts: [], onChange: vi.fn() } })} />);
    expect(within(nav()).queryByRole("button", { name: "语音" })).not.toBeInTheDocument();

    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    for (const term of ["语音", "语音助手", "Gemini Live", "本地语音", "Qwen", "LiveKit", "Voice"]) {
      fireEvent.change(search, { target: { value: term } });
      expect(within(nav()).getByRole("button", { name: /^插件/ })).toBeInTheDocument();
    }
    fireEvent.change(search, { target: { value: "语音" } });
    fireEvent.keyDown(search, { key: "Enter" });
    const card = await screen.findByRole("region", { name: "语音助手" });
    fireEvent.click(within(card).getByRole("button", { name: "打开语音助手" }));
    expect(onOpenVoice).toHaveBeenCalledOnce();
  });

  it("opens the voice plugin detail from the legacy route and repeated Plugins deep links", async () => {
    const props = base({ plugins: { list: [], hosts: [], onChange: vi.fn() } });
    const view = render(<SettingsWindow {...props} initialPage="voice" />);
    expect(within(nav()).getByRole("button", { name: "插件" })).toHaveAttribute("aria-current", "page");
    expect(await screen.findByRole("heading", { name: /^语音助手/ })).toBeInTheDocument();

    view.rerender(<SettingsWindow {...props} initialPage="plugins" initialPluginKey={VOICE_ASSISTANT_PLUGIN_KEY} openRequest={1} />);
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    expect(screen.getByRole("button", { name: "查看 语音助手 详情" })).toBeInTheDocument();

    view.rerender(<SettingsWindow {...props} initialPage="plugins" initialPluginKey={VOICE_ASSISTANT_PLUGIN_KEY} openRequest={2} />);
    expect(await screen.findByRole("heading", { name: /^语音助手/ })).toBeInTheDocument();
  });

  it("searches pages and the settings on them with ⌘F, opens the first hit on Enter, and clears on Escape", () => {
    const onClose = vi.fn();
    render(<SettingsWindow {...base({ onClose, renderCorePage: () => null })} />);
    const search = screen.getByRole("searchbox", { name: "搜索设置" });
    fireEvent.keyDown(window, { key: "f", metaKey: true });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: "代理" } });
    expect([...nav().querySelectorAll(".settings-screen__item")].map((button) => button.textContent)).toEqual(["网络含「HTTP 代理」"]);
    fireEvent.change(search, { target: { value: "font size" } });
    // An English setting name finds the Chinese page.
    expect(within(nav()).getByRole("button", { name: /外观/ })).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(screen.getByRole("heading", { level: 1, name: "外观" })).toBeInTheDocument();
    fireEvent.change(search, { target: { value: "没有这个设置" } });
    expect(screen.getByText("没有匹配的设置")).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search).toHaveValue("");
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("opens on the page another part of the app asks for, and turns to it while open", async () => {
    const onPageChange = vi.fn();
    const props = base({ renderCorePage: (page) => <p>core:{page}</p>, onPageChange });
    const view = render(<SettingsWindow {...props} initialPage="no-such-page" />);
    expect(screen.getByRole("heading", { level: 1, name: "外观" })).toBeInTheDocument();
    view.rerender(<SettingsWindow {...props} initialPage="models" />);
    expect(await screen.findByText("core:models")).toBeInTheDocument();
    expect(within(nav()).getByRole("button", { name: /AI 提供商账户/ })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(nav()).getByRole("button", { name: "孤立 worktree 清理" }));
    expect(onPageChange).toHaveBeenLastCalledWith("cleanup");
    // Every documented id is a page.
    expect(settingsPageIds).toEqual(expect.arrayContaining(["phone", "automation", "hosts", "providerAccounts", "voice", "knowledge", "terminal", "notifications", "shortcuts", "worktrees"]));
  });

  it("lists the shortcuts Moshi Hub answers to, the task switcher's as the user set them, without Code Editor shortcuts", async () => {
    const stored = new Map([["moshi-hub.thread-switcher", JSON.stringify({ rows: 3, keys: { next: "N" } })]]);
    vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: vi.fn(), removeItem: vi.fn() });
    render(<SettingsWindow {...base({ initialPage: "shortcuts" })} />);
    expect((await screen.findByText("命令面板")).closest(".settings-row")).toHaveTextContent("⌘K");
    expect(screen.getByText("下一个任务").closest(".settings-row")).toHaveTextContent(/N$/u);
    expect(screen.getByText("上一个任务").closest(".settings-row")).toHaveTextContent("⇧空格");
    expect(screen.queryByRole("region", { name: /代码编辑器/ })).toBeNull();
    expect(screen.queryByText("跳转到指定行")).toBeNull();
  });

  it("pairs, revokes and turns off the phone through the window's own calls", async () => {
    let status: MobileSettingsStatus = { available: true, enabled: false, running: false, tailscale: false, authorizationBlocked: false, devices: [], relay: { enabled: false, url: "", serverId: "test-mac", hasSecret: false, state: "off" } };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === mobileSettingsChannels.pair) status = { ...status, enabled: true, running: true, tailscale: true, url: "https://mac.tailnet.example:48847", devices: [{ id: "iphone-15", transport: "tailscale", name: "iPhone 15", expiresAt: "2027-02-18T00:00:00.000Z" }] };
      if (channel === mobileSettingsChannels.revoke) status = { ...status, devices: [] };
      if (channel === mobileSettingsChannels.disable) status = { ...status, enabled: false, running: false, url: undefined };
      return status;
    });
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<SettingsWindow {...base({ initialPage: "phone", invoke: invoke as never })} />);
    expect(await screen.findByText("未开启")).toBeInTheDocument();
    expect(screen.getByText(/没有 Tailscale 地址/)).toBeInTheDocument();
    expect(screen.getByText("还没有配对的手机。")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "连接 iPhone…" }));
    expect(await screen.findByText("已开启 · 1 台已配对设备")).toBeInTheDocument();
    expect(screen.getByText("iPhone 15")).toBeInTheDocument();
    expect(screen.getByText("https://mac.tailnet.example:48847")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "撤销所有手机授权" }));
    expect(invoke).not.toHaveBeenCalledWith(mobileSettingsChannels.revoke);
    fireEvent.click(screen.getByRole("button", { name: "撤销所有手机授权" }));
    await waitFor(() => expect(screen.getByText("还没有配对的手机。")).toBeInTheDocument());
    expect(confirm).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "关闭手机连接" }));
    expect(await screen.findByText("未开启")).toBeInTheDocument();
  });

  it("warns about blocked phone authorization and can retry revocation with no visible devices", async () => {
    let status: MobileSettingsStatus = { available: true, enabled: true, running: true, tailscale: true, authorizationBlocked: true,
      devices: [], relay: { enabled: false, url: "", serverId: "test-mac", hasSecret: false, state: "off" } };
    const invoke = vi.fn(async (channel: string) => {
      if (channel === mobileSettingsChannels.revoke) status = { ...status, authorizationBlocked: false };
      return status;
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SettingsWindow {...base({ initialPage: "phone", invoke: invoke as never })} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("手机授权数据无法读取或保存");
    const retry = screen.getByRole("button", { name: "重试撤销所有手机授权" });
    expect(retry).toBeEnabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.revoke);
    expect(screen.getByRole("button", { name: "撤销所有手机授权" })).toBeDisabled();
  });

  it("switches cleanly between Tailscale direct and self-hosted relay modes, saves write-only secret, and revokes one phone", async () => {
    let status: MobileSettingsStatus = {
      available: true, enabled: false, running: false, tailscale: false, authorizationBlocked: false,
      url: "https://100.64.0.1:48847",
      relay: { enabled: false, url: "", serverId: "test-mac", hasSecret: false, state: "off" },
      devices: [{ id: "tailscale-phone", transport: "tailscale", name: "iPhone Tailscale", expiresAt: "2027-02-18T00:00:00.000Z" }],
    };
    const invoke = vi.fn(async (channel: string, input?: unknown) => {
      if (channel === mobileSettingsChannels.testRelay) return { ok: true, latencyMs: 42 };
      if (channel === mobileSettingsChannels.saveRelay) {
        const draft = input as { enabled: boolean; url: string; fingerprint?: string };
        status = {
          ...status,
          running: true,
          enabled: true,
          relay: {
            ...status.relay,
            enabled: draft.enabled,
            url: draft.url,
            fingerprint: draft.fingerprint,
            hasSecret: true,
            state: draft.enabled ? "connected" : "off",
          },
        };
      }
      if (channel === mobileSettingsChannels.revokeDevice) status = { ...status, devices: [] };
      return status;
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<SettingsWindow {...base({ initialPage: "phone", invoke: invoke as never })} />);

    // Default mode is Tailscale direct; selecting 自建中继 from dropdown only switches the panel without saving immediately.
    const modeSelect = await screen.findByLabelText("连接方式");
    expect(modeSelect).toHaveValue("tailscale");
    fireEvent.change(modeSelect, { target: { value: "relay" } });
    expect(screen.getByText(/尚未切换生效/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "连接 iPhone…" })).toBeDisabled();
    expect(invoke).not.toHaveBeenCalledWith(mobileSettingsChannels.saveRelay, expect.anything());

    fireEvent.change(screen.getByLabelText("中继地址"), { target: { value: "wss://127.0.0.1:8443/ws" } });
    fireEvent.change(screen.getByLabelText("TLS 证书 SHA-256 指纹"), { target: { value: "a".repeat(64) } });
    const secret = screen.getByLabelText("Server Secret");
    expect(secret).toHaveAttribute("type", "password");
    fireEvent.change(secret, { target: { value: "temporary-input" } });

    // Switching dropdown back to Tailscale and returning preserves unsaved relay fields and secret.
    fireEvent.change(screen.getByLabelText("连接方式"), { target: { value: "tailscale" } });
    expect(invoke).not.toHaveBeenCalledWith(mobileSettingsChannels.saveRelay, expect.anything());
    fireEvent.change(screen.getByLabelText("连接方式"), { target: { value: "relay" } });
    expect(screen.getByLabelText("中继地址")).toHaveValue("wss://127.0.0.1:8443/ws");
    expect(screen.getByLabelText("Server Secret")).toHaveValue("temporary-input");

    fireEvent.click(screen.getByRole("button", { name: "测试连接" }));
    expect(await screen.findByText("连接成功 · 42 毫秒")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.testRelay, expect.objectContaining({ serverSecret: "temporary-input" }));

    fireEvent.click(screen.getByRole("button", { name: "保存并启用自建中继" }));
    expect(await screen.findByText("已连接")).toBeInTheDocument();
    // Active mode is now Relay: top summary shows relay URL and does NOT show Tailscale URL.
    expect(screen.getByText("wss://127.0.0.1:8443/ws")).toBeInTheDocument();
    expect(screen.queryByText("https://100.64.0.1:48847")).toBeNull();
    expect(screen.getByText(/原有通过 Tailscale 配对的手机需点击「连接 iPhone…」重新扫码/)).toBeInTheDocument();
    expect(screen.queryByText(/没有 Tailscale 地址/)).toBeNull();
    const savedSecretInput = screen.getByLabelText("Server Secret");
    expect(savedSecretInput).toHaveValue("");
    expect(savedSecretInput).toHaveAttribute("placeholder", "已保存 · 留空继续使用");

    // Selecting Tailscale direct only previews the panel; switching takes effect only when Save is clicked, preserving relay config & secret.
    fireEvent.change(screen.getByLabelText("连接方式"), { target: { value: "tailscale" } });
    expect(await screen.findByText("Tailscale 网络状态")).toBeInTheDocument();
    expect(screen.getByText(/已保存的中继地址与密钥会完整保留/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(mobileSettingsChannels.saveRelay, expect.objectContaining({ enabled: false }));
    fireEvent.click(screen.getByRole("button", { name: "保存并切换为 Tailscale 直连" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.saveRelay, {
      enabled: false,
      url: "wss://127.0.0.1:8443/ws",
      serverId: "test-mac",
      fingerprint: "a".repeat(64),
    }));

    fireEvent.click(screen.getByRole("button", { name: "撤销 iPhone Tailscale" }));
    expect(await screen.findByText("还没有配对的手机。")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.revokeDevice, "tailscale-phone");
  });

  it("preserves hostId::cwd and SSH host labels for mobile pairing project allowlists across local and remote hosts", async () => {
    const status: MobileSettingsStatus = {
      available: true,
      enabled: true,
      running: true,
      tailscale: true,
      authorizationBlocked: false,
      url: "https://mac.tailnet.example:48847",
      devices: [],
      relay: { enabled: false, url: "", serverId: "test-mac", hasSecret: false, state: "off" },
    };
    const invoke = vi.fn(async () => status);
    const hosts = {
      hosts: [
        {
          host: {
            id: "host-local",
            displayName: "My Mac",
            address: "127.0.0.1",
            sshPort: 22,
            username: "dev",
            authKind: "ssh-agent" as const,
            preferredTransport: "ssh" as const,
            createdAt: "2026-11-25T00:00:00Z",
            updatedAt: "2026-11-25T00:00:00Z",
          },
          runtimeState: "online" as const,
          sessions: [
            {
              id: "sess-local-1",
              hostId: "host-local",
              provider: "tmux" as const,
              remoteSessionId: "s1",
              cwd: "/workspace/app",
              runtimeState: "idle" as const,
            },
            {
              id: "sess-local-dup",
              hostId: "host-local",
              provider: "tmux" as const,
              remoteSessionId: "s2",
              cwd: "/workspace/app",
              runtimeState: "idle" as const,
            },
          ],
        },
        {
          host: {
            id: "host-gpu",
            displayName: "GPU-Cluster",
            address: "10.0.0.8",
            sshPort: 22,
            username: "ml",
            authKind: "ssh-agent" as const,
            preferredTransport: "ssh" as const,
            createdAt: "2026-11-25T00:00:00Z",
            updatedAt: "2026-11-25T00:00:00Z",
          },
          runtimeState: "online" as const,
          sessions: [
            {
              id: "sess-ssh-1",
              hostId: "host-gpu",
              provider: "tmux" as const,
              remoteSessionId: "s3",
              cwd: "/workspace/app",
              runtimeState: "idle" as const,
            },
          ],
        },
      ],
      onSave: vi.fn(),
      onDelete: vi.fn(),
      onConnect: vi.fn(),
      onDisconnect: vi.fn(),
    };

    render(<SettingsWindow {...base({ initialPage: "phone", hosts, invoke: invoke as never })} />);

    const restrictSwitch = await screen.findByRole("switch", { name: "限制允许访问的项目" });
    fireEvent.click(restrictSwitch);

    const group = screen.getByRole("group", { name: "允许访问的项目" });
    const checkboxes = within(group).getAllByRole("checkbox");
    expect(checkboxes).toHaveLength(2);
    expect(within(group).getByText("app (GPU-Cluster)")).toBeInTheDocument();
    expect(within(group).getByText("SSH: GPU-Cluster · /workspace/app")).toBeInTheDocument();

    // Uncheck the auto-selected local project and select only the SSH project
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(checkboxes[1]!);
    fireEvent.click(screen.getByRole("button", { name: "连接 iPhone…" }));

    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.pair, {
        accessMode: "full",
        restrictProjects: true,
        allowedProjectIds: ["host-gpu::/workspace/app"],
      }),
    );

    // Selecting both preserves distinct <hostId>::<cwd> keys
    fireEvent.click(checkboxes[0]!);
    fireEvent.click(screen.getByRole("button", { name: "连接 iPhone…" }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(mobileSettingsChannels.pair, {
        accessMode: "full",
        restrictProjects: true,
        allowedProjectIds: ["host-gpu::/workspace/app", "host-local::/workspace/app"],
      }),
    );
  });

  it("shows Git and Worktree 清理 on pages of their own", async () => {
    // Each page's case ends with its own break: a missing one showed 对话搜索 in place of Git.
    const invoke = vi.fn(async () => undefined);
    const view = render(<SettingsWindow {...base({ initialPage: "git", invoke: invoke as never })} />);
    expect(await screen.findByText("显示 AI 操作")).toBeInTheDocument();
    expect(screen.queryByText("在对话里搜索")).not.toBeInTheDocument();
    view.rerender(<SettingsWindow {...base({ initialPage: "worktrees", invoke: invoke as never })} />);
    expect(await screen.findByText("检查 worktree")).toBeInTheDocument();
    expect(screen.queryByText("显示 AI 操作")).not.toBeInTheDocument();
  });

  it("keeps an open host editor intact when openRequest does not increment, and re-navigates to bots:connectors when openRequest increments", async () => {
    const hosts = { hosts: [], onSave: vi.fn(), onDelete: vi.fn(), onConnect: vi.fn(), onDisconnect: vi.fn() };
    const invoke = vi.fn(async () => undefined);
    const props = base({ hosts, invoke: invoke as never, renderCorePage: () => null });

    const view = render(<SettingsWindow {...props} initialPage="hosts" openRequest={1} />);
    fireEvent.click(await screen.findByRole("button", { name: "添加主机" }));
    expect(document.querySelector(".ssh-hosts--detail")).not.toBeNull();

    // Simulates openSettings() called while Settings is already open (openRequest stays unchanged).
    view.rerender(<SettingsWindow {...props} initialPage="hosts" openRequest={1} />);
    expect(document.querySelector(".ssh-hosts--detail")).not.toBeNull();

    // Explicit deep link to bots:connectors, then back to Bots root, then re-triggered with incremented openRequest.
    view.rerender(<SettingsWindow {...props} initialPage="bots:connectors" openRequest={2} />);
    expect(document.querySelector(".settings-screen__crumb")).toHaveTextContent(/^Bots\/连接器$/);
    fireEvent.click(await screen.findByRole("button", { name: /返回 Bots/ }));
    expect(document.querySelector(".settings-screen__crumb")).toBeEmptyDOMElement();

    view.rerender(<SettingsWindow {...props} initialPage="bots:connectors" openRequest={3} />);
    expect(document.querySelector(".settings-screen__crumb")).toHaveTextContent(/^Bots\/连接器$/);
  });

  it("blocks Escape for modal alertdialogs but not for non-modal inline alertdialog sections", async () => {
    const onClose = vi.fn();
    const view = render(
      <SettingsWindow
        {...base({
          onClose,
          initialPage: "models",
          renderCorePage: () => <div role="alertdialog" aria-modal="true" aria-label="modal-confirm">Modal</div>,
        })}
      />,
    );
    await screen.findByRole("alertdialog", { name: "modal-confirm" });
    expect(allowsAppShortcut("togglePalette")).toBe(false);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();

    view.rerender(
      <SettingsWindow
        {...base({
          onClose,
          initialPage: "models",
          renderCorePage: () => <section role="alertdialog" aria-label="inline-confirm">Inline</section>,
        })}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
    expect(allowsAppShortcut("togglePalette")).toBe(true);
  });

  it("keeps Tab inside the page", async () => {
    render(<SettingsWindow {...base()} />);
    const dialog = screen.getByRole("dialog", { name: "设置" });
    await screen.findByRole("radiogroup", { name: "窗口外观" });
    // jsdom lays nothing out, so every control counts as visible here.
    vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
    const back = screen.getByRole("button", { name: /返回应用/ });
    const last = within(dialog).getAllByRole("button").at(-1)!;
    act(() => last.focus());
    fireEvent.keyDown(last, { key: "Tab" });
    expect(back).toHaveFocus();
    fireEvent.keyDown(back, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
  });

  it("closes an Agent overflow menu on Escape without closing SettingsWindow and restores focus to the trigger", async () => {
    const onClose = vi.fn();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "agent-catalog:defaults-get") return { agents: {} };
      return undefined;
    });
    render(<SettingsWindow {...base({ initialPage: "agentLaunch", onClose, invoke: invoke as never })} />);

    const moreButton = await screen.findByRole("button", { name: "Amp · 更多操作" });
    fireEvent.click(moreButton);
    const menu = screen.getByRole("menu");
    const firstItem = within(menu).getAllByRole("menuitem")[0]!;
    firstItem.focus();
    expect(allowsAppShortcut("togglePalette")).toBe(false);

    fireEvent.keyDown(firstItem, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(moreButton).toHaveFocus();
    expect(allowsAppShortcut("togglePalette")).toBe(true);

    // Tab also closes the overflow menu.
    fireEvent.click(moreButton);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(moreButton, { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes an Agent inline install drawer on Escape without closing SettingsWindow and forwards onInstallAgent", async () => {
    const onClose = vi.fn();
    const onInstallAgent = vi.fn().mockResolvedValue(undefined);
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "agent-catalog:defaults-get") return { agents: {} };
      if (channel === "snapshot:get") return { hosts: [{ host: { id: "mac", displayName: "本机" } }] };
      if (channel === "agent-catalog:detect") return { hostId: "mac", installed: ["claude"], checkedAt: "today" };
      return undefined;
    });
    render(<SettingsWindow {...base({ initialPage: "agentLaunch", onClose, onInstallAgent, invoke: invoke as never })} />);

    const available = await screen.findByRole("region", { name: "可安装" });
    const geminiRow = within(available).getByText("Gemini", { selector: "strong" }).closest(".agent-launch-settings__item") as HTMLElement;
    const installButton = within(geminiRow).getByRole("button", { name: "安装" });
    fireEvent.click(installButton);

    const drawer = within(geminiRow).getByRole("region", { name: "Gemini · 安装" });
    fireEvent.click(within(drawer).getByRole("button", { name: "在终端自动安装" }));
    await waitFor(() => expect(onInstallAgent).toHaveBeenCalledWith({
      hostId: "mac",
      agent: expect.objectContaining({ id: "gemini", install: "npm install -g @google/gemini-cli" }),
    }));

    fireEvent.keyDown(drawer, { key: "Escape" });
    expect(within(geminiRow).queryByRole("region", { name: "Gemini · 安装" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(installButton).toHaveFocus();
  });

  it("renders Code Editor settings with inline AI providers, keychain actions, preferences, and embedded shortcuts", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    });
    let keychainSaved = false;
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === "moshi-surface:ai-secret-status") {
        return {
          deepseek: { configured: keychainSaved, source: keychainSaved ? "keychain" : "none" },
          openai: { configured: true, source: "env" },
          gemini: { configured: false, source: "none" },
          claude: { configured: false, source: "none" },
          custom: { configured: false, source: "none" },
        };
      }
      if (channel === "moshi-surface:ai-secret-set") {
        keychainSaved = true;
        return true;
      }
      if (channel === "moshi-surface:ai-secret-clear") {
        keychainSaved = false;
        return true;
      }
      void payload;
      return undefined;
    });
    render(<SettingsWindow {...base({ initialPage: "codeEditor", invoke: invoke as never })} />);

    expect(screen.getByRole("heading", { level: 1, name: "代码编辑器" })).toBeInTheDocument();
    expect(await screen.findByText("未配置")).toBeInTheDocument();

    // Unified inline AI transport & default mode controls
    const transportGroup = screen.getByRole("radiogroup", { name: "对话执行方式" });
    expect(within(transportGroup).getByRole("radio", { name: "直连模型 API（原位流式回复）" })).toBeChecked();
    const defaultModeGroup = screen.getByRole("radiogroup", { name: "直连 API 默认模式" });
    expect(within(defaultModeGroup).getByRole("radio", { name: "聊这行（问答解释）" })).toBeChecked();

    fireEvent.click(within(defaultModeGroup).getByRole("radio", { name: "改代码（原位 Diff 替换）" }));
    expect(within(defaultModeGroup).getByRole("radio", { name: "改代码（原位 Diff 替换）" })).toBeChecked();

    fireEvent.click(within(transportGroup).getByRole("radio", { name: "直接发送到当前 Agent 终端" }));
    expect(within(transportGroup).getByRole("radio", { name: "直接发送到当前 Agent 终端" })).toBeChecked();
    expect(screen.queryByRole("radiogroup", { name: "直连 API 默认模式" })).toBeNull();

    fireEvent.click(within(transportGroup).getByRole("radio", { name: "直连模型 API（原位流式回复）" }));
    expect(
      within(screen.getByRole("radiogroup", { name: "直连 API 默认模式" })).getByRole("radio", {
        name: "改代码（原位 Diff 替换）",
      }),
    ).toBeChecked();

    const apiKeyInput = screen.getByLabelText("API 密钥");
    fireEvent.change(apiKeyInput, { target: { value: "test-key-test-secret" } });
    fireEvent.click(screen.getByRole("button", { name: "保存密钥" }));
    expect(await screen.findByText("已在钥匙串保存")).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledWith("moshi-surface:ai-secret-set", { provider: "deepseek", apiKey: "test-key-test-secret" });
    // Secret must never be persisted to localStorage.
    expect([...stored.values()].join("\n")).not.toContain("test-key-test-secret");

    fireEvent.click(screen.getByRole("radio", { name: "OpenAI" }));
    expect(screen.getByText("来自环境变量")).toBeInTheDocument();

    expect(screen.queryByRole("button", { name: /管理代码编辑器快捷键/ })).toBeNull();
    expect(screen.getByRole("region", { name: "代码编辑器快捷键" })).toBeInTheDocument();
  });

  it("records custom Code Editor shortcuts inside Code Editor settings with conflict detection and cancels on Escape without closing Settings", async () => {
    const stored = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    });
    const onClose = vi.fn();
    render(<SettingsWindow {...base({ initialPage: "codeEditor", onClose })} />);

    const section = await screen.findByRole("region", { name: "代码编辑器快捷键" });
    const goToLineRow = within(section).getByText("跳转到指定行").closest(".settings-row") as HTMLElement;
    expect(goToLineRow).toHaveTextContent("⌥L");
    expect(within(section).getByRole("button", { name: "恢复默认" })).toBeDisabled();

    // Start recording and press Escape: cancels recording without closing SettingsWindow.
    fireEvent.click(within(goToLineRow).getByRole("button", { name: "修改" }));
    expect(within(goToLineRow).getByRole("button", { name: /录制中/ })).toBeInTheDocument();
    expect(allowsAppShortcut("togglePalette")).toBe(false);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).not.toHaveBeenCalled();
    expect(within(goToLineRow).getByRole("button", { name: "修改" })).toBeInTheDocument();
    expect(allowsAppShortcut("togglePalette")).toBe(true);

    // Record Meta+P (same as Quick Open) to trigger conflict warning.
    fireEvent.click(within(goToLineRow).getByRole("button", { name: "修改" }));
    fireEvent.keyDown(window, { key: "p", code: "KeyP", metaKey: true });
    expect(goToLineRow).toHaveTextContent("⌘P");
    expect(within(goToLineRow).getByRole("alert")).toHaveTextContent("与「快速打开文件」快捷键冲突");
    expect(within(section).getByRole("button", { name: "恢复默认" })).toBeEnabled();

    // Reset restores the active preset defaults.
    fireEvent.click(within(section).getByRole("button", { name: "恢复默认" }));
    expect(goToLineRow).toHaveTextContent("⌥L");
    expect(within(goToLineRow).queryByRole("alert")).toBeNull();
    expect(within(section).getByRole("button", { name: "恢复默认" })).toBeDisabled();

    // Switch preset to VS Code default.
    fireEvent.click(within(section).getByRole("radio", { name: "VS Code 默认" }));
    expect(goToLineRow).toHaveTextContent("⌃G");
    expect(within(goToLineRow).queryByRole("alert")).toBeNull();
  });

  it("wires Phase-2 Sandbox, Custom Agents, Diagnostics, and Third-Party Plugin Install inside SettingsWindow", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === "agent-catalog:defaults-get") return { agents: {} };
      if (channel === "customAgents:list") return [];
      if (channel === "sandbox:get") return { mode: "workspace-write", networkAccess: "loopback", autoApplyProjectContract: true };
      if (channel === "sandbox:capabilities") {
        return { platform: "darwin", seatbelt: true, bubblewrap: false, devcontainer: false, defaultBackend: "seatbelt" };
      }
      return undefined;
    });

    const view = render(
      <SettingsWindow
        {...base({
          language: "en",
          initialPage: "agentLaunch",
          invoke: invoke as never,
          plugins: { list: [], hosts: [], onChange: vi.fn() },
        })}
      />,
    );

    expect(await screen.findByRole("region", { name: "Custom agents" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Sandbox" })).toBeInTheDocument();
    expect(screen.getByText(/Seatbelt \(macOS\) · Available/u)).toBeInTheDocument();

    // Navigate to Stats & usage to verify Diagnostics section
    const navigation = screen.getByRole("navigation", { name: "Settings pages" });
    fireEvent.click(within(navigation).getByRole("button", { name: "Stats & usage" }));
    expect(await screen.findByRole("region", { name: "Diagnostics" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export diagnostic bundle" })).toBeEnabled();

    // Navigate to Plugins to verify third-party plugin install trigger & Escape deferral
    fireEvent.click(within(navigation).getByRole("button", { name: "Plugins" }));
    fireEvent.click(await screen.findByRole("button", { name: "Install third-party plugin…" }));
    expect(screen.getByRole("dialog", { name: "Install third-party plugin" })).toBeInTheDocument();

    // Pressing Escape closes the nested plugin install dialog, not SettingsWindow
    const onClose = vi.fn();
    view.rerender(
      <SettingsWindow
        {...base({
          language: "en",
          initialPage: "plugins",
          onClose,
          invoke: invoke as never,
          plugins: { list: [], hosts: [], onChange: vi.fn() },
        })}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Install third-party plugin" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("searchSettings", () => {
  it("finds pages by name, by a setting on them, or by their hint, in either language", () => {
    const offered = new Set(settingsPageIds);
    expect(searchSettings("", offered, "zh-CN").map((hit) => hit.page).sort()).toEqual(
      settingsPageIds.filter((page) => page !== "voice").sort(),
    );
    expect(searchSettings("SSH 主机", offered, "zh-CN")).toEqual([{ page: "hosts" }]);
    expect(searchSettings("私钥", offered, "zh-CN")).toEqual([{ page: "hosts", term: "私钥" }]);
    expect(searchSettings("Tailscale", offered, "en").map((hit) => hit.page)).toEqual(["phone"]);
    expect(searchSettings("全局权限", offered, "zh-CN")).toEqual([{ page: "agentLaunch", term: "全局权限" }]);
    expect(searchSettings("代理", offered, "zh-CN")).toEqual([
      { page: "agentLaunch", term: "代理" },
      { page: "network", term: "HTTP 代理" },
    ]);
    expect(searchSettings("Agents", offered, "en")).toEqual(
      expect.arrayContaining([{ page: "agentLaunch", term: "Agents" }]),
    );
    expect(searchSettings("用量轮询", offered, "zh-CN")).toEqual([{ page: "providerAccounts", term: "用量轮询" }]);
    expect(searchSettings("tailscale", new Set(["appearance"] as const), "en")).toEqual([]);
  });
});
