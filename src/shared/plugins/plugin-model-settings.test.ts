import { describe, expect, it } from "vitest";
import { agentSecretIds } from "../bot-contracts";
import {
  defaultPluginCliFallbackSettings,
  defaultPluginModelSettings,
  normalizePluginModelBaseUrl,
  parsePluginModelSettings,
  pluginModelBaseUrlProblem,
  pluginModelNameProblem,
  pluginModelProviderInfo,
  pluginModelProviders,
  readPluginModelSettings,
} from "./plugin-model-settings";

describe("plugin model settings", () => {
  it("defaults to DeepSeek with no model names and no base URL", () => {
    expect(defaultPluginModelSettings).toEqual({ provider: "deepseek", models: { deepseek: "", openai: "", custom: "" }, customBaseUrl: "" });
  });

  it("gives every provider its own Keychain slot the main process accepts", () => {
    expect(pluginModelProviders.map((provider) => pluginModelProviderInfo[provider].secretId)).toEqual(["deepseek", "openai", "openai-compatible"]);
    for (const provider of pluginModelProviders) expect(agentSecretIds).toContain(pluginModelProviderInfo[provider].secretId);
    expect(pluginModelProviderInfo.openai.baseUrl).toBe("https://api.openai.com/v1");
    expect(pluginModelProviderInfo.custom.baseUrl).toBeUndefined();
  });

  it("keeps a base URL without trailing slashes or a pasted /chat/completions", () => {
    expect(normalizePluginModelBaseUrl("  https://llm.example.com/v1/  ")).toBe("https://llm.example.com/v1");
    expect(normalizePluginModelBaseUrl("http://127.0.0.1:11434/v1/chat/completions/")).toBe("http://127.0.0.1:11434/v1");
    expect(normalizePluginModelBaseUrl("")).toBe("");
  });

  it("accepts https anywhere and http only on this Mac or a private network", () => {
    for (const ok of ["", "https://api.example.com/v1", "http://localhost:11434/v1", "http://127.0.0.1:8000/v1", "http://[::1]:8000/v1",
      "http://10.0.0.42:8000/v1", "http://172.20.0.5/v1", "http://192.168.1.2:1234/v1", "http://100.100.1.1/v1", "http://gpu-box.local/v1"]) {
      expect(pluginModelBaseUrlProblem(ok), ok).toBeUndefined();
    }
    expect(pluginModelBaseUrlProblem("http://api.example.com/v1")).toMatch(/https/u);
    expect(pluginModelBaseUrlProblem("http://172.32.0.1/v1")).toMatch(/https/u);
    expect(pluginModelBaseUrlProblem("api.example.com/v1")).toMatch(/格式/u);
    expect(pluginModelBaseUrlProblem("ftp://example.com/v1")).toMatch(/https:\/\//u);
  });

  it("keeps credentials and query parameters out of the stored base URL", () => {
    expect(pluginModelBaseUrlProblem("https://user:sk-fake@llm.example.com/v1")).toMatch(/账号密码/u);
    expect(pluginModelBaseUrlProblem("https://llm.example.com/v1?api-key=fake")).toMatch(/\?/u);
    expect(pluginModelBaseUrlProblem("https://llm.example.com/v1#x")).toMatch(/#/u);
    expect(pluginModelBaseUrlProblem(`https://llm.example.com/v1/sk-${"test".repeat(5)}1`)).toMatch(/密钥/u);
    expect(pluginModelBaseUrlProblem("https://llm.example.com/v1/%73k-0123456789abcdef0123")).toMatch(/密钥/u);
    // Ids that are not keys still pass (a Cloudflare AI Gateway path has a 32-hex account id).
    expect(pluginModelBaseUrlProblem("https://gateway.ai.cloudflare.com/v1/0123456789abcdef0123456789abcdef/my-gateway/openai")).toBeUndefined();
  });

  it("checks a model name and turns away a pasted key", () => {
    expect(pluginModelNameProblem("")).toBeUndefined();
    expect(pluginModelNameProblem(" gpt-4o-mini ")).toBeUndefined();
    expect(pluginModelNameProblem("meta-llama/Llama-3.1-8B-Instruct")).toBeUndefined();
    expect(pluginModelNameProblem("qwen2.5:7b")).toBeUndefined();
    expect(pluginModelNameProblem("gpt 4o")).toMatch(/空格/u);
    expect(pluginModelNameProblem("x".repeat(201))).toMatch(/太长/u);
    expect(pluginModelNameProblem(`sk-${"test".repeat(6)}2`)).toMatch(/密钥/u);
  });

  it("reads a stored value leniently and falls back to DeepSeek", () => {
    expect(readPluginModelSettings(undefined)).toEqual(defaultPluginModelSettings);
    expect(readPluginModelSettings("openai")).toEqual(defaultPluginModelSettings);
    expect(readPluginModelSettings({ provider: "anthropic", models: { openai: 3 } })).toEqual(defaultPluginModelSettings);
    expect(readPluginModelSettings({ provider: "custom", models: { custom: " qwen2.5:7b " }, customBaseUrl: "http://localhost:11434/v1/" }))
      .toEqual({ provider: "custom", models: { deepseek: "", openai: "", custom: "qwen2.5:7b" }, customBaseUrl: "http://localhost:11434/v1" });
  });

  it("checks a value to save, keeping what it leaves out", () => {
    const current = { provider: "openai" as const, models: { deepseek: "", openai: "gpt-4o-mini", custom: "m" }, customBaseUrl: "https://llm.example.com/v1" };
    expect(parsePluginModelSettings({}, current)).toEqual(current);
    expect(parsePluginModelSettings({ provider: "custom", models: { custom: " llama3 " } }, current))
      .toEqual({ ...current, provider: "custom", models: { ...current.models, custom: "llama3" } });
    expect(parsePluginModelSettings({ customBaseUrl: "http://127.0.0.1:8000/v1/" }, current).customBaseUrl).toBe("http://127.0.0.1:8000/v1");
    expect(() => parsePluginModelSettings(null, current)).toThrow("插件用的模型设置无效");
    expect(() => parsePluginModelSettings({ provider: "gemini" }, current)).toThrow(/服务商/u);
    expect(() => parsePluginModelSettings({ models: { openai: 4 } }, current)).toThrow(/模型名/u);
    expect(() => parsePluginModelSettings({ models: { openai: "a b" } }, current)).toThrow(/空格/u);
    expect(() => parsePluginModelSettings({ customBaseUrl: "http://api.example.com/v1" }, current)).toThrow(/https/u);
  });

  it("has no field that could hold a key", () => {
    expect(Object.keys(defaultPluginModelSettings).sort()).toEqual(["customBaseUrl", "models", "provider"]);
    expect(Object.keys(parsePluginModelSettings({ provider: "openai", apiKey: "sk-fake" }, defaultPluginModelSettings)).sort()).toEqual(["customBaseUrl", "models", "provider"]);
  });

  it("leaves old settings compatible with a disabled, unconsented default", () => {
    expect(readPluginModelSettings({ provider: "deepseek" }).cliFallback).toBeUndefined();
    expect(defaultPluginCliFallbackSettings).toEqual({
      enabled: false, consented: false, provider: "claude", budgets: { summary: 30, experience: 10, skill: 5, report: 5 },
    });
    expect(readPluginModelSettings({ cliFallback: { provider: "unknown", enabled: true, consented: true } }).cliFallback)
      .toEqual(defaultPluginCliFallbackSettings);
  });

  it("round-trips CLI settings and preserves them when only model fields are saved", () => {
    const cliFallback = {
      ...defaultPluginCliFallbackSettings, enabled: true, consented: true, accountId: "system",
      budgets: { summary: 45, experience: 0, skill: 7, report: 3 },
    };
    const saved = parsePluginModelSettings({ cliFallback: { ...cliFallback, secret: "private-fake-secret" } }, defaultPluginModelSettings);
    expect(saved.cliFallback).toEqual(cliFallback);
    expect(readPluginModelSettings(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
    expect(parsePluginModelSettings({ provider: "openai" }, saved).cliFallback).toEqual(cliFallback);
  });

  it("rejects unsafe account values and invalid limits, with fail-closed reads of malformed limits", () => {
    const current = defaultPluginCliFallbackSettings;
    for (const cliFallback of [
      { ...current, accountId: "../profile" },
      { ...current, consented: true },
      { ...current, enabled: "true" },
      { ...current, budgets: { ...current.budgets, summary: -1 } },
      { ...current, budgets: { ...current.budgets, summary: 1.5 } },
      { ...current, budgets: { ...current.budgets, summary: 2 ** 53 } },
    ]) {
      expect(() => parsePluginModelSettings({ cliFallback }, defaultPluginModelSettings)).toThrow(/CLI/u);
    }
    const malformed = readPluginModelSettings({ cliFallback: {
      provider: "codex", enabled: true, consented: true, accountId: "../wrong", budgets: { summary: -1 },
    } });
    expect(malformed.cliFallback).toMatchObject({ provider: "codex", consented: false, budgets: { summary: 0, experience: 10 } });
    expect(malformed.cliFallback?.accountId).toBeUndefined();
  });
});
