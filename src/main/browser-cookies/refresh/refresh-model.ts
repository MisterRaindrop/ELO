// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { createHash } from "node:crypto";
import type { Cookie } from "electron";
import type { BrowserCookieRefreshSiteOutcome, BrowserCookieRefreshSummary } from "../../../shared/browser-cookies/types";
import type { CookieFingerprint, SiteImportRecord } from "../contracts";

export function fingerprint(cookie: Cookie): CookieFingerprint {
  return {
    n: cookie.name,
    d: cookie.domain ?? "",
    p: cookie.path ?? "/",
    h: createHash("sha256").update(cookie.value).digest("base64url").slice(0, 16),
    ...(cookie.expirationDate === undefined ? {} : { e: cookie.expirationDate }),
    ...(cookie.httpOnly ? { ho: 1 } : {}),
  };
}

const slot = (c: CookieFingerprint) => JSON.stringify([c.n, c.d, c.p]);
const live = (c: CookieFingerprint, now: number) => c.e === undefined || c.e > now;
const valueKey = (c: CookieFingerprint) => JSON.stringify([slot(c), c.h]);
const expiryKey = (c: CookieFingerprint) => JSON.stringify([slot(c), c.h, c.e]);

export function siteChangedSinceImport(
  baseline: readonly CookieFingerprint[],
  local: readonly CookieFingerprint[],
  nowSec: number,
): boolean {
  const known = new Set(baseline.map(slot));
  // Electron can expose multiple cookies with the same coordinates but no
  // partition key. Match a multiset, so a missing twin is still a deletion.
  const current = new Map<string, number>();
  for (const c of local) {
    if (!live(c, nowSec)) continue;
    if (c.ho && !known.has(slot(c))) return true;
    const key = valueKey(c);
    current.set(key, (current.get(key) ?? 0) + 1);
  }
  for (const c of baseline) {
    if (!live(c, nowSec)) continue;
    const key = valueKey(c);
    const count = current.get(key);
    if (!count) return true;
    current.set(key, count - 1);
  }
  return false;
}

export interface SiteObservation {
  site: string;
  baseline: SiteImportRecord;
  local: readonly CookieFingerprint[];
  source: readonly CookieFingerprint[];
  confirmed: readonly CookieFingerprint[];
  includeChanged: boolean;
  nowMs: number;
  failure?: { reason: string; count?: number };
}

interface SiteDecision {
  outcome: BrowserCookieRefreshSiteOutcome;
  next: SiteImportRecord;
}

// This reducer deals only in fingerprints. A source observation is not a write
// receipt. Missing or unconfirmed coordinates cannot erase the existing baseline.
export function evaluateSite(observation: SiteObservation): SiteDecision {
  const { site, baseline, local, source, confirmed, includeChanged, nowMs, failure } = observation;
  const nowSec = nowMs / 1000;
  const valid = source.filter((c) => live(c, nowSec));
  if (!failure && !valid.length) return { outcome: { site, state: "sourceEmpty" }, next: baseline };
  if (!includeChanged && siteChangedSinceImport(baseline.cookies, local, nowSec)) {
    return { outcome: { site, state: "keptLocal" }, next: baseline };
  }
  const oldValues = new Set(baseline.cookies.map(valueKey));
  const oldExpiries = new Set(baseline.cookies.map(expiryKey));
  const localValues = new Set(local.filter((c) => live(c, nowSec)).map(valueKey));
  const receipts = new Set(confirmed.map(expiryKey));
  const changed = valid.filter((c) => !oldExpiries.has(expiryKey(c)) || !localValues.has(valueKey(c)));
  const accepted = changed.filter((c) => receipts.has(expiryKey(c)));
  const missing = changed.length - accepted.length;
  // With an explicit override, replacing a different local value is also an
  // update, even if the source still has exactly the original fingerprint.
  const updated = accepted.some((c) =>
    !oldValues.has(valueKey(c)) || (includeChanged && !localValues.has(valueKey(c)) && oldExpiries.has(expiryKey(c))));
  const replaced = new Set(accepted.map(slot));
  const next = accepted.length ? {
    ...baseline,
    importedAt: updated ? nowMs : baseline.importedAt,
    cookies: [...baseline.cookies.filter((c) => !replaced.has(slot(c))), ...accepted],
  } : baseline;
  if (failure || missing) {
    return {
      outcome: {
        site, state: "failed", importedCookies: accepted.length,
        failedCookies: Math.max(missing, failure?.count ?? 0),
        reason: failure?.reason ?? "Cookie changes were not confirmed.",
      },
      next,
    };
  }
  const state = updated ? "updated" : accepted.length ? "renewed" : "upToDate";
  return { outcome: { site, state, importedCookies: accepted.length }, next };
}

export function summarizeSites(outcomes: BrowserCookieRefreshSiteOutcome[]): BrowserCookieRefreshSummary {
  const sites = (state: BrowserCookieRefreshSiteOutcome["state"]) =>
    outcomes.filter((row) => row.state === state).map((row) => row.site);
  return {
    refreshedSites: sites("updated"),
    renewedSites: sites("renewed"),
    upToDateSites: sites("upToDate"),
    keptChangedSites: sites("keptLocal"),
    sourceEmptySites: sites("sourceEmpty"),
    failedSites: sites("failed"),
    outcomes,
  };
}
