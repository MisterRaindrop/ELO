import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { AgentLaunchDefaultsStore } from "../agent-catalog/AgentLaunchDefaultsStore";
import { setAiProxySettings, setNetworkProxySettings } from "../login-environment";
import { applyAccountLaunchEnv, formatSanitizedAgentDiagnostics, isSecretAgentEnvVar, resolveLocalAgentEnv } from "./agent-launch-env";

vi.mock("node:child_process", () => ({
  execFile: vi.fn((_file, _args, _options, callback) => {
    callback(null, "__MOSHI_LOGIN_ENV__PATH=/login/bin\0https_proxy=http://shell-proxy:8080\0ANTHROPIC_BASE_URL=https://gateway.example/v1\0ANTHROPIC_AUTH_TOKEN=shell-auth\0ANTHROPIC_API_KEY=shell-key\0");
    return { stdin: { end() {} } };
  }),
}));

const local = { kind: "local" } as const;
const ssh = { kind: "ssh", host: { address: "remote.example" } as HostRecord } as const;
const inheritedEnv = process.env;

beforeEach(() => {
  process.env = {};
  setNetworkProxySettings(null);
  setAiProxySettings(null);
  vi.mocked(execFile).mockClear();
});
afterEach(() => {
  process.env = inheritedEnv;
  setNetworkProxySettings(null);
  setAiProxySettings(null);
});

describe("sensitive Agent environment names", () => {
  it.each([
    "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "OPENROUTER_API_KEY", "DEEPSEEK_API_KEY",
    "GROQ_API_KEY", "OPENCODE_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "GITLAB_TOKEN", "NPM_TOKEN",
    "AWS_SECRET_ACCESS_KEY", "oauth_token_file", "MY_SECRET_VALUE", "SERVICE_PASSWORD", "PASSWD",
    "GOOGLE_APPLICATION_CREDENTIALS", "AUTH_HEADER", "PRIVATE_KEY", "COOKIE", "SESSION_ID", "PGPASSWORD",
    "PASS", "PASSWORD", "PWD", "DSN", "CONNECTION_STRING", "CONN_STR", "DATABASE_URL", "DB_URL", "REDIS_URL",
    "MONGO_URI", "MONGODB_URI", "READ_REPLICA_DATABASE_URL",
  ])("protects %s", (name) => {
    expect(isSecretAgentEnvVar(name)).toBe(true);
  });

  it.each([
    "PATH", "NOTE", "ANTHROPIC_BASE_URL", "OPENAI_MODEL", "DISABLE_AUTOUPDATER", "KEYBOARD_LAYOUT",
    "TOKENIZER", "SESSIONIZE", "AUTHOR", "AUTHORS", "MONKEY", "UNSECRETED", "",
  ])("keeps %s outside the secret-name policy", (name) => {
    expect(isSecretAgentEnvVar(name)).toBe(false);
  });

  it("protects embedded URL credentials under arbitrary names", () => {
    expect(isSecretAgentEnvVar("ENDPOINT", "postgres://u:p@h/db")).toBe(true);
    expect(isSecretAgentEnvVar("ENDPOINT", "redis://:p@h")).toBe(true);
    expect(isSecretAgentEnvVar("OPTIONS", "--url=https://u:p%40ss@example.test/v1")).toBe(true);
    expect(isSecretAgentEnvVar("ENDPOINT", "postgres://h:5432/db")).toBe(false);
  });
});

describe("local Agent launch environment", () => {
  it("passes only resolved launch values through the normal env precedence", async () => {
    const directory = await fs.mkdtemp(path.join(tmpdir(), "agent-launch-env-test-"));
    const values = new Map<string, string>();
    const store = new AgentLaunchDefaultsStore({ dataDirectory: directory, secrets: {
      get: async (ref) => values.get(ref),
      set: async (ref, value) => { values.set(ref, value); },
      delete: async (ref) => { values.delete(ref); },
    } });
    try {
      await store.setMasked({ agents: { codex: { env: { OPENAI_API_KEY: "stored-private", GH_TOKEN: "unavailable-private", NOTE: "override" } } } });
      values.delete("agent-launch-env:codex:GH_TOKEN");
      const extraEnv = (await store.getResolved()).agents.codex?.env;
      const env = await resolveLocalAgentEnv({
        agent: "codex", baseEnv: { NOTE: "base" }, accountEnv: { unset: [], env: { OPENAI_API_KEY: "account" } }, extraEnv,
      });
      expect(env).toEqual({ OPENAI_API_KEY: "stored-private", NOTE: "override" });
      expect(process.env).toEqual({});
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it("restores Finder's empty environment and applies Moshi AI proxy ahead of app and shell proxies", async () => {
    setNetworkProxySettings({ httpProxyUrl: "http://app-proxy:7890" });
    setAiProxySettings({ httpProxyUrl: "http://ai-proxy:8888", httpProxyBypassRules: "*.internal" });
    const env = await resolveLocalAgentEnv({});
    expect(execFile).toHaveBeenCalledOnce();
    expect(env.PATH).toContain("/login/bin");
    expect(env).toMatchObject({
      ANTHROPIC_BASE_URL: "https://gateway.example/v1",
      ANTHROPIC_AUTH_TOKEN: "shell-auth",
      ANTHROPIC_API_KEY: "shell-key",
      NO_PROXY: ".internal,localhost,127.0.0.1,::1",
    });
    for (const key of ["https_proxy", "HTTPS_PROXY", "http_proxy", "HTTP_PROXY", "all_proxy", "ALL_PROXY"]) {
      expect(env[key]).toBe("http://ai-proxy:8888");
    }
    expect(process.env).toEqual({});

    // Settings are evaluated for every launch, even though shell restoration is cached.
    setAiProxySettings(null);
    expect((await resolveLocalAgentEnv({})).HTTPS_PROXY).toBe("http://app-proxy:7890");
  });

  it("uses app proxy for a Finder launch when the AI proxy is empty", async () => {
    setNetworkProxySettings({ httpProxyUrl: "http://app-proxy:7890" });
    setAiProxySettings({ httpProxyUrl: "" });
    expect(await resolveLocalAgentEnv({})).toMatchObject({ HTTPS_PROXY: "http://app-proxy:7890" });
    expect(process.env).toEqual({});
  });

  it("applies startup suppression for the given Agent and keeps explicit overrides", async () => {
    const baseEnv = Object.freeze({ PATH: "/usr/bin", DISABLE_AUTOUPDATER: "shell" });
    expect(await resolveLocalAgentEnv({ agent: "claude", baseEnv: {} })).toEqual({ DISABLE_AUTOUPDATER: "1" });
    expect(await resolveLocalAgentEnv({ agent: "claude", baseEnv })).toEqual(baseEnv);
    expect(await resolveLocalAgentEnv({
      agent: "claude", baseEnv, controlEnv: { DISABLE_AUTOUPDATER: "control" }, extraEnv: { DISABLE_AUTOUPDATER: "0" },
    })).toEqual({ PATH: "/usr/bin", DISABLE_AUTOUPDATER: "0" });
    expect(await resolveLocalAgentEnv({ agent: "codex", baseEnv: {} })).toEqual({});
  });

  it("deletes account keys before applying its env, without mutating any input", () => {
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "inherited-secret";
    const original = { ...process.env };
    const base = Object.freeze({ ...process.env, CLAUDE_CONFIG_DIR: "/system", UNRELATED: "keep" });
    const account = { unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "ABSENT"], env: { CLAUDE_CONFIG_DIR: "/managed" } };
    const env = applyAccountLaunchEnv(base, account);
    expect(env).toEqual({ CLAUDE_CONFIG_DIR: "/managed", UNRELATED: "keep" });
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(process.env).toEqual(original);
    expect(base.CLAUDE_CONFIG_DIR).toBe("/system");
    expect(account).toEqual({ unset: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR", "ABSENT"], env: { CLAUDE_CONFIG_DIR: "/managed" } });
    expect(applyAccountLaunchEnv(base)).toEqual(base);
    expect(applyAccountLaunchEnv(base)).not.toBe(base);
  });

  it("skips login resolution for an explicit base and layers account, control, extra, then loopback", async () => {
    const base = Object.freeze({ VALUE: "base", REMOVE: "secret", NO_PROXY: "corp.example", no_proxy: "lower.example" });
    const env = await resolveLocalAgentEnv({
      baseEnv: base,
      accountEnv: { unset: ["REMOVE"], env: { VALUE: "account", ACCOUNT: "yes" } },
      controlEnv: { VALUE: "control", CONTROL: "yes" },
      extraEnv: { VALUE: "extra", NO_PROXY: "extra.example,localhost" },
      includeLoopbackNoProxy: true,
    });
    expect(execFile).not.toHaveBeenCalled();
    expect(env).toEqual({ VALUE: "extra", ACCOUNT: "yes", CONTROL: "yes",
      NO_PROXY: "extra.example,localhost,127.0.0.1,::1", no_proxy: "lower.example,127.0.0.1,localhost,::1" });
    expect(base.REMOVE).toBe("secret");
    expect(process.env).toEqual({});
    expect(await resolveLocalAgentEnv({ baseEnv: {} })).toEqual({});
    expect(await resolveLocalAgentEnv({ baseEnv: { NO_PROXY: "corp.example" }, includeLoopbackNoProxy: true }))
      .toMatchObject({ NO_PROXY: "corp.example,127.0.0.1,localhost,::1", no_proxy: "corp.example,127.0.0.1,localhost,::1" });
    expect((await resolveLocalAgentEnv({ baseEnv: { VALUE: "base" }, accountEnv: { unset: [], env: { VALUE: "account" } }, controlEnv: { VALUE: "control" } })).VALUE).toBe("control");
    expect((await resolveLocalAgentEnv({ baseEnv: { VALUE: "base" }, accountEnv: { unset: [], env: { VALUE: "account" } } })).VALUE).toBe("account");
  });
});

describe("sanitized Agent diagnostics", () => {
  it.each(["HTTP 403 Forbidden", "unsupported_country_region_territory", "fetch failed", "ECONNREFUSED", "ENOTFOUND", "ETIMEDOUT", "proxy connection failed", "certificate has expired", "网络连接超时"])("diagnoses %s using safe defaults", (errorMessage) => {
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location: local, errorMessage }))
      .toBe("运行诊断：执行主机=local；端点=api.anthropic.com；代理=未配置代理");
  });

  it("never echoes error bodies, credentials, API keys, URL paths or query strings", () => {
    const diagnostic = formatSanitizedAgentDiagnostics({
      provider: "claude", location: local, accountLabel: "团队账户\nA", errorMessage: "403 Bearer body-token password=body-password",
      env: {
        ANTHROPIC_BASE_URL: "https://api-user:api-password@gateway.example:8443/private?token=query-token#fragment",
        HTTPS_PROXY: "http://proxy-user:proxy-password@proxy.example:7890/secret?key=proxy-query",
        ANTHROPIC_AUTH_TOKEN: "auth-secret", ANTHROPIC_API_KEY: "api-secret", CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
      },
    });
    expect(diagnostic).toBe("运行诊断：执行主机=local；端点=gateway.example；代理=proxy.example:7890；账户=团队账户 A");
    for (const secret of ["api-user", "api-password", "proxy-user", "proxy-password", "body-token", "body-password", "query-token", "proxy-query", "auth-secret", "api-secret", "oauth-secret", "private", "fragment", "://", "8443"]) {
      expect(diagnostic).not.toContain(secret);
    }
  });

  it("reports the SSH host without userinfo, path or query", () => {
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location: ssh, errorMessage: "region blocked" }))
      .toContain("执行主机=ssh:remote.example");
    const location = { kind: "ssh", host: { address: "ssh://user:password@remote.example/path?secret" } as HostRecord } as const;
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location, errorMessage: "403" }))
      .toBe("运行诊断：执行主机=ssh:remote.example；端点=api.anthropic.com；代理=未配置代理");
  });

  it.each(["socks://", "socks4://", "socks5://", "socks5h://"])("warns that Claude requires an HTTP/HTTPS proxy when %s is configured", (scheme) => {
    const diagnostic = formatSanitizedAgentDiagnostics({ provider: "Claude", location: local, errorMessage: "403",
      env: { ALL_PROXY: `${scheme}username:password@127.0.0.1:1080` } });
    expect(diagnostic).toContain("代理=127.0.0.1:1080");
    expect(diagnostic).toContain("Claude Code 需要 HTTP/HTTPS 代理");
    expect(diagnostic).not.toContain("username");
    expect(diagnostic).not.toContain("password");
    expect(formatSanitizedAgentDiagnostics({ provider: "codex", location: local, errorMessage: "403", env: { ALL_PROXY: `${scheme}127.0.0.1:1080` } })).not.toContain("Claude Code");
  });

  it("uses the configured HTTPS proxy first, handles IPv6/default ports, and does not expose invalid URLs", () => {
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location: local, errorMessage: "403",
      env: { https_proxy: "http://[::1]", HTTPS_PROXY: "http://upper:7890", ALL_PROXY: "http://fallback:8080" } })).toContain("代理=[::1]:80");
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location: local, errorMessage: "403", env: { HTTPS_PROXY: "https://proxy.example" } })).toContain("代理=proxy.example:443");
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location: local, errorMessage: "403",
      env: { ANTHROPIC_BASE_URL: "http://user:password@", HTTPS_PROXY: "http://user:password@" } }))
      .toBe("运行诊断：执行主机=local；端点=无法识别；代理=代理地址无法识别");
  });

  it("returns no diagnostic for unrelated failures", () => {
    expect(formatSanitizedAgentDiagnostics({ provider: "claude", location: local, errorMessage: "Claude Agent SDK 未返回会话 ID" })).toBe("");
  });
});
