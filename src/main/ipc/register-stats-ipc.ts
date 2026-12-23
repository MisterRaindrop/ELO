import { statsChannels } from "../../shared/settings/stats-channels";
import { usageProviders, usageRanges, type UsageProvider, type UsageProviderInput, type UsageReportQuery, type UsageScanInput, type UsageStatsReport } from "../../shared/usage-stats";

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export interface StatsIpcService {
  report(query?: UsageReportQuery): Promise<UsageStatsReport>;
  scan(input: UsageScanInput): Promise<UsageStatsReport>;
  setProvider(input: UsageProviderInput): Promise<UsageStatsReport>;
}

/** Uses the general registrar's trusted-window checks, disposal, and desktop-only channel policy. */
export function registerStatsIpc(handle: Handle, dependencies: { usageStats?: StatsIpcService }): void {
  const usageStats = (): StatsIpcService => {
    if (!dependencies.usageStats) throw new Error("这个版本没有使用统计");
    return dependencies.usageStats;
  };
  const query = (value: unknown): UsageReportQuery => {
    const range = (value as { range?: unknown } | null)?.range;
    if (range === undefined) return {};
    if (!usageRanges.includes(range as never)) throw new Error("无效的统计范围");
    return { range: range as NonNullable<UsageReportQuery["range"]> };
  };
  handle(statsChannels.statsGet, async (_event, value) => usageStats().report(query(value)));
  handle(statsChannels.statsScan, async (_event, value: unknown) =>
    usageStats().scan({ ...query(value), force: (value as { force?: unknown } | null)?.force === true }));
  handle(statsChannels.statsProviderSet, async (_event, value: unknown) => {
    const input = value as { provider?: unknown; enabled?: unknown } | null;
    if (!usageProviders.includes(input?.provider as UsageProvider) || typeof input?.enabled !== "boolean") throw new Error("无效的统计设置");
    return usageStats().setProvider({ ...query(value), provider: input.provider as UsageProvider, enabled: input.enabled });
  });
}
