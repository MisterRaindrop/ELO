import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushCatalogCaches } from "../catalog-cache-file";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { brainProviderLabels, brainProviders, type BrainModelOption, type BrainProvider } from "../../shared/bot-contracts";
import {
  accountProviderIds, defaultProviderAccountPreferences,
  type AccountProviderId, type ProviderAccountLaunchEnv, type ProviderAccountsSnapshot, type ProviderAccountState,
} from "../../shared/provider-accounts";
import type { PluginModelCatalog, PluginModelCatalogRequest } from "../../shared/plugins/plugin-model-catalog";
import { DEEPSEEK_DEFAULT_PLUGIN_MODEL, defaultPluginModelSettings, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { BrainModelCatalogService, buildBrainModelCatalog, type BrainModelCatalogDeps } from "./BrainModelCatalog";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, access: vi.fn(actual.access) };
});

function option(provider: BrainProvider, id: string): BrainModelOption {
  return { provider, id, label: id, supportedEfforts: [] };
}

function settings(models: Partial<PluginModelSettings["models"]> = {}, customBaseUrl = ""): PluginModelSettings {
  return { ...defaultPluginModelSettings, models: { ...defaultPluginModelSettings.models, ...models }, customBaseUrl };
}

function accounts(overrides: Partial<Record<AccountProviderId, Partial<ProviderAccountState>>> = {}): ProviderAccountsSnapshot {
  return {
    providers: Object.fromEntries(accountProviderIds.map((provider) => [provider, {
      provider, activeAccountId: "system", systemAuthenticated: false, accounts: [], ...overrides[provider],
    }])) as ProviderAccountsSnapshot["providers"],
    preferences: { ...defaultProviderAccountPreferences }, checkedAt: "2026-11-30T00:00:00Z",
  };
}

function managed(provider: AccountProviderId, label: string) {
  return { id: `${provider}-account`, provider, label, createdAt: "2026-11-30T00:00:00Z", authenticated: true, profileDirName: provider };
}

function catalog(...ids: string[]): PluginModelCatalog {
  return { models: ids.map((id) => ({ id, label: `Label ${id}` })), status: "cached", fetchedAt: null };
}

describe("unified brain model catalog", () => {
  let directory: string;
  let deps: BrainModelCatalogDeps;
  const write = async (file: string, content: unknown) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "moshi-brain-catalog-"));
    const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    // Default CLI discovery must not find programs installed on the test machine.
    vi.mocked(access).mockImplementation((file, mode) => String(file).startsWith(`${directory}/`)
      ? actual.access(file, mode) : Promise.reject(new Error("outside test fixture")));
    deps = {
      loginEnv: async () => ({ HOME: directory, PATH: "" }),
      findCli: async () => undefined,
      readCodexModels: async () => [option("codex", "codex-model")],
      readClaudeModels: async () => [option("claude", "claude-model")],
      readAntigravityModels: async () => [option("antigravity", "gemini-4-neon-high")],
    };
  });
  afterEach(async () => { vi.restoreAllMocks(); await flushCatalogCaches(); await rm(directory, { recursive: true, force: true }); });

  it("aggregates all providers in contract order, independent of the selected API provider", async () => {
    const snapshot = accounts();
    for (const provider of ["codex", "claude", "gemini", "opencode"] as const) {
      const account = managed(provider, `${provider} work account`);
      snapshot.providers[provider] = { provider, activeAccountId: account.id, systemAuthenticated: false, accounts: [account] };
    }
    const resolveLaunchEnv = vi.fn(async () => ({ env: {}, unset: [] }));
    const getSnapshot = vi.fn(async () => snapshot);
    const get = vi.fn(async (request: PluginModelCatalogRequest) => catalog(request.provider === "deepseek" ? "deepseek-extra" : "gpt-4o", "gpt-4o"));
    const hasSecret = vi.fn(async () => true);
    const result = await buildBrainModelCatalog({ ...deps,
      findCli: async (name) => `/bin/${name}`,
      providerAccounts: { getSnapshot, resolveLaunchEnv },
      pluginModelSettings: () => settings({ deepseek: "my-deepseek", openai: "my-openai", custom: "my-custom" }, "https://models.example/v1/"),
      hasSecret, pluginModelCatalog: { get },
    });
    expect([...new Set(result.map((model) => model.provider))]).toEqual(brainProviders);
    for (const provider of brainProviders) {
      for (const model of result.filter((model) => model.provider === provider)) {
        expect(model).toMatchObject({ providerLabel: brainProviderLabels[provider].zh, providerLabelEn: brainProviderLabels[provider].en });
        if (provider === "deepseek" || provider === "openai" || provider === "custom") {
          expect(model).toMatchObject({ catalogSource: "api", supportedEfforts: [] });
          expect(model).not.toHaveProperty("accountId");
        } else if (provider === "antigravity") {
          expect(model).not.toHaveProperty("accountId");
          expect(model).not.toHaveProperty("accountLabel");
        } else {
          expect(model).toMatchObject({ accountId: `${provider}-account`, accountLabel: `${provider} work account` });
        }
      }
    }
    expect(result.find((model) => model.provider === "codex")).toMatchObject({ providerLabel: "Codex / GPT", catalogSource: "cli" });
    expect(result.find((model) => model.provider === "claude")).toMatchObject({ providerLabel: "Claude Code", catalogSource: "cli" });
    expect(result.filter((model) => model.provider === "deepseek").map((model) => model.id)).toEqual(["deepseek-extra", "gpt-4o", "my-deepseek", DEEPSEEK_DEFAULT_PLUGIN_MODEL]);
    expect(result.filter((model) => model.id === "gpt-4o").map((model) => model.provider)).toEqual(["deepseek", "openai", "custom"]);
    expect(getSnapshot).toHaveBeenCalledTimes(1);
    expect(getSnapshot).toHaveBeenCalledWith({ probeSystemCredentials: false });
    expect(resolveLaunchEnv.mock.calls).toEqual([["codex"], ["claude"], ["gemini"], ["opencode"]]);
    expect(hasSecret.mock.calls).toEqual([["deepseek"], ["openai"], ["openai-compatible"]]);
    expect(get.mock.calls.map(([request]) => request)).toEqual([
      { provider: "deepseek", refresh: false }, { provider: "openai", refresh: false },
      { provider: "custom", customBaseUrl: "https://models.example/v1", refresh: false },
    ]);
  });

  it("applies each active account's environment and removals without mutating the login environment", async () => {
    const base = { HOME: directory, CODEX_HOME: "/system/codex", CLAUDE_CONFIG_DIR: "/system/claude", CLAUDE_CODE_OAUTH_TOKEN: "inherited" };
    const codex = vi.fn(async (_env: NodeJS.ProcessEnv) => [option("codex", "one")]);
    const claude = vi.fn(async (_env: NodeJS.ProcessEnv) => [option("claude", "two")]);
    const find = vi.fn(async (name: string, _env: NodeJS.ProcessEnv) => name === "claude" ? "/bin/claude" : undefined);
    await buildBrainModelCatalog({ ...deps, loginEnv: async () => base, findCli: find, readCodexModels: codex, readClaudeModels: claude,
      providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async (provider): Promise<ProviderAccountLaunchEnv | undefined> => provider === "codex"
        ? { env: { CODEX_HOME: "/managed/codex" }, unset: [] }
        : provider === "claude" ? { env: { CLAUDE_CONFIG_DIR: "/managed/claude" }, unset: ["CLAUDE_CODE_OAUTH_TOKEN"] } : undefined },
    });
    expect(codex.mock.calls[0]?.[0]).toMatchObject({ CODEX_HOME: "/managed/codex", CLAUDE_CONFIG_DIR: "/system/claude" });
    expect(claude.mock.calls[0]?.[0]).toMatchObject({ CLAUDE_CONFIG_DIR: "/managed/claude", CODEX_HOME: "/system/codex" });
    expect(claude.mock.calls[0]?.[0]).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(find.mock.calls.find(([name]) => name === "claude")?.[1]).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(base).toEqual({ HOME: directory, CODEX_HOME: "/system/codex", CLAUDE_CONFIG_DIR: "/system/claude", CLAUDE_CODE_OAUTH_TOKEN: "inherited" });
  });

  it("keeps the system account label when the account service has no launch overrides", async () => {
    const result = await buildBrainModelCatalog({ ...deps, providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async () => undefined } });
    expect(result).toEqual([expect.objectContaining({ provider: "codex", accountId: "system", accountLabel: "系统默认" })]);
  });

  it("deduplicates within a provider, including configured and default API models", async () => {
    const result = await buildBrainModelCatalog({ ...deps,
      readCodexModels: async () => [option("codex", "same"), option("codex", "same")], hasSecret: async () => true,
      pluginModelSettings: () => settings({ deepseek: DEEPSEEK_DEFAULT_PLUGIN_MODEL, openai: "same", custom: "same" }, "http://localhost:11434/v1"),
      pluginModelCatalog: { get: async (request) => catalog(request.provider === "deepseek" ? DEEPSEEK_DEFAULT_PLUGIN_MODEL : "same", "same") },
    });
    expect(result.filter((model) => model.provider === "codex")).toHaveLength(1);
    expect(result.filter((model) => model.provider === "deepseek" && model.id === DEEPSEEK_DEFAULT_PLUGIN_MODEL)).toEqual([expect.objectContaining({ isDefault: true })]);
    expect(result.filter((model) => model.id === "same").map((model) => model.provider)).toEqual(["codex", "deepseek", "openai", "custom"]);
  });

  it("omits unconfigured optional providers when CLIs and keys are absent", async () => {
    const get = vi.fn();
    const result = await buildBrainModelCatalog({ ...deps, hasSecret: async () => false, pluginModelCatalog: { get },
      providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async () => undefined } });
    expect(result.map((model) => model.provider)).toEqual(["codex"]);
    expect(get).not.toHaveBeenCalled();
  });

  it("hides missing Gemini CLI even with an account and retains the OpenCode installation hint", async () => {
    const account = managed("opencode", "OpenCode team");
    const result = await buildBrainModelCatalog({ ...deps,
      providerAccounts: { getSnapshot: async () => accounts({ gemini: { systemAuthenticated: true },
        opencode: { activeAccountId: account.id, accounts: [{ ...account, authenticated: false }] } }), resolveLaunchEnv: async () => undefined },
    });
    expect(result.filter((model) => model.provider === "gemini")).toEqual([]);
    expect(result.filter((model) => model.provider === "opencode")).toEqual([expect.objectContaining({ id: "", accountLabel: "OpenCode team", unavailableReason: "请先安装 opencode CLI", supportedEfforts: [] })]);
  });

  it("offers Gemini curated defaults and an OpenCode default when their CLIs are installed", async () => {
    const result = await buildBrainModelCatalog({ ...deps, findCli: async (name) => `/bin/${name}` });
    expect(result.filter((model) => model.provider === "gemini").map((model) => model.id)).toEqual(["", "gemini-2.5-pro", "gemini-2.5-flash"]);
    expect(result.filter((model) => model.provider === "gemini").every((model) => model.supportedEfforts.length === 0)).toBe(true);
    expect(result.filter((model) => model.provider === "opencode")).toEqual([expect.objectContaining({ id: "", labelEn: "OpenCode (default)", isDefault: true, supportedEfforts: [] })]);
  });

  it("reads Gemini settings from the active profile instead of the system profile", async () => {
    await write(join(directory, ".gemini", "settings.json"), { model: { name: "system-gemini" } });
    const profile = join(directory, "gemini-profile");
    await write(join(profile, ".gemini", "settings.json"), { model: { name: "managed-gemini" } });
    const result = await buildBrainModelCatalog({ ...deps, findCli: async () => "/bin/cli",
      providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async (provider) => provider === "gemini" ? { env: { GEMINI_CLI_HOME: profile }, unset: [] } : undefined },
    });
    expect(result.filter((model) => model.provider === "gemini").map((model) => model.id)).toEqual(["", "managed-gemini"]);
    expect(result.find((model) => model.id === "managed-gemini")).toMatchObject({ catalogSource: "cli" });
  });

  it("reads OpenCode JSONC and explicit configuration overrides without damaging strings", async () => {
    const configDir = join(directory, "config");
    await write(join(configDir, "opencode", "opencode.jsonc"), '{\n // user choice\n "model": "vendor/model", /* comment */ "url": "https://example.com",\n}');
    const env: NodeJS.ProcessEnv = { HOME: directory, XDG_CONFIG_HOME: configDir };
    const options = () => buildBrainModelCatalog({ ...deps, loginEnv: async () => env, findCli: async () => "/bin/cli" });
    expect((await options()).filter((model) => model.provider === "opencode").map((model) => model.id)).toEqual(["", "vendor/model"]);
    env.OPENCODE_CONFIG = join(directory, "explicit.json");
    await write(env.OPENCODE_CONFIG, { model: "vendor/explicit" });
    expect((await options()).find((model) => model.id === "vendor/explicit")).toMatchObject({ provider: "opencode", catalogSource: "cli" });
    env.OPENCODE_CONFIG_CONTENT = '{"model":"vendor/content"}';
    expect((await options()).filter((model) => model.provider === "opencode").map((model) => model.id)).toEqual(["", "vendor/content"]);
  });

  it("shows configured API models without keys as unavailable and does not query their catalogs", async () => {
    const get = vi.fn();
    const result = await buildBrainModelCatalog({ ...deps, hasSecret: async () => false,
      pluginModelSettings: () => settings({ deepseek: "deepseek-configured", openai: "openai-configured", custom: "custom-configured" }, "https://models.example/v1"), pluginModelCatalog: { get } });
    expect(result.find((model) => model.id === "deepseek-configured")).toMatchObject({ unavailableReason: "尚未配置 DeepSeek API 密钥" });
    expect(result.find((model) => model.id === "openai-configured")).toMatchObject({ unavailableReason: "尚未配置 OpenAI API 密钥" });
    expect(result.find((model) => model.id === "custom-configured")).toMatchObject({ unavailableReason: "尚未配置 OpenAI 兼容接口的 API 密钥" });
    expect(get).not.toHaveBeenCalled();
  });

  it.each(["", "not a URL", "ftp://example.com/v1", "https://user:password@example.com", "https://example.com?key=abc"])("omits custom API models for invalid/unset endpoint %s", async (endpoint) => {
    const get = vi.fn(async () => catalog("custom-model"));
    const result = await buildBrainModelCatalog({ ...deps, hasSecret: async () => true,
      pluginModelSettings: () => settings({ custom: "configured" }, endpoint), pluginModelCatalog: { get } });
    expect(result.some((model) => model.provider === "custom")).toBe(false);
    expect(get.mock.calls.some(([request]: [PluginModelCatalogRequest?]) => request?.provider === "custom")).toBe(false);
  });

  it("keeps API configured/default models when cached discovery throws or is not supplied", async () => {
    const failing = { get: async () => { throw new Error("catalog failure"); } };
    for (const pluginModelCatalog of [failing, undefined]) {
      const result = await buildBrainModelCatalog({ ...deps, hasSecret: async () => true, pluginModelCatalog,
        pluginModelSettings: () => settings({ deepseek: "my-deepseek", custom: "custom-model" }, "http://127.0.0.1:8080/v1") });
      expect(result.filter((model) => model.provider === "deepseek").map((model) => model.id)).toEqual(["my-deepseek", DEEPSEEK_DEFAULT_PLUGIN_MODEL]);
      expect(result.find((model) => model.provider === "openai")).toMatchObject({ id: "gpt-4o-mini", isDefault: true, catalogSource: "api" });
      expect(result.find((model) => model.provider === "custom")).toMatchObject({ id: "custom-model", isDefault: true });
      expect(result.every((model) => !model.unavailableReason)).toBe(true);
    }
  });

  it("isolates account-resolution, CLI-probe, model-reader and Keychain failures per provider", async () => {
    const result = await buildBrainModelCatalog({ ...deps,
      providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async (provider) => {
        if (provider === "gemini") throw new Error("bad profile");
        return undefined;
      } },
      readCodexModels: async () => { throw new Error("bad cache"); },
      findCli: async (name) => { if (name === "opencode") throw new Error("probe error"); return "/bin/cli"; },
      readClaudeModels: async () => { throw new Error("bad catalog"); },
      hasSecret: async (id) => { if (id === "deepseek") throw new Error("Keychain error"); return true; },
    });
    expect([...new Set(result.map((model) => model.provider))]).toEqual(["codex", "claude", "antigravity", "openai"]);
    expect(result.find((model) => model.provider === "codex")).toMatchObject({ id: "", catalogSource: "fallback" });
    expect(result.filter((model) => model.provider === "claude").map((model) => model.id)).toEqual(["", "opus", "sonnet", "haiku"]);
    expect(result.filter((model) => model.provider === "claude").every((model) => model.catalogSource === "fallback")).toBe(true);
  });

  it("still provides models if login environment, account snapshot and settings reads fail", async () => {
    const result = await buildBrainModelCatalog({ ...deps,
      loginEnv: async () => { throw new Error("shell failed"); },
      providerAccounts: { getSnapshot: async () => { throw new Error("snapshot failed"); }, resolveLaunchEnv: async () => undefined },
      pluginModelSettings: () => { throw new Error("settings failed"); }, hasSecret: async (id) => id === "openai",
    });
    expect(result.map((model) => model.provider)).toEqual(["codex", "openai"]);
    expect(result[0]).not.toHaveProperty("accountId");
  });

  it("reads Codex's active cache, reasoning levels and top-level configured model", async () => {
    const codexHome = join(directory, "active-codex");
    await write(join(codexHome, "config.toml"), 'model = "current"\n[profiles.other]\nmodel = "wrong"');
    await write(join(codexHome, "models_cache.json"), { models: [
      { slug: "other", displayName: "Other Model", supported_reasoning_levels: ["low", "invalid", { effort: "high" }] },
      { slug: "current", display_name: "Current Model", supported_reasoning_levels: [{ effort: "xhigh" }, { effort: "max" }] },
      { slug: "current", display_name: "Duplicate" }, { display_name: "Missing id" },
    ] });
    const result = await buildBrainModelCatalog({ ...deps, readCodexModels: undefined,
      providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async (provider) => provider === "codex" ? { env: { CODEX_HOME: codexHome }, unset: [] } : undefined } });
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({ id: "current", label: "Current Model", isDefault: true, supportedEfforts: ["xhigh", "max"], catalogSource: "cli" });
    expect(result[1]).toMatchObject({ id: "other", supportedEfforts: ["low", "high"] });
  });

  it("reads Codex cache without config and preserves configured models without usable cache", async () => {
    const codexHome = join(directory, ".codex");
    const options = () => buildBrainModelCatalog({ ...deps, readCodexModels: undefined });
    expect(await options()).toEqual([expect.objectContaining({ id: "", catalogSource: "fallback" })]);
    await write(join(codexHome, "models_cache.json"), { models: [{ slug: "cached" }] });
    expect((await options()).map((model) => model.id)).toEqual(["", "cached"]);
    await write(join(codexHome, "config.toml"), 'model = "configured-only"');
    expect((await options()).map((model) => model.id)).toEqual(["configured-only", "cached"]);
    await write(join(codexHome, "models_cache.json"), "invalid JSON");
    expect(await options()).toEqual([expect.objectContaining({ id: "configured-only", isDefault: true, catalogSource: "cli" })]);
  });

  it("uses the newest usable Claude account catalog and preserves fallback alias sources", async () => {
    const claudeHome = join(directory, "active-claude");
    const cache = join(claudeHome, "cache", "model-catalog");
    const cached = (id: string, fetchedAt: number) => ({ fetchedAt, catalog: { state: { model: id }, config: { models: [{ id, name: id, thinking: { effort_options: [{ id: "max" }, { id: "invalid" }] } }] } } });
    await write(join(cache, "old.json"), cached("Old", 1));
    await write(join(cache, "new.json"), cached("Newest", 2));
    await write(join(cache, "invalid.json"), "broken JSON");
    await write(join(cache, "malformed.json"), { fetchedAt: 4, catalog: { config: { models: "bad" } } });
    const result = await buildBrainModelCatalog({ ...deps, readClaudeModels: undefined, findCli: async () => "/bin/cli",
      providerAccounts: { getSnapshot: async () => accounts(), resolveLaunchEnv: async (provider) => provider === "claude" ? { env: { CLAUDE_CONFIG_DIR: claudeHome }, unset: [] } : undefined } });
    const claude = result.filter((model) => model.provider === "claude");
    expect(claude.map((model) => model.id)).toEqual(["", "Newest", "opus", "sonnet", "haiku"]);
    expect(claude[0]).toMatchObject({ label: "Claude Newest（默认）", isDefault: true, catalogSource: "cli" });
    expect(claude[1]).toMatchObject({ supportedEfforts: ["max"], catalogSource: "cli" });
    expect(claude.slice(2).every((model) => model.catalogSource === "fallback")).toBe(true);
  });

  it.skipIf(process.platform === "win32")("falls back to Claude aliases with no cache and skips Claude when its CLI is absent", async () => {
    const result = await buildBrainModelCatalog({ ...deps, readClaudeModels: undefined, findCli: async () => "/bin/cli" });
    expect(result.filter((model) => model.provider === "claude").map((model) => model.id)).toEqual(["", "opus", "sonnet", "haiku"]);
    expect(result.find((model) => model.id === "sonnet")).toMatchObject({ supportedEfforts: ["low", "medium", "high"], catalogSource: "fallback" });
    expect(result.find((model) => model.id === "opus")).toMatchObject({ supportedEfforts: ["low", "medium", "high", "max"], catalogSource: "fallback" });
    expect(result.find((model) => model.id === "haiku")).toMatchObject({ supportedEfforts: ["low", "medium", "high"], catalogSource: "fallback" });
    const reader = vi.fn(async () => [option("claude", "should-not-read")]);
    await buildBrainModelCatalog({ ...deps, readClaudeModels: reader });
    expect(reader).not.toHaveBeenCalled();
  });

  describe.skipIf(process.platform === "win32")("POSIX executable CLI path discovery", () => {
    it.each(["path", ".local/bin", ".opencode/bin", ".npm-global/bin"])("finds an executable CLI in %s", async (location) => {
      const bin = join(directory, location);
      await write(join(bin, "gemini"), "#!/bin/sh\nexit 0\n");
      await chmod(join(bin, "gemini"), 0o700);
      const result = await buildBrainModelCatalog({ ...deps, findCli: undefined,
        loginEnv: async () => ({ HOME: directory, PATH: location === "path" ? bin : "" }) });
      expect(result.some((model) => model.provider === "gemini")).toBe(true);
    });
  });

  it.skipIf(process.platform === "win32")("does not mistake non-executable files or executable directories for a CLI", async () => {
    const bin = join(directory, "bin");
    await write(join(bin, "gemini"), "not executable");
    await chmod(join(bin, "gemini"), 0o600);
    await mkdir(join(bin, "opencode"));
    const snapshot = accounts({ gemini: { systemAuthenticated: true }, opencode: { systemAuthenticated: true } });
    const result = await buildBrainModelCatalog({ ...deps, findCli: undefined, loginEnv: async () => ({ HOME: directory, PATH: bin }),
      providerAccounts: { getSnapshot: async () => snapshot, resolveLaunchEnv: async () => undefined } });
    expect(result.some((model) => model.provider === "gemini")).toBe(false);
    expect(result.find((model) => model.provider === "opencode")?.unavailableReason).toContain("安装");
  });

  it("rebuilds the service catalog after configuration changes", async () => {
    let configured = "first";
    const service = new BrainModelCatalogService({ ...deps, hasSecret: async () => true, pluginModelSettings: () => settings({ openai: configured }) });
    expect((await service.get()).find((model) => model.provider === "openai")?.id).toBe("first");
    configured = "second";
    expect((await service.get()).find((model) => model.provider === "openai")?.id).toBe("second");
  });

  const agyOptions = (result: BrainModelOption[]) => result.filter((model) => model.provider === "antigravity");

  describe("service snapshots", () => {
    function fixture() {
      const finish: ((rows: BrainModelOption[]) => void)[] = [];
      const readAntigravityModels = vi.fn(() => new Promise<BrainModelOption[]>((resolve) => finish.push(resolve)));
      const findCli = vi.fn(async (name: string) => `/bin/${name}`);
      const hasSecret = vi.fn(async () => false);
      const onUpdated = vi.fn();
      const clock = { value: 100 };
      const options = { ...deps, readAntigravityModels, findCli, hasSecret, now: () => clock.value, onUpdated };
      return { options, finish, readAntigravityModels, findCli, hasSecret, onUpdated, clock };
    }
    const ids = (rows: BrainModelOption[]) => agyOptions(rows).map((row) => row.id);

    it("returns local models while cold discovery is unresolved, coalesces requests, and pushes only material changes", async () => {
      const { options, finish, findCli, hasSecret, readAntigravityModels, onUpdated, clock } = fixture();
      const service = new BrainModelCatalogService({ ...options, nonBlockingAntigravity: true });
      const [first, second] = await Promise.all([service.get(), service.get()]);
      expect(first.map((row) => row.id)).toEqual(expect.arrayContaining(["codex-model", "claude-model"]));
      expect(ids(first)).toEqual([""]);
      expect(second).toEqual(first);
      first[0].supportedEfforts.push("max");
      expect((await service.get())[0].supportedEfforts).toEqual([]);
      expect(findCli).toHaveBeenCalledTimes(4);
      expect(hasSecret).toHaveBeenCalledTimes(2);
      expect(readAntigravityModels).toHaveBeenCalledOnce();
      expect(onUpdated).not.toHaveBeenCalled();
      expect((await service.mobileOptions()).filter((row) => row.discoveryPending)).toMatchObject([
        { provider: "antigravity", id: "" },
      ]);
      expect(JSON.stringify(await service.get())).not.toContain("discoveryPending");
      finish[0]([option("antigravity", "neon")]);
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
      expect((await service.mobileOptions()).some((row) => row.discoveryPending)).toBe(false);
      expect(ids(onUpdated.mock.calls[0][0])).toEqual(["", "neon"]);
      expect(ids(await service.get())).toEqual(["", "neon"]);
      expect(findCli).toHaveBeenCalledTimes(4);
      clock.value += 15_000;
      await service.get();
      expect(findCli).toHaveBeenCalledTimes(8);
      expect(readAntigravityModels).toHaveBeenCalledOnce();
      clock.value += 10 * 60_000;
      expect(ids(await service.get())).toEqual(["", "neon"]);
      expect(ids(await service.get({ refresh: true }))).toEqual(["", "neon"]);
      expect(readAntigravityModels).toHaveBeenCalledTimes(2);
      finish[1]([option("antigravity", "neon")]);
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
      await new Promise((resolve) => setImmediate(resolve));
      service.invalidate();
      expect(ids(await service.get())).toEqual(["", "neon"]);
      expect(readAntigravityModels).toHaveBeenCalledTimes(3);
      finish[2]([option("antigravity", "carbon")]);
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(2));
      expect(ids(await service.get())).toEqual(["", "carbon"]);
      expect(ids(await service.get({ refresh: true }))).toEqual(["", "carbon"]);
      expect(readAntigravityModels).toHaveBeenCalledTimes(4);
      finish[3]([]);
      expect(ids(await service.get())).toEqual(["", "carbon"]);
    }, 3000);

    it("prewarms, persists per executable, restores fresh and stale entries, and tolerates failed probes", async () => {
      const { options, clock, readAntigravityModels, finish, onUpdated } = fixture();
      const cacheFile = join(directory, "catalog.json");
      await write(cacheFile, "{bad");
      const first = new BrainModelCatalogService({ ...options, cacheFile, onUpdated: undefined });
      await first.warmup();
      expect(ids(await first.get())).toEqual([""]);
      finish[0]([option("antigravity", "cached")]);
      await vi.waitFor(async () => {
        const saved = JSON.parse(await readFile(cacheFile, "utf8"));
        expect(saved).toMatchObject({ version: 1, updatedAt: 100 });
        expect(Object.values(saved.antigravityByExecutable)).toMatchObject([{ fetchedAt: 100, models: [{ id: "cached" }] }]);
        expect(JSON.stringify(saved)).not.toContain("/bin/agy");
        expect(ids(saved.catalog)).toEqual(["", "cached"]);
      });
      const second = new BrainModelCatalogService({ ...options, cacheFile });
      expect(ids(await second.get())).toEqual(["", "cached"]);
      expect(readAntigravityModels).toHaveBeenCalledOnce();
      clock.value += 600_000;
      const third = new BrainModelCatalogService({ ...options, cacheFile });
      expect(ids(await third.get())).toEqual(["", "cached"]);
      expect(readAntigravityModels).toHaveBeenCalledTimes(2);
      finish[1]([option("antigravity", "fresh")]);
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
      await vi.waitFor(async () => expect(ids(JSON.parse(await readFile(cacheFile, "utf8")).catalog)).toEqual(["", "fresh"]));
      const offline = new BrainModelCatalogService({ ...options, cacheFile, readAntigravityModels: async () => { throw Error("offline"); } });
      offline.invalidate();
      expect(ids(await offline.get())).toEqual(["", "fresh"]);
      // Reopening after a failed forced check keeps the old rows but retries immediately.
      expect(ids(await new BrainModelCatalogService({ ...options, cacheFile }).get())).toEqual(["", "fresh"]);
      expect(readAntigravityModels).toHaveBeenCalledTimes(3);
      expect(ids(await new BrainModelCatalogService(options).get())).toEqual([""]);
      const moved = new BrainModelCatalogService({ ...options, cacheFile, findCli: async (name) => `/other/${name}` });
      expect(ids(await moved.get())).toEqual([""]);
      await vi.waitFor(async () => expect(ids(JSON.parse(await readFile(cacheFile, "utf8")).catalog)).toEqual([""]));
    }, 3000);

    it.each([true, false])("detaches an invalidated probe even when the old one finishes first=%s", async (oldFirst) => {
      const { options, finish, onUpdated } = fixture();
      const cacheFile = join(directory, "generation.json");
      const service = new BrainModelCatalogService({ ...options, cacheFile });
      await service.get();
      service.invalidate();
      await service.warmup();
      expect(finish).toHaveLength(2);
      if (oldFirst) {
        finish[0]([option("antigravity", "obsolete")]);
        await new Promise((resolve) => setImmediate(resolve));
        expect(ids(await service.get())).toEqual([""]);
        expect(finish).toHaveLength(2);
      }
      finish[1]([option("antigravity", "current")]);
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce());
      if (!oldFirst) finish[0]([option("antigravity", "obsolete")]);
      await new Promise((resolve) => setImmediate(resolve));
      expect(ids(await service.get())).toEqual(["", "current"]);
      await flushCatalogCaches();
      expect(await readFile(cacheFile, "utf8")).not.toContain("obsolete");
      expect(ids(await new BrainModelCatalogService({ ...options, cacheFile }).get())).toEqual(["", "current"]);
    });

    it("rejects credential-bearing CLI rows before they reach a push or disk", async () => {
      const { options, finish, onUpdated } = fixture();
      const cacheFile = join(directory, "private.json");
      const service = new BrainModelCatalogService({ ...options, cacheFile,
        readCodexModels: async () => [{ ...option("codex", "invalid"), env: { TOKEN: "private" } }],
      });
      expect(await service.get()).not.toContainEqual(expect.objectContaining({ id: "invalid" }));
      finish[0]([{ ...option("antigravity", "unsafe"), label: "API_KEY=private" }]);
      await new Promise((resolve) => setImmediate(resolve));
      await flushCatalogCaches();
      expect(await readFile(cacheFile, "utf8")).not.toMatch(/private|unsafe|TOKEN/u);
      expect(onUpdated).not.toHaveBeenCalled();
    });

    it("keeps a late configuration read from replacing a newer one", async () => {
      let release!: () => void;
      const loginEnv = vi.fn(deps.loginEnv!).mockImplementationOnce(() => new Promise((resolve) => {
        release = () => resolve({ HOME: directory });
      }));
      let configured = "before";
      const get = vi.fn(async (): Promise<PluginModelCatalog> => ({ models: [], fetchedAt: null, status: "unavailable" }));
      const service = new BrainModelCatalogService({ ...deps, loginEnv, hasSecret: async () => true, pluginModelCatalog: { get },
        pluginModelSettings: () => settings({ openai: configured }, `https://${configured}.example/v1`) });
      const old = service.get();
      configured = "after";
      const latest = await service.get();
      release();
      expect(await old).toEqual(latest);
      expect(latest.find((row) => row.provider === "openai")?.id).toBe("after");
      expect(await service.get()).toEqual(latest);
      expect(loginEnv).toHaveBeenCalledTimes(2);
      expect(get).toHaveBeenCalledWith(expect.objectContaining({ customBaseUrl: "https://after.example/v1" }));
      expect(get).not.toHaveBeenCalledWith(expect.objectContaining({ customBaseUrl: "https://before.example/v1" }));
    });
  });

  async function agyFixture(script: string, location = ".local/bin") {
    const executable = join(directory, location, "agy");
    await write(executable, `#!${process.execPath}\n${script}`);
    await chmod(executable, 0o700);
    return { executable, catalog: () => buildBrainModelCatalog({ ...deps, findCli: undefined, readAntigravityModels: undefined,
      loginEnv: async () => ({ HOME: directory, PATH: location === "path" ? dirname(executable) : "", NO_PROXY: "internal" }) }) };
  }

  it.skipIf(process.platform === "win32")("discovers AGY by its executable name and emits its default and deduplicated model choices", async () => {
    const base = { HOME: directory, PATH: "fixture-path" };
    const findCli = vi.fn(async (name: string) => name === "agy" ? "/test/agy" : undefined);
    const readAntigravityModels = vi.fn(async (_env: NodeJS.ProcessEnv) => [
      option("antigravity", "neon"),
      option("antigravity", "neon"),
      { ...option("antigravity", "opus"), supportedEfforts: ["high" as const] },
      { ...option("antigravity", "gemini-4-neon-xhigh"), supportedEfforts: ["low" as const] },
      { ...option("antigravity", "orchestrator-neon"), supportedEfforts: ["low" as const] },
    ]);
    const result = agyOptions(await buildBrainModelCatalog({ ...deps, loginEnv: async () => base, findCli, readAntigravityModels }));
    expect(result.map((model) => model.id)).toEqual(["", "neon", "opus", "gemini-4-neon-xhigh", "orchestrator-neon"]);
    expect(result[0]).toMatchObject({ label: "Antigravity（默认）", labelEn: "Antigravity (default)", isDefault: true, supportedEfforts: [] });
    for (const model of result) {
      expect(model).toMatchObject({ providerLabel: "Antigravity (AGY)", providerLabelEn: "Antigravity (AGY)", catalogSource: "cli", supportedEfforts: model.id === "opus" ? ["high"] : [] });
    }
    expect(findCli.mock.calls.some(([name]) => name === "antigravity")).toBe(false);
    expect(readAntigravityModels).toHaveBeenCalledWith(base);
    expect(base).toEqual({ HOME: directory, PATH: "fixture-path" });
  });

  it("does not read AGY models when agy is absent", async () => {
    const readAntigravityModels = vi.fn(async () => []);
    expect(agyOptions(await buildBrainModelCatalog({ ...deps, readAntigravityModels }))).toEqual([]);
    expect(readAntigravityModels).not.toHaveBeenCalled();
  });

  describe.skipIf(process.platform === "win32")("POSIX agy TSV discovery", () => {
    it.each(["path", ".local/bin", ".opencode/bin", ".npm-global/bin"])("reads real TSV output from agy models in %s", async (location) => {
      const output = "Fetching available models...\r\ngemini-4-neon-high\tGemini 4 Neon (High)\r\nclaude-opus-5-5-high\tClaude Opus 5.5 (High)\n\ninvalid status\n\tMissing ID\nmissing-label\t\ninvalid id\tBad\nextra\tExtra\tColumn\n";
      const { catalog } = await agyFixture(`if (process.argv.slice(2).join(' ') !== 'models') process.exit(1); console.log(${JSON.stringify(output)});`, location);
      const result = agyOptions(await catalog());
      expect(result.every((row) => row.supportedEfforts.length === 0)).toBe(true);
      expect(result.map(({ id, label }) => ({ id, label }))).toEqual([
        { id: "", label: "Antigravity（默认）" }, { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" }, { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
      ]);
    });
  });

  it("groups the 23 AGY 1.6.4 rows in CLI order with canonical tier order", async () => {
    const output = `gemini-4-neon-high	Gemini Neon (High)
gemini-4-neon-xhigh	Gemini Neon (Extra)
gemini-4-neon-medium	Gemini Neon (Medium)
gemini-4-neon-low	Gemini Neon (Low)
gemini-4-carbon-medium	Gemini Carbon (Medium)
gemini-4-carbon-high	Gemini Carbon (High)
gemini-4-carbon-low	Gemini Carbon (Low)
gemini-helium-high	Gemini Helium (High)
gemini-helium-low	Gemini Helium (Low)
gemini-helium-medium	Gemini Helium (Medium)
gemini-helium-xhigh	Gemini Helium (XHigh)
gemini-4-hydrogen-low	Gemini Hydrogen (Low)
gemini-4-hydrogen-medium	Gemini Hydrogen (Medium)
gemini-4-hydrogen-high	Gemini Hydrogen (High)
gemini-4-hydrogen-xhigh	Gemini Hydrogen (Extra)
gemini-pro-orchestrator-neon	Gemini Pro Orchestrator Neon
gemini-pro-orchestrator	Gemini Pro Orchestrator
claude-opus-5-5-low	Claude Opus 5.5 (Low)
claude-opus-5-5-medium	Claude Opus 5.5 (Medium)
claude-opus-5-5-high	Claude Opus 5.5 (High)
claude-sonnet-5-5-low	Claude Sonnet 5.5 (Low)
claude-sonnet-5-5-medium	Claude Sonnet 5.5 (Medium)
claude-sonnet-5-5-high	Claude Sonnet 5.5 (High)`;
    const { catalog } = await agyFixture(`console.log(${JSON.stringify(output)})`);
    const rows = agyOptions(await catalog());
    const three = ["low", "medium", "high"];
    const four = [...three, "xhigh"];
    expect(rows.map(({ id, supportedEfforts }) => [id, supportedEfforts])).toEqual([
      ["", []], ["gemini-4-neon", four], ["gemini-4-carbon", three], ["gemini-helium", four],
      ["gemini-4-hydrogen", four], ["gemini-pro-orchestrator-neon", []], ["gemini-pro-orchestrator", []],
      ["claude-opus-5-5", three], ["claude-sonnet-5-5", three],
    ]);
    expect(rows[1]).toMatchObject({ label: "Gemini Neon", catalogSource: "cli", variants: {
      low: "gemini-4-neon-low", medium: "gemini-4-neon-medium", high: "gemini-4-neon-high", xhigh: "gemini-4-neon-xhigh",
    } });
    expect(rows[7].label).toBe("Claude Opus 5.5");
  });

  it("rejects singleton, mismatched, inconsistent, colliding and duplicate tiers", async () => {
    const lines = [
      "solo-high\tSolo (High)", "dated-20260101\tDated", "fast-high-speed\tFast (High)",
      "bad-high\tBad (Low)", "bad-medium\tBad (Medium)", "base\tBase", "base-low\tBase (Low)", "base-high\tBase (High)",
      "dup-low\tDup (Low)", "dup-high\tDup (High)", "dup-high\tOther (High)",
      "different-low\tOne (Low)", "different-high\tTwo (High)",
    ];
    const { catalog } = await agyFixture(`console.log(${JSON.stringify(lines.join("\n"))})`);
    const rows = agyOptions(await catalog()).slice(1);
    expect(rows.map((row) => row.id)).toEqual([...new Set(lines.map((line) => line.split("\t")[0]))]);
    expect(rows.every((row) => !row.variants && !row.supportedEfforts.length)).toBe(true);
  });

  it.each(["", "Fetching...\nbad id\tBad"])("retries invalid discovery %j", async (output) => {
    const { executable, catalog } = await agyFixture(`console.log(${JSON.stringify(output)})`);
    expect(agyOptions(await catalog())).toHaveLength(1);
    await write(executable, `#!${process.execPath}\nconsole.log('ok\\tOK');`);
    expect(agyOptions(await catalog()).map((row) => row.id)).toEqual(["", "ok"]);
  });

  it.skipIf(process.platform === "win32")("caches AGY discovery for five minutes per executable, including concurrent reads", async () => {
    const log = join(directory, "models-calls");
    const script = (id: string) => `require('node:fs').appendFileSync(${JSON.stringify(log)}, 'call\\n'); console.log(${JSON.stringify(`${id}\t${id}`)});`;
    const first = await agyFixture(script("first"));
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const [one, two] = await Promise.all([first.catalog(), first.catalog()]);
    expect(agyOptions(one).map((model) => model.id)).toEqual(["", "first"]);
    expect(agyOptions(two)).toEqual(agyOptions(one));
    await write(first.executable, `#!${process.execPath}\n${script("updated")}`);
    expect(agyOptions(await first.catalog()).map((model) => model.id)).toEqual(["", "first"]);
    expect(await readFile(log, "utf8")).toBe("call\n");
    const second = await agyFixture(script("second"), ".opencode/bin");
    await rm(first.executable);
    expect(agyOptions(await second.catalog()).map((model) => model.id)).toEqual(["", "second"]);
    await write(first.executable, `#!${process.execPath}\n${script("updated")}`);
    await chmod(first.executable, 0o700);
    clock.mockReturnValue(now + 5 * 60_000 + 1);
    expect(agyOptions(await first.catalog()).map((model) => model.id)).toEqual(["", "updated"]);
    expect(await readFile(log, "utf8")).toBe("call\ncall\ncall\n");
  });

  it.each(["throw", "empty"])("keeps the AGY default when the injected model reader returns %s", async (kind) => {
    const result = await buildBrainModelCatalog({ ...deps, findCli: async (name) => name === "agy" ? "/test/agy" : undefined,
      readAntigravityModels: async () => { if (kind === "throw") throw new Error("unavailable"); return []; } });
    expect(agyOptions(result)).toEqual([expect.objectContaining({ id: "", isDefault: true, catalogSource: "cli" })]);
  });

  it.skipIf(process.platform === "win32")("keeps the AGY default after a CLI failure and retries discovery after recovery", async () => {
    const { executable, catalog } = await agyFixture('console.error("private-token"); process.exit(7);');
    expect(agyOptions(await catalog())).toEqual([expect.objectContaining({ id: "", isDefault: true })]);
    await write(executable, `#!${process.execPath}\nconsole.log('recovered\\tRecovered');`);
    expect(agyOptions(await catalog()).map((model) => model.id)).toEqual(["", "recovered"]);
  });

  it.skipIf(process.platform === "win32")("times out AGY model discovery and keeps its default selectable", async () => {
    const executable = join(directory, ".local/bin", "agy");
    await write(executable, `#!${process.execPath}\nsetInterval(() => {}, 1000);`);
    await chmod(executable, 0o700);
    const result = await buildBrainModelCatalog({
      ...deps,
      findCli: undefined,
      readAntigravityModels: undefined,
      antigravityTimeoutMs: 200,
      loginEnv: async () => ({ HOME: directory, PATH: "", NO_PROXY: "internal" }),
    });
    expect(agyOptions(result)).toEqual([expect.objectContaining({ id: "", isDefault: true, catalogSource: "cli" })]);
  }, 5_000);
});
