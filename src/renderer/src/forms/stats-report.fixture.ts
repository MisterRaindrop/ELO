import type { UsageDailyRow, UsageStatsReport } from "../../../shared/usage-stats";

const row = (day: string, provider: "claude" | "codex" | "google", source: string, tokens: Partial<UsageDailyRow>): UsageDailyRow => ({
  day, provider, source, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: null, unpriced: false, activity: 1, zeroCacheReadActivity: 0, ...tokens,
});

/** A report with this Mac and one host (that failed its last scan), for the stats page's tests. */
export const sampleReport = (): UsageStatsReport => ({
  range: "all",
  trackedSince: new Date(2026, 10, 20).getTime(),
  sessionsStarted: 3,
  workingMs: 2 * 3_600_000 + 5 * 60_000,
  prsCreated: 1,
  providers: { claude: { enabled: true }, codex: { enabled: true }, google: { enabled: true } },
  scanning: false,
  lastScanAt: new Date(2026, 10, 20, 21, 4, 36).getTime(),
  sources: [
    { key: "local", label: "", local: true, lastScanAt: new Date(2026, 10, 20, 21, 4).getTime(), partial: false, files: 3 },
    { key: "h1", label: "build", local: false, lastScanAt: new Date(2026, 10, 19, 9).getTime(), partial: true, files: 2,
      error: { code: "no-python", at: new Date(2026, 10, 20, 21).getTime() } },
  ],
  daily: [
    row("2026-11-18", "claude", "local", { input: 100, output: 50, cacheRead: 800, cacheWrite: 50, total: 1000, cost: 1.5, activity: 4 }),
    row("2026-11-19", "codex", "h1", { input: 300, output: 100, cacheRead: 600, reasoning: 40, total: 1000, cost: 0.25, unpriced: true, activity: 2 }),
    row("2026-11-19", "claude", "h1", { input: 1000, output: 1000, total: 2000, cost: null, unpriced: true, activity: 1 }),
  ],
  sessions: [
    { provider: "codex", source: "h1", sessionId: "c1", cwd: "/srv/api/sub", model: "gpt-5.4", firstAt: 1, lastAt: new Date(2026, 10, 19, 12).getTime(),
      input: 300, output: 100, cacheRead: 600, cacheWrite: 0, reasoning: 40, total: 1000, cost: 0.25, unpriced: true, activity: 2 },
    { provider: "claude", source: "local", sessionId: "s1", cwd: "/Users/me/work/app", model: "claude-opus-4-6", firstAt: 1, lastAt: new Date(2026, 10, 18, 12).getTime(),
      input: 100, output: 50, cacheRead: 800, cacheWrite: 50, reasoning: 0, total: 1000, cost: 1.5, unpriced: false, activity: 4 },
  ],
  sessionCounts: [{ provider: "claude", source: "local", sessions: 1 }, { provider: "codex", source: "h1", sessions: 1 }, { provider: "claude", source: "h1", sessions: 2 }],
  models: [
    { provider: "claude", source: "h1", model: "claude-unknown-9", total: 2000, cost: null, unpriced: true },
    { provider: "claude", source: "local", model: "claude-opus-4-6", total: 1000, cost: 1.5, unpriced: false },
    { provider: "codex", source: "h1", model: "gpt-5.4", total: 1000, cost: 0.25, unpriced: true },
  ],
  projects: [
    { provider: "claude", source: "h1", cwd: "/srv/unknown", total: 2000, cost: null, unpriced: true },
    { provider: "claude", source: "local", cwd: "/Users/me/work/app", total: 1000, cost: 1.5, unpriced: false },
    { provider: "codex", source: "h1", cwd: "/srv/api/sub", total: 1000, cost: 0.25, unpriced: true },
  ],
});

