// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { voiceChannels, type LocalVoiceStackStatus, type QwenRuntimeStatus } from "../../../shared/voice";
import { CJK, productText } from "../testing/product-text";
import { QwenRuntimeSettings } from "./QwenRuntimeSettings";

const initial: QwenRuntimeStatus = {
  mode: "external", installed: false, installing: false, running: false,
  available: false, phase: "idle", detail: "", downloadedBytes: 0,
  endpoint: "http://127.0.0.1:8768", port: 8768, externalPort: 8768, managedPort: 8768, logPath: "/tmp/qwen.log",
};

const stack: LocalVoiceStackStatus = {
  installed: false, installing: false, includeModel: true, ollama: "none", livekitRunning: false, agentRunning: false,
  detail: "", error: false, logDirectory: "/tmp/logs",
  steps: [
    { id: "qwen", label: "Qwen 语音输出", size: "约 5 GB", state: "pending" },
    { id: "recognition", label: "语音识别环境", size: "约 1.4 GB", state: "pending" },
    { id: "whisper", label: "Whisper 识别模型", size: "1.6 GB", state: "pending" },
    { id: "ollama", label: "Ollama", size: "181 MB", state: "pending" },
    { id: "model", label: "本地模型 qwen3.8:latest", size: "约 18 GB", state: "pending" },
  ],
};

describe("QwenRuntimeSettings", () => {
  const invoke = vi.fn();
  afterEach(cleanup);
  beforeEach(() => {
    invoke.mockReset();
    let current = { ...initial };
    let deploy = { ...stack, steps: stack.steps.map((step) => ({ ...step })) };
    invoke.mockImplementation(async (channel: string, payload?: { mode?: string; port?: number; includeModel?: boolean }) => {
      if (channel === voiceChannels.qwenRuntimeMode) {
        const nextMode = payload?.mode === "managed" ? "managed" : "external";
        const port = nextMode === "managed" ? current.managedPort ?? 8768 : current.externalPort ?? 8768;
        current = { ...current, mode: nextMode, port, endpoint: `http://127.0.0.1:${port}` };
      }
      if (channel === voiceChannels.qwenRuntimePort) {
        const target = payload?.mode === "managed" ? "managed" : "external";
        const nextPort = Number(payload?.port ?? 8768);
        current = {
          ...current,
          ...(target === "managed" ? { managedPort: nextPort } : { externalPort: nextPort }),
          ...(current.mode === target ? { port: nextPort, endpoint: `http://127.0.0.1:${nextPort}` } : {}),
        };
      }
      if (channel === voiceChannels.localStackInstall) {
        current = { ...current, installing: true, phase: "models", downloadedBytes: 1024 ** 3 };
        deploy = { ...deploy, installing: true, includeModel: payload?.includeModel !== false, steps: deploy.steps.map((step) => step.id === "qwen" ? { ...step, state: "running" } : step.id === "model" && payload?.includeModel === false ? { ...step, state: "skipped" } : step) };
      }
      // As the manager reports a pause: the running step stops with an error, the rest wait.
      if (channel === voiceChannels.localStackCancel) deploy = { ...deploy, installing: false, error: true, detail: "部署已暂停。", steps: deploy.steps.map((step) => step.state === "running" ? { ...step, state: "error" } : step) };
      if (channel === voiceChannels.localStackStatus || channel === voiceChannels.localStackInstall || channel === voiceChannels.localStackCancel) return deploy;
      return current;
    });
    Object.defineProperty(window, "moshi", { configurable: true, value: { invoke } });
  });

  it("collapses both vertical service modes by default and lets the user adjust external and built-in ports", async () => {
    render(<QwenRuntimeSettings disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeStatus));
    const externalToggle = screen.getByRole("button", { name: /本地语音（已有服务）/ });
    const managedToggle = screen.getByRole("button", { name: /ELO 内置部署/ });
    expect(externalToggle).toHaveAttribute("aria-expanded", "false");
    expect(managedToggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText("外部服务端口")).toBeNull();
    expect(screen.queryByLabelText("内置服务端口")).toBeNull();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);

    fireEvent.click(externalToggle);
    expect(externalToggle).toHaveAttribute("aria-expanded", "true");
    const externalPortInput = screen.getByLabelText("外部服务端口");
    fireEvent.change(externalPortInput, { target: { value: "8801" } });
    fireEvent.click(screen.getByRole("button", { name: "保存端口" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimePort, { mode: "external", port: 8801 }));

    fireEvent.click(managedToggle);
    expect(managedToggle).toHaveAttribute("aria-expanded", "true");
    const managedPortInput = screen.getByLabelText("内置服务端口");
    fireEvent.change(managedPortInput, { target: { value: "8769" } });
    // Triggering another status refresh must not overwrite an unsaved port draft.
    fireEvent.click(screen.getByRole("button", { name: "检查连接" }));
    await waitFor(() => expect(managedPortInput).toHaveValue(8769));
    fireEvent.click(screen.getAllByRole("button", { name: "保存端口" })[1]);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimePort, { mode: "managed", port: 8769 }));
  });

  it("deploys everything local voice needs from one button, listing each download and its size first", async () => {
    render(<QwenRuntimeSettings disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeStatus));
    fireEvent.click(screen.getByRole("button", { name: "ELO 部署" }));
    const steps = await screen.findAllByRole("listitem");
    const button = screen.getByRole("button", { name: "一键部署本地语音" });
    expect(steps.map((step) => step.textContent)).toEqual([
      "Qwen 语音输出约 5 GB待下载", "语音识别环境约 1.4 GB待下载", "Whisper 识别模型1.6 GB待下载", "Ollama181 MB待下载", "本地模型 qwen3.8:latest约 18 GB待下载",
    ]);
    expect(invoke).not.toHaveBeenCalledWith(voiceChannels.localStackInstall, expect.anything());
    fireEvent.click(button);
    await screen.findByText(/Qwen 模型已下载 1.00 GB/);
    expect(invoke).toHaveBeenCalledWith(voiceChannels.localStackInstall, { includeModel: true });
    expect(within(screen.getAllByRole("listitem")[0]).getByText("进行中")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "暂停部署" }));
    await screen.findByRole("button", { name: "继续部署" });
  });

  it("leaves the large local model out when unticked", async () => {
    render(<QwenRuntimeSettings disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    fireEvent.click(await screen.findByRole("button", { name: "ELO 部署" }));
    await screen.findAllByRole("listitem");
    fireEvent.click(screen.getByRole("checkbox", { name: /同时下载本地模型/ }));
    fireEvent.click(screen.getByRole("button", { name: "一键部署本地语音" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.localStackInstall, { includeModel: false }));
    await screen.findByText("不下载");
  });

  it("blocks switching service while a call is active", async () => {
    render(<QwenRuntimeSettings disabled onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await waitFor(() => expect(screen.getByRole("button", { name: "ELO 部署" }).hasAttribute("disabled")).toBe(true));
  });
  it("keeps the original Chinese external and managed copy", async () => {
    const view = render(<QwenRuntimeSettings disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeStatus));
    fireEvent.click(screen.getByRole("button", { name: /本地语音（已有服务）/ }));
    await screen.findByLabelText("外部服务端口");
    expect(productText(view.container)).toMatchSnapshot("external zh");
    fireEvent.click(screen.getByRole("button", { name: "ELO 部署" }));
    await screen.findAllByRole("listitem");
    expect(productText(view.container)).toMatchSnapshot("managed zh");
  });
  it("renders the voice page and every deployment step in English", async () => {
    const view = render(<QwenRuntimeSettings language="en" disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(voiceChannels.qwenRuntimeStatus));
    expect(productText(view.container)).not.toMatch(CJK);
    fireEvent.click(screen.getByRole("button", { name: "Deploy with ELO" }));
    await screen.findAllByRole("listitem");
    expect(productText(view.container)).not.toMatch(CJK);
    fireEvent.click(screen.getByRole("button", { name: "Set up local voice" }));
    await screen.findByText(/1.00 GB/);
    expect(productText(view.container)).not.toMatch(CJK);
    fireEvent.click(screen.getByRole("button", { name: "Pause setup" }));
    await screen.findByRole("button", { name: "Resume setup" });
    expect(productText(view.container)).not.toMatch(CJK);
    view.rerender(<QwenRuntimeSettings language="zh-CN" disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await screen.findByRole("button", { name: "继续部署" });
  });

  it.each([
    "端口 8768 已被已有服务占用，请先停止该服务，或切换为连接已有服务。",
    "端口 8768 已被其他程序占用，当前不是兼容的 Qwen 服务。",
    "安装已暂停。再次点击部署可继续下载。",
    "语音识别服务没有在 120 秒内就绪，请查看日志：/logs/agent.log",
    "语音识别服务已退出，请查看日志：/logs/agent.log",
    "dependencies 失败：退出码 1",
    "下载 Ollama 失败：HTTP 500",
    "下载 qwen3.8:latest 失败：connection closed",
  ])("translates service-owned progress and failure detail: %s", async (detail) => {
    invoke.mockImplementation(async (channel: string) => channel === voiceChannels.localStackStatus ? stack : { ...initial, mode: "managed", phase: "error", detail });
    const view = render(<QwenRuntimeSettings language="en" disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    await screen.findByRole("alert");
    expect(productText(view.container)).not.toMatch(CJK);
    view.rerender(<QwenRuntimeSettings language="zh-CN" disabled={false} onMode={() => undefined} onStatus={() => undefined} onHealth={() => undefined} onVoices={() => undefined} />);
    expect(screen.getByRole("alert").textContent).toBe(detail);
  });

});
