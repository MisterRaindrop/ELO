import { execFile, spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { isManagedAuthFile } from "../provider-accounts/profile-paths";
import { ANTIGRAVITY_USAGE_ARGS, createAntigravityRateLimitProvider } from "./antigravity-provider";
import { createCursorRateLimitProvider } from "./cursor-provider";
import { rateLimitFetch } from "./http-fetch";
import { createOpenCodeRateLimitProvider } from "./opencode-provider";
import { RateLimitService } from "./RateLimitService";
import { querySqliteReadOnly } from "./sqlite-readonly";
import type { RateLimitProvider } from "./types";
import { resolveCliBinary } from "./utils";

vi.mock("node:child_process", { spy: true });
vi.mock("node:fs/promises", { spy: true });
vi.mock("../provider-accounts/profile-paths", { spy: true });
vi.mock("./http-fetch", { spy: true });
vi.mock("./sqlite-readonly", { spy: true });
vi.mock("./utils", async (load) => ({
  ...await load<typeof import("./utils")>(),
  resolveCliBinary: vi.fn().mockResolvedValue(undefined),
}));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it("keeps construction lazy and polls all five providers on startup with scoped environments", async () => {
  const home = await mkdtemp(join(tmpdir(), "elo-rate-limits-"));
  const env = vi.fn(() => ({
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    CLAUDE_CODE_OAUTH_TOKEN: "fixture-token", OPENCODE_API_KEY: "fixture-key",
  }));
  const service = new RateLimitService({ env, accountIdentity: async () => "work" });
  try {
    expect(service.getSnapshot()).toEqual({ providers: [], refreshing: false });
    expect(env).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
    expect(querySqliteReadOnly).not.toHaveBeenCalled();
    expect(rateLimitFetch).not.toHaveBeenCalled();
    vi.mocked(rateLimitFetch).mockImplementation(async () => Response.json({
      five_hour: { utilization: 12 }, usage: { rolling: { percent: 22 }, weekly: { percent: 35 } },
    }));
    const { providers } = await service.refresh();
    expect(providers.map(({ provider, status }) => [provider, status])).toEqual([
      ["claude", "ok"], ["codex", "unavailable"], ["antigravity", "unavailable"],
      ["cursor", "unauthenticated"], ["opencode", "ok"],
    ]);
    expect(env).toHaveBeenCalledWith("claude", "work");
    expect(env).toHaveBeenCalledWith("codex", "work");
    expect(env).toHaveBeenCalledWith("cursor");
    expect(env).toHaveBeenCalledWith("antigravity");
    expect(env).toHaveBeenCalledWith("opencode", "work");
    expect(rateLimitFetch).toHaveBeenCalledTimes(2);
    expect(execFile).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    vi.mocked(rateLimitFetch).mockRestore();
    service.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

it("skips a disabled Claude account even during a failover probe", async () => {
  const env = vi.fn(() => ({}));
  const service = new RateLimitService({ env, isProviderEnabled: (provider) => provider !== "claude" });
  expect(await service.probeAccount("claude", "work")).toBeUndefined();
  expect(env).not.toHaveBeenCalled();
});

it("keeps manual checks inside an offline profile even with credentials for all three HTTP providers", async () => {
  const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error("Offline test profile"));
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected network request"));
  vi.stubGlobal("fetch", network);
  const home = join(tmpdir(), "isolated-quota-profile");
  const env = {
    HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"),
    OPENCODE_AUTH_CONTENT: JSON.stringify({ "opencode-go": { type: "api", key: "test-key" } }),
  };
  const service = new RateLimitService({
    disableSystemKeychain: true, disableCliProbes: true, fetchFn,
    resolveFetchContext: async () => ({ env }),
  });
  const token = "fixture." + Buffer.from(JSON.stringify({ sub: "test" })).toString("base64url") + ".fixture";
  vi.mocked(readFile).mockResolvedValueOnce(JSON.stringify({ accessToken: "fixture-claude" }));
  vi.mocked(isManagedAuthFile).mockResolvedValueOnce(true);
  vi.mocked(querySqliteReadOnly).mockResolvedValueOnce({
    status: "ok", rows: [{ key: "cursorAuth/accessToken", value: token }],
  });
  const { providers } = await service.refresh({ force: true }, "manual");
  expect(providers.filter(({ status }) => status === "error").map(({ provider, error }) => [provider, error]))
    .toEqual([["claude", "网络请求失败"], ["cursor", "Cursor 额度请求失败"], ["opencode", "OpenCode Go 额度请求失败"]]);
  expect(fetchFn).toHaveBeenCalledTimes(3);
  expect(network).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  expect(resolveCliBinary).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it("binds the resolved account environment once per refresh and independently for a concurrent probe", async () => {
  const env = vi.fn(() => { throw new Error("Legacy environment must not be read"); });
  const accountIdentity = vi.fn(async () => "system");
  const resolveFetchContext = vi.fn(async (_provider: string, accountId?: string) => ({
    accountId, activeAccountId: "system", env: { CLAUDE_CODE_OAUTH_TOKEN: accountId ?? "override" },
  }));
  const fetchFn = vi.fn<typeof fetch>(async (_url, init) => Response.json({
    five_hour: { utilization: new Headers(init?.headers).get("Authorization") === "Bearer override" ? 72 : 15 },
  }));
  const service = new RateLimitService({ env, resolveFetchContext, accountIdentity, fetchFn });
  const [snapshot, probe] = await Promise.all([
    service.refresh({ provider: "claude" }), service.probeAccount("claude", "work"),
  ]);
  expect(env).not.toHaveBeenCalled();
  expect(resolveFetchContext.mock.calls).toEqual([["claude"], ["claude", "work"]]);
  expect(accountIdentity).toHaveBeenCalledExactlyOnceWith("claude");
  expect(snapshot.providers[0]?.windows[0]?.usedPercent).toBe(72);
  expect(probe?.windows[0]?.usedPercent).toBe(15);
  expect(service.getAccountScopedSnapshot("claude", "system")).toBeUndefined();
  expect(service.getAccountScopedSnapshot("claude", "work")).toBeUndefined();

  // No stable identity ties a subsequent launch override to the original one.
  fetchFn.mockRejectedValueOnce(new Error("Offline"));
  const failed = await service.refresh({ provider: "claude", force: true });
  expect(failed.providers[0]).toMatchObject({ status: "error", windows: [] });
});

it.each([true, false])("drops a stale result after a switch, including provider failures (%s)", async (fail) => {
  const service = new RateLimitService({
    resolveFetchContext: async () => ({ accountId: "system", env: {} }),
    accountIdentity: async () => "work",
    providers: [{ id: "claude", fetch: async () => {
      if (fail) throw new Error("EACCES /Users/private");
      return { provider: "claude", status: "ok", windows: [], updatedAt: "2026-12-04T10:00:00Z" };
    } }],
  });
  expect(await service.refresh()).toEqual({ providers: [], refreshing: false });
});

it.each(["resolution", "fetch", "verification"])("sanitizes unexpected %s errors and keeps only verified windows", async (stage) => {
  let fail = false;
  const check = (step: string) => {
    if (fail && stage === step) throw new Error("EACCES /Users/private/credentials.json");
  };
  const service = new RateLimitService({
    resolveFetchContext: async () => { check("resolution"); return { accountId: "system", env: {} }; },
    accountIdentity: async () => { check("verification"); return "system"; },
    providers: [{ id: "claude", fetch: async () => {
      check("fetch");
      return {
        provider: "claude", status: "ok", updatedAt: "2026-12-04T10:00:00Z",
        windows: [{ id: "5h", label: "5h", detailLabel: "5h", usedPercent: 15 }],
      };
    } }],
  });
  await service.refresh();
  fail = true;
  const { providers } = await service.refresh({ force: true });
  expect(providers[0]).toMatchObject({
    status: "error", error: "查询额度失败", windows: stage === "fetch" ? [{ usedPercent: 15 }] : [],
  });
  expect(Boolean(service.getAccountScopedSnapshot("claude", "system"))).toBe(stage === "fetch");
});

it("respects separate Cursor, OpenCode, and agy opt-outs while allowing manual refreshes", async () => {
  const env = vi.fn(() => ({ OPENCODE_AUTH_CONTENT: "{}", OPENCODE_DB: ":memory:", OPENCODE_API_KEY: "fixture-key" }));
  const fetchFn = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({
    usage: { rolling: { status: "ok", percent: 30 }, weekly: { percent: 57 } },
    planUsage: { limit: 100, used: 25, totalPercentUsed: 25 },
  }));
  const resolveCommand = vi.fn(async () => "/fixture/agy");
  const runCommand = vi.fn(async ({ args }: { args: readonly string[] }) => ({
    code: 0, stdout: args[0] === "--version" ? "1.1.11" : "{}", stderr: "",
  }));
  const cursorToken = "fixture." + Buffer.from(JSON.stringify({ sub: "cursor-user" })).toString("base64url") + ".sig";
  const readCursorAuth = vi.fn(async () => ({
    status: "ok" as const,
    session: {
      token: { raw: cursorToken, subject: "cursor-user", expiresAtMs: null },
      source: "desktop" as const,
    },
  }));
  const enabled = new Set<string>();
  const service = new RateLimitService({
    providers: [
      createCursorRateLimitProvider({ readAuthSession: readCursorAuth, fetchFn }),
      createOpenCodeRateLimitProvider({ env, fetchFn }),
      createAntigravityRateLimitProvider({ resolveCommand, runCommand }),
    ],
    isBackgroundPollingEnabled: async (provider) => enabled.has(provider),
  });

  await service.refresh();
  await service.refresh({ force: true });
  await service.refresh({ provider: "cursor", force: true });
  await service.refresh({ provider: "opencode", force: true });
  expect(readCursorAuth).not.toHaveBeenCalled();
  expect(env).not.toHaveBeenCalled();
  expect(fetchFn).not.toHaveBeenCalled();
  expect(resolveCommand).not.toHaveBeenCalled();
  expect(runCommand).not.toHaveBeenCalled();

  const manual = await service.refresh({ force: true }, "manual");
  expect(readCursorAuth).toHaveBeenCalledOnce();
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(runCommand).toHaveBeenCalledTimes(2);
  expect(runCommand).toHaveBeenLastCalledWith(expect.objectContaining({ args: ANTIGRAVITY_USAGE_ARGS }));
  expect(await service.refresh({ force: true })).toEqual(manual);
  expect(readCursorAuth).toHaveBeenCalledOnce();
  expect(fetchFn).toHaveBeenCalledTimes(2);
  expect(runCommand).toHaveBeenCalledTimes(2);

  enabled.add("cursor");
  await service.refresh({ force: true });
  expect(readCursorAuth).toHaveBeenCalledTimes(2);
  expect(fetchFn).toHaveBeenCalledTimes(3);
  expect(runCommand).toHaveBeenCalledTimes(2);
  enabled.delete("cursor");

  enabled.add("opencode");
  await service.refresh({ force: true });
  expect(fetchFn).toHaveBeenCalledTimes(4);
  expect(runCommand).toHaveBeenCalledTimes(2);
  enabled.delete("opencode");
  enabled.add("antigravity");
  await service.refresh({ force: true });
  expect(fetchFn).toHaveBeenCalledTimes(4);
  expect(runCommand).toHaveBeenCalledTimes(4);
});

it("keeps Claude, Cursor, OpenCode, and Antigravity idle when disabled while allowing local Codex polling", async () => {
  const env = vi.fn(() => ({
    HOME: join(tmpdir(), "opt-in-default-off-home"),
    CLAUDE_CODE_OAUTH_TOKEN: "fixture-token",
    OPENCODE_API_KEY: "fixture-key",
  }));
  const fetchFn = vi.fn<typeof fetch>();
  const service = new RateLimitService({
    env,
    fetchFn,
    isProviderEnabled: (provider) => provider === "codex",
  });

  const bg = await service.refresh({ force: true }, "background");
  expect(bg.providers.map((p) => p.provider)).toEqual(["codex"]);
  const manual = await service.refresh({ force: true }, "manual");
  expect(manual.providers.map((p) => p.provider)).toEqual(["codex"]);
  expect(env).toHaveBeenCalledWith("codex", undefined);
  expect(env).not.toHaveBeenCalledWith("claude", expect.anything());
  expect(env).not.toHaveBeenCalledWith("cursor");
  expect(env).not.toHaveBeenCalledWith("opencode", expect.anything());
  expect(env).not.toHaveBeenCalledWith("antigravity");
  expect(fetchFn).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  expect(querySqliteReadOnly).not.toHaveBeenCalled();
  expect(vi.mocked(resolveCliBinary).mock.calls.every(([name]) => name === "codex")).toBe(true);
});

it.each([
  ["returns false", (): boolean => false],
  ["throws", (): boolean => { throw new Error("settings unavailable"); }],
  ["rejects", async (): Promise<boolean> => { throw new Error("settings unavailable"); }],
] as const)("skips enabled-provider work when the gate %s", async (_name, isProviderEnabled) => {
  const env = vi.fn(() => ({ OPENCODE_AUTH_CONTENT: "{}", OPENCODE_DB: ":memory:", OPENCODE_API_KEY: "fixture-key" }));
  const fetchFn = vi.fn();
  vi.stubGlobal("fetch", fetchFn);
  const accountIdentity = vi.fn();
  const service = new RateLimitService({ env, isProviderEnabled, accountIdentity });

  expect(await service.refresh({ force: true }, "manual")).toEqual({ providers: [], refreshing: false });
  expect(env).not.toHaveBeenCalled();
  expect(accountIdentity).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
  expect(rateLimitFetch).not.toHaveBeenCalled();
  expect(fetchFn).not.toHaveBeenCalled();
});

it("aborts a running provider and discards its late result when the gate starts rejecting", async () => {
  let complete!: (snapshot: Awaited<ReturnType<RateLimitProvider["fetch"]>>) => void;
  const fetch = vi.fn<RateLimitProvider["fetch"]>().mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
  const isProviderEnabled = vi.fn<() => boolean | Promise<boolean>>().mockReturnValueOnce(true)
    .mockImplementation(async () => { throw new Error("settings unavailable"); });
  const service = new RateLimitService({ providers: [{ id: "codex", fetch }], isProviderEnabled });
  const pending = service.refresh();
  const signal = fetch.mock.calls[0][0]?.signal;

  expect(await service.refresh({ force: true })).toEqual({ providers: [], refreshing: false });
  expect(signal?.aborted).toBe(true);
  complete({ provider: "codex", status: "ok", windows: [], updatedAt: "2026-12-04T10:00:00Z" });
  expect(await pending).toEqual({ providers: [], refreshing: false });
  expect(fetch).toHaveBeenCalledOnce();
});
