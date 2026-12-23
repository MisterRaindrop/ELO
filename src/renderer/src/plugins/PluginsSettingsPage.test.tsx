// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostSnapshot } from "../../../shared/contracts";
import type { PluginSummary } from "../../../shared/plugins/plugin-ipc";
import { defaultVoiceFeatureSettings, voiceFeatureChannels, voiceRuntimeChannels } from "../../../shared/voice-settings";
import { PluginsSettingsPage, SKIN_STUDIO_PLUGIN_KEY, VOICE_ASSISTANT_PLUGIN_KEY } from "./PluginsSettingsPage";

const summary = (overrides: Partial<PluginSummary> = {}): PluginSummary => ({
  key: "moshi.knowledge", id: "knowledge", name: "知识库", version: "0.1.0", description: "收集对话", enabled: true,
  workerState: "running", badge: 0, panels: [{ id: "wiki", title: "知识库" }], commands: [{ id: "collect.now", title: "知识库：立即收集对话" }],
  settings: [
    { key: "collectHosts", title: "收集哪些主机", type: "hostList", default: [] },
    { key: "rawDiskCapGb", title: "原始层磁盘上限 (GB)", type: "number", default: 20, minimum: 1 },
    { key: "redactAlways", title: "总是脱敏的词（每行一个）", type: "stringList", default: [] },
  ],
  settingValues: { collectHosts: [], rawDiskCapGb: 20, redactAlways: [] },
  capabilities: ["hosts:read", "remote:read", "mcp:provide"], remotePaths: ["~/.claude/projects/**"],
  schedules: [{ id: "collect", title: "增量收集", lastRunAt: "2026-11-19T02:00:00.000Z", lastState: "succeeded" }],
  mcpTools: [{ name: "kb_search", readOnly: true }, { name: "kb_propose_entry", readOnly: false }],
  ...overrides,
});

const skinPlugin = (overrides: Partial<PluginSummary> = {}): PluginSummary => ({
  key: SKIN_STUDIO_PLUGIN_KEY, id: "skin-studio", name: "自定义外观", version: "1.0.0", description: "四季主题皮肤", enabled: false,
  workerState: "stopped", badge: 0, panels: [], commands: [{ id: "studio.open", title: "打开外观工作室" }],
  settings: [], settingValues: {}, capabilities: [], remotePaths: [], schedules: [], mcpTools: [],
  ...overrides,
});

const hosts = [
  { host: { id: "h1", displayName: "host-a" }, runtimeState: "online", sessions: [] },
  { host: { id: "h2", displayName: "本机" }, runtimeState: "online", sessions: [] },
] as unknown as HostSnapshot[];

let invoke: ReturnType<typeof vi.fn>;
beforeEach(() => {
  const stored = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => stored.set(key, value),
  });
  invoke = vi.fn(async (_channel: string, _payload: unknown) => [summary()]);
  (window as unknown as { moshi: unknown }).moshi = { invoke };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mockVoiceSettings(): void {
  let settings = { ...defaultVoiceFeatureSettings };
  invoke.mockImplementation(async (channel, payload) => {
    if (channel === voiceFeatureChannels.get) return settings;
    if (channel === voiceFeatureChannels.set) return (settings = { ...settings, ...payload });
    if (channel === voiceRuntimeChannels.status) return { state: "ready", source: "extension", activeVersion: "0.3.0" };
    return [summary()];
  });
}

describe("设置 → 插件", () => {
  it("keeps the voice assistant in the standard grid and only opens runtime settings from the card", async () => {
    mockVoiceSettings();
    const onOpenVoice = vi.fn();
    render(<PluginsSettingsPage plugins={[summary(), skinPlugin()]} hosts={hosts} onChange={vi.fn()} onOpenVoice={onOpenVoice} />);
    const voice = screen.getByRole("region", { name: "语音助手" });
    const knowledge = screen.getByRole("region", { name: "知识库" });
    const skin = screen.getByRole("region", { name: "自定义外观" });
    const grid = voice.closest(".plugin-catalog__grid");
    expect(grid).toContainElement(knowledge);
    expect(grid).toContainElement(skin);
    expect(voice.querySelector(".plugin-art--voice")).toHaveTextContent("Codex · Gemini · 本地");
    expect(within(voice).getByText("已启用")).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "语音功能与权限" })).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalledWith(voiceRuntimeChannels.status);

    fireEvent.click(within(voice).getByRole("button", { name: "打开语音助手" }));
    expect(onOpenVoice).toHaveBeenCalledWith();
    expect(screen.getByRole("searchbox", { name: "搜索插件" })).toBeInTheDocument();

    fireEvent.click(within(voice).getByRole("button", { name: "配置语音助手" }));
    expect(screen.getByRole("heading", { name: "语音助手" })).toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "搜索插件" })).not.toBeInTheDocument();
    expect(await screen.findByText("外置运行时 · 0.3.0")).toBeInTheDocument();
    expect(screen.getByRole("region", { name: /本地语音运行时/u })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "跨会话只读" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "打开语音助手" }));
    expect(onOpenVoice).toHaveBeenCalledTimes(2);

    const realtime = screen.getByRole("switch", { name: "实时语音" });
    expect(realtime).toBeChecked();
    fireEvent.click(screen.getByRole("switch", { name: "启用语音助手" }));
    await waitFor(() => expect(realtime).not.toBeChecked());
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { realtimeVoiceEnabled: false });
    expect(screen.queryByRole("button", { name: "打开语音助手" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    expect(screen.queryByRole("region", { name: "语音功能与权限" })).not.toBeInTheDocument();
    expect(within(screen.getByRole("region", { name: "语音助手" })).getByText("未启用")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "查看 语音助手 详情" }));
    expect(await screen.findByRole("region", { name: "语音功能与权限" })).toBeInTheDocument();
    await screen.findByText("外置运行时 · 0.3.0");
  });

  it("includes voice in keyword search, workflow category, and live enabled counts", async () => {
    mockVoiceSettings();
    const onChange = vi.fn();
    render(<PluginsSettingsPage plugins={[summary(), skinPlugin()]} hosts={hosts} onChange={onChange} />);
    const search = screen.getByRole("searchbox", { name: "搜索插件" });
    expect(screen.getByRole("radio", { name: "全部 3" })).toBeChecked();
    for (const keyword of ["语音", "VOICE", "Gemini", "Codex", "LiveKit", "Qwen"]) {
      fireEvent.change(search, { target: { value: keyword } });
      expect(screen.getByRole("region", { name: "语音助手" })).toBeInTheDocument();
      expect(screen.queryByRole("region", { name: "知识库" })).not.toBeInTheDocument();
    }
    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(screen.getByRole("tab", { name: "外观与主题" }));
    expect(screen.queryByRole("region", { name: "语音助手" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "知识与工作流" }));
    fireEvent.click(screen.getByRole("radio", { name: "已启用 2" }));
    expect(screen.getByRole("region", { name: "语音助手" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "启用语音助手" }));
    expect(await screen.findByRole("radio", { name: "已启用 1" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "语音助手" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "未启用 2" }));
    expect(screen.getByRole("region", { name: "语音助手" })).toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { realtimeVoiceEnabled: false });
  });

  it("can start in voice detail and return to the voice-only catalog", async () => {
    mockVoiceSettings();
    render(<PluginsSettingsPage plugins={[]} hosts={hosts} onChange={vi.fn()} initialSelectedKey={VOICE_ASSISTANT_PLUGIN_KEY} />);
    expect(screen.getByRole("heading", { name: "语音助手" })).toBeInTheDocument();
    expect(await screen.findByText("外置运行时 · 0.3.0")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "打开语音助手" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    expect(screen.getByRole("radio", { name: "全部 1" })).toBeChecked();
    expect(screen.getByRole("region", { name: "语音助手" })).toHaveClass("plugin-catalog-card");
  });

  it.each([true, false])("excludes voice from the single-plugin page with a bundled plugin present: %s", (hasPlugin) => {
    render(<PluginsSettingsPage plugins={hasPlugin ? [summary()] : []} hosts={hosts} onChange={vi.fn()} singlePlugin initialSelectedKey={VOICE_ASSISTANT_PLUGIN_KEY} />);
    expect(screen.queryByRole("region", { name: "语音助手" })).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "语音功能与权限" })).not.toBeInTheDocument();
    expect(screen.queryByRole("searchbox", { name: "搜索插件" })).not.toBeInTheDocument();
    if (hasPlugin) expect(screen.getByRole("heading", { name: /知识库/u })).toBeInTheDocument();
    else expect(screen.getByText("没有找到自带插件。")).toBeInTheDocument();
  });

  it("shows a compact catalog grid with status filters, search, and opens detail view for settings, schedules, tools and permissions", () => {
    render(<PluginsSettingsPage plugins={[summary(), skinPlugin()]} hosts={hosts} onChange={vi.fn()} />);
    expect(screen.getByRole("region", { name: "知识库" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "自定义外观" })).toBeInTheDocument();

    // Filter by status tabs (All / Enabled / Disabled)
    fireEvent.click(screen.getByRole("radio", { name: /未启用 1/u }));
    expect(screen.queryByRole("region", { name: "知识库" })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "自定义外观" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("radio", { name: "全部 3" }));
    fireEvent.click(screen.getByRole("button", { name: "配置" }));

    // Detail view shows worker, schedules, MCP tools, and permissions
    expect(screen.getByText(/后台程序：运行中/u)).toBeInTheDocument();
    expect(screen.getByText(/增量收集/u)).toBeInTheDocument();
    expect(screen.getByText("kb_propose_entry").parentElement).toHaveTextContent("会写入");
    expect(screen.getByText(/读取主机上声明过的路径/u)).toHaveTextContent("~/.claude/projects/**");

    // Back button returns to catalog grid
    fireEvent.click(screen.getByRole("button", { name: /返回插件列表/u }));
    expect(screen.getByRole("region", { name: "自定义外观" })).toBeInTheDocument();
  });

  it("turns the plugin off directly from the catalog card", async () => {
    const onChange = vi.fn();
    render(<PluginsSettingsPage plugins={[summary()]} hosts={hosts} onChange={onChange} />);
    fireEvent.click(screen.getByRole("switch", { name: "启用知识库" }));
    await waitFor(() => expect(onChange).toHaveBeenCalled());
    expect(invoke).toHaveBeenCalledWith("plugins:set-enabled", { key: "moshi.knowledge", enabled: false });
  });

  it("picks hosts from Moshi's list and saves the settings inside detail view", async () => {
    render(<PluginsSettingsPage plugins={[summary()]} hosts={hosts} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "配置" }));
    const save = screen.getByRole("button", { name: "保存设置" });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox", { name: "host-a" }));
    fireEvent.change(screen.getByRole("textbox", { name: "总是脱敏的词（每行一个）" }), { target: { value: "alpha\n\nbeta" } });
    fireEvent.click(save);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("plugins:save-settings", {
      key: "moshi.knowledge", values: { collectHosts: ["h1"], rawDiskCapGb: 20, redactAlways: ["alpha", "beta"] },
    }));
    expect(await screen.findByRole("status")).toHaveTextContent("设置已保存");
  });

  it("shows an errored worker and restarts it inside detail view", async () => {
    render(<PluginsSettingsPage plugins={[summary({ workerState: "errored", workerError: "后台程序意外退出（退出码 1）" })]} hosts={hosts} onChange={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "配置" }));
    expect(screen.getByText(/多次崩溃，已停止/u)).toHaveTextContent("退出码 1");
    fireEvent.click(screen.getByRole("button", { name: "重启后台程序" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith("plugins:reset-worker", { key: "moshi.knowledge" }));
  });

  it.each([
    ["zh-CN", "配置", "后台程序：正在空闲退出", "后台程序：已空闲退出，按需启动"],
    ["en", "Configure", "Worker: Shutting down while idle", "Worker: Idle, starts on demand"],
  ] as const)("shows draining and idle as normal worker states in %s", (language, configure, draining, idle) => {
    const onChange = vi.fn();
    const view = render(<PluginsSettingsPage plugins={[summary({ workerState: "draining" })]} hosts={hosts} onChange={onChange} language={language} />);
    fireEvent.click(screen.getByRole("button", { name: configure }));
    expect(screen.getByText(draining)).toBeInTheDocument();
    view.rerender(<PluginsSettingsPage plugins={[summary({ workerState: "idle" })]} hosts={hosts} onChange={onChange} language={language} />);
    expect(screen.getByText(idle)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says why a plugin cannot run and shows a failed request", async () => {
    const fallback = invoke.getMockImplementation() as (channel: string, payload?: unknown) => Promise<unknown>;
    invoke.mockImplementation((channel, payload) => channel === "plugins:set-enabled"
      ? Promise.reject(new Error("Error invoking remote method 'plugins:set-enabled': Error: 没有这个插件"))
      : fallback(channel, payload));
    render(<PluginsSettingsPage plugins={[summary({ error: "找不到后台程序 dist/worker.mjs（插件还没有构建？）" })]} hosts={hosts} onChange={vi.fn()} />);
    expect(screen.getByRole("alert")).toHaveTextContent("无法运行：找不到后台程序");
    expect(screen.queryByRole("button", { name: "保存设置" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("switch", { name: "启用知识库" }));
    expect(await screen.findByText("没有这个插件")).toBeInTheDocument();
  });
});
