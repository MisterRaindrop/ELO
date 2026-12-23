import { describe, expect, it } from "vitest";
import { buildStatsView, formatCost, formatDuration, formatShare, formatTokens, heatmapWeeks, providerCards } from "./stats-model";
import { sampleReport } from "./stats-report.fixture";

describe("the stats page's numbers", () => {
  it("combines provider and host filters for totals, sessions, provider rows and breakdowns", () => {
    const report = sampleReport();
    const local = buildStatsView(report, "claude", new Date(2026, 10, 20), "local");
    expect(local.totals.total).toBe(1000);
    expect(local.sessions).toBe(1);
    expect(local.recent.map((session) => session.sessionId)).toEqual(["s1"]);
    expect(local.models).toEqual([expect.objectContaining({ label: "claude-opus-4-6", total: 1000 })]);
    expect(local.projects).toEqual([expect.objectContaining({ label: "/Users/me/work/app", total: 1000 })]);
    expect(providerCards(report, "local").map((card) => card.totals.total)).toEqual([1000, 0, 0]);
    const absent = buildStatsView(report, "codex", new Date(2026, 10, 20), "local");
    expect(absent.totals.total).toBe(0);
    expect(absent.recent).toEqual([]);
  });

  it("makes the intensity grid cover the selected range and excludes disabled provider data", () => {
    const report = { ...sampleReport(), range: "90d" as const, providers: { claude: { enabled: false }, codex: { enabled: true }, google: { enabled: true } } };
    const model = buildStatsView(report, "overview", new Date(2026, 10, 20));
    expect(model.totals.total).toBe(1000);
    expect(model.weeks.flat().filter(Boolean)).toHaveLength(96); // 90 days, padded back to Monday
    expect(model.recent.map((session) => session.sessionId)).toEqual(["c1"]);
  });

  it("sums the chosen view, prices only what has a price, and names the busiest day", () => {
    const today = new Date(2026, 10, 20, 15);
    const all = buildStatsView(sampleReport(), "overview", today);
    expect(all.totals).toMatchObject({ total: 4000, input: 1400, cacheRead: 1400, cacheWrite: 50, reasoning: 40, cost: 1.75, unpriced: true, activity: 7 });
    expect(all.sessions).toBe(4);
    expect(all.activeDays).toBe(2);
    expect(all.best).toEqual({ day: "2026-11-19", total: 3000 });
    // Cache reads over everything sent as input: 1400 / (1400 + 50 + 1400).
    expect(all.cacheReadShare).toBeCloseTo(1400 / 2850);
    expect(all.recent.map((session) => session.sessionId)).toEqual(["c1", "s1"]);

    const codex = buildStatsView(sampleReport(), "codex", today);
    expect(codex.totals).toMatchObject({ total: 1000, cost: 0.25, unpriced: true });
    expect(codex.recent.map((session) => session.sessionId)).toEqual(["c1"]);
    const host = buildStatsView(sampleReport(), "source:h1", today);
    expect(host.totals.total).toBe(3000);
    expect(host.sessions).toBe(3);
    const mac = buildStatsView(sampleReport(), "source:local", today);
    expect(mac.totals).toMatchObject({ total: 1000, cost: 1.5, unpriced: false });
  });

  it("draws six weeks ending today, Monday first, with today's week cut after today", () => {
    const today = new Date(2026, 10, 20); // a Friday
    const weeks = heatmapWeeks(new Map([["2026-11-19", 400], ["2026-11-18", 100], ["2026-10-10", 9_999]]), today);
    expect(weeks.every((week) => week.length === 7)).toBe(true);
    const first = weeks[0].find(Boolean)!;
    expect(first.day).toBe("2026-10-05");
    expect(new Date(`${first.day}T12:00:00`).getDay()).toBe(1);
    const last = weeks.at(-1)!;
    expect(last.map((cell) => cell?.day ?? null)).toEqual(["2026-11-16", "2026-11-17", "2026-11-18", "2026-11-19", "2026-11-20", null, null]);
    // Levels are quarters of the busiest day shown.
    expect(last[2]).toMatchObject({ total: 100, level: 1 });
    expect(weeks.flat().find((cell) => cell?.day === "2026-10-10")).toMatchObject({ level: 4 });
    expect(last[3]).toMatchObject({ level: 1 });
  });

  it("summarises each provider across all machines", () => {
    const [claude, codex] = providerCards(sampleReport());
    expect(claude).toMatchObject({ provider: "claude", enabled: true, sessions: 3, topModel: "claude-unknown-9", share: 0.75 });
    expect(claude.totals).toMatchObject({ total: 3000, cost: 1.5, unpriced: true, activity: 5 });
    expect(codex).toMatchObject({ sessions: 1, topModel: "gpt-5.4", share: 0.25 });
  });

  it("formats like Orca", () => {
    expect(formatTokens(559_123_456, "zh-CN")).toBe("559.1M");
    expect(formatTokens(898_200, "zh-CN")).toBe("898.2k");
    expect(formatTokens(1_200_000_000, "en-US")).toBe("1.2B");
    expect(formatTokens(950, "en-US")).toBe("950");
    expect(formatCost(283.434)).toBe("$283.43");
    expect(formatCost(4030.84)).toBe("$4,030.84");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(null)).toBe("—");
    expect(formatShare(0.956)).toBe("96%");
    expect(formatDuration(0, "zh-CN")).toBe("0 分钟");
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000, "zh-CN")).toBe("2 小时 5 分");
    expect(formatDuration(26 * 3_600_000, "en")).toBe("1d 2h");
  });
});
