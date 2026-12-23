// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
/*
 * The overview's arithmetic follows Orca (https://github.com/stablyai/orca):
 * src/renderer/src/components/stats/usage-overview-model.ts and usage-overview-daily-series.ts
 * (totals, active days, the best day, the intensity levels and the recent-days window).
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import {
  usageProviders,
  type UsageDailyRow,
  type UsageProvider,
  type UsageSessionRow,
  type UsageStatsReport,
  type UsageTokenBuckets,
} from "../../../shared/usage-stats";

/** What 使用情况分析 shows: everything, one provider, or one machine. */
export type StatsView = "overview" | UsageProvider | `source:${string}`;

export type HeatLevel = 0 | 1 | 2 | 3 | 4;
export interface HeatCell {
  day: string;
  total: number;
  level: HeatLevel;
}

export interface StatsTotals extends UsageTokenBuckets {
  cost: number | null;
  unpriced: boolean;
  activity: number;
  zeroCacheReadActivity: number;
}

export interface StatsBreakdown {
  label: string | null;
  total: number;
  cost: number | null;
  unpriced: boolean;
}

export interface StatsViewModel {
  totals: StatsTotals;
  sessions: number;
  activeDays: number;
  /** Cache reads as a share of all input sent to the model (new input + cache writes + cache reads). */
  cacheReadShare: number | null;
  best: { day: string; total: number } | null;
  /** Weeks of seven days (Monday first) ending today; null pads days after today. */
  weeks: Array<Array<HeatCell | null>>;
  recent: UsageSessionRow[];
  hasData: boolean;
  models: StatsBreakdown[];
  projects: StatsBreakdown[];
}

export const HEATMAP_DAYS = 42;
const RECENT_SESSIONS = 15;

const zero = (): StatsTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, total: 0, cost: null, unpriced: false, activity: 0, zeroCacheReadActivity: 0 });

/** Sums rows the way Orca sums providers: a cost only from priced rows, `unpriced` when any part had no price. */
export function sumRows(rows: ReadonlyArray<UsageTokenBuckets & { cost: number | null; unpriced: boolean; activity?: number; zeroCacheReadActivity?: number }>): StatsTotals {
  const totals = zero();
  for (const row of rows) {
    totals.input += row.input;
    totals.output += row.output;
    totals.cacheRead += row.cacheRead;
    totals.cacheWrite += row.cacheWrite;
    totals.reasoning += row.reasoning;
    totals.total += row.total;
    totals.activity += row.activity ?? 0;
    totals.zeroCacheReadActivity += row.zeroCacheReadActivity ?? 0;
    if (row.cost !== null) totals.cost = (totals.cost ?? 0) + row.cost;
    totals.unpriced ||= row.unpriced;
  }
  return totals;
}

function cacheReadShareOf({ input, cacheWrite, cacheRead }: UsageTokenBuckets): number | null {
  const prompt = input + cacheWrite + cacheRead;
  return prompt > 0 ? cacheRead / prompt : null;
}

export function matchesView(view: StatsView, row: { provider: UsageProvider; source: string }): boolean {
  if (view === "overview") return true;
  if (usageProviders.includes(view as UsageProvider)) return row.provider === view;
  return row.source === view.slice("source:".length);
}

export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function level(total: number, max: number): HeatLevel {
  if (total <= 0 || max <= 0) return 0;
  const ratio = total / max;
  return ratio <= 0.25 ? 1 : ratio <= 0.5 ? 2 : ratio <= 0.75 ? 3 : 4;
}

/** The heatmap: the last HEATMAP_DAYS days in whole weeks, each day's intensity against the busiest day shown. */
export function heatmapWeeks(byDay: ReadonlyMap<string, number>, today: Date, days = HEATMAP_DAYS): Array<Array<HeatCell | null>> {
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const start = new Date(end);
  start.setDate(end.getDate() - (days - 1));
  // Back to the Monday of the first week.
  start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
  const cells: Array<HeatCell | null> = [];
  for (const cursor = new Date(start); cells.length === 0 || cursor <= end || cells.length % 7 !== 0; cursor.setDate(cursor.getDate() + 1)) {
    if (cursor > end) { cells.push(null); continue; }
    const day = localDayKey(cursor);
    cells.push({ day, total: byDay.get(day) ?? 0, level: 0 });
  }
  let max = 0;
  for (const cell of cells) if (cell) max = Math.max(max, cell.total);
  for (const cell of cells) if (cell) cell.level = level(cell.total, max);
  const weeks: Array<Array<HeatCell | null>> = [];
  for (let index = 0; index < cells.length; index += 7) weeks.push(cells.slice(index, index + 7));
  return weeks;
}

function selected(report: UsageStatsReport, view: StatsView, source: string, row: { provider: UsageProvider; source: string }): boolean {
  return report.providers[row.provider].enabled && matchesView(view, row) && (source === "all" || row.source === source);
}

function breakdown<T extends { total: number; cost: number | null; unpriced: boolean }>(rows: T[], label: (row: T) => string | null): StatsBreakdown[] {
  const groups = new Map<string | null, StatsBreakdown>();
  for (const row of rows) {
    const key = label(row);
    const group = groups.get(key) ?? { label: key, total: 0, cost: null, unpriced: false };
    group.total += row.total;
    if (row.cost !== null) group.cost = (group.cost ?? 0) + row.cost;
    group.unpriced ||= row.unpriced;
    groups.set(key, group);
  }
  return [...groups.values()].sort((left, right) => right.total - left.total);
}

export function buildStatsView(report: UsageStatsReport, view: StatsView, today = new Date(), source = "all"): StatsViewModel {
  const matches = (row: { provider: UsageProvider; source: string }): boolean => selected(report, view, source, row);
  const rows = report.daily.filter(matches);
  const totals = sumRows(rows);
  const byDay = new Map<string, number>();
  for (const row of rows) byDay.set(row.day, (byDay.get(row.day) ?? 0) + row.total);
  let best: { day: string; total: number } | null = null;
  for (const [day, total] of byDay) if (total > 0 && (!best || total > best.total)) best = { day, total };
  const earliest = rows.reduce((day, row) => row.day < day ? row.day : day, localDayKey(today));
  const calendarOrdinal = (day: string): number => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
  const days = report.range === "all" ? Math.max(HEATMAP_DAYS, calendarOrdinal(localDayKey(today)) - calendarOrdinal(earliest) + 1) : Number.parseInt(report.range, 10);
  return {
    totals,
    sessions: report.sessionCounts.filter(matches).reduce((sum, count) => sum + count.sessions, 0),
    activeDays: [...byDay.values()].filter((total) => total > 0).length,
    cacheReadShare: cacheReadShareOf(totals),
    best,
    weeks: heatmapWeeks(byDay, today, days),
    recent: report.sessions.filter(matches).slice(0, RECENT_SESSIONS),
    hasData: rows.length > 0,
    models: breakdown(report.models.filter(matches), (row) => row.model),
    projects: breakdown(report.projects.filter(matches), (row) => row.cwd),
  };
}

export interface ProviderWindowUsage {
  total: number;
  activity: number;
  cost: number | null;
  unpriced: boolean;
}

export interface ProviderCard {
  provider: UsageProvider;
  enabled: boolean;
  totals: StatsTotals;
  cacheReadShare: number | null;
  sessions: number;
  topModel: string | null;
  share: number;
  windows: {
    "5h": ProviderWindowUsage;
    "7d": ProviderWindowUsage;
  };
}

function sumWindowRows(report: UsageStatsReport, provider: UsageProvider, source: string, window: "5h" | "7d"): ProviderWindowUsage {
  const result: ProviderWindowUsage = { total: 0, activity: 0, cost: null, unpriced: false };
  for (const row of report.providerWindows ?? []) {
    if (row.provider !== provider || row.window !== window) continue;
    if (source !== "all" && row.source !== source) continue;
    result.total += row.total;
    result.activity += row.activity;
    if (row.cost !== null) result.cost = (result.cost ?? 0) + row.cost;
    result.unpriced ||= row.unpriced;
  }
  return result;
}

export function providerCards(report: UsageStatsReport, source = "all"): ProviderCard[] {
  const matches = (row: { provider: UsageProvider; source: string }): boolean => selected(report, "overview", source, row);
  const all = sumRows(report.daily.filter(matches)).total;
  return usageProviders.map((provider) => {
    const totals = sumRows(report.daily.filter((row) => row.provider === provider && matches(row)));
    const byModel = new Map<string, number>();
    for (const row of report.models) if (row.provider === provider && row.model && matches(row)) byModel.set(row.model, (byModel.get(row.model) ?? 0) + row.total);
    const topModel = [...byModel].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null;
    return {
      provider,
      enabled: report.providers[provider].enabled,
      totals,
      cacheReadShare: cacheReadShareOf(totals),
      sessions: report.sessionCounts.filter((count) => count.provider === provider && matches(count)).reduce((sum, count) => sum + count.sessions, 0),
      topModel,
      share: all > 0 ? totals.total / all : 0,
      windows: {
        "5h": sumWindowRows(report, provider, source, "5h"),
        "7d": sumWindowRows(report, provider, source, "7d"),
      },
    };
  });
}

export function sourceTotals(report: UsageStatsReport, source: string, view: StatsView = "overview"): StatsTotals {
  return sumRows(report.daily.filter((row: UsageDailyRow) => selected(report, view, source, row)));
}

/** Orca's token format: 559.1M, 898.2k, 1.2B. */
export function formatTokens(value: number, locale: string): string {
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return Math.round(value).toLocaleString(locale);
}

/** Orca's cost format; a total with nothing priced shows a dash. */
export function formatCost(value: number | null): string {
  if (value === null) return "—";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatShare(value: number | null): string {
  return value === null ? "—" : `${Math.round(value * 100)}%`;
}

/** Orca's duration format, in the window's language. */
export function formatDuration(ms: number, language: "zh-CN" | "en"): string {
  const minutes = Math.floor(Math.max(ms, 0) / 60_000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);
  if (language === "zh-CN") {
    if (days > 0) return `${days} 天 ${hours % 24} 小时`;
    if (hours > 0) return `${hours} 小时 ${minutes % 60} 分`;
    return `${minutes} 分钟`;
  }
  if (days > 0) return `${days}d ${hours % 24}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}
