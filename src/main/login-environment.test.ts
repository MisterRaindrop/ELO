import { delimiter } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  currentAiProxySettings,
  currentNetworkProxySettings,
  currentProxyKey,
  currentProxyOverride,
  mergeEnvironment,
  parseLoginEnvironment,
  quotaCliEnvironment,
  resolveQuotaFetchContext,
  setAiProxySettings,
  setNetworkProxySettings,
} from "./login-environment";
import { getAiHttpClient, getMainHttpClient, setAiHttpClient, setMainHttpClient, type MainHttpClient } from "./network/http-client";

describe("login shell environment", () => {
  it("reads only the wanted variables after the marker, ignoring what rc files print", () => {
    const output = "Welcome!\n__MOSHI_LOGIN_ENV__PATH=/Users/me/.nvm/bin:/usr/bin\0https_proxy=http://p:1080\0SECRET_TOKEN=x\0CODEX_HOME=/Users/me/.codex-work\0CLAUDE_CONFIG_DIR=/Users/me/.claude-work\0CLAUDE_SECURESTORAGE_CONFIG_DIR=/Users/me/.claude-secure\0CLAUDE_CODE_OAUTH_TOKEN=oauth-shell-token\0";
    expect(parseLoginEnvironment(output)).toEqual({
      PATH: "/Users/me/.nvm/bin:/usr/bin",
      https_proxy: "http://p:1080",
      CODEX_HOME: "/Users/me/.codex-work",
      CLAUDE_CONFIG_DIR: "/Users/me/.claude-work",
      CLAUDE_SECURESTORAGE_CONFIG_DIR: "/Users/me/.claude-secure",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-shell-token",
    });
    expect(parseLoginEnvironment("no marker")).toEqual({});
  });

  it("recovers OpenCode quota sources without adding them to shared login overrides", () => {
    const output = "__MOSHI_LOGIN_ENV__PATH=/bin\0OPENCODE_AUTH_CONTENT={}\0OPENCODE_API_KEY=fixture\0"
      + "OPENCODE_DB=work.db\0XDG_DATA_HOME=/custom/data\0UNRELATED_SECRET=ignore\0";
    expect(parseLoginEnvironment(output)).toEqual({ PATH: "/bin" });
    expect(parseLoginEnvironment(output, "opencode")).toEqual({
      OPENCODE_AUTH_CONTENT: "{}", OPENCODE_API_KEY: "fixture", OPENCODE_DB: "work.db", XDG_DATA_HOME: "/custom/data",
    });
  });

  it("fills gaps from the login shell, keeps Moshi's own values, and never passes the tmux pane on", () => {
    const env = mergeEnvironment(
      { PATH: ["/usr/bin", "/bin"].join(delimiter), https_proxy: "http://own:1", TMUX: "/tmp/tmux-501/default,1,0", TMUX_PANE: "%3" },
      { PATH: ["/Users/me/.local/bin", "/usr/bin"].join(delimiter), https_proxy: "http://login:2", http_proxy: "http://login:2" },
    );
    expect(env.PATH).toBe(["/usr/bin", "/bin", "/Users/me/.local/bin", "/opt/homebrew/bin", "/usr/local/bin"].join(delimiter));
    expect(env.https_proxy).toBe("http://own:1");
    expect(env.http_proxy).toBe("http://login:2");
    expect(env.TMUX).toBeUndefined();
    expect(env.TMUX_PANE).toBeUndefined();
  });

  it("restores Anthropic endpoint and authentication from the shell, preserving inherited values", () => {
    const login = parseLoginEnvironment("__MOSHI_LOGIN_ENV__ANTHROPIC_BASE_URL=https://shell.example/v1\0ANTHROPIC_AUTH_TOKEN=shell-auth\0ANTHROPIC_API_KEY=shell-key\0UNRELATED_SECRET=ignore\0");
    expect(login).toEqual({ ANTHROPIC_BASE_URL: "https://shell.example/v1", ANTHROPIC_AUTH_TOKEN: "shell-auth", ANTHROPIC_API_KEY: "shell-key" });
    expect(mergeEnvironment({}, login)).toMatchObject(login);
    expect(mergeEnvironment({ ANTHROPIC_BASE_URL: "https://own.example", ANTHROPIC_AUTH_TOKEN: "own-auth", ANTHROPIC_API_KEY: "own-key" }, login))
      .toMatchObject({ ANTHROPIC_BASE_URL: "https://own.example", ANTHROPIC_AUTH_TOKEN: "own-auth", ANTHROPIC_API_KEY: "own-key" });
  });

  it("uses the proxy set in Moshi over Moshi's own and the login shell's", () => {
    const env = mergeEnvironment({ PATH: "/usr/bin", https_proxy: "http://own:1", NO_PROXY: "*" }, { http_proxy: "http://login:2", ALL_PROXY: "socks5://login:3", no_proxy: ".openai.com" }, "http://127.0.0.1:7890");
    for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) expect(env[key]).toBe("http://127.0.0.1:7890");
    // Inherited exclusions cannot route OpenAI around the proxy.
    expect(env.NO_PROXY).toBe("localhost,127.0.0.1,::1");
    expect(env.no_proxy).toBe("localhost,127.0.0.1,::1");
  });

  it("merges configured proxy bypass rules with loopback addresses", () => {
    const env = mergeEnvironment(
      { PATH: "/usr/bin", NO_PROXY: "*" },
      { no_proxy: ".openai.com" },
      { httpProxyUrl: "http://127.0.0.1:7890", httpProxyBypassRules: "*.internal, corp.local" },
    );
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7890");
    expect(env.NO_PROXY).toBe(".internal,corp.local,localhost,127.0.0.1,::1");
    expect(env.no_proxy).toBe(".internal,corp.local,localhost,127.0.0.1,::1");
  });
});

describe("quota environments", () => {
  beforeEach(() => { vi.stubEnv("MOSHI_TEST_PROFILE_DIR", "/fixture/isolated"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("scopes inherited and overridden variables while retaining CLI paths, certificates and proxy settings", () => {
    const shared = {
      HOME: "/fixture", PATH: "/bin", https_proxy: "http://proxy:1234", NO_PROXY: "localhost",
      SSL_CERT_FILE: "/ca.pem", NODE_EXTRA_CA_CERTS: "/extra.pem", XDG_CONFIG_HOME: "/config",
    };
    const codex = { CODEX_HOME: "/work", OPENAI_API_KEY: "codex" };
    const agy = { AGY_HOME: "/agy", ANTIGRAVITY_CONFIG: "/agy/config" };
    const env = {
      ...shared, ...codex, ...agy, CLAUDE_CODE_OAUTH_TOKEN: "claude", ANTHROPIC_AUTH_TOKEN: "auth",
      ANTHROPIC_API_KEY: "anthropic", OPENCODE_API_KEY: "opencode", OPENCODE_AUTH_CONTENT: "{}",
      GEMINI_API_KEY: "gemini", CURSOR_TOKEN: "cursor", UNRELATED_SECRET: "private",
    };
    expect(quotaCliEnvironment("codex", env)).toEqual({ ...shared, ...codex });
    expect(quotaCliEnvironment("antigravity", env)).toEqual({ ...shared, ...agy });
  });

  it("resolves secrets only for providers with overrides and attributes from that same read", async () => {
    const accounts = { getActiveAccountId: vi.fn(async () => "system"), resolveLaunchEnv: vi.fn(async () => undefined) };
    const defaults = {
      getMasked: async () => ({ agents: { claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "masked" } } } }),
      get: vi.fn(async () => ({ agents: { claude: { env: { CLAUDE_CODE_OAUTH_TOKEN: "override" } } } })),
    };
    const [claude, codex] = await Promise.all((["claude", "codex", "antigravity", "cursor", "opencode"] as const)
      .map((provider) => resolveQuotaFetchContext(provider, accounts, defaults)));
    expect(defaults.get).toHaveBeenCalledOnce();
    expect(accounts.getActiveAccountId.mock.calls).toEqual([["claude"], ["codex"], ["antigravity"], ["opencode"]]);
    expect(accounts.resolveLaunchEnv).toHaveBeenCalledTimes(5);
    expect(accounts.resolveLaunchEnv).toHaveBeenCalledWith("claude", "system");
    expect(claude).toMatchObject({
      accountId: undefined, activeAccountId: "system", env: { CLAUDE_CODE_OAUTH_TOKEN: "override" },
    });
    expect(codex.accountId).toBe("system");
  });

  it("pins an explicit managed probe to its profile and applies its masks last", async () => {
    const accounts = {
      getActiveAccountId: vi.fn(async () => "system"),
      resolveLaunchEnv: vi.fn(async () => ({
        env: { CLAUDE_CONFIG_DIR: "/managed" }, unset: ["CLAUDE_CODE_OAUTH_TOKEN"],
      })),
    };
    const settings = { agents: { claude: { env: { CLAUDE_CONFIG_DIR: "/override", CLAUDE_CODE_OAUTH_TOKEN: "override" } } } };
    const defaults = { getMasked: async () => settings, get: async () => settings };
    const { accountId, env } = await resolveQuotaFetchContext("claude", accounts, defaults, "work");
    expect(accounts.getActiveAccountId).not.toHaveBeenCalled();
    expect(accounts.resolveLaunchEnv).toHaveBeenCalledExactlyOnceWith("claude", "work");
    expect(accountId).toBe("work");
    expect(env.CLAUDE_CONFIG_DIR).toBe("/managed");
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  it("fails closed when Codex defaults reject or omit an account override", async () => {
    const accounts = { getActiveAccountId: async () => "system", resolveLaunchEnv: async () => undefined };
    const defaults = {
      getMasked: async () => ({ agents: { codex: { env: { CODEX_HOME: "masked" } } } }),
      get: vi.fn(async () => ({ agents: {} })).mockRejectedValueOnce(new Error("Keychain unavailable")),
    };
    await expect(resolveQuotaFetchContext("codex", accounts, defaults)).rejects.toThrow("Keychain unavailable");
    await expect(resolveQuotaFetchContext("codex", accounts, defaults)).rejects.toThrow("无法读取额度查询账号配置");
  });
});

describe("separate App proxy and AI proxy settings", () => {
  afterEach(() => {
    setNetworkProxySettings(null);
    setAiProxySettings(null);
    setMainHttpClient(null);
    setAiHttpClient(null);
  });

  it("keeps App proxy and AI proxy isolated when both are configured", () => {
    setNetworkProxySettings({ httpProxyUrl: "http://127.0.0.1:7890", httpProxyBypassRules: "localhost" });
    setAiProxySettings({ httpProxyUrl: "http://127.0.0.1:7891", httpProxyBypassRules: "api.local" });

    expect(currentNetworkProxySettings()).toEqual({
      httpProxyUrl: "http://127.0.0.1:7890",
      httpProxyBypassRules: "localhost",
    });
    expect(currentAiProxySettings()).toEqual({
      httpProxyUrl: "http://127.0.0.1:7891",
      httpProxyBypassRules: "api.local",
    });
    expect(currentProxyOverride()).toBe("http://127.0.0.1:7891");
    expect(currentProxyKey()).toBe("http://127.0.0.1:7891\0api.local");
  });

  it("falls back AI proxy to App proxy when AI proxy is empty", () => {
    setNetworkProxySettings({ httpProxyUrl: "http://127.0.0.1:7890", httpProxyBypassRules: "*.internal" });
    setAiProxySettings({ httpProxyUrl: "", httpProxyBypassRules: "" });

    expect(currentAiProxySettings()).toEqual({
      httpProxyUrl: "http://127.0.0.1:7890",
      httpProxyBypassRules: "*.internal",
    });
    expect(currentProxyOverride()).toBe("http://127.0.0.1:7890");
  });

  it("routes AI HTTP client separately and falls back to main HTTP client when unset", () => {
    const appClient: MainHttpClient = { fetch: async () => new Response("app"), proxySession: () => null };
    const aiClient: MainHttpClient = { fetch: async () => new Response("ai"), proxySession: () => null };
    setMainHttpClient(appClient);
    expect(getAiHttpClient()).toBe(appClient);
    setAiHttpClient(aiClient);
    expect(getMainHttpClient()).toBe(appClient);
    expect(getAiHttpClient()).toBe(aiClient);
  });
});
