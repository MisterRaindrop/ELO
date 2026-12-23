import { describe, expect, it } from "vitest";
import { buildUsageReport, type UsageReportInput } from "./usage-report";
import type { ClaudeUsageTuple, CodexUsageTuple, GoogleUsageTuple } from "./usage-scan-protocol";
import { UsageSource } from "./usage-stats-store";

const today = new Date(2026, 10, 24, 14);
const at = (daysAgo: number, hour = 12): number => new Date(2026, 10, 24 - daysAgo, hour).getTime() / 1000;

function input(): UsageReportInput {
  const source = new UsageSource();
  const session = source.intern("spanning-session");
  const model = source.intern("gpt-5");
  const cwd = source.intern("/work/current");
  const tuples: CodexUsageTuple[] = [0, 6, 7, 29, 30, 89, 90, -1].map((days) =>
    [`event-${days}`, at(days), session, model, cwd, 100, 60, 20, 10, 120, 0]);
  source.files.set("/original", { p: "/original", a: "codex", i: "1", s: 1, m: 1, o: 1, ev: "", e: true, c: null,
    r: tuples, pr: [["https://github.com/example/repo/pull/1", at(29)]] });
  const copy = UsageSource.restore(source.persist());
  return {
    sources: [{ key: "local", label: "", local: true, source }, { key: "host:copy", label: "Copy", local: false, source: copy }],
    enabled: { claude: true, codex: true, google: true }, trackedSince: at(100) * 1000, sessionsStarted: 12, workingMs: 123_000, scanning: false,
    now: today.getTime(),
  };
}

describe("date ranges over cached usage events", () => {
  it.each([["1d", 1], ["7d", 2], ["30d", 4], ["90d", 6]] as const)("filters %s before aggregating sessions, models and projects", (range, events) => {
    const value = buildUsageReport({ ...input(), range });
    expect(value.daily).toHaveLength(events);
    expect(value.daily.reduce((sum, row) => sum + row.total, 0)).toBe(events * 120);
    // Cached input is disjoint from new input; reasoning is already in output.
    expect(value.sessions).toHaveLength(1);
    expect(value.sessions[0]).toMatchObject({ input: events * 40, cacheRead: events * 60, output: events * 20,
      reasoning: events * 10, total: events * 120, activity: events, firstAt: at(range === "1d" ? 0 : range === "7d" ? 6 : range === "30d" ? 29 : 89) * 1000 });
    expect(value.sessionCounts).toEqual([{ provider: "codex", source: "local", sessions: 1 }]);
    expect(value.models).toHaveLength(1);
    expect(value.models[0].total).toBe(events * 120);
    expect(value.projects).toEqual([expect.objectContaining({ cwd: "/work/current", total: events * 120 })]);
    // Lifecycle counters and PR evidence remain cumulative, even outside this range.
    expect(value).toMatchObject({ sessionsStarted: 12, workingMs: 123_000, prsCreated: 1 });
  });

  it("aggregates and prices Google (Gemini / Antigravity) usage rows", () => {
    const options = input();
    const source = new UsageSource();
    const session = source.intern("google-session");
    const knownModel = source.intern("gemini-2.5-pro");
    const neonModel = source.intern("gemini-4-neon-high");
    const unknownModel = source.intern("gemini-unknown-exp");
    const tuples: GoogleUsageTuple[] = [
      ["g-1", at(0), session, knownModel, -1, 100_000, 400_000, 10_000, 2_000, 510_000, 0],
      ["g-2", at(0) + 60, session, neonModel, -1, 100_000, 200_000, 10_000, 0, 310_000, 0],
      ["g-3", at(0) + 180, session, unknownModel, -1, 5_000, 10_000, 500, 0, 15_500, 0],
    ];
    source.files.set("/google", { p: "/google", a: "google", i: "1", s: 1, m: 1, o: 1, ev: "", e: true, c: null, r: tuples, pr: [] });
    const value = buildUsageReport({ ...options, sources: [{ key: "local", label: "", local: true, source }], range: "1d", workingMs: 0 });
    expect(value.daily).toHaveLength(1);
    expect(value.daily[0]).toMatchObject({
      provider: "google", input: 205_000, cacheRead: 610_000, output: 20_500, reasoning: 2_000, total: 835_500, activity: 3, unpriced: true,
    });
    // gemini-2.5-pro: (100k * 1.25 + 400k * 0.125 + 10k * 10) / 1M = 0.275
    // gemini-4-neon-high: (100k * 3 + 200k * 0.15 + 10k * 15) / 1M = 0.48
    expect(value.daily[0].cost).toBeCloseTo(0.755);
    // Log-derived active time from consecutive turns within 5 min: 60s + 120s = 180s.
    expect(value.workingMs).toBe(180_000);
    // Rolling 5h and 7d provider windows are populated independently of the selected range.
    expect(value.providerWindows).toEqual(expect.arrayContaining([
      expect.objectContaining({ provider: "google", source: "local", window: "5h", total: 835_500, activity: 3 }),
      expect.objectContaining({ provider: "google", source: "local", window: "7d", total: 835_500, activity: 3 }),
    ]));
  });

  it("keeps all cached history and gives the same totals after restoring the version-1 cache", () => {
    const value = buildUsageReport({ ...input(), range: "all" });
    expect(value.daily).toHaveLength(8);
    expect(value.sessions[0].total).toBe(960);
    expect(value.sessions[0].cost).toBeGreaterThan(0);
  });

  it("uses local calendar-day boundaries, including midnight and the last millisecond today", () => {
    const options = input();
    const source = options.sources[0].source!;
    const file = source.files.get("/original")!;
    const base = file.r[0] as CodexUsageTuple;
    file.r = [at(6, 0), new Date(2026, 10, 24, 23, 59, 59, 999).getTime() / 1000, at(7, 23), at(-1, 0)]
      .map((ts, index) => [`boundary-${index}`, ts, ...base.slice(2)] as CodexUsageTuple);
    const value = buildUsageReport({ ...options, sources: [options.sources[0]], range: "7d" });
    expect(value.daily.map((row) => row.day)).toEqual(["2026-11-18", "2026-11-24"]);
    expect(value.sessions[0].activity).toBe(2);
  });

  it("keeps unknown prices null and counts Claude zero-cache turns in the selected range", () => {
    const options = input();
    const source = new UsageSource();
    const session = source.intern("claude-session");
    const model = source.intern("claude-unknown-model");
    const tuples: ClaudeUsageTuple[] = [0, 6, 7].map((days) => [`claude-${days}`, at(days), session, model, -1, 100, 20, days === 0 ? 50 : 0, 0, 0]);
    source.files.set("/claude", { p: "/claude", a: "claude", i: "1", s: 1, m: 1, o: 1, ev: "", e: true, c: null, r: tuples, pr: [] });
    const value = buildUsageReport({ ...options, sources: [{ key: "local", label: "", local: true, source }], range: "7d" });
    expect(value.daily.reduce((sum, row) => sum + row.zeroCacheReadActivity, 0)).toBe(1);
    expect(value.models[0]).toMatchObject({ cost: null, unpriced: true });
  });
});
