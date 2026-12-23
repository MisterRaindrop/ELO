import {
  localUsageSource,
  usageProviders,
  usageRanges,
  type UsageDailyRow,
  type UsageProvider,
  type UsageRange,
  type UsageReportQuery,
  type UsageStatsReport,
} from "../../shared/usage-stats";
import { localDay } from "../usage-stats/usage-report";
import type { UsageStatsService } from "../usage-stats/usage-stats-service";

const SCAN_WAIT_MS = 2_000;
const MAX_DAILY_DAYS = 180;
const MAX_RECENT_SESSIONS = 40;

function reportInput(input: unknown): { range: UsageRange; force: boolean } {
  if (input == null) return { range: "all", force: false };
  if (typeof input !== "object" || Array.isArray(input)) throw new Error("无效的使用统计查询");
  const { range: requestedRange = "all", force = false } = input as Record<string, unknown>;
  const range = usageRanges.find((value) => value === requestedRange);
  if (!range) throw new Error("无效的统计范围");
  if (typeof force !== "boolean") throw new Error("无效的使用统计查询");
  return { range, force };
}

interface ActivityTotals {
  total: number;
  cost: number | null;
  activity: number;
}

function emptyActivity(): ActivityTotals {
  return { total: 0, cost: null, activity: 0 };
}

function addActivity(totals: ActivityTotals, row: ActivityTotals): void {
  totals.total += row.total;
  totals.activity += row.activity;
  if (row.cost !== null) totals.cost = (totals.cost ?? 0) + row.cost;
}

function summarize(rows: UsageDailyRow[]) {
  const usage = emptyActivity();
  const tokenMix = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0 };
  let unpriced = false;
  for (const row of rows) {
    addActivity(usage, row);
    tokenMix.input += row.input;
    tokenMix.cacheWrite += row.cacheWrite;
    tokenMix.cacheRead += row.cacheRead;
    tokenMix.output += row.output;
    tokenMix.reasoning += row.reasoning;
    unpriced ||= row.unpriced;
  }
  const promptTokens = tokenMix.input + tokenMix.cacheWrite + tokenMix.cacheRead;
  return { ...usage, tokenMix, unpriced, cacheReadShare: promptTokens > 0 ? tokenMix.cacheRead / promptTokens : null };
}

function dailySeries(range: UsageRange, days: Map<string, ActivityTotals>) {
  const length = range === "all" ? MAX_DAILY_DAYS : Number.parseInt(range, 10);
  const today = new Date();
  const year = today.getFullYear();
  const month = today.getMonth();
  const date = today.getDate();
  const firstDay = range === "all" ? [...days.keys()].sort()[0] : undefined;
  const daily: Array<ActivityTotals & { day: string }> = [];
  if (range === "all" && !firstDay) return [];
  for (let offset = length - 1; offset >= 0; offset--) {
    const day = localDay(new Date(year, month, date - offset).getTime());
    if (!firstDay || day >= firstDay) daily.push({ day, ...(days.get(day) ?? emptyActivity()) });
  }
  const max = Math.max(0, ...daily.map(({ total }) => total));
  return daily.map((row) => ({ ...row, level: row.total > 0 ? Math.ceil(4 * (row.total / max)) : 0 }));
}

function providerSummary(report: UsageStatsReport, provider: UsageProvider, rows: UsageDailyRow[]) {
  const enabled = report.providers[provider].enabled;
  const totals = summarize(rows.filter((row) => row.provider === provider));
  const modelTokens = new Map<string, number>();
  for (const row of report.models) {
    if (enabled && row.provider === provider && row.model) {
      modelTokens.set(row.model, (modelTokens.get(row.model) ?? 0) + row.total);
    }
  }
  const sessions = report.sessionCounts.reduce((count, row) => enabled && row.provider === provider ? count + row.sessions : count, 0);
  const windows = { "5h": emptyActivity(), "7d": emptyActivity() };
  for (const row of report.providerWindows ?? []) {
    if (enabled && row.provider === provider) addActivity(windows[row.window], row);
  }
  const fiveHour = windows["5h"];
  const weekly = windows["7d"];
  return {
    provider, enabled,
    topModel: [...modelTokens].sort((left, right) => right[1] - left[1])[0]?.[0] ?? null,
    totalTokens: totals.total, cacheHitRate: totals.cacheReadShare, sessions,
    activity: totals.activity, cost: totals.cost, unpriced: totals.unpriced,
    fiveHourTokens: fiveHour.total, fiveHourActivity: fiveHour.activity, fiveHourCost: fiveHour.cost,
    weeklyTokens: weekly.total, weeklyActivity: weekly.activity, weeklyCost: weekly.cost,
  };
}

function directoryLabel(cwd: string | null): string {
  return cwd ? cwd.split("/").filter(Boolean).slice(-2).join("/") || cwd : "目录未知";
}

function mobileReport(report: UsageStatsReport) {
  const rows = report.daily.filter((row) => report.providers[row.provider].enabled);
  const totals = summarize(rows);
  const days = new Map<string, ActivityTotals>();
  for (const row of rows) {
    let day = days.get(row.day);
    if (!day) days.set(row.day, day = emptyActivity());
    addActivity(day, row);
  }

  let activeDays = 0;
  let peakDay: string | null = null;
  let peakDayTokens = 0;
  for (const [day, { total }] of days) {
    if (total <= 0) continue;
    activeDays++;
    if (total > peakDayTokens || (total === peakDayTokens && peakDay !== null && day < peakDay)) {
      peakDay = day;
      peakDayTokens = total;
    }
  }

  const hostLabels = new Map(report.sources.map(({ key, label, local }) => [key, local ? "这台 Mac" : label || key]));
  const recentSessions = report.sessions.filter(({ provider }) => report.providers[provider].enabled)
    .sort((left, right) => right.lastAt - left.lastAt)
    .slice(0, MAX_RECENT_SESSIONS)
    .map(({ sessionId, provider, source, cwd, model, total, cost, lastAt, activity }) => ({
      id: `${provider}:${source}:${sessionId}`, provider,
      hostLabel: hostLabels.get(source) ?? (source === localUsageSource ? "这台 Mac" : source),
      directory: directoryLabel(cwd), model, totalTokens: total, cost, lastAt, activity,
    }));

  return {
    range: report.range, updatedAt: report.lastScanAt, scanning: report.scanning,
    overview: {
      totalTokens: totals.total, estimatedCost: totals.cost, unpriced: totals.unpriced,
      activeDays, cacheReadShare: totals.cacheReadShare, peakDay, peakDayTokens, tokenMix: totals.tokenMix,
    },
    daily: dailySeries(report.range, days),
    providers: usageProviders.map((provider) => providerSummary(report, provider, rows)),
    recentSessions,
  };
}

export class MobileUsageStats {
  constructor(private readonly usageStats: Pick<UsageStatsService, "report" | "scan">) {}

  async report(input?: unknown) {
    const { range, force } = reportInput(input);
    const query = range === "all" ? {} : { range };
    if (force) await this.refresh(query);
    return mobileReport(await this.usageStats.report(query));
  }

  private async refresh(query: UsageReportQuery): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.usageStats.scan({ ...query, force: true }),
        new Promise<void>((resolve) => { timer = setTimeout(resolve, SCAN_WAIT_MS); }),
      ]);
    } catch {
      // A scan failure still permits reading the cached report.
    } finally {
      clearTimeout(timer);
    }
  }
}
