/**
 * 设置 › 统计和使用情况: what the window receives from the main process. Token counts come from
 * Claude Code's and Codex's own records on this Mac and on every configured host; the three
 * counters at the top are Moshi's own, kept since `trackedSince`.
 *
 * Window-only calls (ipcChannels.statsGet / statsScan / statsProviderSet); a paired phone never
 * gets them.
 */

export type UsageProvider = "claude" | "codex" | "google";
export const usageProviders: readonly UsageProvider[] = ["claude", "codex", "google"];

export const usageRanges = ["1d", "7d", "30d", "90d", "all"] as const;
export type UsageRange = (typeof usageRanges)[number];
export interface UsageReportQuery {
  /** Calendar days on this Mac, including today. Omitted means all cached history. */
  range?: UsageRange;
}

/** Where usage was read: "local" is this Mac, "host:<id>" a host. */
export type UsageSourceKey = string;
export const localUsageSource: UsageSourceKey = "local";

/**
 * Token buckets, all disjoint except `reasoning`, which Codex reports as part of `output`.
 * `input` is new (uncached) input; `total` = input + output + cacheRead + cacheWrite.
 */
export interface UsageTokenBuckets {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
}

/** Estimated cost in USD of the priced part; `unpriced` when a named model has no price. */
export interface UsageCost {
  cost: number | null;
  unpriced: boolean;
}

export interface UsageDailyRow extends UsageTokenBuckets, UsageCost {
  /** Local calendar day of this Mac, YYYY-MM-DD. */
  day: string;
  provider: UsageProvider;
  source: UsageSourceKey;
  /** Claude turns or Codex token events. */
  activity: number;
  /** Claude turns with no cache reads; zero for Codex. */
  zeroCacheReadActivity: number;
}

export interface UsageSessionRow extends UsageTokenBuckets, UsageCost {
  provider: UsageProvider;
  source: UsageSourceKey;
  sessionId: string;
  /** The working directory of the session's last counted turn. */
  cwd: string | null;
  /** The model with the most tokens in the session. */
  model: string | null;
  /** Epoch milliseconds. */
  firstAt: number;
  lastAt: number;
  activity: number;
}

export interface UsageModelRow extends UsageCost {
  provider: UsageProvider;
  source: UsageSourceKey;
  model: string | null;
  total: number;
}

export interface UsageProjectRow extends UsageCost {
  provider: UsageProvider;
  source: UsageSourceKey;
  cwd: string | null;
  total: number;
}

export interface UsageSessionCount {
  provider: UsageProvider;
  source: UsageSourceKey;
  sessions: number;
}

export interface UsageProviderWindowRow extends UsageCost {
  provider: UsageProvider;
  source: UsageSourceKey;
  window: "5h" | "7d";
  total: number;
  activity: number;
}

/**
 * Why a source's last scan did not finish. Its previous numbers stay in the totals.
 * - offline / disconnected: the host was not reachable (or not connected) when the scan ran;
 * - no-python: the host has no python3, which the read-only scan needs;
 * - timeout: the scan ran out of time (what it did read is kept);
 * - bad-output: the host answered something that is not a scan result;
 * - failed: ssh or the scan failed (`detail` says how).
 */
export type UsageScanErrorCode = "offline" | "disconnected" | "no-python" | "timeout" | "bad-output" | "failed";

export interface UsageSourceState {
  key: UsageSourceKey;
  /** The host's name in Moshi; empty for this Mac (the window names it). */
  label: string;
  local: boolean;
  /** Epoch ms of the last scan that finished (completely or partly). */
  lastScanAt: number | null;
  error?: { code: UsageScanErrorCode; detail?: string; at: number };
  /** The last scan stopped early (time or output limit); the next one goes on from there. */
  partial: boolean;
  /** Record files known on this source. */
  files: number;
}

export interface UsageStatsReport {
  range: UsageRange;
  /** Epoch ms since when Moshi's own counters are kept (this version's first run). */
  trackedSince: number;
  /** Agents started from the new-session page: in a new session, or as a structured chat (plain shells are not counted). */
  sessionsStarted: number;
  /** Time panes spent in the hook state "working", as host sync saw it. */
  workingMs: number;
  /** Distinct pull requests a successful `gh pr create` in an Agent's record printed, since `trackedSince`. */
  prsCreated: number;
  providers: Record<UsageProvider, { enabled: boolean }>;
  scanning: boolean;
  /** Epoch ms of the last scan that finished, over all sources. */
  lastScanAt: number | null;
  sources: UsageSourceState[];
  daily: UsageDailyRow[];
  /** The most recently active sessions of each provider on each machine, newest first. */
  sessions: UsageSessionRow[];
  sessionCounts: UsageSessionCount[];
  models: UsageModelRow[];
  projects: UsageProjectRow[];
  /** Rolling 5-hour and 7-day usage totals per provider and source, independent of the selected range. */
  providerWindows?: UsageProviderWindowRow[];
}

export interface UsageScanInput extends UsageReportQuery {
  /** Scan even if the last scan is recent (the refresh button). */
  force?: boolean;
}

export interface UsageProviderInput extends UsageReportQuery {
  provider: UsageProvider;
  enabled: boolean;
}
