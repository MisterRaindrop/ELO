import { chmod, mkdtemp, mkdir, readFile, rm, utimes, writeFile } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveClaudeCredentialsLocation } from "./claude-provider";
import * as providerUtils from "./utils";
import {
  rateLimitChannels,
  type ProviderQuotaSnapshot,
  type RateLimitsSnapshot,
} from "../../shared/rate-limits";
import {
  ANTIGRAVITY_MIN_USAGE_VERSION,
  CACHE_TTL_MS,
  CLAUDE_OAUTH_BETA_HEADER,
  CLAUDE_USAGE_ENDPOINT,
  CLAUDE_USER_AGENT,
  createAntigravityRateLimitProvider,
  createClaudeRateLimitProvider,
  createCodexRateLimitProvider,
  createCursorRateLimitProvider,
  createDefaultRateLimitProviders,
  createOpenCodeRateLimitProvider,
  deriveClaudeKeychainService,
  deriveClaudePlan,
  describeNetworkError,
  fetchCodexRateLimitsViaRpc,
  hasReachedAppVersion,
  OPENCODE_GO_USAGE_API_URL,
  parseAntigravityQuota,
  parseAntigravityUsageStdout,
  parseClaudeCredentials,
  parseClaudeUsageResponse,
  parseCliVersion,
  parseCodexBackendUsageResponse,
  parseCodexRateLimitLine,
  parseCodexRpcRateLimits,
  parseCursorQuota,
  parseCursorSessionToken,
  parseOpenCodeGoUsageApiPayload,
  rateLimitFetch,
  RateLimitService,
  registerRateLimitsIpc,
  resetUnsupportedAntigravityRuntimes,
  resolveCursorAuthPaths,
  resolveOpenCodeGoApiKey,
  sanitizeCodexRpcError,
  type RateLimitProvider,
} from "./index";

describe("desktop credential paths", () => {
  it("uses Claude's user home on each OS and only enables the macOS Keychain for that profile", () => {
    expect(resolveClaudeCredentialsLocation({ HOME: "/Users/me" }, undefined, "darwin", "/Users/me")).toEqual({ directory: "/Users/me/.claude", useKeychain: true });
    expect(resolveClaudeCredentialsLocation({ HOME: "/isolated" }, undefined, "darwin", "/Users/me")).toEqual({ directory: "/isolated/.claude", useKeychain: false });
    expect(resolveClaudeCredentialsLocation({ HOME: "/home/me", XDG_CONFIG_HOME: "/config" }, undefined, "linux", "/home/me")).toEqual({ directory: "/home/me/.claude", useKeychain: false });
    const env = { USERPROFILE: String.raw`C:\Users\Me`, APPDATA: String.raw`D:\Roaming` };
    expect(resolveClaudeCredentialsLocation(env, undefined, "win32")).toEqual({ directory: String.raw`C:\Users\Me\.claude`, useKeychain: false });
    expect(resolveClaudeCredentialsLocation({ ...env, CLAUDE_CONFIG_DIR: String.raw`D:\Claude Profiles\work` }, undefined, "win32").directory).toBe(String.raw`D:\Claude Profiles\work`);
  });

  it("resolves Cursor Desktop and CLI locations from the native config directory", () => {
    expect(resolveCursorAuthPaths({ HOME: "/Users/me" }, "darwin")).toEqual({
      cliRoots: ["/Users/me/.cursor"], desktopDbPaths: ["/Users/me/Library/Application Support/Cursor/User/globalStorage/state.vscdb"],
    });
    expect(resolveCursorAuthPaths({ HOME: "/home/me", XDG_CONFIG_HOME: "/custom" }, "linux")).toEqual({
      cliRoots: ["/custom/cursor", "/home/me/.cursor"], desktopDbPaths: ["/custom/Cursor/User/globalStorage/state.vscdb"],
    });
    expect(resolveCursorAuthPaths({ HOME: "/home/me", XDG_CONFIG_HOME: "relative" }, "linux").desktopDbPaths[0])
      .toBe("/home/me/.config/Cursor/User/globalStorage/state.vscdb");
    expect(resolveCursorAuthPaths({ USERPROFILE: String.raw`C:\Users\Me`, APPDATA: String.raw`D:\Roaming`, LOCALAPPDATA: String.raw`D:\Local` }, "win32")).toEqual({
      cliRoots: [String.raw`D:\Roaming\cursor`, String.raw`D:\Local\cursor`, String.raw`C:\Users\Me\.cursor`],
      desktopDbPaths: [String.raw`D:\Roaming\Cursor\User\globalStorage\state.vscdb`, String.raw`D:\Local\Cursor\User\globalStorage\state.vscdb`],
    });
    expect(resolveCursorAuthPaths({ USERPROFILE: String.raw`C:\Users\Me` }, "win32").desktopDbPaths[0])
      .toBe(String.raw`C:\Users\Me\AppData\Roaming\Cursor\User\globalStorage\state.vscdb`);
  });
});

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Claude rate-limit provider", () => {
  it("parses standard, flat, and hex-encoded credentials", () => {
    const nested = JSON.stringify({
      claudeAiOauth: {
        accessToken: "test-key-ant-oat-test-123",
        subscriptionType: "max",
        rateLimitTier: "default_claude_max_20x",
      },
    });
    expect(parseClaudeCredentials(nested)).toEqual({
      accessToken: "test-key-ant-oat-test-123",
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
    });

    const hexEncoded = Buffer.from(nested, "utf8").toString("hex");
    expect(parseClaudeCredentials(hexEncoded)).toEqual({
      accessToken: "test-key-ant-oat-test-123",
      subscriptionType: "max",
      rateLimitTier: "default_claude_max_20x",
    });

    expect(parseClaudeCredentials(JSON.stringify({ access_token: "flat-token" }))).toEqual({
      accessToken: "flat-token",
    });
    expect(parseClaudeCredentials("not-json")).toBeUndefined();
    expect(parseClaudeCredentials(JSON.stringify({ claudeAiOauth: {} }))).toBeUndefined();
  });

  it("derives readable Claude plan names", () => {
    expect(deriveClaudePlan({ accessToken: "t", subscriptionType: "team" })).toBe("Team");
    expect(deriveClaudePlan({ accessToken: "t", rateLimitTier: "default_claude_max_20x" })).toBe("Max");
    expect(deriveClaudePlan({ accessToken: "t" }, { plan: "pro" })).toBe("Pro");
    expect(deriveClaudePlan({ accessToken: "t", rateLimitTier: "default_claude_ai" })).toBeUndefined();
  });

  it("matches Claude Code CLI Keychain service naming rules including default-path CLAUDE_CONFIG_DIR and trailing slashes", async () => {
    const { createHash } = await import("node:crypto");
    const { homedir } = await import("node:os");
    const sha8 = (value: string) => createHash("sha256").update(value.normalize("NFC")).digest("hex").slice(0, 8);

    // Unset -> unsuffixed service.
    expect(deriveClaudeKeychainService({})).toBe("Claude Code-credentials");

    // Explicitly setting CLAUDE_CONFIG_DIR to $HOME/.claude MUST still append the hash suffix.
    const defaultClaudeDir = join(homedir(), ".claude");
    expect(deriveClaudeKeychainService({ CLAUDE_CONFIG_DIR: defaultClaudeDir })).toBe(
      `Claude Code-credentials-${sha8(defaultClaudeDir)}`,
    );

    // Trailing slash must be preserved when hashing (not stripped by path.resolve).
    const withTrailingSlash = "/tmp/claude-profile/";
    expect(deriveClaudeKeychainService({ CLAUDE_CONFIG_DIR: withTrailingSlash })).toBe(
      `Claude Code-credentials-${sha8(withTrailingSlash)}`,
    );
    expect(deriveClaudeKeychainService({ CLAUDE_CONFIG_DIR: withTrailingSlash })).not.toBe(
      deriveClaudeKeychainService({ CLAUDE_CONFIG_DIR: "/tmp/claude-profile" }),
    );

    // CLAUDE_SECURESTORAGE_CONFIG_DIR overrides CLAUDE_CONFIG_DIR, and empty string forces unsuffixed.
    expect(
      deriveClaudeKeychainService({
        CLAUDE_CONFIG_DIR: "/tmp/ignored",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "/tmp/secure/",
      }),
    ).toBe(`Claude Code-credentials-${sha8("/tmp/secure/")}`);
    expect(
      deriveClaudeKeychainService({
        CLAUDE_CONFIG_DIR: "/tmp/ignored",
        CLAUDE_SECURESTORAGE_CONFIG_DIR: "",
      }),
    ).toBe("Claude Code-credentials");
  });

  it("parses standard, model-specific, dynamic, and extra_usage windows", () => {
    const windows = parseClaudeUsageResponse({
      five_hour: { utilization: 23.4, resets_at: "2026-11-25T13:00:00+00:00" },
      seven_day: { utilization: 68.7, resets_at: "2026-11-30T00:00:00Z" },
      seven_day_sonnet: { utilization: 12.1, resets_at: "2026-11-30T00:00:00Z" },
      seven_day_opus: null,
      seven_day_haiku: { utilization: 105, resets_at: "2026-11-30T00:00:00Z" },
      extra_usage: {
        is_enabled: true,
        monthly_limit: 5000,
        used_credits: 1250,
      },
    });

    expect(windows).toEqual([
      {
        id: "5h",
        label: "5h",
        labelEn: "5h",
        detailLabel: "5 小时窗口",
        detailLabelEn: "5-hour window",
        usedPercent: 23,
        resetsAt: "2026-11-25T13:00:00.000Z",
        group: "primary",
      },
      {
        id: "weekly",
        label: "周",
        labelEn: "7d",
        detailLabel: "每周窗口",
        detailLabelEn: "Weekly window",
        usedPercent: 69,
        resetsAt: "2026-11-30T00:00:00.000Z",
        group: "secondary",
      },
      {
        id: "weekly-sonnet",
        label: "Sonnet 周",
        labelEn: "Sonnet 7d",
        detailLabel: "Sonnet · 每周",
        detailLabelEn: "Sonnet · Weekly",
        usedPercent: 12,
        resetsAt: "2026-11-30T00:00:00.000Z",
        group: "model",
      },
      {
        id: "weekly-haiku",
        label: "Haiku 周",
        labelEn: "Haiku 7d",
        detailLabel: "Haiku · 每周",
        detailLabelEn: "Haiku · Weekly",
        usedPercent: 100,
        resetsAt: "2026-11-30T00:00:00.000Z",
        group: "model",
      },
      {
        id: "extra-usage",
        label: "额外",
        labelEn: "Extra",
        detailLabel: "额外用量",
        detailLabelEn: "Extra usage",
        usedPercent: 25,
        group: "extra",
      },
    ]);

    expect(
      parseClaudeUsageResponse({
        extra_usage: { is_enabled: false, utilization: 50 },
      }),
    ).toEqual([]);
  });

  it("returns unauthenticated when credentials are missing", async () => {
    const fetchSpy = vi.fn();
    const provider = createClaudeRateLimitProvider({
      readCredentials: async () => undefined,
      fetchFn: fetchSpy as unknown as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });

    const snapshot = await provider.fetch();
    expect(snapshot).toEqual({
      provider: "claude",
      status: "unauthenticated",
      windows: [],
      updatedAt: "2026-11-25T08:00:00.000Z",
      error: "未检测到 Claude Code 登录凭证",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fetches usage with OAuth headers and handles HTTP/network errors safely", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(input).toBe(CLAUDE_USAGE_ENDPOINT);
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBe("Bearer secret-token-xyz");
      expect(headers["anthropic-beta"]).toBe(CLAUDE_OAUTH_BETA_HEADER);
      expect(headers["User-Agent"]).toBe(CLAUDE_USER_AGENT);
      expect(headers.Accept).toBe("application/json");
      return new Response(
        JSON.stringify({
          five_hour: { utilization: 34, resets_at: "2026-11-25T13:00:00Z" },
          seven_day: { utilization: 52, resets_at: "2026-12-01T00:00:00Z" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });

    const provider = createClaudeRateLimitProvider({
      readCredentials: async () => ({
        accessToken: "secret-token-xyz",
        subscriptionType: "team",
      }),
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });

    const ok = await provider.fetch();
    expect(ok.status).toBe("ok");
    expect(ok.plan).toBe("Team");
    expect(ok.windows).toHaveLength(2);
    expect(ok.windows[0].usedPercent).toBe(34);
    expect(ok.windows[1].usedPercent).toBe(52);

    const unauthorized = createClaudeRateLimitProvider({
      readCredentials: async () => ({ accessToken: "secret-token-xyz", subscriptionType: "pro" }),
      fetchFn: (async () => new Response("unauthorized", { status: 401 })) as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const unauthSnap = await unauthorized.fetch();
    expect(unauthSnap.status).toBe("unauthenticated");
    expect(unauthSnap.plan).toBe("Pro");
    expect(unauthSnap.error).not.toContain("secret-token-xyz");

    const serverErr = createClaudeRateLimitProvider({
      readCredentials: async () => ({ accessToken: "secret-token-xyz" }),
      fetchFn: (async () => new Response("oops", { status: 503 })) as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const errSnap = await serverErr.fetch();
    expect(errSnap.status).toBe("error");
    expect(errSnap.error).toContain("503");

    const networkErr = createClaudeRateLimitProvider({
      readCredentials: async () => ({ accessToken: "secret-token-xyz" }),
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED secret-token-xyz");
      }) as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const netSnap = await networkErr.fetch();
    expect(netSnap.status).toBe("error");
    expect(netSnap.error).toBe("网络请求失败 (ECONNREFUSED)");
    expect(netSnap.error).not.toContain("secret-token-xyz");
  });

  it("routes Claude usage requests through the configured HTTP proxy from options.env", async () => {
    let seenUrl: string | undefined;
    let seenAuth: string | undefined;
    const proxyServer = http.createServer((req, res) => {
      seenUrl = req.url;
      seenAuth = req.headers.authorization;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        five_hour: { utilization: 27, resets_at: "2026-11-25T13:00:00Z" },
      }));
    });
    await new Promise<void>((resolveListen) => proxyServer.listen(0, "127.0.0.1", resolveListen));
    const address = proxyServer.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      const provider = createClaudeRateLimitProvider({
        endpoint: "http://api.anthropic.test/api/oauth/usage",
        readCredentials: async () => ({ accessToken: "proxy-token", subscriptionType: "pro" }),
        env: async () => ({ http_proxy: `http://127.0.0.1:${port}` }),
        now: () => new Date("2026-11-25T08:00:00.000Z"),
      });
      const snapshot = await provider.fetch();
      expect(seenUrl).toBe("http://api.anthropic.test/api/oauth/usage");
      expect(seenAuth).toBe("Bearer proxy-token");
      expect(snapshot.status).toBe("ok");
      expect(snapshot.windows[0]?.usedPercent).toBe(27);
    } finally {
      await new Promise<void>((resolveClose) => proxyServer.close(() => resolveClose()));
    }
  });

  it("prefers CLAUDE_CODE_OAUTH_TOKEN from agent env or recovered login shell over file credentials", async () => {
    const { mergeEnvironment, parseLoginEnvironment } = await import("../login-environment");
    const customDir = await makeTempDir("claude-oauth-env-");
    await writeFile(
      join(customDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "token-from-file", subscriptionType: "pro" } }),
      "utf8",
    );
    const recoveredEnv = mergeEnvironment(
      { PATH: "/usr/bin" },
      parseLoginEnvironment(`__MOSHI_LOGIN_ENV__CLAUDE_CONFIG_DIR=${customDir}\0CLAUDE_CODE_OAUTH_TOKEN=token-from-shell\0`),
    );
    let seenAuth = "";
    const provider = createClaudeRateLimitProvider({
      claudeHome: customDir,
      env: async () => recoveredEnv,
      fetchFn: async (_input, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenAuth = headers?.Authorization ?? "";
        return new Response(JSON.stringify({ five_hour: { utilization: 12 } }), { status: 200 });
      },
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const snapshot = await provider.fetch();
    expect(seenAuth).toBe("Bearer token-from-shell");
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows[0]?.usedPercent).toBe(12);
  });

  it("routes Claude usage requests through MainHttpClient when an Electron proxy session is active", async () => {
    const { setAiHttpClient } = await import("../network/http-client");
    const calls: string[] = [];
    setAiHttpClient({
      proxySession: () => ({}) as unknown as Electron.Session,
      fetch: async (url) => {
        calls.push(url);
        return new Response(
          JSON.stringify({ five_hour: { utilization: 41, resets_at: "2026-11-25T13:00:00Z" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    try {
      const provider = createClaudeRateLimitProvider({
        endpoint: "https://api.anthropic.com/api/oauth/usage",
        readCredentials: async () => ({ accessToken: "electron-token", subscriptionType: "max" }),
        env: async () => ({}),
        now: () => new Date("2026-11-25T08:00:00.000Z"),
      });
      const snapshot = await provider.fetch();
      expect(calls).toEqual(["https://api.anthropic.com/api/oauth/usage"]);
      expect(snapshot.status).toBe("ok");
      expect(snapshot.windows[0]?.usedPercent).toBe(41);
    } finally {
      setAiHttpClient(null);
    }
  });

  it("parses Orca-style fable_weekly, limits[], and Enterprise spend caps", () => {
    const withFable = parseClaudeUsageResponse({
      five_hour: { used_percentage: 14, resets_at: 1795520000 },
      seven_day: { used_percentage: 42, resets_at: 1796000000 },
      limits: [
        {
          kind: "weekly_scoped",
          percent: 61,
          resets_at: "2026-12-01T00:00:00Z",
          scope: { model: { display_name: "Fable" } },
        },
      ],
    });
    expect(withFable.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 14],
      ["weekly", 42],
      ["weekly-fable", 61],
    ]);

    // Enterprise account with no 5h/7d windows -> maps spend to monthly spend limit.
    const enterpriseSpend = parseClaudeUsageResponse({
      spend: {
        used: { amount_minor: 45_00, currency: "USD", exponent: 2 },
        limit: { amount_minor: 100_00, currency: "USD", exponent: 2 },
        enabled: true,
      },
    });
    expect(enterpriseSpend).toEqual([
      {
        id: "monthly",
        label: "月",
        labelEn: "30d",
        detailLabel: "每月消费上限",
        detailLabelEn: "Monthly spend limit",
        usedPercent: 45,
        group: "monthly",
      },
    ]);
  });
});

describe("Codex rate-limit provider", () => {
  it("parses nested event_msg/token_count and top-level rate_limits lines", () => {
    const nestedLine = JSON.stringify({
      timestamp: "2026-11-25T07:55:00.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: { total_token_usage: { total_tokens: 12000 } },
        rate_limits: {
          limit_id: "codex",
          primary: { used_percent: 18.6, window_minutes: 300, resets_at: 1795520000 },
          secondary: { used_percent: 44.2, window_minutes: 10080, resets_at: 1796000000 },
          plan_type: "plus",
        },
      },
    });

    const parsedNested = parseCodexRateLimitLine(nestedLine);
    expect(parsedNested).toEqual({
      limitId: "codex",
      plan: "Plus",
      recordedAt: "2026-11-25T07:55:00.000Z",
      windows: [
        {
          id: "5h",
          label: "5h",
          labelEn: "5h",
          detailLabel: "5 小时窗口",
          detailLabelEn: "5-hour window",
          usedPercent: 19,
          resetsAt: new Date(1795520000 * 1000).toISOString(),
          group: "primary",
        },
        {
          id: "weekly",
          label: "周",
          labelEn: "7d",
          detailLabel: "每周窗口",
          detailLabelEn: "Weekly window",
          usedPercent: 44,
          resetsAt: new Date(1796000000 * 1000).toISOString(),
          group: "secondary",
        },
      ],
    });

    const flatLine = JSON.stringify({
      timestamp: "2026-11-25T07:50:00.000Z",
      rate_limits: {
        primary: { used_percent: 75, window_minutes: 300, resets_in_seconds: 3600 },
        plan_type: "pro",
      },
    });
    const parsedFlat = parseCodexRateLimitLine(flatLine);
    expect(parsedFlat?.plan).toBe("Pro");
    expect(parsedFlat?.windows).toHaveLength(1);
    expect(parsedFlat?.windows[0].usedPercent).toBe(75);
    expect(parsedFlat?.windows[0].resetsAt).toBe("2026-11-25T08:50:00.000Z");

    expect(
      parseCodexRateLimitLine(JSON.stringify({ type: "event_msg", payload: { rate_limits: null } })),
    ).toBeUndefined();
  });

  it("reads the newest rollout JSONL across date folders and handles large tail chunks", async () => {
    const codexHome = await makeTempDir("codex-home-");
    const olderDir = join(codexHome, "sessions", "2026", "11", "24");
    const newerDir = join(codexHome, "sessions", "2026", "11", "25");
    await mkdir(olderDir, { recursive: true });
    await mkdir(newerDir, { recursive: true });

    await writeFile(
      join(olderDir, "rollout-2026-11-24T12-00-00-old.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-11-24T12:00:00.000Z",
        payload: {
          rate_limits: {
            primary: { used_percent: 90, window_minutes: 300, resets_at: 1795450000 },
            plan_type: "plus",
          },
        },
      })}\n`,
      "utf8",
    );

    // Create a file > 64 KB so the tail-chunk reader crosses chunk boundaries.
    const fillerLine = JSON.stringify({
      type: "response_item",
      payload: { text: "x".repeat(2048) },
    });
    const lines = [
      JSON.stringify({
        timestamp: "2026-11-25T07:00:00.000Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            primary: { used_percent: 15, window_minutes: 300, resets_at: 1795610000 },
            secondary: { used_percent: 33, window_minutes: 10080, resets_at: 1796000000 },
          },
        },
      }),
      ...Array.from({ length: 45 }, () => fillerLine),
    ];
    await writeFile(
      join(newerDir, "rollout-2026-11-25T07-00-00-new.jsonl"),
      `${lines.join("\n")}\n`,
      "utf8",
    );

    // Also include a newer rollout with no rate_limits yet; provider should fall back to the previous file.
    await writeFile(
      join(newerDir, "rollout-2026-11-25T08-00-00-empty.jsonl"),
      `${JSON.stringify({ type: "session_meta", payload: { id: "s2" } })}\n`,
      "utf8",
    );

    // Put plan in auth.json JWT payload so it enriches records that omit plan_type.
    const jwtPayload = Buffer.from(
      JSON.stringify({ "https://api.openai.com/auth": { chatgpt_plan_type: "pro" } }),
      "utf8",
    ).toString("base64url");
    await writeFile(
      join(codexHome, "auth.json"),
      JSON.stringify({ tokens: { id_token: `hdr.${jwtPayload}.sig` } }),
      "utf8",
    );

    const provider = createCodexRateLimitProvider({
      codexHome,
      now: () => new Date("2026-11-25T08:10:00.000Z"),
    });
    const snapshot = await provider.fetch();

    expect(snapshot.status).toBe("ok");
    // Rollout-only mode intentionally does not read ~/.codex/auth.json.
    expect(snapshot.plan).toBeUndefined();
    expect(snapshot.updatedAt).toBe("2026-11-25T07:00:00.000Z");
    expect(snapshot.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 15],
      ["weekly", 33],
    ]);
  });

  it("returns unavailable without reading auth.json when no local rollout sessions exist", async () => {
    const emptyHome = await makeTempDir("codex-empty-");
    const unauthProvider = createCodexRateLimitProvider({
      codexHome: emptyHome,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const unauthSnap = await unauthProvider.fetch();
    expect(unauthSnap.status).toBe("unavailable");
    expect(unauthSnap.windows).toEqual([]);

    await writeFile(
      join(emptyHome, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "test-key-test-local", plan_type: "team" }),
      "utf8",
    );
    const unavailableSnap = await unauthProvider.fetch();
    expect(unavailableSnap.status).toBe("unavailable");
    expect(unavailableSnap.plan).toBeUndefined();
  });

  it("prefers a resumed older-filename rollout with newer mtime and event timestamp over an idle newer-filename rollout", async () => {
    const codexHome = await makeTempDir("codex-resumed-");
    const olderDir = join(codexHome, "sessions", "2026", "10", "01");
    const newerDir = join(codexHome, "sessions", "2026", "11", "25");
    await mkdir(olderDir, { recursive: true });
    await mkdir(newerDir, { recursive: true });

    const idleNewerFilename = join(newerDir, "rollout-2026-11-25T06-00-00-idle.jsonl");
    await writeFile(
      idleNewerFilename,
      `${JSON.stringify({
        timestamp: "2026-11-25T06:00:00.000Z",
        payload: {
          rate_limits: {
            primary: { used_percent: 10, window_minutes: 300 },
            secondary: { used_percent: 20, window_minutes: 10080 },
          },
        },
      })}\n`,
      "utf8",
    );
    await utimes(idleNewerFilename, new Date("2026-11-25T06:00:00.000Z"), new Date("2026-11-25T06:00:00.000Z"));

    const resumedOlderFilename = join(olderDir, "rollout-2026-10-01T09-00-00-resumed.jsonl");
    await writeFile(
      resumedOlderFilename,
      `${JSON.stringify({
        timestamp: "2026-11-25T07:45:00.000Z",
        payload: {
          rate_limits: {
            plan_type: "pro",
            primary: { used_percent: 64, window_minutes: 300 },
            secondary: { used_percent: 78, window_minutes: 10080 },
          },
        },
      })}\n`,
      "utf8",
    );
    await utimes(resumedOlderFilename, new Date("2026-11-25T07:45:00.000Z"), new Date("2026-11-25T07:45:00.000Z"));

    const provider = createCodexRateLimitProvider({
      env: async () => ({ CODEX_HOME: codexHome }),
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const snapshot = await provider.fetch();

    expect(snapshot.status).toBe("ok");
    expect(snapshot.updatedAt).toBe("2026-11-25T07:45:00.000Z");
    expect(snapshot.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 64],
      ["weekly", 78],
    ]);
  });

  it("drops expired Codex windows and marks fully expired records unavailable instead of stale ok", async () => {
    const codexHome = await makeTempDir("codex-expired-");
    const dayDir = join(codexHome, "sessions", "2026", "11", "24");
    await mkdir(dayDir, { recursive: true });
    await writeFile(
      join(dayDir, "rollout-2026-11-24T10-00-00-old.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-11-24T10:00:00.000Z",
        payload: {
          rate_limits: {
            plan_type: "pro",
            primary: { used_percent: 100, window_minutes: 300, resets_at: "2026-11-24T15:00:00.000Z" },
            secondary: { used_percent: 45, window_minutes: 10080, resets_at: "2026-11-30T00:00:00.000Z" },
          },
        },
      })}\n`,
      "utf8",
    );

    // When 5h has expired but weekly is still active, only weekly is reported as live.
    const partialProvider = createCodexRateLimitProvider({
      codexHome,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const partial = await partialProvider.fetch();
    expect(partial.status).toBe("ok");
    expect(partial.windows.map((w) => [w.id, w.usedPercent])).toEqual([["weekly", 45]]);

    // Once all windows have passed resetsAt, do not report stale 100% / 45% as live ok.
    const staleProvider = createCodexRateLimitProvider({
      codexHome,
      now: () => new Date("2026-12-01T00:05:00.000Z"),
    });
    const stale = await staleProvider.fetch();
    expect(stale.status).toBe("unavailable");
    expect(stale.windows).toEqual([]);
    expect(stale.plan).toBe("Pro");
  });

  it("enforces port restrictions when matching NO_PROXY entries", async () => {
    const { resolveProxyForUrl } = await import("./claude-provider");
    const env = {
      https_proxy: "http://127.0.0.1:7890",
      NO_PROXY: "api.anthropic.com:8443,[::1]:9443",
    };
    // Different port (443 vs 8443) -> MUST still use proxy.
    expect(resolveProxyForUrl("https://api.anthropic.com/api/oauth/usage", env)).toBe("http://127.0.0.1:7890");
    // Matching port (8443) -> bypass proxy.
    expect(resolveProxyForUrl("https://api.anthropic.com:8443/api/oauth/usage", env)).toBeUndefined();
    // IPv6 with non-matching port -> use proxy; matching port -> bypass.
    expect(resolveProxyForUrl("https://[::1]:443/api/oauth/usage", env)).toBe("http://127.0.0.1:7890");
    expect(resolveProxyForUrl("https://[::1]:9443/api/oauth/usage", env)).toBeUndefined();
  });

  it("uses the overridden Codex session directory if the CLI is missing", async () => {
    const resolveBinary = vi.spyOn(providerUtils, "resolveCliBinary").mockResolvedValueOnce(undefined);
    const customCodexHome = await makeTempDir("codex-env-override-");
    const dayDir = join(customCodexHome, "sessions", "2026", "11", "25");
    await mkdir(dayDir, { recursive: true });
    await writeFile(
      join(dayDir, "rollout-2026-11-25T07-00-00-override.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-11-25T07:00:00.000Z",
        payload: {
          rate_limits: {
            plan_type: "team",
            primary: { used_percent: 41, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" },
          },
        },
      })}\n`,
      "utf8",
    );

    const seenProviders: Array<string | undefined> = [];
    const service = new RateLimitService({
      now: () => Date.parse("2026-11-25T08:00:00.000Z"),
      env: async (provider) => {
        seenProviders.push(provider);
        if (provider === "codex") return { CODEX_HOME: customCodexHome };
        return {};
      },
    });
    const snap = await service.refresh({ provider: "codex", force: true });
    expect(resolveBinary).toHaveBeenCalledWith("codex", { CODEX_HOME: customCodexHome });
    expect(seenProviders).toContain("codex");
    const codex = snap.providers.find((entry) => entry.provider === "codex");
    expect(codex?.status).toBe("ok");
    expect(codex?.plan).toBe("Team");
    expect(codex?.windows[0]?.usedPercent).toBe(41);
  });

  it("preserves separate Codex quota buckets by limit_id instead of letting a later bucket mask an exhausted one", async () => {
    const codexHome = await makeTempDir("codex-multi-bucket-");
    const dayDir = join(codexHome, "sessions", "2026", "11", "25");
    await mkdir(dayDir, { recursive: true });
    await writeFile(
      join(dayDir, "rollout-2026-11-25T07-30-00-buckets.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-11-25T07:20:00.000Z",
          payload: {
            rate_limits: {
              limit_id: "codex",
              plan_type: "pro",
              primary: { used_percent: 100, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" },
            },
          },
        }),
        JSON.stringify({
          timestamp: "2026-11-25T07:25:00.000Z",
          payload: {
            rate_limits: {
              limit_id: "codex_spark",
              limit_name: "GPT-5.3-Codex-Spark",
              plan_type: "pro",
              primary: { used_percent: 5, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" },
            },
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const provider = createCodexRateLimitProvider({
      codexHome,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const snapshot = await provider.fetch();
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows).toHaveLength(2);
    expect(snapshot.windows[0]).toMatchObject({ id: "5h", usedPercent: 100 });
    expect(snapshot.windows[1]).toMatchObject({
      id: "codex_spark:5h",
      label: "GPT-5.3-Codex-Spark 5h",
      usedPercent: 5,
    });
  });

  it("includes archived_sessions when finding the latest Codex quota", async () => {
    const codexHome = await makeTempDir("codex-archived-");
    const activeDir = join(codexHome, "sessions", "2026", "11", "25");
    const archivedDir = join(codexHome, "archived_sessions");
    await mkdir(activeDir, { recursive: true });
    await mkdir(archivedDir, { recursive: true });

    await writeFile(
      join(activeDir, "rollout-2026-11-25T07-00-00-active.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-11-25T07:00:00.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 10, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" },
          },
        },
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(archivedDir, "rollout-2026-11-25T07-50-00-archived.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-11-25T07:50:00.000Z",
        payload: {
          rate_limits: {
            limit_id: "codex",
            primary: { used_percent: 100, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" },
          },
        },
      })}\n`,
      "utf8",
    );

    const provider = createCodexRateLimitProvider({
      codexHome,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const snapshot = await provider.fetch();
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows[0]?.usedPercent).toBe(100);
  });

  it("honors per-agent HOME override for both Codex and Claude default directories", async () => {
    const customHome = await makeTempDir("agent-home-override-");
    const codexDayDir = join(customHome, ".codex", "sessions", "2026", "11", "25");
    const claudeDir = join(customHome, ".claude");
    await mkdir(codexDayDir, { recursive: true });
    await mkdir(claudeDir, { recursive: true });

    await writeFile(
      join(codexDayDir, "rollout-2026-11-25T07-40-00-home.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-11-25T07:40:00.000Z",
        payload: {
          rate_limits: {
            primary: { used_percent: 89, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" },
          },
        },
      })}\n`,
      "utf8",
    );
    await writeFile(
      join(claudeDir, ".credentials.json"),
      JSON.stringify({ claudeAiOauth: { accessToken: "token-from-custom-home", subscriptionType: "pro" } }),
      "utf8",
    );

    const codexProvider = createCodexRateLimitProvider({
      env: async () => ({ HOME: customHome }),
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const codexSnap = await codexProvider.fetch();
    expect(codexSnap.status).toBe("ok");
    expect(codexSnap.windows[0]?.usedPercent).toBe(89);

    let seenAuth = "";
    const claudeProvider = createClaudeRateLimitProvider({
      env: async () => ({ HOME: customHome }),
      fetchFn: async (_input, init) => {
        const headers = init?.headers as Record<string, string> | undefined;
        seenAuth = headers?.Authorization ?? "";
        return new Response(JSON.stringify({ five_hour: { utilization: 31 } }), { status: 200 });
      },
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const claudeSnap = await claudeProvider.fetch();
    expect(seenAuth).toBe("Bearer token-from-custom-home");
    expect(claudeSnap.status).toBe("ok");
    expect(claudeSnap.windows[0]?.usedPercent).toBe(31);
  });

  it("finds a resumed rollout in an older directory even when more than 60 newer-named files exist", async () => {
    const codexHome = await makeTempDir("codex-many-");
    const oldDir = join(codexHome, "sessions", "2025", "01", "01");
    const newDir = join(codexHome, "sessions", "2026", "11", "25");
    await mkdir(oldDir, { recursive: true });
    await mkdir(newDir, { recursive: true });

    const oldTime = new Date("2026-11-25T05:00:00.000Z");
    for (let i = 0; i < 75; i++) {
      const p = join(newDir, `rollout-2026-11-25T05-00-${String(i).padStart(2, "0")}.jsonl`);
      await writeFile(
        p,
        `${JSON.stringify({
          timestamp: "2026-11-25T05:00:00.000Z",
          payload: { rate_limits: { primary: { used_percent: 10, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" } } },
        })}\n`,
        "utf8",
      );
      await utimes(p, oldTime, oldTime);
    }

    const resumed = join(oldDir, "rollout-2025-01-01T00-00-00-resumed.jsonl");
    await writeFile(
      resumed,
      `${JSON.stringify({
        timestamp: "2026-11-25T07:55:00.000Z",
        payload: { rate_limits: { primary: { used_percent: 88, window_minutes: 300, resets_at: "2026-11-25T13:00:00.000Z" } } },
      })}\n`,
      "utf8",
    );
    const recentTime = new Date("2026-11-25T07:55:00.000Z");
    await utimes(resumed, recentTime, recentTime);

    const provider = createCodexRateLimitProvider({
      codexHome,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const snapshot = await provider.fetch();
    expect(snapshot.status).toBe("ok");
    expect(snapshot.windows[0]?.usedPercent).toBe(88);
  });
});

describe("Antigravity, Cursor, Codex live, and OpenCode providers", () => {
  it("runs official agy CLI version + /usage probe and parses multi-pool envelopes", async () => {
    resetUnsupportedAntigravityRuntimes();
    expect(parseCliVersion("agy 1.2.11\n")).toBe("1.2.11");
    expect(hasReachedAppVersion("1.2.11", ANTIGRAVITY_MIN_USAGE_VERSION)).toBe(true);
    expect(hasReachedAppVersion("1.1.10", ANTIGRAVITY_MIN_USAGE_VERSION)).toBe(false);

    const sampleStdout = [
      "debug: loading credentials",
      JSON.stringify({
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            description: "Antigravity Pro",
            groups: [
              {
                name: "Gemini models",
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "5h Limit Remaining",
                    window: "5h",
                    remaining_fraction: 0.75,
                    reset_time: "2026-11-25T13:00:00Z",
                  },
                  {
                    id: "gemini-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.6,
                    reset_time: "2026-12-01T00:00:00Z",
                  },
                  {
                    id: "gemini-disabled",
                    name: "Disabled",
                    window: "weekly",
                    remaining_fraction: 1,
                    disabled: true,
                  },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  {
                    id: "3p-weekly",
                    name: "Weekly Limit Remaining",
                    window: "weekly",
                    remaining_fraction: 0.28,
                    reset_time: "2026-12-01T00:00:00Z",
                  },
                ],
              },
            ],
          },
        },
      }),
    ].join("\n");

    const parsedEnvelope = parseAntigravityUsageStdout(sampleStdout);
    expect(parsedEnvelope?.windows.map((w) => [w.id, w.label, w.usedPercent])).toEqual([
      ["gemini-5h", "Gemini 5h", 25],
      ["gemini-weekly", "Gemini 周", 40],
      ["3p-weekly", "Claude/GPT 周", 72],
    ]);

    const agyProvider = createAntigravityRateLimitProvider({
      resolveCommand: async () => "/usr/local/bin/agy",
      runCommand: async ({ args }) => {
        if (args[0] === "--version") return { code: 0, stdout: "agy 1.4.2\n", stderr: "" };
        return { code: 0, stdout: sampleStdout, stderr: "" };
      },
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const okAgy = await agyProvider.fetch();
    expect(okAgy.status).toBe("ok");
    expect(okAgy.plan).toBe("Pro");
    expect(okAgy.windows).toHaveLength(3);

    // Outdated agy version < 1.1.11 refuses to call /usage (would spend a model turn).
    const oldAgy = createAntigravityRateLimitProvider({
      resolveCommand: async () => "/usr/local/bin/agy-old",
      runCommand: async () => ({ code: 0, stdout: "agy 1.0.9", stderr: "" }),
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const oldSnap = await oldAgy.fetch();
    expect(oldSnap.status).toBe("unavailable");
    expect(oldSnap.error).toContain("1.1.11");

    // Interactive sign-in stderr returns unauthenticated cleanly.
    const signedOutAgy = createAntigravityRateLimitProvider({
      resolveCommand: async () => "/usr/local/bin/agy-signedout",
      runCommand: async ({ args }) => {
        if (args[0] === "--version") return { code: 0, stdout: "agy 1.4.2", stderr: "" };
        return {
          code: 1,
          stdout: "",
          stderr: "Authentication required. Please visit the URL: https://accounts.google.com/...",
        };
      },
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    expect((await signedOutAgy.fetch()).status).toBe("unauthenticated");

    // Model-turn evidence latches the program so subsequent calls never spend quota.
    let runCount = 0;
    const billedAgy = createAntigravityRateLimitProvider({
      resolveCommand: async () => "/usr/local/bin/agy-billed",
      runCommand: async ({ args }) => {
        runCount += 1;
        if (args[0] === "--version") return { code: 0, stdout: "agy 1.4.2", stderr: "" };
        return { code: 0, stdout: JSON.stringify({ num_turns: 1, conversation_id: "conv-1" }), stderr: "" };
      },
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    expect((await billedAgy.fetch()).status).toBe("unavailable");
    const countAfterFirst = runCount;
    expect((await billedAgy.fetch()).status).toBe("unavailable");
    expect(runCount).toBe(countAfterFirst);
    resetUnsupportedAntigravityRuntimes();

    // Missing CLI degrades gracefully.
    const missingAgy = createAntigravityRateLimitProvider({
      resolveCommand: async () => undefined,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    expect((await missingAgy.fetch()).status).toBe("unavailable");

    // Pluggable quota adapter still works.
    const parsed = parseAntigravityQuota({
      plan: "Pro",
      gemini: {
        fiveHour: { remainingPercent: 80, resetsAt: "2026-11-25T13:00:00Z" },
        weekly: { usedPercent: 35, resetsAt: "2026-12-01T00:00:00Z" },
      },
      claudeGpt: {
        five_hour: { used_percent: 42 },
        seven_day: { remaining_percent: 30 },
      },
    });
    expect(parsed.plan).toBe("Pro");
    expect(parsed.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["gemini-5h", 20],
      ["gemini-weekly", 35],
      ["claude-gpt-5h", 42],
      ["claude-gpt-weekly", 70],
    ]);

    const pluggedProvider = createAntigravityRateLimitProvider({
      readQuota: async () => ({
        plan: "Pro",
        gemini: { fiveHour: { usedPercent: 12 }, weekly: { usedPercent: 40 } },
        claudeGpt: { fiveHour: { usedPercent: 55 }, weekly: { usedPercent: 60 } },
      }),
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const okSnap = await pluggedProvider.fetch();
    expect(okSnap.status).toBe("ok");
    expect(okSnap.plan).toBe("Pro");
    expect(okSnap.windows).toHaveLength(4);
  });

  it("reads Cursor CLI login from a custom home and exposes only normalized usage", async () => {
    const home = await makeTempDir("cursor-cli-");
    const cliDir = join(home, ".cursor");
    await mkdir(cliDir);
    const payload = Buffer.from(JSON.stringify({ sub: "auth0|user_fixture", exp: 1796860800 })).toString("base64url");
    const accessToken = `fixture.${payload}.signature`;
    expect(parseCursorSessionToken(accessToken)?.subject).toBe("auth0|user_fixture");
    await writeFile(join(cliDir, "auth.json"), JSON.stringify({ accessToken }));
    const cursor = createCursorRateLimitProvider({
      env: () => ({ HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home }),
      fetchFn: async () => Response.json({
        billingCycleStart: "2026-11-01T00:00:00Z", billingCycleEnd: "2026-12-01T00:00:00Z",
        planUsage: { autoPercentUsed: 8, apiPercentUsed: 30 },
      }),
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    });
    const snapshot = await cursor.fetch();
    expect(snapshot).toMatchObject({ status: "ok", windows: [{ usedPercent: 8 }, { usedPercent: 30 }] });
    expect(JSON.stringify(snapshot)).not.toContain(accessToken);

    expect(
      parseCursorQuota({
        plan: "Pro",
        monthly: { used_percent: 62, resets_at: "2026-12-01T00:00:00Z" },
      }),
    ).toEqual({
      plan: "Pro",
      windows: [
        {
          id: "monthly",
          label: "月",
          labelEn: "30d",
          detailLabel: "每月额度",
          detailLabelEn: "Monthly quota",
          usedPercent: 62,
          resetsAt: "2026-12-01T00:00:00.000Z",
          group: "secondary",
        },
      ],
    });
  });

  it("parses Codex usage payloads and supports compliant app-server RPC probes", async () => {
    const codexHome = await makeTempDir("codex-live-");
    const parsedBackend = parseCodexBackendUsageResponse({
      plan_type: "pro",
      rate_limit: {
        primary_window: { used_percent: 16, limit_window_seconds: 18000, reset_at: 1795530000 },
        secondary_window: { used_percent: 58, limit_window_seconds: 604800, reset_at: 1796000000 },
      },
      rate_limit_reset_credits: { available_count: 2 },
    });
    expect(parsedBackend?.status).toBe("ok");
    expect(parsedBackend?.plan).toBe("Pro");
    expect(parsedBackend?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 16],
      ["weekly", 58],
    ]);
    expect(parsedBackend?.note).toBe("重置额度：2 次可用");

    const rpcResult = parseCodexRpcRateLimits({
      rateLimits: {
        planType: "team",
        primary: { usedPercent: 8, windowDurationMins: 299, resetsAt: 1795530000 },
        secondary: { usedPercent: 31, windowDurationMins: 10080, resetsAt: 1796000000 },
      },
    });
    expect(rpcResult?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 8],
      ["weekly", 31],
    ]);

    const rpcSnap = await createCodexRateLimitProvider({
      codexHome,
      readViaRpc: async () => rpcResult,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    }).fetch();
    expect(rpcSnap.status).toBe("ok");
    expect(rpcSnap.plan).toBe("Team");
    expect(rpcSnap.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 8],
      ["weekly", 31],
    ]);
  });

  it.skipIf(process.platform === "win32")("fails safely on Codex RPC initialize error and sanitizes ANSI/control chars, emails, and tokens", async () => {
    const syntheticToken = ["sk", "live", "abcdefghijklmnopqrstuvwxyz123456"].join("_");
    expect(
      sanitizeCodexRpcError(
        `\u001b[31mFailed for alice.dev@example.com with token ${syntheticToken}\u0007\u001b[0m`,
      ),
    ).toBe("Failed for [email] with token [redacted]");

    const tempBin = await makeTempDir("codex-rpc-bin-");
    const codexHome = await makeTempDir("codex-rpc-home-");
    const logPath = join(tempBin, "rpc-methods.log");
    const fakeCodexPath = join(tempBin, "codex");

    await writeFile(
      fakeCodexPath,
      [
        `#!${process.execPath}`,
        'const fs = require("node:fs");',
        'const readline = require("node:readline");',
        `const logPath = ${JSON.stringify(logPath)};`,
        'const rl = readline.createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        '  const msg = JSON.parse(line);',
        '  fs.appendFileSync(logPath, `${msg.method}\\n`);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({',
        '      jsonrpc: "2.0",',
        '      id: msg.id,',
        '      error: {',
        '        code: -32000,',
        '        message: "\\u001b[31mHandshake failed for bob@corp.example.com secret=tok_1234567890abcdefghijklmnopqrstuvwxyz\\u0000\\u001b[0m",',
        '      },',
        '    }) + "\\n");',
        '  }',
        '});',
      ].join("\n"),
      "utf8",
    );
    await chmod(fakeCodexPath, 0o755);

    const result = await fetchCodexRateLimitsViaRpc({
      codexHome,
      env: { PATH: tempBin, HOME: codexHome },
    });

    expect(result?.status).toBe("error");
    expect(result?.error).toContain("Handshake failed for [email] secret=[redacted]");
    expect(result?.error).not.toContain("bob@corp.example.com");
    expect(result?.error).not.toContain("tok_1234567890");
    expect(result?.error).not.toContain("\u001b");
    expect(result?.error).not.toContain("\u0000");

    const seenMethods = (await readFile(logPath, "utf8")).trim().split("\n");
    expect(seenMethods).toEqual(["initialize"]);
  });

  it("times out cleanly in rateLimitFetch when response body stalls after headers arrive", async () => {
    let streamCancelled = false;
    const stalledFetchFn = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"partial":'));
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof fetch;

    const startedAt = Date.now();
    let caught: unknown;
    try {
      await rateLimitFetch("https://example.test/stalled", {
        timeoutMs: 80,
        fetchFn: stalledFetchFn,
      });
    } catch (error) {
      caught = error;
    }
    const elapsedMs = Date.now() - startedAt;

    expect(caught).toBeInstanceOf(Error);
    expect(describeNetworkError(caught)).toBe("请求超时");
    expect(streamCancelled).toBe(true);
    expect(elapsedMs).toBeLessThan(1_500);

    // Also verify with a real local HTTP server that sends headers immediately and stalls the body.
    const openResponses = new Set<http.ServerResponse>();
    const server = http.createServer((_req, res) => {
      openResponses.add(res);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.flushHeaders();
      res.write('{"partial":');
    });
    const listening = await new Promise<boolean>((resolve, reject) => {
      server.once("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "EPERM" || error.code === "EACCES") resolve(false);
        else reject(error);
      });
      server.listen(0, "127.0.0.1", () => resolve(true));
    });
    if (!listening) return; // The injected stream above still exercises body timeout and cancellation.
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
      let serverErr: unknown;
      try {
        await rateLimitFetch(`http://127.0.0.1:${addr.port}/stalled`, {
          timeoutMs: 100,
          env: {},
        });
      } catch (error) {
        serverErr = error;
      }
      expect(serverErr).toBeInstanceOf(Error);
      expect(describeNetworkError(serverErr)).toBe("请求超时");
    } finally {
      for (const res of openResponses) res.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("discovers OpenCode Go API keys in auth.json and SQLite and fetches usage", async () => {
    const xdgDataHome = await makeTempDir("opencode-xdg-");
    const opencodeDir = join(xdgDataHome, "opencode");
    await mkdir(opencodeDir, { recursive: true });

    // 1. Auth file discovery
    await writeFile(
      join(opencodeDir, "auth.json"),
      JSON.stringify({ "opencode-go": { type: "api", key: "oc-go-file-key" } }),
      "utf8",
    );
    const fromAuth = await resolveOpenCodeGoApiKey({ XDG_DATA_HOME: xdgDataHome });
    expect(fromAuth).toEqual({ status: "found", key: "oc-go-file-key", tier: "opencode-auth-file" });

    // 2. SQLite v2 credential DB discovery (when auth.json is absent)
    const sqliteXdg = await makeTempDir("opencode-sqlite-");
    const sqliteDir = join(sqliteXdg, "opencode");
    await mkdir(sqliteDir, { recursive: true });
    const db = new DatabaseSync(join(sqliteDir, "opencode.db"));
    try {
      db.exec("CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_created INTEGER)");
      const add = db.prepare("INSERT INTO credential VALUES ('opencode-go', ?, ?, ?)");
      add.run(JSON.stringify({ type: "key", key: "oc-go-db-key" }), 1, 1000);
      add.run(JSON.stringify({ type: "key", key: "inactive" }), 0, 2000);
    } finally {
      db.close();
    }
    const fromDb = await resolveOpenCodeGoApiKey({ XDG_DATA_HOME: sqliteXdg, OPENCODE_API_KEY: "fallback" });
    expect(fromDb).toEqual({ status: "found", key: "oc-go-db-key", tier: "opencode-credential-database" });

    // 3. Usage response parsing (rolling 5h + weekly + monthly)
    const parsedWindows = parseOpenCodeGoUsageApiPayload(
      JSON.stringify({
        usage: {
          rolling: { percent: 18.4, resetsAt: "2026-11-25T13:00:00Z" },
          weekly: { percent: 45.2, resetsAt: "2026-12-01T00:00:00Z" },
          monthly: { percent: 29.9, resetsAt: "2026-12-25T00:00:00Z" },
        },
      }),
    );
    expect(parsedWindows?.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 18],
      ["weekly", 45],
      ["monthly", 30],
    ]);

    const okFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(OPENCODE_GO_USAGE_API_URL);
      expect((init?.headers as Record<string, string>).Authorization).toBe("Bearer oc-go-file-key");
      return new Response(
        JSON.stringify({
          usage: {
            rolling: { percent: 20, resetsAt: "2026-11-25T13:00:00Z" },
            weekly: { percent: 55, resetsAt: "2026-12-01T00:00:00Z" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const okSnap = await createOpenCodeRateLimitProvider({
      env: async () => ({ XDG_DATA_HOME: xdgDataHome }),
      fetchFn: okFetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    }).fetch();
    expect(okSnap.status).toBe("ok");
    expect(okSnap.plan).toBe("Go");
    expect(okSnap.windows.map((w) => [w.id, w.usedPercent])).toEqual([
      ["5h", 20],
      ["weekly", 55],
    ]);

    const noSubSnap = await createOpenCodeRateLimitProvider({
      resolveApiKey: async () => ({ status: "found", key: "k", tier: "environment" }),
      fetchFn: (async () =>
        new Response(JSON.stringify({ error: { type: "EntitlementError" } }), { status: 403 })) as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    }).fetch();
    expect(noSubSnap.status).toBe("unavailable");

    const authErrSnap = await createOpenCodeRateLimitProvider({
      resolveApiKey: async () => ({ status: "found", key: "k", tier: "environment" }),
      fetchFn: (async () =>
        new Response(JSON.stringify({ error: { type: "AuthError" } }), { status: 401 })) as typeof fetch,
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    }).fetch();
    expect(authErrSnap.status).toBe("unauthenticated");

    const missingKeySnap = await createOpenCodeRateLimitProvider({
      resolveApiKey: async () => ({ status: "missing" }),
      now: () => new Date("2026-11-25T08:00:00.000Z"),
    }).fetch();
    expect(missingKeySnap.status).toBe("unauthenticated");
  });
});

describe("RateLimitService", () => {
  it("registers default providers in expected order", () => {
    const providers = createDefaultRateLimitProviders();
    expect(providers.map((p) => p.id)).toEqual(["claude", "codex", "antigravity", "cursor", "opencode"]);
  });

  it("keeps manual quota refreshes on the isolated profile and injected transport", async () => {
    const home = await makeTempDir("quota-isolation-");
    await mkdir(join(home, ".claude"));
    await writeFile(join(home, ".claude", ".credentials.json"), JSON.stringify({ accessToken: "fixture-only" }));
    await mkdir(join(home, ".cursor"));
    const payload = Buffer.from(JSON.stringify({ sub: "cli-user" })).toString("base64url");
    await writeFile(join(home, ".cursor", "auth.json"), JSON.stringify({ accessToken: `fixture.${payload}.signature` }));
    const env = { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: "inherited-token" };
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected network request"));
    const service = new RateLimitService({
      disableSystemKeychain: true, fetchFn, resolveFetchContext: async () => ({ env }),
    });
    try {
      expect(service.getSnapshot()).toEqual({ providers: [], refreshing: false });
      await service.refresh({ provider: "claude", force: true }, "manual");
      const result = await service.refresh({ provider: "cursor", force: true }, "manual");
      expect(result.providers).toMatchObject([
        { provider: "claude", status: "error", windows: [] },
        { provider: "cursor", status: "unauthenticated", windows: [] },
      ]);
      expect(fetchFn).toHaveBeenCalledExactlyOnceWith(CLAUDE_USAGE_ENDPOINT, expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer fixture-only" }),
      }));
      expect(network).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toMatch(/inherited-token|fixture-only|cli-user/u);
    } finally {
      service.dispose();
    }
  });

  it("keeps private Cursor reader failures out of the cached desktop snapshot", async () => {
    const cursor = createCursorRateLimitProvider({
      disableKeychain: true,
      readAuthSession: async () => { throw new Error("EACCES /Users/private-user/Cursor/state.vscdb"); },
    });
    const service = new RateLimitService({ providers: [cursor] });
    await service.refresh({ provider: "cursor" }, "manual");
    const snapshot = service.getSnapshot();
    expect(snapshot.providers).toMatchObject([{ provider: "cursor", status: "error", windows: [], error: "读取 Cursor 登录状态失败" }]);
    expect(JSON.stringify(snapshot)).not.toMatch(/private-user|\/Users\/|state\.vscdb/u);
    service.dispose();
  });

  it("caches per provider for 5 minutes, honors force: true, and supports single-provider refresh", async () => {
    let clock = Date.parse("2026-11-25T08:00:00.000Z");
    const claudeFetch = vi.fn(async (): Promise<ProviderQuotaSnapshot> => ({
      provider: "claude",
      plan: "Max",
      status: "ok",
      windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 20 }],
      updatedAt: new Date(clock).toISOString(),
    }));
    const codexFetch = vi.fn(async (): Promise<ProviderQuotaSnapshot> => ({
      provider: "codex",
      plan: "Plus",
      status: "ok",
      windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 40 }],
      updatedAt: new Date(clock).toISOString(),
    }));

    const service = new RateLimitService({
      providers: [
        { id: "claude", fetch: claudeFetch },
        { id: "codex", fetch: codexFetch },
      ],
      now: () => clock,
    });

    expect(service.getSnapshot()).toEqual({ providers: [], refreshing: false });

    const first = await service.refresh();
    expect(first.providers.map((p) => p.provider)).toEqual(["claude", "codex"]);
    expect(first.refreshing).toBe(false);
    expect(claudeFetch).toHaveBeenCalledTimes(1);
    expect(codexFetch).toHaveBeenCalledTimes(1);

    // Within 5-minute TTL -> served from cache.
    clock += CACHE_TTL_MS - 1_000;
    await service.refresh();
    expect(claudeFetch).toHaveBeenCalledTimes(1);
    expect(codexFetch).toHaveBeenCalledTimes(1);

    // Single-provider forced refresh -> only codex re-fetches.
    await service.refresh({ provider: "codex", force: true });
    expect(claudeFetch).toHaveBeenCalledTimes(1);
    expect(codexFetch).toHaveBeenCalledTimes(2);

    // Advance past TTL for claude -> only stale provider re-fetches.
    clock += 2_000;
    await service.refresh();
    expect(claudeFetch).toHaveBeenCalledTimes(2);
    expect(codexFetch).toHaveBeenCalledTimes(2);
  });

  it("deduplicates concurrent in-flight refreshes and notifies subscribers", async () => {
    let resolveFetch!: (snapshot: ProviderQuotaSnapshot) => void;
    const claudeFetch = vi.fn(
      () =>
        new Promise<ProviderQuotaSnapshot>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const service = new RateLimitService({
      providers: [{ id: "claude", fetch: claudeFetch }],
    });

    const events: RateLimitsSnapshot[] = [];
    const unsubscribe = service.subscribe((snapshot) => {
      events.push(snapshot);
    });
    // Failing subscriber should be isolated.
    service.subscribe(() => {
      throw new Error("boom listener");
    });

    const p1 = service.refresh();
    const p2 = service.refresh();

    expect(claudeFetch).toHaveBeenCalledTimes(1);
    expect(events).toHaveLength(1);
    expect(events[0].refreshing).toBe(true);

    resolveFetch({
      provider: "claude",
      status: "ok",
      windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 10 }],
      updatedAt: "2026-11-25T08:00:00.000Z",
    });

    const [s1, s2] = await Promise.all([p1, p2]);
    expect(s1.refreshing).toBe(false);
    expect(s2.providers[0].windows[0].usedPercent).toBe(10);
    expect(events).toHaveLength(2);
    expect(events[1].refreshing).toBe(false);

    unsubscribe();
    const p3 = service.refresh({ force: true });
    resolveFetch({
      provider: "claude",
      status: "ok",
      windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 11 }],
      updatedAt: "2026-11-25T08:01:00.000Z",
    });
    await p3;
    expect(events).toHaveLength(2);
  });

  it("isolates provider errors, preserves last known windows on transient error, and supports register()", async () => {
    let shouldFail = false;
    const flakeyClaude: RateLimitProvider = {
      id: "claude",
      fetch: async () => {
        if (shouldFail) throw new Error("upstream 502");
        return {
          provider: "claude",
          plan: "Team",
          status: "ok",
          windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 55 }],
          updatedAt: "2026-11-25T08:00:00.000Z",
        };
      },
    };
    const healthyCodex: RateLimitProvider = {
      id: "codex",
      fetch: async () => ({
        provider: "codex",
        status: "ok",
        windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 12 }],
        updatedAt: "2026-11-25T08:00:00.000Z",
      }),
    };

    const service = new RateLimitService({
      providers: [flakeyClaude, healthyCodex],
      now: () => Date.parse("2026-11-25T08:05:00.000Z"),
    });

    await service.refresh();
    shouldFail = true;
    const afterError = await service.refresh({ force: true });

    const claudeSnap = afterError.providers.find((p) => p.provider === "claude");
    const codexSnap = afterError.providers.find((p) => p.provider === "codex");
    expect(claudeSnap?.status).toBe("error");
    expect(claudeSnap?.error).toBe("查询额度失败");
    expect(claudeSnap?.plan).toBe("Team");
    expect(claudeSnap?.windows).toEqual([
      { id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 55 },
    ]);
    expect(codexSnap?.status).toBe("ok");

    // Register a new pluggable provider dynamically.
    service.register({
      id: "gemini",
      fetch: async () => ({
        provider: "gemini",
        status: "ok",
        windows: [{ id: "daily", label: "日", detailLabel: "每日窗口", usedPercent: 30 }],
        updatedAt: "2026-11-25T08:06:00.000Z",
      }),
    });
    expect(service.providers.map((p) => p.id)).toEqual(["claude", "codex", "gemini"]);

    const afterRegister = await service.refresh({ provider: "gemini" });
    expect(afterRegister.providers.find((p) => p.provider === "gemini")?.status).toBe("ok");
  });

  it("cleans up inFlight tracking if a custom provider throws synchronously before returning a promise", async () => {
    let calls = 0;
    const syncThrowingProvider: RateLimitProvider = {
      id: "claude",
      fetch: () => {
        calls += 1;
        if (calls === 1) throw new Error("sync boom");
        return Promise.resolve({
          provider: "claude",
          status: "ok",
          windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 22 }],
          updatedAt: "2026-11-25T08:00:00.000Z",
        });
      },
    };
    const service = new RateLimitService({
      providers: [syncThrowingProvider],
      now: () => Date.parse("2026-11-25T08:00:00.000Z"),
    });

    const first = await service.refresh({ force: true });
    expect(first.refreshing).toBe(false);
    expect(first.providers[0]?.status).toBe("error");
    expect(first.providers[0]?.error).toBe("查询额度失败");

    const second = await service.refresh({ force: true });
    expect(calls).toBe(2);
    expect(second.refreshing).toBe(false);
    expect(second.providers[0]?.status).toBe("ok");
    expect(second.providers[0]?.windows[0]?.usedPercent).toBe(22);
  });

  it("discards late completions from a provider replaced via register()", async () => {
    let resolveOriginal!: (snapshot: ProviderQuotaSnapshot) => void;
    const originalProvider: RateLimitProvider = {
      id: "codex",
      fetch: () => new Promise<ProviderQuotaSnapshot>((resolve) => { resolveOriginal = resolve; }),
    };
    const replacementProvider: RateLimitProvider = {
      id: "codex",
      fetch: async () => ({
        provider: "codex",
        status: "ok",
        windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 15 }],
        updatedAt: "2026-11-25T08:01:00.000Z",
      }),
    };
    const service = new RateLimitService({
      providers: [originalProvider],
      now: () => Date.parse("2026-11-25T08:01:00.000Z"),
    });

    const originalRefresh = service.refresh({ provider: "codex" });
    service.register(replacementProvider);
    const replacementSnap = await service.refresh({ provider: "codex", force: true });
    expect(replacementSnap.providers[0]?.windows[0]?.usedPercent).toBe(15);

    // Original provider resolves late after being replaced; it must NOT overwrite replacement cache.
    resolveOriginal({
      provider: "codex",
      status: "ok",
      windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 99 }],
      updatedAt: "2026-11-25T08:00:00.000Z",
    });
    await originalRefresh;

    const cached = service.getSnapshot();
    expect(cached.providers[0]?.windows[0]?.usedPercent).toBe(15);
  });

  it("skips disabled providers, clears their cache and aborts in-flight fetches when isProviderEnabled returns false", async () => {
    let claudeEnabled = true;
    let aborted = false;
    let resolveInFlight!: (snapshot: ProviderQuotaSnapshot) => void;
    let callCount = 0;

    const claudeProvider: RateLimitProvider = {
      id: "claude",
      fetch: (options) => {
        callCount += 1;
        if (callCount === 1) {
          return Promise.resolve({
            provider: "claude",
            plan: "Max",
            status: "ok",
            windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 25 }],
            updatedAt: "2026-11-25T08:00:00.000Z",
          });
        }
        return new Promise<ProviderQuotaSnapshot>((resolve) => {
          options?.signal?.addEventListener("abort", () => { aborted = true; }, { once: true });
          resolveInFlight = resolve;
        });
      },
    };
    const codexProvider: RateLimitProvider = {
      id: "codex",
      fetch: async () => ({
        provider: "codex",
        plan: "Plus",
        status: "ok",
        windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 40 }],
        updatedAt: "2026-11-25T08:00:00.000Z",
      }),
    };

    const service = new RateLimitService({
      providers: [claudeProvider, codexProvider],
      isProviderEnabled: async (provider) => (provider === "claude" ? claudeEnabled : true),
      now: () => Date.parse("2026-11-25T08:00:00.000Z"),
    });

    await service.refresh();
    expect(service.getSnapshot().providers.map((p) => p.provider)).toEqual(["claude", "codex"]);

    // Start a second Claude fetch, then disable Claude and refresh.
    const inflightPromise = service.refresh({ provider: "claude", force: true });
    await Promise.resolve();
    claudeEnabled = false;
    const emitted: RateLimitsSnapshot[] = [];
    service.subscribe((snap) => emitted.push(snap));

    const afterDisable = await service.refresh({ provider: "claude", force: true });
    expect(aborted).toBe(true);
    expect(afterDisable.providers.map((p) => p.provider)).toEqual(["codex"]);
    expect(emitted.at(-1)?.providers.map((p) => p.provider)).toEqual(["codex"]);

    // Late resolution of aborted fetch must not repopulate cache.
    resolveInFlight?.({
      provider: "claude",
      status: "ok",
      windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 88 }],
      updatedAt: "2026-11-25T08:01:00.000Z",
    });
    await inflightPromise;
    expect(service.getSnapshot().providers.map((p) => p.provider)).toEqual(["codex"]);
    expect(callCount).toBe(2);
  });

  it("invalidates a single provider or all providers immediately and notifies subscribers", async () => {
    const service = new RateLimitService({
      providers: [
        {
          id: "claude",
          fetch: async () => ({
            provider: "claude",
            status: "ok",
            windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 10 }],
            updatedAt: "2026-11-25T08:00:00.000Z",
          }),
        },
        {
          id: "codex",
          fetch: async () => ({
            provider: "codex",
            status: "ok",
            windows: [{ id: "5h", label: "5h", detailLabel: "5 小时窗口", usedPercent: 20 }],
            updatedAt: "2026-11-25T08:00:00.000Z",
          }),
        },
      ],
    });

    await service.refresh();
    const emitted: RateLimitsSnapshot[] = [];
    service.subscribe((snap) => emitted.push(snap));

    service.invalidate("claude");
    expect(service.getSnapshot().providers.map((p) => p.provider)).toEqual(["codex"]);
    expect(emitted).toHaveLength(1);
    expect(emitted[0].providers.map((p) => p.provider)).toEqual(["codex"]);

    service.invalidate();
    expect(service.getSnapshot().providers).toEqual([]);
    expect(emitted).toHaveLength(2);
  });
});

describe("registerRateLimitsIpc", () => {
  it("registers get/refresh handlers and validates refresh inputs strictly", async () => {
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    const snapshot: RateLimitsSnapshot = {
      providers: [],
      refreshing: false,
    };
    const service = {
      getSnapshot: vi.fn(() => snapshot),
      refresh: vi.fn(async () => snapshot),
    };

    registerRateLimitsIpc(
      (channel, listener) => {
        handlers.set(channel, listener);
      },
      { rateLimits: service },
    );

    expect([...handlers.keys()]).toEqual([rateLimitChannels.get, rateLimitChannels.refresh]);

    const fakeEvent = {} as Electron.IpcMainInvokeEvent;
    await expect(handlers.get(rateLimitChannels.get)!(fakeEvent, undefined)).resolves.toEqual(snapshot);
    expect(service.getSnapshot).toHaveBeenCalledTimes(1);

    await handlers.get(rateLimitChannels.refresh)!(fakeEvent, undefined);
    expect(service.refresh).toHaveBeenLastCalledWith({}, "manual");

    await handlers.get(rateLimitChannels.refresh)!(fakeEvent, { provider: "claude", force: true });
    expect(service.refresh).toHaveBeenLastCalledWith({ provider: "claude", force: true }, "manual");

    await expect(
      handlers.get(rateLimitChannels.refresh)!(fakeEvent, { provider: "not-a-real-agent" }),
    ).rejects.toThrow("无效的额度提供方");

    await expect(
      handlers.get(rateLimitChannels.refresh)!(fakeEvent, { force: "yes" }),
    ).rejects.toThrow("无效的强制刷新参数");

    await expect(
      handlers.get(rateLimitChannels.refresh)!(fakeEvent, ["bad"]),
    ).rejects.toThrow("无效的额度刷新参数");
  });

  it("throws a clear error when rateLimits dependency is absent", async () => {
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerRateLimitsIpc(
      (channel, listener) => {
        handlers.set(channel, listener);
      },
      {},
    );
    const fakeEvent = {} as Electron.IpcMainInvokeEvent;
    await expect(handlers.get(rateLimitChannels.get)!(fakeEvent, undefined)).rejects.toThrow(
      "这个版本没有额度查询服务",
    );
  });
});
