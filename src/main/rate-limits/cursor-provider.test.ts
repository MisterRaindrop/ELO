import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCursorRateLimitProvider,
  CURSOR_CURRENT_PERIOD_USAGE_URL,
  formatCursorPlan,
  mapCursorCurrentPeriodUsage,
  mapCursorLegacyRequestQuota,
  mapCursorUsageSummary,
  parseCursorQuota,
  parseCursorSessionToken,
  readCursorAuthSession,
  resolveCursorAuthPaths,
  type CursorAuthReadResult,
  type CursorProviderOptions,
} from "./cursor-provider";
import type { SqliteQueryOutcome } from "./sqlite-readonly";

const mocks = vi.hoisted(() => ({
  keychain: vi.fn<(...args: unknown[]) => Promise<{ stdout: string }>>(),
  sqlite: vi.fn<(path: string, sql: string) => Promise<SqliteQueryOutcome>>(),
}));
vi.mock("node:child_process", async (load) => ({
  ...await load<typeof import("node:child_process")>(),
  execFile: Object.assign(() => { throw new Error("Use the promisified keychain stub"); }, {
    [promisify.custom]: mocks.keychain,
  }),
}));
vi.mock("./sqlite-readonly", () => ({ querySqliteReadOnly: mocks.sqlite }));

const now = () => new Date("2026-01-01T00:00:00Z");
const subject = "auth0|user_fixture";
const expiration = now().getTime() / 1000 + 86_400;
function jwt(payload: Record<string, unknown> = { sub: subject, exp: expiration }): string {
  return `fixture.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}
const token = { raw: jwt(), subject, expiresAtMs: expiration * 1000 };
const auth: CursorAuthReadResult = { status: "ok", session: { token, source: "cli", membershipType: "team" } };

let home: string;
beforeEach(async () => {
  vi.resetAllMocks();
  mocks.keychain.mockRejectedValue(new Error("keychain item missing"));
  mocks.sqlite.mockResolvedValue({ status: "missing" });
  home = await mkdtemp(join(tmpdir(), "moshi-cursor-"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

function dashboard(options: CursorProviderOptions = {}) {
  const fetchFn = vi.fn<typeof fetch>();
  const provider = createCursorRateLimitProvider({ now, env: () => ({}), readAuthSession: async () => auth, fetchFn, ...options });
  return { fetchFn, provider };
}

const weekly = {
  billingCycleStart: "2026-01-01T00:00:00Z",
  billingCycleEnd: "2026-01-08T00:00:00Z",
  planUsage: { used: "9", limit: "20" },
};

describe("Cursor credential sources", () => {
  it("reads only the isolated Desktop database even when HOME matches the process home", async () => {
    vi.stubEnv("HOME", home);
    if (process.platform !== "win32") expect(homedir()).toBe(home);
    const cliRoot = join(home, ".cursor");
    await mkdir(cliRoot);
    await writeFile(join(cliRoot, "auth.json"), JSON.stringify({ accessToken: jwt({ sub: "cli" }) }));
    const dbPath = resolveCursorAuthPaths({ HOME: home }).desktopDbPaths[0];
    await mkdir(dirname(dbPath), { recursive: true });
    await writeFile(dbPath, "");
    mocks.keychain.mockResolvedValue({ stdout: jwt({ sub: "host" }) });
    mocks.sqlite.mockResolvedValue({ status: "ok", rows: [{ key: "cursorAuth/accessToken", value: token.raw }] });
    const { provider, fetchFn } = dashboard({
      disableKeychain: true, readAuthSession: undefined, cursorHome: cliRoot,
      env: () => ({ HOME: home, XDG_CONFIG_HOME: "/outside", USERPROFILE: "/outside", APPDATA: "/outside" }),
    });
    fetchFn.mockResolvedValue(Response.json(weekly));

    expect(await provider.fetch()).toMatchObject({ status: "ok", windows: [{ usedPercent: 45 }] });
    expect(mocks.keychain).not.toHaveBeenCalled();
    expect(mocks.sqlite).toHaveBeenCalledExactlyOnceWith(dbPath, expect.any(String));
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(CURSOR_CURRENT_PERIOD_USAGE_URL, expect.objectContaining({
      headers: expect.objectContaining({ Authorization: `Bearer ${token.raw}` }),
    }));
  });

  it.each([undefined, "", "relative"])("does not fall back to the host when isolated HOME is %s", async (HOME) => {
    const { provider, fetchFn } = dashboard({
      disableKeychain: true, readAuthSession: undefined, env: () => ({ HOME, USERPROFILE: home }),
    });
    expect(await provider.fetch()).toMatchObject({ status: "unauthenticated", windows: [] });
    expect(mocks.keychain).not.toHaveBeenCalled();
    expect(mocks.sqlite).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("ignores the process home when no isolated environment is supplied", async () => {
    vi.stubEnv("HOME", home);
    const [dbPath] = resolveCursorAuthPaths({ HOME: home }).desktopDbPaths;
    await mkdir(dirname(dbPath), { recursive: true });
    await writeFile(dbPath, "");
    const { provider, fetchFn } = dashboard({ disableKeychain: true, readAuthSession: undefined, env: undefined });
    expect(await provider.fetch()).toMatchObject({ status: "unauthenticated", windows: [] });
    expect(mocks.keychain).not.toHaveBeenCalled();
    expect(mocks.sqlite).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")("rejects an isolated Desktop database symlink outside HOME", async () => {
    const isolated = join(home, "isolated");
    const dbPath = resolveCursorAuthPaths({ HOME: isolated }).desktopDbPaths[0];
    await mkdir(dirname(dbPath), { recursive: true });
    await writeFile(join(home, "outside"), "");
    await symlink(join(home, "outside"), dbPath);
    const { provider, fetchFn } = dashboard({
      disableKeychain: true, readAuthSession: undefined, env: () => ({ HOME: isolated }),
    });
    expect(await provider.fetch()).toMatchObject({ status: "unauthenticated", windows: [] });
    expect(mocks.keychain).not.toHaveBeenCalled();
    expect(mocks.sqlite).not.toHaveBeenCalled();
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== "darwin")("uses a live macOS keychain entry ahead of CLI and desktop credentials", async () => {
    const cliRoot = join(home, "cli");
    await mkdir(cliRoot);
    await writeFile(join(cliRoot, "auth.json"), JSON.stringify({ accessToken: jwt({ sub: "cli-account" }) }));
    mocks.keychain.mockResolvedValue({ stdout: ` "${token.raw}"\n` });
    const result = await readCursorAuthSession({ env: {}, cursorHome: cliRoot, nowMs: now().getTime() });
    expect(result).toEqual({ status: "ok", session: { token, source: "keychain" } });
    expect(mocks.keychain).toHaveBeenCalledExactlyOnceWith(
      "/usr/bin/security", ["find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w"],
      { timeout: 2500, encoding: "utf8", maxBuffer: 256 * 1024 },
    );
    expect(mocks.sqlite).not.toHaveBeenCalled();
  });

  it("skips an expired CLI JWT for a live read-only Desktop session", async () => {
    const cliRoot = join(home, "cli");
    await mkdir(cliRoot);
    await writeFile(join(cliRoot, "auth.json"), JSON.stringify({ accessToken: jwt({ sub: "expired", exp: expiration - 86_400 }) }));
    const desktopStateDbPath = join(home, "state.vscdb");
    mocks.sqlite.mockResolvedValue({ status: "ok", rows: [
      { key: null, value: "ignored" },
      { key: "cursorAuth/accessToken", value: token.raw },
      { key: "cursorAuth/stripeMembershipType", value: "unified_pro_plus" },
    ] });
    expect(await readCursorAuthSession({
      env: { HOME: home }, cursorHome: cliRoot, desktopStateDbPath, skipKeychain: true, nowMs: now().getTime(),
    })).toEqual({
      status: "ok", session: { token, source: "desktop", membershipType: "unified_pro_plus" },
    });
    expect(mocks.sqlite).toHaveBeenCalledExactlyOnceWith(
      desktopStateDbPath, expect.stringMatching(/^SELECT key, value FROM ItemTable.*'cursorAuth\/accessToken'/u),
    );
    expect(mocks.keychain).not.toHaveBeenCalled();
  });

  it("returns an expired session for a re-login message without attempting a request", async () => {
    const expired = { ...token, raw: jwt({ sub: subject, exp: expiration - 86_400 }), expiresAtMs: now().getTime() };
    await writeFile(join(home, "auth.json"), JSON.stringify({ accessToken: expired.raw }));
    mocks.sqlite.mockResolvedValue({ status: "ok", rows: [{ key: "cursorAuth/cachedEmail", value: "no-token@example.test" }] });
    const localAuth = () => readCursorAuthSession({
      env: { HOME: home }, cursorHome: home, skipKeychain: true, nowMs: now().getTime(),
    });
    expect(await localAuth()).toEqual({ status: "ok", session: { source: "cli", token: expired } });
    const { fetchFn, provider } = dashboard({ readAuthSession: localAuth });
    expect(await provider.fetch()).toMatchObject({ status: "unauthenticated", windows: [], error: expect.stringContaining("登录已过期") });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("treats malformed files and JWTs as missing and supports a token without an expiry claim", async () => {
    await writeFile(join(home, "auth.json"), "[]");
    const options = { env: { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home }, cursorHome: home, skipKeychain: true };
    expect(await readCursorAuthSession(options)).toEqual({ status: "missing" });
    await writeFile(join(home, "auth.json"), JSON.stringify({ accessToken: "invalid." }));
    expect(await readCursorAuthSession(options)).toEqual({ status: "missing" });
    expect(parseCursorSessionToken(jwt({ exp: expiration }))).toBeNull();
    expect(parseCursorSessionToken("fake.@@@.invalid")).toBeNull();
    expect(parseCursorSessionToken('""')).toBeNull();
    const raw = jwt({ sub: subject, exp: String(expiration) });
    expect(parseCursorSessionToken(raw)).toEqual({ raw, subject, expiresAtMs: null });
  });

  it("reports a failed installation probe", async () => {
    const detectInstalled = vi.fn().mockRejectedValue(new Error("probe failed"));
    expect(await createCursorRateLimitProvider({ detectInstalled, now }).fetch()).toMatchObject({
      status: "unauthenticated", windows: [], error: "未检测到 Cursor 登录状态",
    });
    expect(detectInstalled).toHaveBeenCalledOnce();
  });

  it.each(["environment", "thrown", "returned"])("sanitizes %s credential errors", async (source) => {
    const detail = "EACCES: /Users/private-user/Library/Application Support/Cursor/state.vscdb";
    const fail = async (): Promise<never> => { throw new Error(detail); };
    const { provider, fetchFn } = dashboard({
      env: source === "environment" ? fail : () => ({}),
      readAuthSession: source === "thrown" ? fail : async () => ({ status: "error", error: detail }),
    });
    const snapshot = await provider.fetch();
    expect(snapshot).toMatchObject({ status: "error", windows: [], error: "读取 Cursor 登录状态失败" });
    expect(JSON.stringify(snapshot)).not.toMatch(/private-user|\/Users\/|state\.vscdb/u);
    expect(fetchFn).not.toHaveBeenCalled();
  });
});

describe("Cursor dashboard", () => {
  it.each([
    [401, "unauthenticated", "登录已过期"],
    [403, "unauthenticated", "登录已过期"],
    [429, "error", "HTTP 429"],
    [302, "error", "HTTP 302"],
    [500, "error", "HTTP 500"],
  ])("handles HTTP %i without following redirects or leaking the response", async (code, status, error) => {
    const { provider, fetchFn } = dashboard();
    fetchFn.mockResolvedValue(new Response("fixture-only", { status: code, headers: { Location: "https://login.test/" } }));
    expect(await provider.fetch()).toMatchObject({ status, windows: [], plan: "Team", error: expect.stringContaining(error) });
    expect(fetchFn).toHaveBeenCalledExactlyOnceWith(CURSOR_CURRENT_PERIOD_USAGE_URL, expect.objectContaining({
      method: "POST", body: "{}", redirect: "manual", credentials: "omit",
      headers: {
        Authorization: `Bearer ${token.raw}`, Accept: "application/json",
        "Connect-Protocol-Version": "1", "Content-Type": "application/json",
      },
    }));
  });

  it("reports invalid JSON and sanitizes a network rejection", async () => {
    const { provider, fetchFn } = dashboard();
    fetchFn.mockResolvedValueOnce(new Response("<html>unexpected login page</html>"));
    fetchFn.mockRejectedValueOnce(new Error("不支持的代理协议 /Users/private-user/network.json", { cause: { code: "ECONNRESET" } }));
    expect(await provider.fetch()).toMatchObject({ status: "error", error: "无法解析 Cursor 额度响应" });
    expect(await provider.fetch()).toMatchObject({ status: "error", error: "Cursor 额度请求失败" });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it("reports weekly plan usage and the on-demand spend pool", async () => {
    const { provider, fetchFn } = dashboard();
    fetchFn.mockResolvedValue(Response.json({
      ...weekly, membershipType: "unified_pro_plus",
      spendLimitUsage: { individualUsed: 25, individualLimit: 100 },
    }));
    const snapshot = await provider.fetch();
    expect(snapshot).toMatchObject({
      status: "ok", plan: "Pro+", windows: [
        { id: "weekly", usedPercent: 45, resetsAt: "2026-01-08T00:00:00.000Z" },
        { id: "on-demand", usedPercent: 25 },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain(token.raw);
  });

  it("keeps the plan from local metadata for a native response with zero usage", async () => {
    const { provider, fetchFn } = dashboard();
    fetchFn.mockResolvedValue(Response.json({ ...weekly, planUsage: { autoPercentUsed: 0, apiPercentUsed: 0 } }));
    expect(await provider.fetch()).toMatchObject({
      status: "ok", plan: "Team", windows: [{ id: "cursor-models", usedPercent: 0 }, { id: "other-models", usedPercent: 0 }],
    });
  });

  it("returns an unlimited plan without a legacy request", async () => {
    const { provider, fetchFn } = dashboard();
    fetchFn.mockResolvedValue(Response.json({ membershipType: "enterprise", isUnlimited: true }));
    expect(await provider.fetch()).toMatchObject({
      status: "ok", plan: "Enterprise", windows: [], noteEn: "Unlimited usage plan",
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("recognizes legacy request quotas and does not invent a quota when data is missing", async () => {
    const { provider, fetchFn } = dashboard();
    fetchFn.mockResolvedValueOnce(Response.json({ "gpt-4": { numRequests: 3, maxRequestUsage: 10 } }))
      .mockResolvedValueOnce(Response.json({ membershipType: "free" }));
    expect(await provider.fetch()).toMatchObject({ status: "ok", windows: [{ usedPercent: 30 }] });
    expect(await provider.fetch()).toMatchObject({ status: "unavailable", windows: [], plan: "Free" });
  });

  it("falls through from an empty custom adapter, and stops before auth when the adapter throws", async () => {
    const readQuota = vi.fn().mockResolvedValueOnce({ windows: [] }).mockRejectedValueOnce(new Error("adapter offline"));
    const readAuthSession = vi.fn().mockResolvedValue(auth);
    const { provider, fetchFn } = dashboard({ readQuota, readAuthSession });
    fetchFn.mockResolvedValue(Response.json({ isUnlimited: true }));
    expect(await provider.fetch()).toMatchObject({ status: "ok", noteEn: "Unlimited usage plan" });
    expect(await provider.fetch()).toMatchObject({ status: "error", windows: [], error: "读取 Cursor 额度失败" });
    expect(readAuthSession).toHaveBeenCalledOnce();
    expect(fetchFn).toHaveBeenCalledOnce();
  });
});

describe("Cursor usage mapping", () => {
  it("takes an enabled overall pool over a disabled plan and clamps each percentage", () => {
    expect(mapCursorUsageSummary(null)).toMatchObject({ windows: [], hasPlanPools: false });
    const mapped = mapCursorUsageSummary({
      membershipType: "custom-enterprise",
      individualUsage: { plan: { enabled: false, autoPercentUsed: 90 }, overall: {
        enabled: true, autoPercentUsed: " 130 ", apiPercentUsed: "-2",
      }, onDemand: { enabled: true, totalPercentUsed: "5", limit: 0 } },
    });
    expect(mapped).toMatchObject({ plan: "Custom Enterprise", hasPlanPools: true, allPlanPoolsZero: false, periodMinutes: 43_200 });
    expect(mapped.windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([
      ["cursor-models", 100], ["other-models", 0], ["on-demand", 5],
    ]);
    expect(mapCursorCurrentPeriodUsage({ ...weekly, billingCycleEnd: weekly.billingCycleStart })).toBeNull();
    expect(mapCursorCurrentPeriodUsage({ ...weekly, planUsage: { enabled: false, used: 1, limit: 2 } })).toBeNull();
    expect(formatCursorPlan("business")).toBe("Business");
    expect(formatCursorPlan("hobby")).toBe("Free");
  });

  it("chooses the largest valid legacy quota and clamps a month-end reset date", () => {
    expect(mapCursorLegacyRequestQuota(null)).toBeNull();
    expect(mapCursorLegacyRequestQuota({
      startOfMonth: "2026-01-31T12:13:14.321Z",
      small: { numRequests: 9, maxRequestUsage: 10 },
      large: { numRequests: "30", maxRequestUsage: "100" },
      bad: { numRequests: "Infinity", maxRequestUsage: 1000 },
    })).toMatchObject({ id: "monthly", usedPercent: 30, resetsAt: "2026-02-28T12:13:14.321Z" });
  });

  it("normalizes valid prebuilt quota windows before checking legacy primary and secondary slots", () => {
    expect(parseCursorQuota(null)).toEqual({ windows: [] });
    expect(parseCursorQuota({
      plan: " Enterprise ",
      primary: { usedPercent: 22 },
      windows: [null, { id: "invalid" }, { id: "invalid", label: "Bad", detailLabel: "Bad" }, {
        id: "selected", label: "额度", labelEn: "Quota", detailLabel: "细节", detailLabelEn: "Details",
        remaining_percent: 102, group: "custom", resets_at: 1767225600,
      }],
    })).toEqual({
      plan: "Enterprise", windows: [{
        id: "selected", label: "额度", labelEn: "Quota", detailLabel: "细节", detailLabelEn: "Details",
        usedPercent: 0, group: "custom", resetsAt: "2026-01-01T00:00:00.000Z",
      }],
    });
    expect(parseCursorQuota({
      windows: [null], primary: { used_percent: 12 }, secondary: { remainingPercent: 70 },
    }).windows.map(({ id, usedPercent }) => [id, usedPercent])).toEqual([["primary", 12], ["secondary", 30]]);
  });
});
