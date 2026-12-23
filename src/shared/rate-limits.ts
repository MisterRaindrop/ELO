import type { TerminalAgentId } from "./agent-catalog";

/** Desktop IPC. Paired phones use the separately projected mobile usage DTO. */
export const rateLimitChannels = {
  get: "rate-limits:get",
  refresh: "rate-limits:refresh",
} as const;

export const rateLimitEventChannels = {
  updated: "rate-limits:updated",
} as const;

export const rateLimitInvokeChannels: readonly string[] = Object.values(rateLimitChannels);

export type QuotaDisplayMode = "used" | "remaining";
export type QuotaDensityMode = "detailed" | "compact";

export type ProviderQuotaStatus = "ok" | "unauthenticated" | "unavailable" | "error";

export interface QuotaWindow {
  /** Stable identifier within a provider (e.g. "5h", "weekly", "gemini-weekly"). */
  id: string;
  /** Compact label used in list rows (e.g. "5h", "周", "Gemini 周"). */
  label: string;
  /** Optional English compact label when different from `label`. */
  labelEn?: string;
  /** Full label used in the detail panel (e.g. "Gemini · 每周"). */
  detailLabel: string;
  /** Optional English detail label. */
  detailLabelEn?: string;
  /** Percentage of the quota window already used, clamped to 0..100. */
  usedPercent: number;
  /** ISO-8601 timestamp when this window resets, if known. */
  resetsAt?: string;
  /** Optional grouping hint (e.g. "primary", "secondary", "model"). */
  group?: string;
}

export interface ProviderQuotaSnapshot {
  provider: TerminalAgentId;
  /** Optional plan or subscription label (e.g. "Team", "Pro", "Prolite", "Free"). */
  plan?: string;
  status: ProviderQuotaStatus;
  windows: QuotaWindow[];
  /** ISO-8601 timestamp when this provider was last checked. */
  updatedAt: string;
  /** Optional informational note shown in the detail panel (e.g. reset credits or unlimited plan). */
  note?: string;
  /** Optional English informational note. */
  noteEn?: string;
  /** Human-readable error or reason when status is not "ok". */
  error?: string;
  rateLimitResetCredits?: { availableCount: number | null; supportsConsume: boolean };
}

export interface RateLimitsSnapshot {
  providers: ProviderQuotaSnapshot[];
  refreshing: boolean;
  lastUpdatedAt?: string;
}

export interface RateLimitsRefreshInput {
  /** Optional single provider to refresh; omitted refreshes all registered providers. */
  provider?: TerminalAgentId;
  /** Bypass the provider cache TTL when true. */
  force?: boolean;
}

/** Clamps a numeric usage percentage into [0, 100] rounded to integer. */
export function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Returns the percentage to display under "used" or "remaining" mode. */
export function displayPercent(usedPercent: number, mode: QuotaDisplayMode): number {
  const used = clampPercent(usedPercent);
  return mode === "remaining" ? 100 - used : used;
}

/** Severity tone derived from used percentage: ok (<65%), warn (65..84%), danger (>=85%). */
export function quotaSeverity(usedPercent: number): "ok" | "warn" | "danger" {
  const used = clampPercent(usedPercent);
  if (used >= 85) return "danger";
  if (used >= 65) return "warn";
  return "ok";
}

/** Formats a reset timestamp as a short countdown relative to `nowMs`. */
export function formatResetCountdown(resetsAt: string | undefined, language: "zh-CN" | "en", nowMs = Date.now()): string | undefined {
  if (!resetsAt) return undefined;
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return undefined;
  const diffMs = target - nowMs;
  if (diffMs <= 60_000) return language === "zh-CN" ? "现在重置" : "Resets now";
  const totalMinutes = Math.floor(diffMs / 60_000);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const minutes = totalMinutes % 60;
  if (language === "zh-CN") {
    if (days > 0) return hours > 0 ? `${days}天 ${hours}小时后重置` : `${days}天后重置`;
    if (hours > 0) return minutes > 0 ? `${hours}小时 ${minutes}分钟后重置` : `${hours}小时后重置`;
    return `${minutes}分钟后重置`;
  }
  if (days > 0) return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
  if (hours > 0) return minutes > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${hours}h`;
  return `Resets in ${minutes}m`;
}

/** Formats a "updated X minutes ago" relative label. */
export function formatUpdatedAgo(updatedAt: string | undefined, language: "zh-CN" | "en", nowMs = Date.now()): string | undefined {
  if (!updatedAt) return undefined;
  const at = Date.parse(updatedAt);
  if (!Number.isFinite(at)) return undefined;
  const diffSec = Math.max(0, Math.floor((nowMs - at) / 1000));
  if (diffSec < 60) return language === "zh-CN" ? "刚刚更新" : "Updated just now";
  const minutes = Math.floor(diffSec / 60);
  if (minutes < 60) return language === "zh-CN" ? `更新于 ${minutes} 分钟前` : `Updated ${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return language === "zh-CN" ? `更新于 ${hours} 小时前` : `Updated ${hours}h ago`;
}
