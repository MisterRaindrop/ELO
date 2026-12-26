/// <reference types="vitest/jsdom" />
// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { voiceChannels, type LocalVoiceStackStatus, type QwenRuntimeStatus } from "../../../shared/voice";
import { VOICE_RUNTIME_PROTOCOL, type VoiceRuntimeInstallStatus } from "../../../shared/voice-runtime-manifest";
import {
  defaultVoiceFeatureSettings,
  parseVoiceFeatureSettingsPatch,
  voiceFeatureChannels,
  type VoiceFeatureSettings,
} from "../../../shared/voice-settings";
import { VoiceRuntimePanel, voiceRuntimeChannels } from "./VoiceRuntimePanel";
import { publishVoiceCall, subscribeQwenRuntime } from "./voice-shared-state";

const base = { runtimeProtocol: VOICE_RUNTIME_PROTOCOL, protocolSupported: true, supportsRollback: false } as const;
const notInstalled = { ...base, state: "not-installed" } as const;
const ready = { ...base, state: "ready", source: "extension", activeVersion: "2.0.0", supportsRollback: true } as const;
const localService: QwenRuntimeStatus = {
  mode: "external", phase: "idle", installed: false, installing: false, running: false,
  available: false, detail: "", downloadedBytes: 0, endpoint: "http://127.0.0.1:8768", logPath: "",
};
const localStack: LocalVoiceStackStatus = {
  installed: false, installing: false, includeModel: true, ollama: "none", livekitRunning: false, agentRunning: false,
  detail: "", error: false, logDirectory: "", steps: [{ id: "qwen", label: "Qwen 语音输出", size: "约 5 GB", state: "pending" }],
};
const buttons = {
  install: "下载安装",
  rollback: "回滚上一版",
  uninstall: "卸载本地运行时",
  clearModelCaches: "清理本地模型缓存（Qwen + Whisper）",
};
const advanced = "高级维护与清理";

const states: { status: VoiceRuntimeInstallStatus; label: string; detail?: string; allowed: (keyof typeof buttons)[] }[] = [
  { status: ready, label: "已就绪", detail: "外置运行时 · 2.0.0", allowed: ["install", "rollback", "uninstall", "clearModelCaches"] },
  { status: notInstalled, label: "未安装", allowed: ["install", "clearModelCaches"] },
  { status: { ...base, state: "installing" }, label: "正在安装…", allowed: [] },
  { status: { ...base, state: "protocol-mismatch", protocolSupported: false, installedProtocol: 2 },
    label: "运行时协议不匹配", detail: `已安装协议 2 · 应用所需协议 ${VOICE_RUNTIME_PROTOCOL}`, allowed: ["install", "uninstall", "clearModelCaches"] },
  { status: { ...base, state: "unsupported-platform" }, label: "当前平台不支持", allowed: [] },
  { status: { ...base, state: "error", message: "运行时完整性校验失败" }, label: "运行时出错",
    detail: "运行时完整性校验失败", allowed: ["install", "uninstall", "clearModelCaches"] },
];

function mockBridge(initialStatus: VoiceRuntimeInstallStatus = notInstalled, initialSettings: Partial<VoiceFeatureSettings> = {}) {
  let status = initialStatus;
  let qwen = localService;
  let settings = { ...defaultVoiceFeatureSettings, ...initialSettings };
  const commands = new Map<string, (payload?: unknown) => unknown>();
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    const command = commands.get(channel);
    if (command) return command(payload);
    switch (channel) {
      case voiceFeatureChannels.get:
      case voiceFeatureChannels.migrateLegacyToggle:
        return settings;
      case voiceFeatureChannels.set: {
        const patch = parseVoiceFeatureSettingsPatch(payload);
        settings = { ...settings, ...patch, providerCrossSessionConsent: {
          ...settings.providerCrossSessionConsent, ...patch.providerCrossSessionConsent,
        } };
        return settings;
      }
      case voiceRuntimeChannels.status:
        return status;
      case voiceChannels.qwenRuntimeMode:
        qwen = { ...qwen, mode: (payload as { mode: QwenRuntimeStatus["mode"] }).mode };
        return qwen;
      case voiceChannels.qwenRuntimeStatus:
        return qwen;
      case voiceChannels.localStackStatus:
        return localStack;
      default:
        throw new Error(`Unexpected IPC channel: ${channel}`);
    }
  });
  vi.stubGlobal("moshi", { invoke });
  return {
    invoke, commands,
    setStatus(next: VoiceRuntimeInstallStatus) { status = next; },
  };
}

beforeEach(() => {
  vi.stubGlobal("localStorage", jsdom.window.localStorage);
});

afterEach(() => {
  cleanup();
  publishVoiceCall("runtime-test", false);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("VoiceRuntimePanel", () => {
  it("groups the switches and local service into three settings cards", async () => {
    const { invoke } = mockBridge();
    const view = render(<VoiceRuntimePanel />);
    const panel = within(screen.getByRole("region", { name: "语音功能与权限" }));
    const engines = panel.getByRole("region", { name: "通话引擎与基础能力" });
    const permissions = panel.getByRole("region", { name: "上下文与动作权限" });
    const runtime = panel.getByRole("region", { name: "本地语音运行时 darwin-arm64" });
    expect([engines, permissions, runtime].every((card) => card.classList.contains("settings-box"))).toBe(true);
    expect(within(engines).getAllByRole("switch")).toHaveLength(4);
    expect(within(engines).getByRole("switch", { name: "Codex 订阅语音" })).toBeChecked();
    expect(within(engines).getByRole("switch", { name: "Gemini Live（灰度）" })).toHaveAccessibleDescription("在通话引擎中开放 Gemini Live。");
    expect(within(engines).getByRole("switch", { name: "本地语音（LiveKit + Qwen）" })).toBeChecked();
    expect(within(permissions).getAllByRole("switch")).toHaveLength(3);
    const approval = within(permissions).getByRole("combobox", { name: "跨会话推进审批策略" });
    expect(approval).toHaveValue("auto-low-risk");
    expect(approval).toHaveDisplayValue("自动");
    expect(within(permissions).getByText(/跨会话派发前询问你/)).toBeVisible();
    expect(within(runtime).getByText("基础运行时（uv + LiveKit）")).toBeVisible();
    expect(within(runtime).queryByRole("button", { name: "导入离线包" })).toBeNull();
    const service = within(runtime).getByRole("region", { name: "本地语音服务" });
    expect(within(service).getByRole("button", { name: "连接已有服务" })).toHaveClass("is-active");
    expect(within(service).getByRole("button", { name: "ELO 部署" })).toBeVisible();
    expect(within(service).queryByLabelText("外部服务端口")).toBeNull();
    expect(within(service).queryByLabelText("内置服务端口")).toBeNull();
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeStatus));
    view.rerender(<VoiceRuntimePanel showLocalService={false} />);
    expect(within(runtime).queryByRole("region", { name: "本地语音服务" })).toBeNull();
    expect(within(runtime).getByRole("button", { name: buttons.install })).toBeVisible();
  });

  it("publishes Qwen mode changes and locks switching during a live call", async () => {
    const { invoke } = mockBridge();
    const onStatus = vi.fn();
    const unsubscribe = subscribeQwenRuntime(onStatus);
    try {
      publishVoiceCall("runtime-test", true);
      render(<VoiceRuntimePanel />);
      const manage = screen.getByRole("button", { name: "ELO 部署" });
      expect(manage).toBeDisabled();
      expect(screen.getByText(/正在语音通话/)).toBeVisible();
      act(() => publishVoiceCall("runtime-test", false));
      expect(manage).toBeEnabled();
      fireEvent.click(manage);
      expect(await screen.findByText("Qwen 语音输出")).toBeVisible();
      expect(manage).toHaveClass("is-active");
      expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeMode, { mode: "managed" });
      expect(onStatus).toHaveBeenCalledWith(expect.objectContaining({ mode: "managed" }));
    } finally {
      unsubscribe();
    }
  });

  it("shows a Qwen service error without blocking runtime installation", async () => {
    const bridge = mockBridge();
    bridge.commands.set(voiceChannels.qwenRuntimeStatus, () => { throw new Error("无法连接 Qwen 服务"); });
    render(<VoiceRuntimePanel />);
    const service = within(screen.getByRole("region", { name: "本地语音服务" }));
    expect(await service.findByRole("alert")).toHaveTextContent("无法连接 Qwen 服务");
    expect(screen.getByRole("button", { name: buttons.install })).toBeEnabled();
  });

  it.each(states)("shows $label and enables the applicable actions", async ({ status, label, detail, allowed }) => {
    mockBridge(status);
    render(<VoiceRuntimePanel />);
    expect(await screen.findByText(label)).toHaveClass("voice-status-chip");
    expect(screen.getByRole("status")).toHaveAttribute("data-state", status.state);
    if (detail) expect(screen.getByText(detail)).toBeVisible();
    if (status.state === "error") expect(screen.getByRole("alert")).toHaveTextContent(status.message);
    fireEvent.click(screen.getByRole("button", { name: advanced }));
    for (const [key, name] of Object.entries(buttons)) {
      const button = screen.getByRole("button", { name });
      if (allowed.some((action) => action === key)) expect(button).toBeEnabled();
      else expect(button).toBeDisabled();
    }
  });

  it("writes each feature switch independently and updates one Provider consent at a time", async () => {
    const { invoke } = mockBridge(notInstalled, {
      geminiLiveEnabled: false,
      crossSessionReadEnabled: false,
      writeActionsEnabled: false,
      nativeToolsWriteEnabled: true,
      providerCrossSessionConsent: { codex: true, "gemini-live": false, "custom-provider": true },
    });
    const { container } = render(<VoiceRuntimePanel />);
    const consentLabel = "跨会话只读的 Provider 授权";
    await waitFor(() => expect(screen.getByRole("switch", { name: "原生项目写入" })).toBeChecked());
    expect(screen.queryByRole("group", { name: consentLabel })).toBeNull();
    expect(container.querySelector(".voice-provider-chips")).toBeNull();
    const switches = [
      ["实时语音", "realtimeVoiceEnabled", false],
      ["Codex 订阅语音", "codexVoiceEnabled", false],
      ["Gemini Live（灰度）", "geminiLiveEnabled", true],
      ["本地语音（LiveKit + Qwen）", "localVoiceEnabled", false],
      ["原生项目写入", "nativeToolsWriteEnabled", false],
      ["跨会话只读", "crossSessionReadEnabled", true],
      ["动作写操作", "writeActionsEnabled", true],
      ["自动启动本地语音运行时", "localRuntimeAutoStart", true],
    ] as const;
    await waitFor(() => expect(screen.getByRole("switch", { name: "原生项目写入" })).toBeChecked());
    fireEvent.click(screen.getByRole("button", { name: advanced }));
    for (const [name, key, enabled] of switches) {
      const control = screen.getByRole("switch", { name });
      fireEvent.click(control);
      await waitFor(() => {
        if (enabled) expect(control).toBeChecked();
        else expect(control).not.toBeChecked();
        expect(control).toBeEnabled();
      });
      expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { [key]: enabled });
    }
    const consent = within(screen.getByRole("group", { name: consentLabel }));
    const codex = consent.getByRole("button", { name: "Codex", pressed: true });
    const gemini = consent.getByRole("button", { name: "Gemini Live", pressed: false });
    expect(codex.parentElement).toHaveClass("voice-provider-chips");
    expect(gemini.parentElement).toBe(codex.parentElement);
    expect(consent.getByRole("button", { name: "custom-provider", pressed: true })).toBeVisible();
    fireEvent.click(gemini);
    await waitFor(() => expect(gemini).toHaveAttribute("aria-pressed", "true"));
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { providerCrossSessionConsent: { "gemini-live": true } });
    expect(codex).toHaveAttribute("aria-pressed", "true");
    await waitFor(() => expect(codex).toBeEnabled());
    fireEvent.click(codex);
    await waitFor(() => expect(codex).toHaveAttribute("aria-pressed", "false"));
    expect(invoke).toHaveBeenCalledWith(voiceFeatureChannels.set, { providerCrossSessionConsent: { codex: false } });
    expect(gemini).toHaveAttribute("aria-pressed", "true");
    const crossSession = screen.getByRole("switch", { name: "跨会话只读" });
    await waitFor(() => expect(crossSession).toBeEnabled());
    fireEvent.click(crossSession);
    await waitFor(() => expect(screen.queryByRole("group", { name: consentLabel })).toBeNull());
    await waitFor(() => expect(crossSession).toBeEnabled());
    fireEvent.click(crossSession);
    const reopened = within(await screen.findByRole("group", { name: consentLabel }));
    expect(reopened.getByRole("button", { name: "Gemini Live", pressed: true })).toBeVisible();
  });

  it("shows a save error without changing the switch, then clears the error on retry", async () => {
    const bridge = mockBridge(notInstalled, { geminiLiveEnabled: false });
    render(<VoiceRuntimePanel />);
    const gemini = screen.getByRole("switch", { name: "Gemini Live（灰度）" });
    await waitFor(() => expect(gemini).not.toBeChecked());
    bridge.commands.set(voiceFeatureChannels.set, () => { throw new Error("Error invoking remote method 'voice:settings-set': Error: 保存失败"); });
    fireEvent.click(gemini);
    expect(await screen.findByRole("alert")).toHaveTextContent(/^保存失败$/);
    expect(gemini).not.toBeChecked();
    bridge.commands.delete(voiceFeatureChannels.set);
    fireEvent.click(gemini);
    await waitFor(() => expect(gemini).toBeChecked());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("installs online once, reports progress, and refreshes the runtime status", async () => {
    const bridge = mockBridge();
    let finishInstall!: () => void;
    const installation = new Promise<void>((resolve) => { finishInstall = resolve; });
    bridge.commands.set(voiceRuntimeChannels.install, () => installation);
    render(<VoiceRuntimePanel />);
    await screen.findByText("未安装");
    const install = screen.getByRole("button", { name: buttons.install });
    fireEvent.click(install);
    expect(screen.getByRole("status")).toHaveTextContent("正在安装");
    expect(install).toBeDisabled();
    fireEvent.click(install);
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === voiceRuntimeChannels.install)).toEqual([[voiceRuntimeChannels.install]]);
    bridge.setStatus(ready);
    finishInstall();
    expect(await screen.findByText("已就绪")).toBeVisible();
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === voiceRuntimeChannels.status)).toHaveLength(2);
  });

  it("shows a pending runtime switch notice when a newer version is staged", async () => {
    mockBridge({ ...ready, pendingVersion: "2.1.0" });
    render(<VoiceRuntimePanel showLocalService={false} />);
    expect(await screen.findByText("通话结束后切换至 2.1.0")).toBeVisible();
    expect(screen.queryByRole("button", { name: "导入离线包" })).toBeNull();
  });

  it("exposes rollback, uninstall and model cleanup inside advanced maintenance", async () => {
    const bridge = mockBridge(ready);
    bridge.commands.set(voiceRuntimeChannels.rollback, () => bridge.setStatus({ ...ready, activeVersion: "1.9.0" }));
    bridge.commands.set(voiceRuntimeChannels.uninstall, () => bridge.setStatus(notInstalled));
    bridge.commands.set(voiceRuntimeChannels.clearModelCaches, () => undefined);
    render(<VoiceRuntimePanel />);
    await screen.findByText("外置运行时 · 2.0.0");
    const disclosure = screen.getByRole("button", { name: advanced });
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("switch", { name: "自动启动本地语音运行时" })).toBeNull();
    expect(screen.queryByRole("button", { name: buttons.rollback })).toBeNull();
    expect(screen.queryByRole("button", { name: buttons.uninstall })).toBeNull();
    expect(screen.queryByRole("button", { name: buttons.clearModelCaches })).toBeNull();
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", { name: buttons.rollback }));
    await screen.findByText("外置运行时 · 1.9.0");
    expect(bridge.invoke).toHaveBeenCalledWith(voiceRuntimeChannels.rollback);
    const uninstall = screen.getByRole("button", { name: buttons.uninstall });
    expect(uninstall).toHaveClass("settings-button--danger");
    fireEvent.click(uninstall);
    await screen.findByText("未安装");
    expect(bridge.invoke).toHaveBeenCalledWith(voiceRuntimeChannels.uninstall);
    expect(bridge.invoke).not.toHaveBeenCalledWith(voiceRuntimeChannels.clearModelCaches);
    const clear = screen.getByRole("button", { name: buttons.clearModelCaches });
    expect(clear).toHaveClass("settings-button--danger");
    fireEvent.click(clear);
    await waitFor(() => expect(clear).toBeEnabled());
    expect(bridge.invoke).toHaveBeenCalledWith(voiceRuntimeChannels.clearModelCaches);
    expect(bridge.invoke.mock.calls.filter(([channel]) => channel === voiceRuntimeChannels.uninstall)).toHaveLength(1);
    fireEvent.click(disclosure);
    expect(clear).not.toBeInTheDocument();
  });

  it("shows a runtime action failure and lets the user retry", async () => {
    const bridge = mockBridge();
    bridge.commands.set(voiceRuntimeChannels.install, () => { throw new Error("下载失败"); });
    render(<VoiceRuntimePanel />);
    await screen.findByText("未安装");
    const install = screen.getByRole("button", { name: buttons.install });
    fireEvent.click(install);
    expect(await screen.findByRole("alert")).toHaveTextContent("下载失败");
    await waitFor(() => expect(install).toBeEnabled());
    bridge.commands.set(voiceRuntimeChannels.install, () => bridge.setStatus(ready));
    fireEvent.click(install);
    expect(await screen.findByText("已就绪")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("refreshes installation started elsewhere until the runtime is ready", async () => {
    vi.useFakeTimers();
    const bridge = mockBridge({ ...base, state: "installing" });
    render(<VoiceRuntimePanel language="en" showLocalService={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByRole("status")).toHaveTextContent("Installing");
    bridge.setStatus(ready);
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(screen.getByRole("status")).toHaveTextContent("Ready");
  });

  it("handles unavailable runtime IPC independently of the feature settings", async () => {
    vi.stubGlobal("moshi", undefined);
    render(<VoiceRuntimePanel showLocalService={false} />);
    expect(await screen.findByText("运行时管理不可用")).toHaveAttribute("data-state", "unavailable");
    expect(screen.getByRole("button", { name: "重试检查" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: buttons.install })).toBeNull();
    const gemini = screen.getByRole("switch", { name: "Gemini Live（灰度）" });
    expect(gemini).toBeChecked();
    fireEvent.click(gemini);
    await waitFor(() => expect(gemini).not.toBeChecked());
  });

  it("allows retrying a failed status check", async () => {
    const bridge = mockBridge(ready);
    bridge.commands.set(voiceRuntimeChannels.status, () => { throw new Error("status failed"); });
    render(<VoiceRuntimePanel />);
    expect(screen.getByRole("status")).toHaveTextContent("正在检查运行时…");
    await screen.findByText("运行时管理不可用");
    bridge.commands.delete(voiceRuntimeChannels.status);
    fireEvent.click(screen.getByRole("button", { name: "重试检查" }));
    expect(await screen.findByText("已就绪")).toBeVisible();
    expect(screen.queryByRole("button", { name: "重试检查" })).toBeNull();
    expect(screen.getByRole("button", { name: buttons.install })).toBeEnabled();
  });
});
