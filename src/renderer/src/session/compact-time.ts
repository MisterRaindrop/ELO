import { useEffect, useState } from "react";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const MONTH_MS = 30 * DAY_MS;
const YEAR_MS = 365 * DAY_MS;

/**
 * Formats a last-activity timestamp in Antigravity Desktop's compact sidebar style
 * (`now`, `5m`, `1h`, `1d`, `2d`, `3d`, `4d`, `2mo`, `1y`).
 */
export function formatCompactRelativeTime(timestampMs: number, nowMs: number = Date.now()): string | undefined {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return undefined;
  const elapsed = Math.max(0, nowMs - timestampMs);
  if (elapsed < MINUTE_MS) return "now";
  if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)}m`;
  if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)}h`;
  if (elapsed < MONTH_MS) return `${Math.floor(elapsed / DAY_MS)}d`;
  if (elapsed < YEAR_MS) return `${Math.floor(elapsed / MONTH_MS)}mo`;
  return `${Math.floor(elapsed / YEAR_MS)}y`;
}

/** Shared minute-resolution clock so sidebar relative timestamps stay fresh without noisy re-renders. */
export function useMinuteClock(active = true): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE_MS);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}
