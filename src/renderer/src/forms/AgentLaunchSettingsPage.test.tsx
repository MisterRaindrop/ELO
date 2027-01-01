// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentCatalogChannels, normalizeAgentLaunchDefaults, STORED_ENV_VALUE, type AgentDetection, type AgentLaunchDefaults } from "../../../shared/agent-launch-defaults";
import { botChannels } from "../../../shared/bot-contracts";
import { ipcChannels, type Language } from "../../../shared/contracts";
import { CHAT_SETTINGS_STORAGE_KEY, chatSettings, defaultChatSettings, newSessionView, setChatSettings } from "../chat/chat-settings";
import { AgentLaunchSettingsPage, type AgentLaunchSettingsPageProps } from "./AgentLaunchSettingsPage";

const stored = new Map<string, string>();

beforeEach(() => {
  Object.defineProperty(window, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
    },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setChatSettings({ ...defaultChatSettings, agents: {} });
  stored.clear();
});

function setup(
  initial: AgentLaunchDefaults = { agents: {} },
  language: Language = "zh-CN",
  extraProps: Partial<AgentLaunchSettingsPageProps> = {},
) {
  const saved: AgentLaunchDefaults[] = [];
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === agentCatalogChannels.defaultsGet) return initial;
    if (channel === agentCatalogChannels.defaultsSet) {
      saved.push(payload as AgentLaunchDefaults);
      return normalizeAgentLaunchDefaults(payload);
    }
    if (channel === botChannels.modelOptions) return [{ provider: "claude", id: "opus", label: "Opus", supportedEfforts: [] }];
    return undefined;
  });
  const view = render(<AgentLaunchSettingsPage language={language} invoke={invoke as never} {...extraProps} />);
  return { invoke, saved, ...view };
}

const openAgentDetail = async (name: RegExp): Promise<HTMLElement> => {
  const title = await screen.findByText(name, { selector: "strong" });
  fireEvent.click(title.closest("button")!);
  return screen.findByRole("heading", { level: 2, name }).then((heading) => heading.closest("[data-agent-detail]") as HTMLElement);
};

describe("设置 › Agent Client (Orca-style overview & detail subpage)", () => {
  it("switches global open mode with visual radio cards and scrolls to the list on Choose per agent", async () => {
    setup();
    const radioGroup = await screen.findByRole("radiogroup", { name: "智能体打开方式" });
    const chatCard = within(radioGroup).getByRole("radio", { name: /聊天/ });
    const terminalCard = within(radioGroup).getByRole("radio", { name: /终端/ });
    expect(terminalCard).toHaveAttribute("aria-checked", "true");
    expect(chatCard).toHaveAttribute("aria-checked", "false");

    fireEvent.click(chatCard);
    expect(chatCard).toHaveAttribute("aria-checked", "true");
    expect(chatSettings().enabled).toBe(true);
    expect(newSessionView("claude")).toBe("chat");
    expect(JSON.parse(stored.get(CHAT_SETTINGS_STORAGE_KEY)!)).toMatchObject({ enabled: true });

    fireEvent.click(terminalCard);
    expect(chatSettings().enabled).toBe(false);
    expect(newSessionView("claude")).toBe("terminal");

    // Per-agent override to Chat is cleared when clicking the global Terminal card,
    // even when the global default was already Terminal.
    act(() => {
      setChatSettings({ ...chatSettings(), agents: { antigravity: "chat" }, fontSize: 17 });
      expect(newSessionView("antigravity")).toBe("chat");
      // Click before React has committed the new store snapshot.
      terminalCard.click();
    });
    expect(chatSettings().agents).toEqual({});
    expect(chatSettings().fontSize).toBe(17);
    expect(newSessionView("antigravity")).toBe("terminal");

    const scrollSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollSpy;
    fireEvent.click(screen.getByRole("button", { name: "按智能体选择" }));
    expect(scrollSpy).toHaveBeenCalledWith({ behavior: "smooth", block: "start" });
  });

  it.each([true, false])("applies global cards over exceptions in both directions (chat default %s)", async (enabled) => {
    setChatSettings({ ...defaultChatSettings, enabled });
    setup();
    const cards = within(await screen.findByRole("radiogroup", { name: "智能体打开方式" }));
    const agy = within(await screen.findByRole("radiogroup", { name: "Antigravity · 默认打开方式" }));
    const codex = within(screen.getByRole("radiogroup", { name: "Codex · 默认打开方式" }));
    const original = enabled ? "聊天" : "CLI";
    const exception = enabled ? "CLI" : "聊天";
    const select = (name: string) => fireEvent.click(agy.getByRole("radio", { name }));
    act(() => {
      codex.getByRole("radio", { name: exception }).click();
      agy.getByRole("radio", { name: exception }).click();
    });
    expect(chatSettings().agents).toEqual({ antigravity: enabled ? "cli" : "chat", codex: enabled ? "cli" : "chat" });
    select(original);
    expect(chatSettings().agents).toEqual({ codex: enabled ? "cli" : "chat" });
    select(exception);
    expect(agy.getByRole("radio", { name: exception })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(cards.getByRole("radio", { name: enabled ? /聊天/ : /终端/ }));
    expect(chatSettings().agents).toEqual({});
    expect(agy.getByRole("radio", { name: original })).toHaveAttribute("aria-checked", "true");
    expect(newSessionView("antigravity")).toBe(enabled ? "chat" : "terminal");
    select(exception);
    fireEvent.click(cards.getByRole("radio", { name: enabled ? /终端/ : /聊天/ }));
    expect(JSON.parse(stored.get(CHAT_SETTINGS_STORAGE_KEY)!)).toMatchObject({ enabled: !enabled, agents: {} });
    expect(newSessionView("antigravity")).toBe(enabled ? "terminal" : "chat");
  });

  it("saves global default permission from the New agents section immediately", async () => {
    const { saved } = setup({ defaultPermission: "read-only", agents: {} });
    const permSelect = await screen.findByRole("combobox", { name: "权限" });
    expect(permSelect).toHaveValue("read-only");
    expect([...permSelect.querySelectorAll("option")].map((o) => o.value)).toEqual(["", "read-only", "auto", "full"]);

    fireEvent.change(permSelect, { target: { value: "auto" } });
    await waitFor(() => expect(saved.at(-1)).toEqual({ defaultPermission: "auto", agents: {} }));

    fireEvent.change(permSelect, { target: { value: "" } });
    await waitFor(() => expect(saved.at(-1)).toEqual({ agents: {} }));
  });

  it("renders compact agent rows (no accordion) with inline Chat/CLI switch, enable toggle, overflow menu, and chevron", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { invoke, saved, container } = setup({
      defaultAgent: "claude",
      agents: { claude: { model: "opus" }, amp: { extraArgs: "--debug" } },
    });

    await screen.findByText(/^Claude Code$/, { selector: "strong" });
    expect(container.querySelector("details")).toBeNull();

    // Claude row shows glyph, command, default & customized chips, and inline Chat/CLI toggle.
    const claudeSurface = screen.getByRole("radiogroup", { name: "Claude Code · 默认打开方式" });
    const chatBtn = within(claudeSurface).getByRole("radio", { name: "聊天" });
    fireEvent.click(chatBtn);
    expect(chatSettings().agents).toEqual({ claude: "chat" });
    // Inline control click must not navigate to detail subpage.
    expect(screen.queryByRole("heading", { level: 2, name: "Claude Code" })).toBeNull();

    // ACP chat-capable agent (Gemini) exposes inline Chat/CLI segmented control; non-ACP agent (Aider) does not.
    expect(screen.getByRole("radiogroup", { name: "Gemini · 默认打开方式" })).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup", { name: "Aider · 默认打开方式" })).toBeNull();

    // Inline enable switch disables Gemini without opening detail subpage.
    const geminiSwitch = screen.getByRole("switch", { name: "Gemini · 启用" });
    expect(geminiSwitch).toBeChecked();
    fireEvent.click(geminiSwitch);
    await waitFor(() => expect(saved.at(-1)?.agents.gemini?.enabled).toBe(false));
    expect(screen.queryByRole("heading", { level: 2, name: "Gemini" })).toBeNull();

    // Overflow menu on Amp: set default, copy install command, open guide, reset; closes on Escape.
    const ampMore = screen.getByRole("button", { name: "Amp · 更多操作" });
    fireEvent.click(ampMore);
    const menu = screen.getByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "设为默认" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "复制安装命令" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "安装说明" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "恢复默认" })).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(ampMore);
    fireEvent.click(screen.getByRole("menuitem", { name: "复制安装命令" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("npm install -g @sourcegraph/amp"));

    fireEvent.click(ampMore);
    fireEvent.click(screen.getByRole("menuitem", { name: "安装说明" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://ampcode.com/manual#install" });
    expect(invoke.mock.calls.some(([channel]) => channel === ipcChannels.terminalOpen)).toBe(false);

    fireEvent.click(ampMore);
    fireEvent.click(screen.getByRole("menuitem", { name: "恢复默认" }));
    await waitFor(() => expect(saved.at(-1)?.agents.amp).toBeUndefined());

    // Chevron opens detail subpage.
    fireEvent.click(screen.getByRole("button", { name: "Claude Code · 配置" }));
    expect(await screen.findByRole("heading", { level: 2, name: "Claude Code" })).toBeInTheDocument();
  });

  it("supports controlled selectedAgent and onSelectAgent for SettingsWindow breadcrumb integration", async () => {
    const onSelectAgent = vi.fn();
    const { rerender, invoke } = setup({ agents: {} }, "zh-CN", { selectedAgent: undefined, onSelectAgent });
    const title = await screen.findByText(/^Codex$/, { selector: "strong" });
    fireEvent.click(title.closest("button")!);
    expect(onSelectAgent).toHaveBeenCalledWith("codex");
    // Controlled: stays on overview until parent updates selectedAgent.
    expect(screen.queryByRole("heading", { level: 2, name: "Codex" })).toBeNull();

    rerender(<AgentLaunchSettingsPage language="zh-CN" invoke={invoke as never} selectedAgent="codex" onSelectAgent={onSelectAgent} />);
    expect(await screen.findByRole("heading", { level: 2, name: "Codex" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /返回 Agent Client 列表/ }));
    expect(onSelectAgent).toHaveBeenCalledWith(undefined);
  });

  it("saves detail choices at once, offering only supported levels and per-agent open mode for chat agents", async () => {
    const { saved } = setup();
    const gemini = await openAgentDetail(/^Gemini$/);
    expect(within(gemini).queryByRole("combobox", { name: "Gemini · 思考深度" })).toBeNull();
    expect(within(gemini).getByRole("radiogroup", { name: "Gemini · 默认打开方式" })).toBeInTheDocument();
    const permission = within(gemini).getByRole("combobox", { name: "Gemini · 权限" });
    expect([...permission.querySelectorAll("option")].map((option) => option.value)).toEqual(["default", "full"]);
    fireEvent.change(permission, { target: { value: "full" } });
    await waitFor(() => expect(saved.at(-1)).toEqual({ agents: { gemini: { permission: "full" } } }));

    fireEvent.click(within(gemini).getByRole("button", { name: /返回 Agent Client 列表/ }));
    const claude = await openAgentDetail(/^Claude Code$/);
    const openMode = within(claude).getByRole("radiogroup", { name: "Claude Code · 默认打开方式" });
    expect(within(openMode).getByRole("radio", { name: "跟随全局" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(within(openMode).getByRole("radio", { name: "聊天" }));
    expect(chatSettings().agents).toEqual({ claude: "chat" });
    fireEvent.click(within(openMode).getByRole("radio", { name: "跟随全局" }));
    expect(chatSettings().agents).toEqual({});

    fireEvent.click(within(claude).getByRole("button", { name: /返回 Agent Client 列表/ }));
    const grok = await openAgentDetail(/^Grok$/);
    fireEvent.change(within(grok).getByRole("combobox", { name: "Grok · 思考深度" }), { target: { value: "xhigh" } });
    await waitFor(() => expect(saved.at(-1)?.agents.grok).toEqual({ effort: "xhigh" }));
    expect(saved.at(-1)?.agents.gemini).toEqual({ permission: "full" });

    fireEvent.click(within(grok).getByRole("button", { name: /返回 Agent Client 列表/ }));
    const aider = await openAgentDetail(/^Aider$/);
    expect(within(aider).getByText(/启动时不能选模型/)).toBeInTheDocument();
  });

  it("saves text fields on blur only when valid and preserves STORED_ENV_VALUE placeholders", async () => {
    const { saved } = setup({ agents: { gemini: { env: { SECRET_KEY: STORED_ENV_VALUE } } } });
    const gemini = await openAgentDetail(/^Gemini$/);

    const env = within(gemini).getByRole("textbox", { name: "Gemini · 环境变量" });
    expect(env).toHaveValue(`SECRET_KEY=${STORED_ENV_VALUE}`);

    fireEvent.change(within(gemini).getByRole("combobox", { name: "Gemini · 模型" }), { target: { value: "custom:entry" } });
    const model = within(gemini).getByRole("textbox", { name: "Gemini · 自定义模型 ID" });
    fireEvent.change(model, { target: { value: "gemini 2.5" } });
    fireEvent.blur(model);
    expect(await within(gemini).findByRole("alert")).toHaveTextContent("模型 ID 只能用");
    expect(saved).toHaveLength(0);
    fireEvent.change(model, { target: { value: "gemini-2.5-pro" } });
    fireEvent.blur(model);
    await waitFor(() => expect(saved.at(-1)?.agents.gemini?.model).toBe("gemini-2.5-pro"));

    const args = within(gemini).getByRole("textbox", { name: "Gemini · 额外参数" });
    fireEvent.change(args, { target: { value: "--note 'oops" } });
    fireEvent.blur(args);
    expect(await within(gemini).findByRole("alert")).toHaveTextContent("没闭合的引号");
    fireEvent.change(args, { target: { value: `--include-directories "../my lib"` } });
    fireEvent.blur(args);
    await waitFor(() => expect(saved.at(-1)?.agents.gemini?.extraArgs).toBe(`--include-directories "../my lib"`));

    fireEvent.change(env, { target: { value: `SECRET_KEY=${STORED_ENV_VALUE} NOTE='two words'` } });
    fireEvent.blur(env);
    await waitFor(() => expect(saved.at(-1)?.agents.gemini?.env).toEqual({ SECRET_KEY: STORED_ENV_VALUE, NOTE: "two words" }));
  });

  it("shows an unsupported saved effort until the user explicitly resets it", async () => {
    const { saved } = setup({ agents: { claude: { model: "opus", effort: "high" } } });
    const detail = await openAgentDetail(/^Claude Code$/);
    const effort = within(detail).getByRole("combobox", { name: "Claude Code · 思考深度" });
    expect(effort).toHaveValue("high");
    expect(within(effort).getByRole("option", { name: /high.*不支持/ })).toBeDisabled();
    fireEvent.change(effort, { target: { value: "" } });
    await waitFor(() => expect(saved.at(-1)?.agents.claude).toEqual({ model: "opus" }));
  });

  it("suggests local Claude models, keeps unlisted models, filters efforts, resets, and searches by name", async () => {
    const { saved } = setup({ agents: { claude: { model: "custom/retained", effort: "max", extraArgs: "--verbose" } } });
    const claude = await openAgentDetail(/^Claude Code$/);
    const model = within(claude).getByRole("combobox", { name: "Claude Code · 模型" });
    expect(model.tagName).toBe("SELECT");
    expect(model).toHaveValue("custom/retained");
    expect(within(model).getByRole("option", { name: /custom\/retained/ })).toBeInTheDocument();
    expect(within(model).getByRole("option", { name: "Opus" })).toHaveValue("opus");
    expect(within(claude).getByRole("textbox", { name: "Claude Code · 额外参数" })).toHaveValue("--verbose");

    fireEvent.change(model, { target: { value: "opus" } });
    expect(within(claude).queryByRole("combobox", { name: "Claude Code · 思考深度" })).toBeNull();
    await waitFor(() => expect(saved.at(-1)?.agents.claude).toEqual({ model: "opus", extraArgs: "--verbose" }));

    fireEvent.click(within(claude).getByRole("button", { name: "恢复默认" }));
    await waitFor(() => expect(saved.at(-1)).toEqual({ agents: {} }));

    fireEvent.click(within(claude).getByRole("button", { name: /返回 Agent Client 列表/ }));
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索 Agent" }), { target: { value: "kiro" } });
    expect(screen.getAllByText(/./u, { selector: ".agent-launch-settings__row-name strong" }).map((node) => node.textContent)).toEqual(["Kiro"]);
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索 Agent" }), { target: { value: "zzz" } });
    expect(screen.getByText("没有匹配的 Agent")).toBeInTheDocument();
  });

  it("keeps a change made while an earlier save is still on its way, whatever that save answers", async () => {
    const answers: Array<(value: unknown) => void> = [];
    const sent: AgentLaunchDefaults[] = [];
    const invoke = vi.fn((channel: string, payload?: unknown) => {
      if (channel === agentCatalogChannels.defaultsGet) return Promise.resolve({ agents: {} });
      if (channel === agentCatalogChannels.defaultsSet) {
        sent.push(payload as AgentLaunchDefaults);
        return new Promise((resolve) => answers.push(() => resolve(normalizeAgentLaunchDefaults(payload))));
      }
      return Promise.resolve(undefined);
    });
    render(<AgentLaunchSettingsPage language="zh-CN" invoke={invoke as never} />);
    const grok = await openAgentDetail(/^Grok$/);
    const args = within(grok).getByRole("textbox", { name: "Grok · 额外参数" });
    fireEvent.change(args, { target: { value: "--verbose" } });
    fireEvent.blur(args);
    await waitFor(() => expect(sent).toHaveLength(1));

    const effort = within(grok).getByRole("combobox", { name: "Grok · 思考深度" });
    fireEvent.change(effort, { target: { value: "high" } });
    await waitFor(() => expect(sent).toHaveLength(2));
    answers[0](undefined);
    await waitFor(() => expect(effort).toHaveValue("high"));

    fireEvent.change(within(grok).getByRole("combobox", { name: "Grok · 权限" }), { target: { value: "full" } });
    await waitFor(() => expect(sent).toHaveLength(3));
    expect(sent[2]).toEqual({ agents: { grok: { extraArgs: "--verbose", effort: "high", permission: "full" } } });

    answers[1](undefined);
    answers[2](undefined);
    await waitFor(() => expect(within(grok).getByRole("combobox", { name: "Grok · 权限" })).toHaveValue("full"));
    expect(effort).toHaveValue("high");
    expect(args).toHaveValue("--verbose");
  });

  it("keeps settings usable during a cold probe and handles updates ahead of a stalled manual refresh", async () => {
    let push!: (result: AgentDetection) => void;
    const mac = { hostId: "mac", checkedAt: "", installed: [] };
    const invoke = vi.fn(async (channel: string, payload?: { refresh?: boolean }) => {
      if (channel === agentCatalogChannels.defaultsGet) return { agents: {} };
      if (channel === ipcChannels.snapshotGet) return { hosts: [{ host: { id: "mac", displayName: "Mac" } }] };
      if (channel === agentCatalogChannels.detect) return payload?.refresh ? new Promise(() => {}) : { ...mac, pending: true };
      return [];
    });
    vi.stubGlobal("moshi", {
      invoke,
      onModelOptionsUpdated: () => vi.fn(),
      onAgentDetectionUpdated: (listener: typeof push) => { push = listener; return vi.fn(); },
    });
    const view = render(<AgentLaunchSettingsPage language="zh-CN" />);
    expect(await screen.findByRole("status")).toHaveTextContent("正在检测…");
    expect(screen.getByRole("region", { name: "检测状态未知" })).toBeInTheDocument();
    act(() => push({ ...mac, installed: ["gemini"] }));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.modelOptions, { refresh: true }));
    expect(invoke).toHaveBeenCalledWith(agentCatalogChannels.detect, { hostId: "mac", refresh: true });
    act(() => push({ ...mac, error: "offline" }));
    expect(screen.getByRole("alert")).toHaveTextContent("offline");
    expect(within(screen.getByRole("region", { name: "已安装" })).getByText("Gemini")).toBeInTheDocument();
    act(() => push({ ...mac, invalidated: true }));
    expect(screen.getByRole("region", { name: "检测状态未知" })).toBeInTheDocument();
    view.unmount();
    window.dispatchEvent(new Event("pagehide"));
  });

  it("groups detection by host with pill badges, refreshes, shows failed checks as unknown, and ignores stale host results", async () => {
    let answerMac!: (value: unknown) => void;
    let firstMac = true;
    const invoke = vi.fn(async (channel: string, input?: unknown): Promise<unknown> => {
      if (channel === agentCatalogChannels.defaultsGet) return { agents: {} };
      if (channel === ipcChannels.snapshotGet) {
        return { hosts: [{ host: { id: "mac", displayName: "本机" } }, { host: { id: "remote", displayName: "Build host" } }] };
      }
      if (channel === agentCatalogChannels.detect) {
        const { hostId, refresh } = input as { hostId: string; refresh?: boolean };
        if (hostId === "mac" && firstMac) {
          firstMac = false;
          return new Promise((resolve) => { answerMac = resolve; });
        }
        return {
          hostId,
          installed: hostId === "mac" ? ["claude"] : ["gemini"],
          checkedAt: "today",
          ...(hostId === "remote" && !refresh ? { error: "offline" } : {}),
        };
      }
      return [];
    });

    render(<AgentLaunchSettingsPage language="zh-CN" invoke={invoke as never} />);
    expect(await screen.findByRole("status")).toHaveTextContent("正在检测…");

    fireEvent.change(screen.getByRole("combobox", { name: "检测主机" }), { target: { value: "remote" } });
    expect(await screen.findByText("offline")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "检测状态未知" })).toBeInTheDocument();

    // Stale mac response arrives after switching to remote; should be ignored.
    answerMac({ hostId: "mac", installed: ["claude"], checkedAt: "old" });
    await waitFor(() => expect(screen.queryByRole("region", { name: "已安装" })).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(agentCatalogChannels.detect, { hostId: "remote", refresh: true }));
    const installed = await screen.findByRole("region", { name: "已安装" });
    expect(within(installed).getByText("1 已检测")).toBeInTheDocument();
    expect(within(installed).getByText("Gemini")).toBeInTheDocument();
    const available = screen.getByRole("region", { name: "可安装" });
    expect(within(available).getByText(/\d+ 可安装/)).toBeInTheDocument();
  });

  it("shows direct Install / Install guide actions on available rows with inline install drawer and Escape handling", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    let finishInstall!: () => void;
    const onInstallAgent = vi.fn(() => new Promise<void>((resolve) => { finishInstall = resolve; }));
    const invoke = vi.fn(async (channel: string) => {
      if (channel === agentCatalogChannels.defaultsGet) return { agents: {} };
      if (channel === ipcChannels.snapshotGet) {
        return { hosts: [{ host: { id: "remote", displayName: "Build host" } }] };
      }
      if (channel === agentCatalogChannels.detect) {
        return { hostId: "remote", installed: ["claude"], checkedAt: "today" };
      }
      return undefined;
    });

    render(<AgentLaunchSettingsPage language="zh-CN" invoke={invoke as never} onInstallAgent={onInstallAgent} />);

    const installed = await screen.findByRole("region", { name: "已安装" });
    const claudeItem = within(installed).getByText("Claude Code", { selector: "strong" }).closest(".agent-launch-settings__item") as HTMLElement;
    expect(claudeItem.querySelector(".agent-launch-settings__row--available")).toBeNull();
    expect(within(claudeItem).queryByRole("button", { name: "安装" })).toBeNull();

    const available = screen.getByRole("region", { name: "可安装" });
    const geminiItem = within(available).getByText("Gemini", { selector: "strong" }).closest(".agent-launch-settings__item") as HTMLElement;
    expect(geminiItem.querySelector(".agent-launch-settings__row--available")).not.toBeNull();
    const geminiInstallBtn = within(geminiItem).getByRole("button", { name: "安装" });

    // Agent without install command shows 安装指南 button directly and opens homepage.
    const aiderItem = within(available).getByText("Aider", { selector: "strong" }).closest(".agent-launch-settings__item") as HTMLElement;
    fireEvent.click(within(aiderItem).getByRole("button", { name: "安装指南" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, { url: "https://aider.chat/docs/" });

    // Clicking 安装 opens the inline drawer underneath Gemini.
    fireEvent.click(geminiInstallBtn);
    const drawer = within(geminiItem).getByRole("region", { name: "Gemini · 安装" });
    expect(within(drawer).getByText("将在 Build host 上安装")).toBeInTheDocument();
    expect(within(drawer).getByText("npm install -g @google/gemini-cli")).toBeInTheDocument();

    // Copy command copies install command and shows 已复制 feedback.
    fireEvent.click(within(drawer).getByRole("button", { name: "复制命令" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("npm install -g @google/gemini-cli"));
    expect(await within(drawer).findByRole("button", { name: "已复制" })).toBeInTheDocument();

    // Clicking 在终端自动安装 invokes onInstallAgent with loading state.
    const terminalInstallBtn = within(drawer).getByRole("button", { name: "在终端自动安装" });
    fireEvent.click(terminalInstallBtn);
    expect(onInstallAgent).toHaveBeenCalledWith({
      hostId: "remote",
      agent: expect.objectContaining({ id: "gemini", install: "npm install -g @google/gemini-cli" }),
    });
    expect(within(drawer).getByRole("button", { name: "正在启动终端…" })).toBeDisabled();
    finishInstall();
    expect(await within(drawer).findByRole("button", { name: "在终端自动安装" })).toBeEnabled();

    // Only one install drawer is open at a time.
    const ampItem = within(available).getByText("Amp", { selector: "strong" }).closest(".agent-launch-settings__item") as HTMLElement;
    fireEvent.click(within(ampItem).getByRole("button", { name: "安装" }));
    expect(within(geminiItem).queryByRole("region", { name: "Gemini · 安装" })).toBeNull();
    expect(within(ampItem).getByRole("region", { name: "Amp · 安装" })).toBeInTheDocument();

    // Pressing Escape closes the inline install drawer cleanly and prevents parent Escape handlers from firing.
    const parentEscape = vi.fn();
    window.addEventListener("keydown", parentEscape);
    fireEvent.keyDown(window, { key: "Escape" });
    window.removeEventListener("keydown", parentEscape);
    expect(within(ampItem).queryByRole("region", { name: "Amp · 安装" })).toBeNull();
    expect(parentEscape).not.toHaveBeenCalled();

    // Detail subpage also offers 在终端自动安装 next to 复制命令.
    const geminiDetail = await openAgentDetail(/^Gemini$/);
    const detailInstallBtn = within(geminiDetail).getByRole("button", { name: "在终端自动安装" });
    onInstallAgent.mockResolvedValueOnce(undefined);
    fireEvent.click(detailInstallBtn);
    await waitFor(() => expect(onInstallAgent).toHaveBeenCalledTimes(2));
  });

  it("saves default, enabled and command override in detail view without dropping other choices", async () => {
    const { saved } = setup({ agents: { gemini: { model: "my/model" } } });
    const gemini = await openAgentDetail(/^Gemini$/);
    fireEvent.click(within(gemini).getByRole("button", { name: "设为默认" }));
    await waitFor(() => expect(saved.at(-1)?.defaultAgent).toBe("gemini"));

    const command = within(gemini).getByRole("textbox", { name: "Gemini · 启动命令" });
    fireEvent.change(command, { target: { value: "/opt/gemini --debug" } });
    fireEvent.blur(command);
    await waitFor(() => expect(saved.at(-1)?.agents.gemini?.commandOverride).toBe("/opt/gemini --debug"));
    expect(saved.at(-1)?.defaultAgent).toBe("gemini");

    fireEvent.click(within(gemini).getByRole("switch", { name: "Gemini · 启用" }));
    await waitFor(() => expect(saved.at(-1)?.agents.gemini?.enabled).toBe(false));
    expect(saved.at(-1)?.defaultAgent).toBeUndefined();
  });

  it("shows installation instructions in English without executing them", async () => {
    const { invoke } = setup({ agents: {} }, "en");
    const gemini = await openAgentDetail(/^Gemini$/);
    expect(within(gemini).getByText("Install command (run in a terminal)")).toBeInTheDocument();
    expect(within(gemini).getByText("npm install -g @google/gemini-cli")).toBeInTheDocument();
    expect(within(gemini).getByRole("button", { name: "Installation guide" })).toBeInTheDocument();
    expect(within(gemini).getByText("New-session defaults")).toBeInTheDocument();
    expect(within(gemini).getByText("Every launch")).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(ipcChannels.externalOpen, expect.anything());
  });

  it.each([
    ["zh-CN", "这个 Agent 不向 ELO 报告状态；会话显示“状态未知”。"],
    ["en", "This Agent does not report its state to ELO; sessions show “Status unknown”."],
  ] as const)("explains unknown turn state in Agent detail in %s", async (language, explanation) => {
    setup({ agents: {} }, language);
    const kiro = await openAgentDetail(/^Kiro$/);
    expect(kiro).toHaveTextContent(explanation);
  });

  it("shows a caution note when global permission is full, allows explicit default vs follow-global per agent, and separates action errors from save errors", async () => {
    const writeText = vi.fn().mockRejectedValue(new Error("clipboard denied"));
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const { saved } = setup({ defaultPermission: "full", agents: {} });

    const permSelect = await screen.findByRole("combobox", { name: "权限" });
    expect(permSelect).toHaveValue("full");
    expect(screen.getByRole("note")).toHaveTextContent(/完全访问会跳过支持该模式的 Agent 的工具确认/u);

    // Copy failure shows actionError without "保存失败：" prefix.
    fireEvent.click(screen.getByRole("button", { name: "Amp · 更多操作" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "复制安装命令" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("复制失败，请手动复制命令。");
    expect(alert).not.toHaveTextContent("保存失败：");

    // In Claude detail subpage, follow global is selected by default; picking "default" saves explicitly; picking "" clears override.
    const claude = await openAgentDetail(/^Claude Code$/);
    const claudePerm = within(claude).getByRole("combobox", { name: "Claude Code · 权限" });
    expect(claudePerm).toHaveValue("");
    expect([...claudePerm.querySelectorAll("option")].map((o) => o.value)).toEqual(["", "default", "read-only", "auto", "full"]);
    expect(within(claudePerm).getByRole("option", { name: "跟随全局（当前：完全访问）" })).toHaveValue("");

    fireEvent.change(claudePerm, { target: { value: "default" } });
    await waitFor(() => expect(saved.at(-1)).toEqual({
      defaultPermission: "full",
      agents: { claude: { permission: "default" } },
    }));

    fireEvent.change(claudePerm, { target: { value: "" } });
    await waitFor(() => expect(saved.at(-1)).toEqual({
      defaultPermission: "full",
      agents: {},
    }));
  });
});
