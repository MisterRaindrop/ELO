import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BrainModelOption } from "../../shared/bot-contracts";
import { INLINE_AI_PROVIDER_META } from "../../shared/code-editor-settings";
import { DEEPSEEK_DEFAULT_PLUGIN_MODEL, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { defaultProviderAccountPreferences, type AccountProviderId, type ProviderAccountState, type ProviderAccountsSnapshot } from "../../shared/provider-accounts";
import { ProviderAccountService } from "../provider-accounts/ProviderAccountService";
import { ProviderAccountStore } from "../provider-accounts/ProviderAccountStore";
import { DailyChatModelCatalogService, findDailyChatCli } from "./daily-chat-models";

vi.mock("node:fs/promises", { spy: true });

const checkedAt = "2026-12-04T10:00:00.000Z";

function snapshot(): ProviderAccountsSnapshot {
  const system = (provider: AccountProviderId): ProviderAccountState => ({ provider, activeAccountId: "system", systemAuthenticated: false, accounts: [] });
  const providers = { claude: system("claude"), codex: system("codex"), antigravity: system("antigravity"), gemini: system("gemini"), opencode: system("opencode"), devin: system("devin") };
  providers.codex = {
    provider: "codex", activeAccountId: "team", systemAuthenticated: true,
    accounts: [
      { provider: "codex", id: "team", label: "Team account", authenticated: true, createdAt: checkedAt, profileDirName: "team" },
      { provider: "codex", id: "personal", label: "Personal account", authenticated: false, createdAt: checkedAt, profileDirName: "personal" },
    ],
  };
  return { providers, preferences: defaultProviderAccountPreferences, checkedAt };
}

function setup() {
  const models: BrainModelOption[] = [
    { provider: "codex", id: "team-model", label: "Team model", isDefault: true, accountId: "team", catalogSource: "cli", supportedEfforts: ["low", "high"] },
    { provider: "claude", id: "", label: "Claude default", isDefault: true, accountId: "system", supportedEfforts: [] },
    { provider: "gemini", id: "gemini", label: "Gemini", supportedEfforts: [] },
    { provider: "antigravity", id: "agy-model", label: "AGY model", supportedEfforts: ["auto", "high"] },
    { provider: "openai", id: "gpt-discovered", label: "Discovered model", supportedEfforts: [] },
  ];
  const invalidate = vi.fn();
  const get = vi.fn(async () => models);
  const getSnapshot = vi.fn(async () => snapshot());
  const settings: PluginModelSettings = {
    provider: "deepseek", models: { deepseek: "", openai: "gpt-configured", custom: "custom-model" },
    customBaseUrl: "  https://api.example.test:7443/v1/chat/completions///  ",
  };
  const hasSecret = vi.fn(async (id: string) => id === "openai");
  const env: NodeJS.ProcessEnv = {};
  const findCli = vi.fn(async (_provider: string): Promise<string | undefined> => "/test/cli");
  const service = new DailyChatModelCatalogService({
    brainModelCatalog: { get, invalidate }, providerAccounts: { getSnapshot }, settings: () => settings, hasSecret, env, findCli,
  });
  return { service, settings, invalidate, get, getSnapshot, hasSecret, env, findCli };
}

describe("DailyChatModelCatalogService", () => {
  it("tells a phone to reread if discovery finishes while other providers are being read", async () => {
    const { service } = setup();
    const pending = service.response();
    service.invalidateLocalOnly();
    expect((await pending).discoveryPending).toBe(true);
    expect((await service.response()).discoveryPending).toBeUndefined();
  });

  it("invalidates its own snapshot on a model push without invalidating discovery again", async () => {
    const { service, get, invalidate } = setup();
    await service.list();
    get.mockResolvedValue([{ provider: "antigravity", id: "new", label: "New", supportedEfforts: [] }]);
    service.invalidateLocalOnly();
    expect((await service.list()).some((entry) => entry.model === "new")).toBe(true);
    expect(get).toHaveBeenCalledTimes(2);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("rechecks an expired catalog for a mobile-only caller even without a desktop push", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    try {
      const { service, get, invalidate } = setup();
      await service.list();
      now.mockReturnValue(15_099);
      await service.list();
      expect(get).toHaveBeenCalledOnce();
      now.mockReturnValue(15_100);
      await Promise.all([service.list(), service.list()]);
      expect(get).toHaveBeenCalledTimes(2);
      expect(invalidate).not.toHaveBeenCalled();
    } finally { now.mockRestore(); }
  });

  it("leaves system and managed credentials untouched when loading and refreshing models", async () => {
    const root = await mkdtemp(join(tmpdir(), "elo-daily-chat-"));
    const home = join(root, "third-party");
    const dataDirectory = join(root, "elo");
    const hasClaudeKeychainItem = vi.fn(async () => false);
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const accountReadFile = vi.spyOn(fs, "readFile");
    try {
      const providerAccounts = new ProviderAccountService({
        store: new ProviderAccountStore({ dataDirectory }),
        dataDirectory,
        platform: "darwin",
        env: () => ({ HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") }),
        hasClaudeKeychainItem,
      });
      const managedProfiles = join(dataDirectory, "provider-accounts");
      for (const [provider, file] of [["claude", ".credentials.json"], ["codex", "auth.json"]] as const) {
        const { account } = await providerAccounts.addAccount(provider, "Managed");
        await writeFile(join(managedProfiles, provider, account.profileDirName, file), '{"fixture":true}');
      }
      const { settings, get, findCli } = setup();
      const service = new DailyChatModelCatalogService({
        providerAccounts, brainModelCatalog: { get }, settings: () => settings,
        hasSecret: async () => false, env: {}, findCli,
      });

      for (const refresh of [false, true]) {
        const models = await service.list(refresh);
        expect(models.find((option) => option.driver === "claude")).toMatchObject({ status: "candidate" });
      }
      expect(hasClaudeKeychainItem).not.toHaveBeenCalled();
      expect([...accountReadFile.mock.calls, ...vi.mocked(readFile).mock.calls]
        .filter(([file]) => String(file).startsWith(home) || String(file).startsWith(managedProfiles + sep))).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      accountReadFile.mockRestore();
      vi.unstubAllGlobals();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exposes system and managed accounts with their actual auth state and account-scoped choices", async () => {
    const { service } = setup();
    const models = await service.list();
    const codex = models.filter((option) => option.provider === "codex");
    expect(codex).toMatchObject([
      { status: "ready", model: "", binding: { accountId: "system", accountLabel: "系统默认" } },
      {
        status: "ready", model: "team-model", binding: { kind: "cli", provider: "codex", accountId: "team", accountLabel: "Team account" },
        capabilities: { supportsEffort: true, supportedEfforts: ["low", "high"], supportsImages: true, supportsTools: true, resumeMode: "native" },
      },
      { status: "candidate", model: "", binding: { accountId: "personal", accountLabel: "Personal account" } },
    ]);
    expect(codex[0].binding).not.toHaveProperty("model");
    expect(models.find((option) => option.provider === "claude")).toMatchObject({
      status: "candidate", capabilities: { supportsEffort: false, supportedEfforts: [] },
    });
    expect(new Set(models.map((option) => option.id)).size).toBe(models.length);
    expect(models.some((option) => option.driver === "api" && option.provider === "gemini")).toBe(false);
  });

  it.each(["gemini", "opencode"] as const)("uses the installed %s CLI's system and managed accounts", async (provider) => {
    const { service, getSnapshot, get, findCli } = setup();
    const accounts = snapshot();
    accounts.providers[provider] = {
      provider, activeAccountId: "team", systemAuthenticated: true,
      accounts: [
        { provider, id: "team", label: "Team", authenticated: true, createdAt: checkedAt, profileDirName: "team" },
        { provider, id: "personal", label: "Personal", authenticated: false, createdAt: checkedAt, profileDirName: "personal" },
      ],
    };
    getSnapshot.mockResolvedValue(accounts);
    get.mockResolvedValue([{
      provider, id: "team-model", label: "Team model", isDefault: true, accountId: "team", supportedEfforts: ["high"],
    }]);
    const cli = (await service.list()).filter((option) => option.driver === provider);
    expect(cli).toMatchObject([
      { model: "", status: "ready", binding: { kind: "cli", provider, accountId: "system" } },
      { model: "team-model", status: "ready", binding: { kind: "cli", provider, accountId: "team" } },
      { model: "", status: "candidate", binding: { kind: "cli", provider, accountId: "personal" } },
    ]);
    for (const option of cli) {
      expect(option.capabilities).toEqual({
        supportsEffort: false, supportedEfforts: [], supportsImages: false, supportsTools: false, resumeMode: "local-jsonl",
      });
    }
    findCli.mockResolvedValue(undefined);
    expect((await service.list(true)).some((option) => option.driver === provider)).toBe(false);
  });

  it("does not retain a default-only AGY catalog after a transient discovery failure", async () => {
    const { service, get } = setup();
    get.mockResolvedValueOnce([{ provider: "antigravity", id: "", label: "Default", isDefault: true, supportedEfforts: [] }]);
    expect((await service.list()).find((option) => option.driver === "antigravity")?.model).toBe("");
    expect((await service.list()).find((option) => option.driver === "antigravity")?.model).toBe("agy-model");
  });

  it("preserves variants and refreshes discovery along with the daily cache", async () => {
    const { service, get, invalidate } = setup();
    const agy = (await get()).find((model) => model.provider === "antigravity")!;
    agy.variants = { high: "agy-model-high" };
    expect((await service.list()).find((option) => option.provider === "antigravity")?.variants).toEqual(agy.variants);
    await service.list(true);
    expect(invalidate).toHaveBeenCalledOnce();
  });

  it("offers installed Antigravity models under the system account and falls back when discovery is empty", async () => {
    const { service, get } = setup();
    expect((await service.list()).filter((option) => option.driver === "antigravity")).toMatchObject([{
      model: "agy-model", status: "ready", binding: { kind: "cli", provider: "antigravity", accountId: "system", accountLabel: "系统默认" },
      capabilities: { supportsEffort: true, supportedEfforts: ["auto", "high"], supportsImages: false, supportsTools: false, resumeMode: "local-jsonl" },
    }]);
    get.mockResolvedValue([]);
    expect((await service.list(true)).filter((option) => option.driver === "antigravity")).toMatchObject([{
      model: "", isDefault: true, status: "ready", binding: { kind: "cli", provider: "antigravity", accountId: "system" },
      capabilities: { supportsEffort: false, supportedEfforts: [] },
    }]);
  });

  it.each(["keychain", "environment"])("discovers Gemini API separately with a %s key", async (source) => {
    const { service, env, get, hasSecret, findCli } = setup();
    const { defaultModel, defaultBaseUrl, suggestedModels } = INLINE_AI_PROVIDER_META.gemini;
    get.mockResolvedValue([{
      provider: "gemini", id: defaultModel, label: "Gemini CLI model", isDefault: true, supportedEfforts: [],
    }]);
    if (source === "keychain") hasSecret.mockImplementation(async (id) => id === "gemini");
    else env.GEMINI_API_KEY = " configured ";
    const models = await service.list();
    const api = models.filter((option) => option.driver === "api" && option.provider === "gemini");
    expect(api.map(({ model }) => model)).toEqual(suggestedModels);
    expect(api[0]).toMatchObject({
      status: "ready", isDefault: true, providerLabel: "Gemini API", providerLabelEn: "Gemini API",
      binding: {
        kind: "api", provider: "gemini", endpointHost: "generativelanguage.googleapis.com",
        endpointFingerprint: createHash("sha256").update(defaultBaseUrl).digest("hex").slice(0, 16),
      },
    });
    expect(api[0].id).not.toBe(models.find((option) => option.driver === "gemini" && option.model === defaultModel)?.id);
    findCli.mockResolvedValue(undefined);
    expect((await service.list(true)).filter((option) => option.provider === "gemini")).toEqual(api);
  });

  it.skipIf(process.platform === "win32")("searches PATH and installation directories for executable files, using agy as the Antigravity name", async () => {
    const home = await mkdtemp(join(tmpdir(), "daily-chat-models-test-"));
    try {
      const path = join(home, "path");
      const local = join(home, ".local", "bin");
      await mkdir(join(path, "agy"), { recursive: true }); // An executable directory must not shadow the binary.
      await mkdir(local, { recursive: true });
      await writeFile(join(path, "gemini"), "", { mode: 0o700 });
      await writeFile(join(local, "agy"), "", { mode: 0o700 });
      const env = { HOME: home, PATH: path };
      expect(await findDailyChatCli("gemini", env)).toBe(join(path, "gemini"));
      expect(await findDailyChatCli("antigravity", env)).toBe(join(local, "agy"));
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("reports missing binaries as unavailable even for authenticated accounts and catalog fallbacks", async () => {
    const { service, findCli, get } = setup();
    findCli.mockResolvedValue(undefined);
    get.mockResolvedValueOnce([{ provider: "codex", id: "", label: "default", supportedEfforts: ["low"], catalogSource: "fallback" }]);
    const cli = (await service.list()).filter((option) => option.binding.kind === "cli");
    expect(cli).toHaveLength(4);
    expect(cli.every((option) => option.status === "unavailable" && option.unavailableReason?.includes("CLI"))).toBe(true);
  });

  it("checks Keychain first and uses the Inline AI environment variable for each API provider", async () => {
    const { service, env, hasSecret } = setup();
    const usedEnv = vi.fn(() => " env-key ");
    Object.defineProperty(env, "OPENAI_API_KEY", { get: usedEnv });
    env.DEEPSEEK_API_KEY = " deepseek-from-env ";
    env.OPENAI_COMPATIBLE_API_KEY = " custom-from-env ";
    const api = (await service.list()).filter((option) => option.driver === "api");
    expect(hasSecret.mock.calls.map(([id]) => id)).toEqual(["deepseek", "openai", "openai-compatible", "gemini"]);
    expect(usedEnv).not.toHaveBeenCalled();
    expect(api.every((option) => option.status === "ready")).toBe(true);
    expect(api.find((option) => option.provider === "deepseek")?.model).toBe(DEEPSEEK_DEFAULT_PLUGIN_MODEL);
    expect(api.filter((option) => option.provider === "openai").map((option) => option.model)).toEqual(["gpt-discovered", "gpt-configured", "gpt-4o-mini"]);
    expect(api.find((option) => option.provider === "custom")).toMatchObject({
      model: "custom-model", binding: {
        kind: "api", endpointHost: "api.example.test:7443",
        endpointFingerprint: createHash("sha256").update("https://api.example.test:7443/v1").digest("hex").slice(0, 16),
      },
      capabilities: { supportsEffort: false, supportedEfforts: [], supportsImages: true, supportsTools: false, resumeMode: "local-jsonl" },
    });
  });

  it("marks configured API models without a key and excludes a custom endpoint containing parameters", async () => {
    const { service, settings, hasSecret } = setup();
    settings.customBaseUrl = "https://example.test/v1?api_key=sensitive";
    hasSecret.mockRejectedValue(new Error("Keychain unavailable"));
    const models = await service.list();
    expect(models.find((option) => option.model === "gpt-configured")).toMatchObject({
      status: "unconfigured", unavailableReason: expect.stringContaining("OpenAI API 密钥"),
    });
    expect(models.some((option) => option.provider === "custom")).toBe(false);
    expect(JSON.stringify(models)).not.toContain("sensitive");
  });

  it("applies endpoint normalization once so a path prefix ending in chat/completions stays bound", async () => {
    const { service, settings } = setup();
    const baseUrl = "https://example.test/v1/chat/completions";
    settings.customBaseUrl = `${baseUrl}/chat/completions/`;
    const model = (await service.list()).find((option) => option.provider === "custom");
    expect(model?.binding).toMatchObject({
      endpointFingerprint: createHash("sha256").update(baseUrl).digest("hex").slice(0, 16),
    });
  });

  it("shares probes across repeated reads, refreshes on demand and invalidates detached pending work", async () => {
    const { service, get, getSnapshot, findCli, settings } = setup();
    const [first, second] = await Promise.all([service.list(), service.list()]);
    expect(first).toEqual(second);
    expect(get).toHaveBeenCalledTimes(1);
    expect(findCli.mock.calls.map(([provider]) => provider)).toEqual(["codex", "claude", "gemini", "antigravity", "opencode"]);
    first[0].label = "mutated by caller";
    expect((await service.list())[0].label).toBe(second[0].label);

    await Promise.all([service.list(true), service.list(true)]);
    expect(get).toHaveBeenCalledTimes(2);
    expect(getSnapshot).toHaveBeenLastCalledWith({ refresh: true, probeSystemCredentials: false });

    let resolveOld!: (models: BrainModelOption[]) => void;
    get.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    const old = service.list(true);
    settings.models.custom = "replacement";
    service.invalidate();
    const current = await service.list();
    resolveOld([]);
    expect((await old).find((option) => option.provider === "custom")?.model).toBe("custom-model");
    expect((await service.list()).find((option) => option.provider === "custom")?.model).toBe("replacement");
    expect(current.find((option) => option.provider === "custom")?.model).toBe("replacement");
    expect(get).toHaveBeenCalledTimes(4);
  });
});
