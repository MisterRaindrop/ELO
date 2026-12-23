import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UsageDailyRow, UsageReportQuery, UsageSessionRow, UsageStatsReport } from "../../shared/usage-stats";
import { MobileUsageStats } from "./mobile-usage-stats";

const now = new Date(2026, 11, 10, 12);
const lastScanAt = now.getTime() - 60_000;

function stats(overrides: Partial<UsageStatsReport> = {}): UsageStatsReport {
  return {
    range: "all", trackedSince: 0, sessionsStarted: 0, workingMs: 0, prsCreated: 0,
    scanning: false, lastScanAt,
    providers: { claude: { enabled: true }, codex: { enabled: true }, google: { enabled: true } },
    sources: [
      { key: "local", label: "", local: true, lastScanAt, partial: false, files: 3 },
      { key: "host:linux", label: "Linux", local: false, lastScanAt, partial: false, files: 1 },
    ],
    daily: [], sessions: [], sessionCounts: [], models: [], projects: [],
    ...overrides,
  };
}

function day(day: string, total: number, overrides: Partial<UsageDailyRow> = {}): UsageDailyRow {
  return {
    day, total, provider: "claude", source: "local", input: total, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0,
    activity: 1, zeroCacheReadActivity: 1, cost: null, unpriced: false, ...overrides,
  };
}

function session(sessionId: string, lastAt: number, overrides: Partial<UsageSessionRow> = {}): UsageSessionRow {
  return {
    sessionId, lastAt, firstAt: lastAt - 5_000, provider: "claude", source: "local", cwd: "/Users/me/worktrees/demo-repo-9c6c9035/",
    model: "claude-opus-5-5", total: 150, input: 50, cacheRead: 100, cacheWrite: 0, output: 0, reasoning: 0,
    activity: 12, cost: 1.5, unpriced: false, ...overrides,
  };
}

function setup(snapshot = stats()) {
  const source = {
    report: vi.fn(async (query: UsageReportQuery = {}) => ({ ...snapshot, range: query.range ?? "all" as const })),
    scan: vi.fn(async () => snapshot),
  };
  return { source, bridge: new MobileUsageStats(source) };
}

describe("mobile usage stats", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });
  afterEach(() => vi.useRealTimers());

  it("aggregates tokens, prices, activity, models and rolling usage across providers and hosts", async () => {
    const { bridge, source } = setup(stats({
      daily: [
        day("2026-12-10", 1000, { input: 100, cacheWrite: 20, cacheRead: 800, output: 80, cost: 3, activity: 10 }),
        day("2026-12-08", 100, { provider: "google", input: 25, cacheRead: 75, cost: 0.5, activity: 5 }),
        day("2026-12-10", 100, { source: "host:linux", input: 0, cacheRead: 100, unpriced: true, activity: 2 }),
        day("2026-12-09", 100, { provider: "codex", input: 50, output: 50, reasoning: 20, cost: 2, activity: 4 }),
      ],
      models: [
        { provider: "claude", source: "local", model: "claude-sonnet", total: 500, cost: 3, unpriced: false },
        { provider: "claude", source: "local", model: "claude-opus-5-5", total: 450, cost: 1, unpriced: false },
        { provider: "claude", source: "host:linux", model: "claude-opus-5-5", total: 100, cost: null, unpriced: true },
        { provider: "google", source: "local", model: "gemini", total: 100, cost: 0.5, unpriced: false },
      ],
      sessionCounts: [
        { provider: "claude", source: "local", sessions: 3 }, { provider: "claude", source: "host:linux", sessions: 5 },
        { provider: "google", source: "local", sessions: 1 },
      ],
      providerWindows: [
        { provider: "claude", source: "local", window: "5h", total: 1000, activity: 10, cost: 3, unpriced: false },
        { provider: "claude", source: "host:linux", window: "5h", total: 100, activity: 2, cost: null, unpriced: true },
        { provider: "claude", source: "local", window: "7d", total: 3000, activity: 30, cost: 9, unpriced: false },
        { provider: "claude", source: "host:linux", window: "7d", total: 400, activity: 11, cost: 1, unpriced: false },
      ],
      sessions: [session("session-id", lastScanAt)],
    }));
    const result = await bridge.report();
    expect(source.report).toHaveBeenCalledExactlyOnceWith({});
    expect(source.scan).not.toHaveBeenCalled();
    expect(Object.keys(result)).toEqual(["range", "updatedAt", "scanning", "overview", "daily", "providers", "recentSessions"]);
    expect(result).toMatchObject({ range: "all", updatedAt: lastScanAt, scanning: false });
    expect(result.overview).toEqual({
      totalTokens: 1300, estimatedCost: 5.5, unpriced: true, activeDays: 3, cacheReadShare: 975 / 1170,
      peakDay: "2026-12-10", peakDayTokens: 1100, tokenMix: { input: 175, cacheWrite: 20, cacheRead: 975, output: 130, reasoning: 20 },
    });
    expect(result.daily).toEqual([
      { day: "2026-12-08", total: 100, cost: 0.5, activity: 5, level: 1 },
      { day: "2026-12-09", total: 100, cost: 2, activity: 4, level: 1 },
      { day: "2026-12-10", total: 1100, cost: 3, activity: 12, level: 4 },
    ]);
    expect(result.providers[0]).toEqual({
      provider: "claude", enabled: true, topModel: "claude-opus-5-5", totalTokens: 1100,
      cacheHitRate: 900 / 1020, sessions: 8, activity: 12, cost: 3, unpriced: true,
      fiveHourTokens: 1100, fiveHourActivity: 12, fiveHourCost: 3, weeklyTokens: 3400, weeklyActivity: 41, weeklyCost: 10,
    });
    expect(result.providers[2]).toMatchObject({ provider: "google", topModel: "gemini", totalTokens: 100, sessions: 1 });
    expect(result.recentSessions).toEqual([{
      id: "claude:local:session-id", provider: "claude", hostLabel: "这台 Mac", directory: "worktrees/demo-repo-9c6c9035",
      model: "claude-opus-5-5", totalTokens: 150, cost: 1.5, lastAt: lastScanAt, activity: 12,
    }]);
  });

  it("bounds the heatmap to calendar days and scales against the displayed peak", async () => {
    const { bridge } = setup(stats({ daily: [
      day("2026-06-13", 10_000), day("2026-06-14", 10), day("2026-12-05", 0), day("2026-12-06", 25),
      day("2026-12-08", 50), day("2026-12-09", 75), day("2026-12-10", 100),
    ] }));
    const result = await bridge.report();
    expect(result.daily).toHaveLength(180);
    expect(result.daily[0]).toMatchObject({ day: "2026-06-14", total: 10, level: 1 });
    expect(result.daily.slice(-6).map(({ day, level }) => [day, level])).toEqual([
      ["2026-12-05", 0], ["2026-12-06", 1], ["2026-12-07", 0], ["2026-12-08", 2], ["2026-12-09", 3], ["2026-12-10", 4],
    ]);
    expect(result.overview).toMatchObject({ totalTokens: 10_260, activeDays: 6, peakDay: "2026-06-13", peakDayTokens: 10_000 });
  });

  it("caps recent sessions after sorting and uses configured remote host labels", async () => {
    const sessions = Array.from({ length: 45 }, (_, index) => session(`${index}`, lastScanAt + index, {
      ...(index === 44 ? { provider: "codex", source: "host:linux", cwd: "/project", model: null, cost: null } : {}),
    }));
    const { bridge } = setup(stats({ sessions }));
    const result = await bridge.report();
    expect(result.recentSessions[0]).toMatchObject({ id: "codex:host:linux:44", hostLabel: "Linux", directory: "project", model: null, cost: null });
    expect(result.recentSessions.slice(1).map(({ id }) => id)).toEqual(Array.from({ length: 39 }, (_, index) => `claude:local:${43 - index}`));
    expect(sessions[0]?.sessionId).toBe("0");
  });

  it("keeps recent session IDs distinct when two hosts report the same session ID", async () => {
    const { bridge } = setup(stats({ sessions: [
      session("shared-id", lastScanAt),
      session("shared-id", lastScanAt - 1, { source: "host:linux" }),
    ] }));
    const { recentSessions } = await bridge.report();
    expect(recentSessions.map(({ id, hostLabel }) => ({ id, hostLabel }))).toEqual([
      { id: "claude:local:shared-id", hostLabel: "这台 Mac" },
      { id: "claude:host:linux:shared-id", hostLabel: "Linux" },
    ]);
  });

  it("returns zero usage and null estimates for an empty report or a disabled provider", async () => {
    const { bridge } = setup(stats({
      lastScanAt: null,
      providers: { claude: { enabled: false }, codex: { enabled: true }, google: { enabled: true } },
      daily: [day("2026-12-10", 50)], sessions: [session("hidden", lastScanAt)],
    }));
    const result = await bridge.report({ range: "1d" });
    expect(result.updatedAt).toBeNull();
    expect(result.overview).toEqual({ totalTokens: 0, estimatedCost: null, unpriced: false, activeDays: 0, cacheReadShare: null,
      peakDay: null, peakDayTokens: 0, tokenMix: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 } });
    expect(result.daily).toEqual([{ day: "2026-12-10", total: 0, activity: 0, cost: null, level: 0 }]);
    expect(result.providers[0]).toMatchObject({ enabled: false, topModel: null, totalTokens: 0, cacheHitRate: null, fiveHourTokens: 0, weeklyTokens: 0 });
    expect(result.recentSessions).toEqual([]);
  });

  it.each(["1d", "7d", "30d", "90d", "all"] as const)("passes the requested range %s through to the report", async (range) => {
    const { bridge, source } = setup();
    expect((await bridge.report({ range, force: false })).range).toBe(range);
    expect(source.report).toHaveBeenCalledExactlyOnceWith(range === "all" ? {} : { range });
    expect(source.scan).not.toHaveBeenCalled();
  });

  it.each([[[]], ["all"], [{ range: "2d" }], [{ range: 7 }], [{ force: "true" }], [{ force: null }]])("rejects invalid input %j", async (input) => {
    const { bridge, source } = setup();
    await expect(bridge.report(input)).rejects.toThrow(/无效/u);
    expect(source.report).not.toHaveBeenCalled();
    expect(source.scan).not.toHaveBeenCalled();
  });

  it("awaits a quick force scan and then reads the selected report", async () => {
    const { bridge, source } = setup();
    source.scan.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      source.report.mockResolvedValueOnce(stats({ range: "7d", lastScanAt: now.getTime() }));
      return stats();
    });
    const report = bridge.report({ range: "7d", force: true });
    expect(source.scan).toHaveBeenCalledExactlyOnceWith({ range: "7d", force: true });
    expect(source.report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10);
    await expect(report).resolves.toMatchObject({ range: "7d", updatedAt: now.getTime() });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reads cached usage at two seconds even if the scan is still pending", async () => {
    const { bridge, source } = setup(stats({ scanning: true }));
    source.scan.mockImplementationOnce(() => new Promise(() => {}));
    const report = bridge.report({ force: true });
    expect(source.scan).toHaveBeenCalledExactlyOnceWith({ force: true });
    await vi.advanceTimersByTimeAsync(1999);
    expect(source.report).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(report).resolves.toMatchObject({ scanning: true, updatedAt: lastScanAt });
    expect(source.report).toHaveBeenCalledExactlyOnceWith({});
  });

  it("returns cached usage when a scan rejects", async () => {
    const { bridge, source } = setup();
    source.scan.mockRejectedValueOnce(new Error("scan failed"));
    await expect(bridge.report({ force: true })).resolves.toMatchObject({ scanning: false, updatedAt: lastScanAt });
    expect(vi.getTimerCount()).toBe(0);
  });
});
