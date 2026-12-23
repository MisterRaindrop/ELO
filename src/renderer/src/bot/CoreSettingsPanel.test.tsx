// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { botChannels } from "../../../shared/bot-contracts";
import { defaultCoreSettings, executionChannels, reviewSpecTemplates, type CoreSettings } from "../../../shared/execution-contracts";
import type { BotClient } from "./bot-client";
import { CoreSettingsPanel } from "./CoreSettingsPanel";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function client(saved: CoreSettings = defaultCoreSettings, secrets: Record<string, boolean> = {}) {
  const saves: CoreSettings[] = [];
  const invoke = vi.fn(async (channel: string, payload?: unknown) => {
    if (channel === executionChannels.settingsGet) return saved;
    if (channel === executionChannels.settingsSave) {
      saves.push(payload as CoreSettings);
      return payload;
    }
    if (channel === botChannels.agentSecretStatus) return secrets;
    if (channel === botChannels.orphanWorktrees) return [];
    return undefined;
  });
  return { saves, invoke, client: { invoke } as unknown as BotClient };
}

describe("Bot Core settings pages", () => {
  it("passes the selected language to the plugin model page", async () => {
    const { client: c } = client();
    render(<CoreSettingsPanel page="models" client={c} language="en" />);
    expect(await screen.findByRole("combobox", { name: "Model" })).toHaveTextContent("Default — deepseek-v4-pro");
  });
  it("saves a valid change on its own and holds an invalid one back", async () => {
    const { saves, client: c } = client();
    const view = render(<CoreSettingsPanel page="progress" client={c} />);
    const rounds = await screen.findByRole("spinbutton", { name: "最多轮数" });
    vi.useFakeTimers();
    fireEvent.change(rounds, { target: { value: "0" } });
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(saves).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent("最多轮数要是 1–500 的整数");
    // Undoing the wrong value clears the message.
    fireEvent.change(rounds, { target: { value: "30" } });
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(screen.queryByRole("status")).toBeNull();
    expect(saves).toEqual([]);
    fireEvent.change(rounds, { target: { value: "40" } });
    view.rerender(<CoreSettingsPanel page="spec" client={c} />);
    fireEvent.click(screen.getByRole("switch", { name: "交叉审核" }));
    await act(async () => { vi.advanceTimersByTime(1_000); });
    expect(saves).toEqual([{ ...defaultCoreSettings, maxRounds: 40, crossReview: true }]);
  });

  it("still saves a change made just before the page closes", async () => {
    const { saves, client: c } = client();
    const { unmount } = render(<CoreSettingsPanel page="progress" client={c} />);
    const rounds = await screen.findByRole("spinbutton", { name: "最多轮数" });
    fireEvent.change(rounds, { target: { value: "40" } });
    unmount();
    await waitFor(() => expect(saves).toEqual([{ ...defaultCoreSettings, maxRounds: 40 }]));
  });

  it("does not save on close when nothing changed or the change is invalid", async () => {
    const { saves, client: c } = client();
    const { unmount } = render(<CoreSettingsPanel page="progress" client={c} />);
    const rounds = await screen.findByRole("spinbutton", { name: "最多轮数" });
    fireEvent.change(rounds, { target: { value: "0" } });
    unmount();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    expect(saves).toEqual([]);
  });

  it("starts the spec from a template, says how many rounds it allows, and imports a file", async () => {
    const { saves, client: c } = client();
    render(<CoreSettingsPanel page="spec" client={c} />);
    const spec = await screen.findByRole("textbox", { name: "交叉审核规范" });
    expect(spec).toHaveValue(defaultCoreSettings.reviewSpec);
    expect(screen.getByRole("radio", { name: /只修 P0\/P1/u })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/最多退回 3 轮/u)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /严格/u }));
    expect(spec).toHaveValue(reviewSpecTemplates[1].text);
    expect(screen.getByText(/最多退回 5 轮/u)).toBeInTheDocument();
    fireEvent.change(spec, { target: { value: "只修 P0，最多 2 轮" } });
    expect(screen.getByText(/自定义 · 按这份规范最多退回 2 轮/u)).toBeInTheDocument();
    await waitFor(() => expect(saves.at(-1)?.reviewSpec).toBe("只修 P0，最多 2 轮"), { timeout: 2_000 });

    const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [new File(["# 团队规范\n最多 4 轮"], "AGENTS.md", { type: "text/markdown" })] } });
    await waitFor(() => expect(spec).toHaveValue("# 团队规范\n最多 4 轮"));
  });

  it("keeps the dispatch rules empty with only an example shown, and saves what the user writes", async () => {
    const { saves, client: c } = client();
    render(<CoreSettingsPanel page="spec" client={c} />);
    const rules = await screen.findByRole("textbox", { name: "派活规则" });
    expect(rules).toHaveValue("");
    expect(rules.getAttribute("placeholder")).toContain("git push 之前先问我");
    fireEvent.change(rules, { target: { value: "删文件前先问我" } });
    await waitFor(() => expect(saves.at(-1)?.dispatchRules).toBe("删文件前先问我"), { timeout: 2_000 });
    fireEvent.change(rules, { target: { value: "x".repeat(6_001) } });
    expect(await screen.findByRole("status")).toHaveTextContent("派活规则太长");
  });

  it("keeps DeepSeek for plugins by default, using the DeepSeek Agent's key", async () => {
    const { saves, client: c } = client(defaultCoreSettings, { deepseek: true });
    const view = render(<CoreSettingsPanel page="models" client={c} />);
    expect(await screen.findByRole("radio", { name: /DeepSeek/u })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("combobox", { name: "模型" })).toHaveTextContent("默认 — deepseek-v4-pro");
    expect(screen.queryByRole("textbox", { name: "基础地址" })).not.toBeInTheDocument();
    expect(screen.getByText(/和 DeepSeek Agent 共用同一把密钥/u)).toBeInTheDocument();
    expect(screen.getByLabelText("DeepSeek API 密钥")).toHaveValue("");
    expect(screen.queryByRole("region", { name: "DeepSeek Agent 密钥" })).toBeNull();
    view.rerender(<CoreSettingsPanel page="agents" client={c} />);
    expect(screen.getByRole("heading", { name: "本机 MCP 接入" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "保存密钥" })).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: "插件用的模型服务商" })).toBeNull();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    expect(saves).toEqual([]);
  });

  it("switches plugins to OpenAI with the user's model and saves its key in its own slot", async () => {
    const { saves, invoke, client: c } = client();
    render(<CoreSettingsPanel page="models" client={c} />);
    fireEvent.click(await screen.findByRole("radio", { name: /^OpenAI/u }));
    fireEvent.click(screen.getByText("高级"));
    const model = screen.getByRole("textbox", { name: "自定义模型 ID" });
    expect(model).toHaveValue("");
    expect(model).toHaveAttribute("placeholder", "model-id");
    expect(screen.getByText("请选择或填写模型；未设置时插件调用会失败并提示。")).toBeInTheDocument();
    fireEvent.change(model, { target: { value: " gpt-4o-mini " } });
    await waitFor(() => expect(saves.at(-1)?.pluginModel).toEqual({ provider: "openai", models: { deepseek: "", openai: "gpt-4o-mini", custom: "" }, customBaseUrl: "" }), { timeout: 2_000 });

    const key = screen.getByLabelText("OpenAI API 密钥");
    expect(key.closest("label")).toHaveTextContent("OpenAI API 密钥未设置");
    fireEvent.change(key, { target: { value: " test-key-fake-openai-1111 " } });
    fireEvent.click(within(key.closest("section")!).getByRole("button", { name: "保存密钥" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.agentSecretSet, { agentId: "openai", secret: "test-key-fake-openai-1111" }));
    await waitFor(() => expect(key).toHaveValue(""));
    expect(key.closest("label")).toHaveTextContent("OpenAI API 密钥已保存");
    // The key never goes into the settings.
    expect(JSON.stringify(saves)).not.toContain("test-key-fake");
  });

  it("exposes a standalone DeepSeek Agent API key section when another plugin model provider is active", async () => {
    const openaiSettings: CoreSettings = {
      ...defaultCoreSettings,
      pluginModel: { provider: "openai", models: { deepseek: "", openai: "gpt-4o-mini", custom: "" }, customBaseUrl: "" },
    };
    const { saves, invoke, client: c } = client(openaiSettings, { deepseek: false });
    render(<CoreSettingsPanel page="models" client={c} />);

    const deepseekSection = await screen.findByRole("region", { name: "DeepSeek Agent 密钥" });
    expect(deepseekSection).toHaveTextContent(/独立管理 DeepSeek Agent（经 OpenCode）使用的密钥/u);
    const input = within(deepseekSection).getByLabelText("DeepSeek Agent 密钥");
    fireEvent.change(input, { target: { value: " test-key-fake-deepseek-9999 " } });
    fireEvent.click(within(deepseekSection).getByRole("button", { name: "保存密钥" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.agentSecretSet, { agentId: "deepseek", secret: "test-key-fake-deepseek-9999" }));
    await waitFor(() => expect(input).toHaveValue(""));
    expect(within(deepseekSection).getByText("已保存")).toBeInTheDocument();
    // Active plugin provider stays OpenAI and no settings save was triggered.
    expect(screen.getByRole("radio", { name: /^OpenAI/u })).toHaveAttribute("aria-checked", "true");
    expect(saves).toEqual([]);
  });

  it("asks for a base URL only for the compatible API and holds back one that is not allowed", async () => {
    const { saves, client: c } = client();
    render(<CoreSettingsPanel page="models" client={c} />);
    fireEvent.click(await screen.findByRole("radio", { name: /其他 OpenAI 兼容/u }));
    fireEvent.click(screen.getByText("高级"));
    const baseUrl = screen.getByRole("textbox", { name: "基础地址" });
    expect(screen.getByLabelText("OpenAI 兼容接口的 API 密钥")).toBeInTheDocument();
    fireEvent.change(baseUrl, { target: { value: "http://llm.example.com/v1" } });
    expect(await screen.findByRole("status")).toHaveTextContent("远程的基础地址要用 https://");
    expect(baseUrl).toHaveAttribute("aria-invalid", "true");
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 700)); });
    expect(saves).toEqual([]);
    fireEvent.change(baseUrl, { target: { value: "http://127.0.0.1:11434/v1/chat/completions" } });
    fireEvent.change(screen.getByRole("textbox", { name: "自定义模型 ID" }), { target: { value: "qwen2.5:7b" } });
    await waitFor(() => expect(saves.at(-1)?.pluginModel).toEqual({ provider: "custom", models: { deepseek: "", openai: "", custom: "qwen2.5:7b" }, customBaseUrl: "http://127.0.0.1:11434/v1" }), { timeout: 2_000 });
  });

  it("does not let a wrong value in a hidden field hold other settings back", async () => {
    const { saves, client: c } = client();
    render(<CoreSettingsPanel page="models" client={c} />);
    fireEvent.click(await screen.findByRole("radio", { name: /其他 OpenAI 兼容/u }));
    fireEvent.click(screen.getByText("高级"));
    fireEvent.change(screen.getByRole("textbox", { name: "基础地址" }), { target: { value: "http://llm.example.com/v1" } });
    fireEvent.change(screen.getByRole("textbox", { name: "自定义模型 ID" }), { target: { value: "a b" } });
    expect(await screen.findByRole("status")).toHaveTextContent("模型名里不能有空格或换行");
    fireEvent.click(screen.getByRole("radio", { name: /^DeepSeek/u }));
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
    fireEvent.click(screen.getByText("高级"));
    fireEvent.change(screen.getByRole("textbox", { name: "自定义模型 ID" }), { target: { value: "deepseek-chat" } });
    await waitFor(() => expect(saves.at(-1)?.pluginModel).toEqual({ provider: "deepseek", models: { deepseek: "deepseek-chat", openai: "", custom: "" }, customBaseUrl: "" }), { timeout: 2_000 });
    // Back on the compatible API, what was typed is still there and still held back.
    fireEvent.click(screen.getByRole("radio", { name: /其他 OpenAI 兼容/u }));
    fireEvent.click(screen.getByText("高级"));
    expect(screen.getByRole("textbox", { name: "基础地址" })).toHaveValue("http://llm.example.com/v1");
    expect(await screen.findByRole("status")).toHaveTextContent("模型名里不能有空格或换行");
  });

  it("asks before removing worktrees, inside the page", async () => {
    const invoke = vi.fn(async (channel: string) => {
      if (channel === executionChannels.settingsGet) return defaultCoreSettings;
      if (channel === botChannels.orphanWorktrees) return [{ path: "/tmp/wt-a", branch: "moshi/a", dirty: false }];
      if (channel === botChannels.orphanWorktreeRemove) return { removed: ["/tmp/wt-a"], refused: [] };
      return undefined;
    });
    render(<CoreSettingsPanel page="cleanup" client={{ invoke } as unknown as BotClient} />);
    fireEvent.click(await screen.findByRole("checkbox", { name: "/tmp/wt-a" }));
    fireEvent.click(screen.getByRole("button", { name: "删除选中的" }));
    expect(invoke).not.toHaveBeenCalledWith(botChannels.orphanWorktreeRemove, expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "删除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.orphanWorktreeRemove, { paths: ["/tmp/wt-a"] }));
    expect(await screen.findByText("已删除 1 个。")).toBeInTheDocument();
  });

  it("loads and toggles RFC 0004 runtime switches and renders sanitized diagnostics on the runtime page", async () => {
    const switchesState: Record<string, boolean> = {
      "bot.runtime.leases": true,
      "bot.runtime.checkoutWriters": false,
      "bot.runtime.strictFifo": true,
      "bot.runtime.turnSecurityContext": true,
      "bot.runtime.scheduleBreaker": false,
      "bot.runtime.capabilitySwitching": false,
    };
    const invoke = vi.fn(async (channel: string, payload?: unknown) => {
      if (channel === executionChannels.settingsGet) return defaultCoreSettings;
      if (channel === botChannels.runtimeSwitchesGet) return { ...switchesState };
      if (channel === botChannels.runtimeSwitchesSet) {
        const { key, enabled } = payload as { key: string; enabled: boolean };
        switchesState[key] = enabled;
        return { ...switchesState };
      }
      if (channel === botChannels.runtimeDiagnostics) {
        return {
          generatedAt: "2026-12-19T10:00:00.000Z",
          runtimeOwners: [{ profile_key: "default", owner_engine: "node", owner_epoch: 7 }],
          checkoutWriters: [{ checkout_root: "/tmp/repo" }],
          workspaceLeases: [{ lease_id: "l1" }, { lease_id: "l2" }],
          scheduleBreakers: [{ id: "s1", breaker_state: "open" }, { id: "s2", breaker_state: "closed" }],
          recentLogs: [{ timestamp: "2026-12-19T10:00:00.000Z", level: "info", module: "runtime", message: "ok" }],
        };
      }
      return undefined;
    });

    render(<CoreSettingsPanel page="runtime" client={{ invoke } as unknown as BotClient} />);
    const writersSwitch = await screen.findByRole("switch", { name: "同仓写互斥锁（Checkout Writers）" });
    expect(writersSwitch).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "工作区租约（Workspace Leases）" })).toBeChecked();

    const diagRegion = screen.getByRole("region", { name: "运行时诊断快照" });
    expect(within(diagRegion).getByText("7")).toBeInTheDocument();
    expect(within(diagRegion).getByText("熔断计划")).toBeInTheDocument();

    fireEvent.click(writersSwitch);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(botChannels.runtimeSwitchesSet, {
      key: "bot.runtime.checkoutWriters",
      enabled: true,
    }));
    expect(writersSwitch).toBeChecked();
  });
});
