import { describe, expect, it, vi } from "vitest";
import { normalizeActivityAiSummarySettings } from "../../shared/activity";
import {
  defaultPluginCliFallbackSettings,
  type PluginModelSettings,
} from "../../shared/plugins/plugin-model-settings";
import { defaultProviderAccountPreferences } from "../../shared/provider-accounts";
import { resolveActivityAiSummaryTarget } from "../activity/activity-ai-summary";
import {
  createMobileAiSettingsHandlers,
  type MobileAiSettingsDependencies,
} from "./mobile-ai-settings";

function setup() {
  let summarySettings = normalizeActivityAiSummarySettings(undefined);
  let pluginSettings: PluginModelSettings = {
    provider: "deepseek",
    models: { deepseek: "deepseek-chat", openai: "gpt-4o-mini", custom: "qwen2.5:7b" },
    customBaseUrl: "https://models.example.test/v1",
    reasoningEffort: "medium",
    cliFallback: { ...defaultPluginCliFallbackSettings, accountId: "managed-account" },
  };
  const preferences = { ...defaultProviderAccountPreferences };
  const availableProviders = { deepseek: true, openai: false, custom: true };
  const deps = {
    getAiSummarySettings: vi.fn(async () => ({
      settings: summarySettings,
      resolved: resolveActivityAiSummaryTarget(summarySettings, pluginSettings, availableProviders),
      availableProviders,
    })),
    saveAiSummarySettings: vi.fn(async (input: unknown) => {
      summarySettings = normalizeActivityAiSummarySettings(input);
      return { credentialRef: "keychain://ignored/summary-save" };
    }),
    getPluginModelSettings: vi.fn(() => pluginSettings),
    savePluginModelSettings: vi.fn(async (settings: PluginModelSettings) => {
      pluginSettings = settings;
      return { token: "ignored-plugin-save-token" };
    }),
    getPluginModelCatalog: vi.fn<MobileAiSettingsDependencies["getPluginModelCatalog"]>().mockResolvedValue({
      models: [{ id: "gpt-4o-mini", label: "GPT-4o mini" }, { id: "gpt-4o" }],
      status: "fetched",
      fetchedAt: "2026-12-12T04:00:00.000Z",
    }),
    getClaudeUsagePolling: vi.fn(async () => preferences.claudeUsagePolling),
    setClaudeUsagePolling: vi.fn(async (enabled: boolean) => {
      preferences.claudeUsagePolling = enabled;
      return { preferences, secretRef: "keychain://ignored/polling-save" };
    }),
  };
  return { deps, handlers: createMobileAiSettingsHandlers(deps), preferences };
}

describe("mobile AI settings", () => {
  it("returns the saved settings and provider readiness", async () => {
    const { handlers } = setup();
    await expect(handlers.get()).resolves.toStrictEqual({
      aiSummary: {
        settings: {
          enabled: false,
          provider: "follow-default",
          models: { deepseek: "", openai: "", custom: "" },
        },
        resolved: { ready: true, provider: "deepseek", providerLabel: "DeepSeek", model: "deepseek-chat" },
        availableProviders: { deepseek: true, openai: false, custom: true },
      },
      pluginModel: {
        provider: "deepseek",
        models: { deepseek: "deepseek-chat", openai: "gpt-4o-mini", custom: "qwen2.5:7b" },
        customBaseUrl: "https://models.example.test/v1",
      },
      claudeUsagePolling: false,
    });
  });

  it("passes valid AI summary settings to the desktop saver and returns fresh readiness", async () => {
    const { deps, handlers } = setup();
    const input = { enabled: true, provider: "openai", models: { openai: " gpt-4o " } };
    const result = await handlers.saveAiSummarySettings(input);
    expect(deps.saveAiSummarySettings).toHaveBeenCalledExactlyOnceWith(input);
    expect(result.aiSummary.settings).toEqual({
      enabled: true,
      provider: "openai",
      models: { deepseek: "", openai: "gpt-4o", custom: "" },
    });
    expect(result.aiSummary.resolved).toEqual({
      ready: false, provider: "openai", providerLabel: "OpenAI", model: "gpt-4o", reason: "尚未配置 OpenAI API 密钥",
    });
    expect(result).toEqual(await handlers.get());
    await expect(handlers.saveAiSummarySettings({ enabled: false })).resolves.toMatchObject({
      aiSummary: { settings: { enabled: false, provider: "follow-default" } },
    });
  });

  it("rejects malformed AI summary settings before calling the saver", async () => {
    const { deps, handlers } = setup();
    for (const input of [
      null, [], true, new Date(), Object.create({ enabled: true }),
      { enabled: "true" }, { provider: "claude" }, { token: "hidden" },
      { models: null }, { models: [] }, { models: { deepseek: false } },
      { models: { other: "some-model" } }, { models: { openai: "two words" } },
      { models: { openai: "sk-proj-abcdefghijklmnopqrst" } },
    ]) {
      await expect(handlers.saveAiSummarySettings(input)).rejects.toThrow(Error);
    }
    expect(deps.saveAiSummarySettings).not.toHaveBeenCalled();
  });

  it("updates selected plugin models and preserves the endpoint and other desktop settings", async () => {
    const { deps, handlers } = setup();
    const original = { ...deps.getPluginModelSettings(), desktopSetting: "keep" };
    deps.getPluginModelSettings.mockReturnValueOnce(original);
    const result = await handlers.savePluginModel({
      provider: "custom",
      models: { deepseek: "   ", custom: " qwen2.5:14b " },
    });
    expect(deps.savePluginModelSettings).toHaveBeenCalledExactlyOnceWith({
      ...original,
      provider: "custom",
      models: { deepseek: "", openai: "gpt-4o-mini", custom: "qwen2.5:14b" },
    });
    expect(original.models.deepseek).toBe("deepseek-chat");
    expect(result.pluginModel).toEqual({
      provider: "custom",
      models: { deepseek: "", openai: "gpt-4o-mini", custom: "qwen2.5:14b" },
      customBaseUrl: original.customBaseUrl,
    });
    expect(result.aiSummary.resolved).toMatchObject({ ready: true, provider: "custom", model: "qwen2.5:14b" });
    await expect(handlers.savePluginModel({ provider: "openai" })).resolves.toMatchObject({
      pluginModel: { provider: "openai", models: result.pluginModel.models },
    });
  });

  it("rejects invalid plugin providers, models, and extra fields before reading or saving", async () => {
    const { deps, handlers } = setup();
    for (const input of [
      undefined, [], {}, { provider: "follow-default" }, { provider: "OpenAI" },
      { provider: "openai", customBaseUrl: "" }, { provider: "openai", apiKey: "hidden" },
      { provider: "openai", models: null }, { provider: "openai", models: "gpt-4o" },
      { provider: "openai", models: { anthropic: "other-model" } },
      { provider: "openai", models: { openai: 123 } },
      { provider: "openai", models: { openai: "a\nb" } },
      { provider: "openai", models: { openai: "a".repeat(201) } },
      { provider: "openai", models: { openai: "keychain://local/openai" } },
    ]) {
      await expect(handlers.savePluginModel(input)).rejects.toThrow(Error);
    }
    expect(deps.getPluginModelSettings).not.toHaveBeenCalled();
    expect(deps.savePluginModelSettings).not.toHaveBeenCalled();
  });

  it("applies concurrent partial plugin model updates without losing either change", async () => {
    const { deps, handlers } = setup();
    const persist = deps.savePluginModelSettings.getMockImplementation()!;
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve) => { release = resolve; });
    deps.savePluginModelSettings.mockImplementationOnce(async (settings) => {
      await firstWrite;
      return persist(settings);
    });
    const first = handlers.savePluginModel({ provider: "deepseek", models: { deepseek: "deepseek-reasoner" } });
    const second = handlers.savePluginModel({ provider: "openai", models: { openai: "gpt-4o" } });
    release();
    const [, result] = await Promise.all([first, second]);
    expect(result.pluginModel).toMatchObject({
      provider: "openai",
      models: { deepseek: "deepseek-reasoner", openai: "gpt-4o", custom: "qwen2.5:7b" },
    });
  });

  it("passes catalog refresh flags through and defaults to a cache-only read", async () => {
    const { deps, handlers } = setup();
    const catalog = {
      models: [{ id: "gpt-4o-mini", label: "GPT-4o mini" }, { id: "gpt-4o" }],
      status: "cached" as const,
      fetchedAt: "2026-12-12T04:00:00.000Z",
      problem: "request-failed",
      reason: "rate-limited",
      httpStatus: 429,
    };
    deps.getPluginModelCatalog.mockResolvedValueOnce(catalog);
    await expect(handlers.getPluginModelCatalog({ provider: "openai" })).resolves.toStrictEqual({
      models: catalog.models, status: "cached", fetchedAt: catalog.fetchedAt,
    });
    await handlers.getPluginModelCatalog({ provider: "openai", refresh: false });
    await handlers.getPluginModelCatalog({ provider: "custom", refresh: true });
    expect(deps.getPluginModelCatalog.mock.calls).toEqual([
      [{ provider: "openai", refresh: false }],
      [{ provider: "openai", refresh: false }],
      [{ provider: "custom", refresh: true }],
    ]);
  });

  it("rejects invalid catalog providers, refresh flags, and endpoint overrides", async () => {
    const { deps, handlers } = setup();
    for (const input of [
      null, [], {}, { provider: "claude" }, { provider: "custom", refresh: null },
      { provider: "custom", refresh: "true" }, { provider: "custom", refresh: 1 },
      { provider: "custom", customBaseUrl: "https://untrusted.example.test" },
    ]) {
      await expect(handlers.getPluginModelCatalog(input)).rejects.toThrow(Error);
    }
    expect(deps.getPluginModelCatalog).not.toHaveBeenCalled();
  });

  it("enables and disables Claude usage polling without changing other preferences", async () => {
    const { deps, handlers, preferences } = setup();
    preferences.claudeTerminalSwitchBehavior = "new-sessions-only";
    for (const enabled of [true, false]) {
      const result = await handlers.setClaudeUsagePolling({ enabled });
      expect(result.claudeUsagePolling).toBe(enabled);
      expect(result).toEqual(await handlers.get());
      expect(JSON.stringify(result)).not.toContain("keychain://ignored");
    }
    expect(deps.setClaudeUsagePolling.mock.calls).toEqual([[true], [false]]);
    expect(preferences.claudeTerminalSwitchBehavior).toBe("new-sessions-only");
  });

  it("awaits the Claude usage callback after saving each off-to-on transition", async () => {
    const { deps, preferences } = setup();
    preferences.claudeUsagePolling = false;
    let finishRefresh!: () => void;
    const refresh = new Promise<void>((resolve) => { finishRefresh = resolve; });
    const onClaudeUsagePollingEnabled = vi.fn(() => refresh);
    const handlers = createMobileAiSettingsHandlers({ ...deps, onClaudeUsagePollingEnabled });

    const enable = handlers.setClaudeUsagePolling({ enabled: true });
    const repeat = handlers.setClaudeUsagePolling({ enabled: true });
    await vi.waitFor(() => expect(onClaudeUsagePollingEnabled).toHaveBeenCalledTimes(1));
    expect(preferences.claudeUsagePolling).toBe(true);
    expect(deps.getAiSummarySettings).not.toHaveBeenCalled();
    finishRefresh();
    for (const result of await Promise.all([enable, repeat])) {
      expect(result.claudeUsagePolling).toBe(true);
    }
    await expect(handlers.setClaudeUsagePolling({ enabled: false })).resolves.toMatchObject({ claudeUsagePolling: false });
    expect(onClaudeUsagePollingEnabled).toHaveBeenCalledTimes(1);
    await expect(handlers.setClaudeUsagePolling({ enabled: true })).resolves.toMatchObject({ claudeUsagePolling: true });
    expect(onClaudeUsagePollingEnabled).toHaveBeenCalledTimes(2);
  });

  it.each(["synchronous", "asynchronous"])("keeps the saved Claude polling preference on %s callback failure", async (mode) => {
    const { deps, preferences } = setup();
    preferences.claudeUsagePolling = false;
    const onClaudeUsagePollingEnabled = vi.fn(() => {
      const error = new Error("Anthropic refresh failed");
      if (mode === "synchronous") throw error;
      return Promise.reject(error);
    });
    const handlers = createMobileAiSettingsHandlers({ ...deps, onClaudeUsagePollingEnabled });

    await expect(handlers.setClaudeUsagePolling({ enabled: true })).resolves.toMatchObject({ claudeUsagePolling: true });
    expect(onClaudeUsagePollingEnabled).toHaveBeenCalledTimes(1);
    expect(preferences.claudeUsagePolling).toBe(true);
  });

  it("does not start the Claude usage callback when the preference save fails", async () => {
    const { deps, preferences } = setup();
    preferences.claudeUsagePolling = false;
    const onClaudeUsagePollingEnabled = vi.fn();
    const handlers = createMobileAiSettingsHandlers({ ...deps, onClaudeUsagePollingEnabled });
    deps.setClaudeUsagePolling.mockRejectedValueOnce(new Error("Could not write preferences"));

    await expect(handlers.setClaudeUsagePolling({ enabled: true })).rejects.toThrow("Could not update Claude usage polling on the Mac.");
    expect(onClaudeUsagePollingEnabled).not.toHaveBeenCalled();
  });

  it("rejects malformed polling changes before updating preferences", async () => {
    const { deps, handlers } = setup();
    for (const input of [undefined, [], {}, false, { enabled: null }, { enabled: "false" }, { enabled: true, token: "hidden" }]) {
      await expect(handlers.setClaudeUsagePolling(input)).rejects.toThrow(Error);
    }
    expect(deps.setClaudeUsagePolling).not.toHaveBeenCalled();
  });

  it("projects nested settings and catalog fields and removes credential-shaped values", async () => {
    const { deps, handlers } = setup();
    const apiKey = "sk-proj-abcdefghijklmnopqrst";
    const credentialRef = "keychain://test/secret";
    const token = "opaque-private-value";
    const summary = await deps.getAiSummarySettings();
    const unsafeSummary = {
      ...summary,
      apiKey,
      settings: {
        ...summary.settings,
        models: { ...summary.settings.models, openai: `prefix_${apiKey}`, token },
      },
      resolved: { ...summary.resolved, model: credentialRef, reason: `token: ${token}`, credentialRef },
      availableProviders: { ...summary.availableProviders, token },
    };
    deps.getAiSummarySettings.mockResolvedValueOnce(unsafeSummary);
    const plugin = deps.getPluginModelSettings();
    const unsafePlugin = {
      ...plugin,
      credentialRef,
      models: { ...plugin.models, custom: credentialRef, token },
      customBaseUrl: "https://models.example.test/v1?auth=opaque-private-value",
    };
    deps.getPluginModelSettings.mockReturnValueOnce(unsafePlugin);
    const snapshot = await handlers.get();
    expect(snapshot.aiSummary).toStrictEqual({
      settings: summary.settings,
      resolved: { ...summary.resolved, model: "" },
      availableProviders: summary.availableProviders,
    });
    expect(snapshot.pluginModel).toStrictEqual({
      provider: "deepseek",
      models: { deepseek: "deepseek-chat", openai: "gpt-4o-mini", custom: "" },
      customBaseUrl: "",
    });
    const catalog: Awaited<ReturnType<MobileAiSettingsDependencies["getPluginModelCatalog"]>> & { apiKey: string } = {
      models: [{ id: apiKey }, { id: credentialRef }, { id: "gpt-4o", label: `Bearer ${token}` }],
      status: "fetched",
      fetchedAt: "2026-12-12T04:00:00.000Z",
      apiKey,
    };
    const modelWithPrivateMetadata = { id: "qwen2.5:7b", label: "Qwen", token, credentialRef };
    catalog.models.push(modelWithPrivateMetadata);
    deps.getPluginModelCatalog.mockResolvedValueOnce(catalog);
    const result = await handlers.getPluginModelCatalog({ provider: "custom" });
    expect(result).toStrictEqual({
      models: [{ id: "gpt-4o" }, { id: "qwen2.5:7b", label: "Qwen" }],
      status: "fetched",
      fetchedAt: catalog.fetchedAt,
    });
    for (const value of [apiKey, credentialRef, token]) {
      expect(JSON.stringify({ snapshot, result })).not.toContain(value);
    }
  });

  it("suppresses credential-bearing URLs without altering the saved endpoint", async () => {
    const { deps, handlers } = setup();
    const original = deps.getPluginModelSettings();
    for (const customBaseUrl of [
      "https://user:password@models.example.test/v1",
      "https://credential@models.example.test/v1",
      "https://models.example.test/v1#opaque-token",
      "https://models.example.test/v1/sk-abcdefghijklmnopqrst",
      "https://models.example.test/v1/keychain%3A%2F%2Flocal%2Fopenai",
    ]) {
      deps.getPluginModelSettings.mockReturnValueOnce({ ...original, customBaseUrl });
      await expect(handlers.get()).resolves.toMatchObject({ pluginModel: { customBaseUrl: "" } });
    }
    expect(deps.savePluginModelSettings).not.toHaveBeenCalled();
  });

  it("removes opaque configured credentials and strips raw readiness diagnostics", async () => {
    const { deps } = setup();
    const secret = "opaque#provider@value";
    const handlers = createMobileAiSettingsHandlers({ ...deps, getProviderSecrets: async () => [secret] });
    const original = deps.getPluginModelSettings();
    deps.getPluginModelSettings.mockReturnValue({
      ...original, models: { ...original.models, custom: secret },
      customBaseUrl: `https://models.example.test/${encodeURIComponent(secret)}`,
    });
    const summary = await deps.getAiSummarySettings();
    deps.getAiSummarySettings.mockResolvedValue({ ...summary, resolved: { ...summary.resolved, reason: "Local backend error with opaque details" } });
    const snapshot = await handlers.get();
    expect(snapshot.pluginModel).toMatchObject({ models: { custom: "" }, customBaseUrl: "" });
    expect(snapshot.aiSummary.resolved).not.toHaveProperty("reason");
    deps.getPluginModelCatalog.mockResolvedValue({
      models: [{ id: encodeURIComponent(secret) }, { id: "valid-model", label: secret }],
      status: "fetched", fetchedAt: null,
    });
    await expect(handlers.getPluginModelCatalog({ provider: "custom" })).resolves.toMatchObject({ models: [{ id: "valid-model" }] });
  });

  it("returns safe errors when a dependency fails and accepts the next plugin save", async () => {
    const { deps, handlers } = setup();
    const failure = new Error("Could not open keychain://mac/private because of sk-proj-abcdefghijklmnopqrst");
    deps.getAiSummarySettings.mockRejectedValueOnce(failure);
    deps.getPluginModelSettings.mockImplementationOnce(() => { throw failure; });
    deps.saveAiSummarySettings.mockRejectedValueOnce(failure);
    deps.savePluginModelSettings.mockRejectedValueOnce(failure);
    deps.getPluginModelCatalog.mockRejectedValueOnce(failure);
    deps.setClaudeUsagePolling.mockRejectedValueOnce(failure);
    await expect(handlers.get()).rejects.toEqual(new Error("Could not read AI settings on the Mac."));
    await expect(handlers.saveAiSummarySettings({ enabled: true })).rejects.toEqual(new Error("Could not save AI summary settings on the Mac."));
    await expect(handlers.savePluginModel({ provider: "openai" })).rejects.toEqual(new Error("Could not save plugin model settings on the Mac."));
    await expect(handlers.getPluginModelCatalog({ provider: "openai" })).rejects.toEqual(new Error("Could not read the model catalog on the Mac."));
    await expect(handlers.setClaudeUsagePolling({ enabled: true })).rejects.toEqual(new Error("Could not update Claude usage polling on the Mac."));
    await expect(handlers.savePluginModel({ provider: "openai" })).resolves.toMatchObject({ pluginModel: { provider: "openai" } });
  });
});
