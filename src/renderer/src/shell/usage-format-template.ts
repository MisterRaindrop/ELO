// Orca-compatible status bar usage format template renderer.
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Language } from "../../../shared/contracts";
import { displayPercent, type ProviderQuotaSnapshot, type QuotaDisplayMode } from "../../../shared/rate-limits";
import { activeLanguage } from "../locale";

export const DEFAULT_USAGE_FORMAT_PLACEHOLDER =
  "{provider}[ | 5h: {5h} ({5h.reset})][ | 7d: {7d}][ | 30d: {30d}]";

export interface UsageFormatValues {
  provider: string;
  plan?: string;
  "5h"?: string;
  "7d"?: string;
  "30d"?: string;
  "5h.reset"?: string;
  "5h.resetAt"?: string;
  "7d.reset"?: string;
  "7d.resetAt"?: string;
  buckets?: string;
}

function formatDurationUntil(resetsAt: string | undefined, now: number): string | undefined {
  if (!resetsAt) return undefined;
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return undefined;
  const diffMin = Math.max(0, Math.round((target - now) / 60_000));
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours >= 24) return `${Math.floor(hours / 24)}d ${hours % 24}h`;
  return hours > 0 ? `${hours}h ${mins}m` : `${mins}m`;
}

function formatClock(resetsAt: string | undefined): string | undefined {
  if (!resetsAt) return undefined;
  const target = Date.parse(resetsAt);
  if (!Number.isFinite(target)) return undefined;
  const date = new Date(target);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function buildUsageFormatValues(
  providerName: string,
  snapshot: ProviderQuotaSnapshot | undefined,
  mode: QuotaDisplayMode,
  now = Date.now(),
  language?: Language,
): UsageFormatValues {
  const en = activeLanguage(language) === "en";
  const values: UsageFormatValues = { provider: providerName };
  if (!snapshot || snapshot.status !== "ok") return values;
  if (snapshot.plan) values.plan = snapshot.plan;
  const bucketParts: string[] = [];
  for (const window of snapshot.windows) {
    const pct = `${displayPercent(window.usedPercent, mode)}%`;
    const key = `${window.id} ${window.label} ${window.labelEn ?? ""} ${window.detailLabel}`.toLowerCase();
    if (key.includes("5h") || key.includes("session") || key.includes("5 小时") || key.includes("5小时")) {
      values["5h"] ??= pct;
      values["5h.reset"] ??= formatDurationUntil(window.resetsAt, now);
      values["5h.resetAt"] ??= formatClock(window.resetsAt);
    } else if (key.includes("7d") || key.includes("week") || key.includes("周")) {
      values["7d"] ??= pct;
      values["7d.reset"] ??= formatDurationUntil(window.resetsAt, now);
      values["7d.resetAt"] ??= formatClock(window.resetsAt);
    } else if (key.includes("30d") || key.includes("month") || key.includes("月")) {
      values["30d"] ??= pct;
    } else {
      bucketParts.push(`${en ? (window.labelEn || window.label) : window.label}: ${pct}`);
    }
  }
  if (bucketParts.length > 0) values.buckets = bucketParts.join(" · ");
  return values;
}

export function sampleUsageFormatValues(mode: QuotaDisplayMode): UsageFormatValues {
  const pct = (used: number): string => `${displayPercent(used, mode)}%`;
  return {
    provider: "Claude",
    plan: "Pro",
    "5h": pct(14),
    "7d": pct(20),
    "5h.reset": "3h 15m",
    "5h.resetAt": "20:50",
    buckets: `Flash: ${pct(12)}`,
  };
}

/**
 * Evaluates an Orca-style usage format template. Optional `[ ... ]` groups are dropped whenever
 * any `{token}` inside them evaluates to empty.
 */
export function renderUsageFormatTemplate(template: string, values: UsageFormatValues): string {
  const lookup = (token: string): string => {
    const value = values[token as keyof UsageFormatValues];
    return typeof value === "string" ? value : "";
  };
  const replacedGroups = template.replace(/\[([^\[\]]*)\]/gu, (_whole, inner: string) => {
    let missing = false;
    const rendered = inner.replace(/\{([A-Za-z0-9_.]+)\}/gu, (_m, key: string) => {
      const val = lookup(key);
      if (!val) missing = true;
      return val;
    });
    return missing ? "" : rendered;
  });
  return replacedGroups.replace(/\{([A-Za-z0-9_.]+)\}/gu, (_m, key: string) => lookup(key)).trim();
}
