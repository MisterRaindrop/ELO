// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { defaultPluginModelSettings, type PluginModelSettings } from "../../../shared/plugins/plugin-model-settings";
import type { PluginModelCatalog } from "../../../shared/plugins/plugin-model-catalog";
import { providerAccountChannels } from "../../../shared/provider-accounts";
import { pluginModelChannels } from "../../../shared/settings/plugin-model-channels";
import type { BotClient } from "./bot-client";
import { PluginModelSection } from "./PluginModelSettingsSection";
import { pluginModelOf } from "./plugin-model-draft";

afterEach(cleanup);
describe("plugin CLI fallback settings", () => {
  it("starts disabled and persists explicit consent, the exact account, and all four budgets through the draft", async () => {
    const { Harness, invoke, onChange } = fixture(defaultPluginModelSettings, "en");
    invoke.mockImplementation(async (channel) => {
      if (channel === providerAccountChannels.get) return { providers: {
        claude: { systemAuthenticated: true, accounts: [{ id: "work", label: "Work Claude", authenticated: true }] },
        codex: { systemAuthenticated: false, accounts: [{ id: "team", label: "Team Codex", authenticated: true }] },
      } };
      return fetched;
    });
    render(<Harness />);
    const enable = screen.getByRole("checkbox", { name: "Enable CLI fallback" });
    expect(enable).not.toBeChecked();
    expect(invoke).not.toHaveBeenCalledWith(providerAccountChannels.get);
    fireEvent.click(enable);
    const consent = screen.getByRole("checkbox", { name: /send content submitted by plugins.*conversation text.*selected AI provider/u });
    expect(consent).toBeDisabled();
    await screen.findByRole("option", { name: "Work Claude" });
    fireEvent.change(screen.getByRole("combobox", { name: "CLI account" }), { target: { value: "work" } });
    expect(consent).toBeEnabled();
    expect(consent).not.toBeChecked();
    fireEvent.click(consent);
    fireEvent.change(screen.getByRole("spinbutton", { name: "Report" }), { target: { value: "0" } });
    const saved = pluginModelOf(onChange.mock.lastCall?.[0]);
    expect(saved).toMatchObject({ pluginModel: { cliFallback: {
      enabled: true, consented: true, provider: "claude", accountId: "work", budgets: { summary: 30, experience: 10, skill: 5, report: 0 },
    } } });
    fireEvent.change(screen.getByRole("combobox", { name: "CLI provider" }), { target: { value: "codex" } });
    expect(consent).not.toBeChecked();
    expect(consent).toBeDisabled();
    await screen.findByRole("option", { name: "Team Codex" });
    const account = screen.getByRole("combobox", { name: "CLI account" });
    fireEvent.change(account, { target: { value: "team" } });
    fireEvent.click(consent);
    fireEvent.change(account, { target: { value: "system" } });
    expect(consent).not.toBeChecked();
    expect(screen.getByRole("spinbutton", { name: "Report" })).toHaveValue(0);
  });

  it("explains the data transfer and all budgets in Chinese", async () => {
    const { Harness } = fixture();
    render(<Harness />);
    fireEvent.click(screen.getByRole("checkbox", { name: "启用 CLI 回退" }));
    expect(screen.getByText(/经本机 CLI 发送给所选的 AI 提供商/u)).toBeInTheDocument();
    expect(screen.getByRole("spinbutton", { name: "摘要" })).toHaveValue(30);
    expect(screen.getByRole("spinbutton", { name: "经验" })).toHaveValue(10);
    expect(screen.getByRole("spinbutton", { name: "技能" })).toHaveValue(5);
    expect(screen.getByRole("spinbutton", { name: "报告" })).toHaveValue(5);
    await screen.findByText(/刚拉取/u);
  });
});

const fetched: PluginModelCatalog = { status: "fetched", fetchedAt: "2026-11-24T08:00:00.000Z", models: [{ id: "chat-one", label: "Chat One" }, { id: "chat-two", label: "Chat Two" }] };
function fixture(initial: PluginModelSettings = defaultPluginModelSettings, language: "zh-CN" | "en" = "zh-CN") {
  const onChange = vi.fn();
  const invoke = vi.fn<(channel: string, payload?: unknown) => Promise<unknown>>(async (channel) => channel === pluginModelChannels.catalog ? fetched : true);
  const client = { invoke } as unknown as BotClient;
  function Harness() {
    const [value, setValue] = useState(initial);
    const [secrets, setSecrets] = useState<Record<string, boolean>>({ deepseek: true, openai: true, "openai-compatible": true });
    return <PluginModelSection value={value} onChange={(next) => { onChange(next); setValue(next); }} client={client} agentSecrets={secrets} onSecretsChange={setSecrets} language={language} />;
  }
  return { invoke, onChange, Harness };
}
const openPicker = () => fireEvent.click(screen.getByRole("combobox", { name: "模型" }));

describe("plugin model catalog page", () => {
  it("keeps the opening discovery visible under React StrictMode without a second request", async () => {
    const { Harness, invoke } = fixture();
    invoke.mockImplementation(async (_channel, payload) => (payload as { refresh: boolean }).refresh ? fetched : { models: [], status: "unavailable", fetchedAt: null });
    render(<StrictMode><Harness /></StrictMode>);
    expect(await screen.findByText(/刚拉取/u)).toBeInTheDocument();
    expect(invoke).toHaveBeenCalledOnce();
  });
  it("fetches on opening, keeps DeepSeek's blank default, and searches provider models", async () => {
    const { Harness, invoke, onChange } = fixture();
    render(<Harness />);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(pluginModelChannels.catalog, { provider: "deepseek", refresh: true }));
    expect(screen.getByRole("combobox", { name: "模型" })).toHaveTextContent("默认 — deepseek-v4-pro");
    expect(await screen.findByText(/刚拉取/u)).toBeInTheDocument();
    expect(screen.getByText(/上次刷新/u)).toHaveTextContent("2026");
    expect(onChange).not.toHaveBeenCalled();
    openPicker();
    fireEvent.change(screen.getByRole("searchbox", { name: "搜索模型" }), { target: { value: "two" } });
    expect(screen.queryByRole("option", { name: /Chat One/u })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /Chat Two/u }));
    expect(onChange).toHaveBeenLastCalledWith({ ...defaultPluginModelSettings, models: { deepseek: "chat-two", openai: "", custom: "" } });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("supports opening, navigating, and closing the model menu with the keyboard", async () => {
    const { Harness } = fixture();
    render(<Harness />);
    await screen.findByText(/刚拉取/u);
    const picker = screen.getByRole("combobox", { name: "模型" });
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    const search = screen.getByRole("searchbox");
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(screen.getByRole("option", { name: "自定义…" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(picker).toHaveFocus();
  });

  it("retains an unlisted saved model on shorter lists and failures", async () => {
    const initial = { ...defaultPluginModelSettings, models: { ...defaultPluginModelSettings.models, deepseek: "saved-legacy" } };
    const { Harness, invoke, onChange } = fixture(initial);
    render(<Harness />);
    await screen.findByText(/刚拉取/u);
    expect(screen.getByRole("combobox", { name: "模型" })).toHaveTextContent("saved-legacy（未在列表中）");
    openPicker();
    expect(screen.getByRole("option", { name: /saved-legacy（未在列表中）/u })).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(screen.getByRole("searchbox"), { key: "Escape" });
    invoke.mockResolvedValueOnce({ ...fetched, models: [], status: "fetched" });
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "刷新" })).toBeEnabled());
    invoke.mockRejectedValueOnce(new Error("do not show raw provider body"));
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    expect(await screen.findByText(/刷新失败/u)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "模型" })).toHaveTextContent("saved-legacy");
    expect(screen.queryByText(/do not show raw/u)).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("switches provider and edits endpoints using cache reads only; Refresh authorizes discovery", async () => {
    const { Harness, invoke } = fixture();
    render(<Harness />);
    await screen.findByText(/刚拉取/u);
    fireEvent.click(screen.getByRole("radio", { name: "其他 OpenAI 兼容" }));
    fireEvent.click(screen.getByText("高级"));
    fireEvent.change(screen.getByRole("textbox", { name: "基础地址" }), { target: { value: "http://100.100.1.1:8000/v1" } });
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith(pluginModelChannels.catalog, { provider: "custom", customBaseUrl: "http://100.100.1.1:8000/v1", refresh: false }));
    expect(invoke.mock.calls.filter((call) => (call[1] as { refresh?: boolean } | undefined)?.refresh)).toHaveLength(1);
    expect(screen.getByText(/Tailscale/u)).toHaveTextContent("HTTP");
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));
    await waitFor(() => expect(invoke).toHaveBeenLastCalledWith(pluginModelChannels.catalog, { provider: "custom", customBaseUrl: "http://100.100.1.1:8000/v1", refresh: true }));
  });

  it("allows custom ids and shares DeepSeek's existing secret slot without fetching after key changes", async () => {
    const { Harness, invoke, onChange } = fixture();
    render(<Harness />);
    await screen.findByText(/刚拉取/u);
    openPicker();
    fireEvent.click(screen.getByRole("option", { name: "自定义…" }));
    const model = screen.getByRole("textbox", { name: "自定义模型 ID" });
    expect(model).toBeVisible();
    fireEvent.change(model, { target: { value: "my-chat" } });
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ models: { deepseek: "my-chat", openai: "", custom: "" } }));
    const key = screen.getByLabelText("DeepSeek API 密钥");
    expect(key).toHaveValue("");
    fireEvent.change(key, { target: { value: "replacement-private-key" } });
    fireEvent.click(screen.getByRole("button", { name: "替换密钥" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(pluginModelChannels.agentSecretSet, { agentId: "deepseek", secret: "replacement-private-key" }));
    await waitFor(() => expect(key).toHaveValue(""));
    expect(invoke).toHaveBeenLastCalledWith(pluginModelChannels.catalog, { provider: "deepseek", refresh: false });
    fireEvent.click(screen.getByRole("button", { name: "清除" }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith(pluginModelChannels.agentSecretClear, { agentId: "deepseek" }));
    expect(JSON.stringify(onChange.mock.calls)).not.toContain("replacement-private-key");
  });

  it("ignores late responses after a provider change", async () => {
    const { Harness, invoke } = fixture();
    let finish!: (value: PluginModelCatalog) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve as typeof finish; }));
    render(<Harness />);
    fireEvent.click(screen.getByRole("radio", { name: "OpenAI" }));
    await screen.findByText(/刚拉取/u);
    await act(async () => { finish({ ...fetched, models: [{ id: "obsolete", label: "Obsolete" }] }); });
    openPicker();
    expect(screen.queryByRole("option", { name: /Obsolete/u })).not.toBeInTheDocument();
  });

  it("does not reload an old provider after its key finishes saving on another provider page", async () => {
    const { Harness, invoke } = fixture();
    render(<Harness />);
    await screen.findByText(/刚拉取/u);
    let finish!: (value: unknown) => void;
    invoke.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText("DeepSeek API 密钥"), { target: { value: "replacement" } });
    fireEvent.click(screen.getByRole("button", { name: "替换密钥" }));
    fireEvent.click(screen.getByRole("radio", { name: "OpenAI" }));
    await screen.findByText(/刚拉取/u);
    await act(async () => { finish(true); });
    expect(invoke).toHaveBeenLastCalledWith(pluginModelChannels.catalog, { provider: "openai", refresh: false });
    expect(screen.getByText(/刚拉取/u)).toBeInTheDocument();
  });

  it("provides English controls, status, and endpoint guidance", async () => {
    const { Harness } = fixture(defaultPluginModelSettings, "en");
    render(<Harness />);
    expect(await screen.findByText(/Fetched from provider/u)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Default — deepseek-v4-pro");
    expect(screen.getByRole("button", { name: "Refresh" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replace key" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: "Other OpenAI compatible" }));
    fireEvent.click(screen.getByText("Advanced"));
    expect(screen.getByText(/Tailscale/u)).toHaveTextContent("HTTP");
  });

  it("lets the user set and clear reasoning effort for API plugin models", async () => {
    const { Harness, onChange } = fixture({ ...defaultPluginModelSettings, provider: "openai", models: { deepseek: "", openai: "gpt-5-mini", custom: "" } });
    render(<Harness />);
    await screen.findByText(/刚拉取/u);

    const select = screen.getByRole("combobox", { name: "思考深度" });
    expect(select).toHaveValue("");
    fireEvent.change(select, { target: { value: "low" } });
    expect(select).toHaveValue("low");
    expect(pluginModelOf(onChange.mock.lastCall?.[0])).toEqual({
      pluginModel: {
        provider: "openai",
        models: { deepseek: "", openai: "gpt-5-mini", custom: "" },
        customBaseUrl: "",
        reasoningEffort: "low",
      },
    });

    fireEvent.change(select, { target: { value: "" } });
    expect(select).toHaveValue("");
    expect(pluginModelOf(onChange.mock.lastCall?.[0])).toEqual({
      pluginModel: {
        provider: "openai",
        models: { deepseek: "", openai: "gpt-5-mini", custom: "" },
        customBaseUrl: "",
        reasoningEffort: "",
      },
    });
  });
});
