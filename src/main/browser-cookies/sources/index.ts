// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  browserCookieImportFailure,
  type BrowserCookieSourceSitesResult,
  type CookieImportScope,
  type ExternalBrowserFamily,
} from "../../../shared/browser-cookies/types";
import type {
  DetectedBrowserResolved,
  ExternalCookieSourcesApi,
  ProtectedCookieSlot,
  SilentSiteFreshnessMatch,
  SourceCookieToWrite,
  SourceReadOutcome,
} from "../contracts";
import {
  buildUndecryptableWarning,
  chromiumTimestampToUnixMs,
  chromiumTimestampToUnixSeconds,
  cookieEncryptionVersion,
  decodeCookieValueBytes,
  decryptChromiumCookieValue,
  deriveCookieUrl,
  isGoogleSourceBoundCookie,
  mapChromiumSameSite,
  readChromiumRowPartition,
} from "./decryption";
import { readFirefoxCookies } from "./firefox";
import { InFlightKeychainLookup, type KeychainCommandRunner } from "./keychain";
import {
  BROWSER_FAMILY_LABELS,
  detectInstalledBrowsersOnDisk,
  isSafeProfileDirectory,
  resolveBrowserProfileOnDisk,
  type BrowserDiscoveryEnv,
} from "./profiles";
import { createScopeDomainFilter, groupSourceSites } from "./site-scanner";
import { createStableSqliteSnapshot, isMacPrivacyDenial } from "./snapshot";

const FRESHNESS_CACHE_TTL_MS = 60_000;
const FRESHNESS_CACHE_MAX_ENTRIES = 128;

export interface ExternalCookieSourcesOptions {
  log?: (msg: string) => void;
  env?: BrowserDiscoveryEnv;
  keychainRunner?: KeychainCommandRunner;
}

function readChromiumSchemaVersion(db: DatabaseSync): number | null {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
      | { value?: unknown }
      | undefined;
    const version = Number(row?.value);
    return Number.isInteger(version) && version > 0 ? version : null;
  } catch {
    return null;
  }
}

function listSitesFromBrowser(browser: DetectedBrowserResolved): BrowserCookieSourceSitesResult {
  if (!existsSync(browser.cookiesPath)) {
    return browserCookieImportFailure("databaseNotFound", { browser: browser.label });
  }
  let snapshot: ReturnType<typeof createStableSqliteSnapshot>;
  try {
    snapshot = createStableSqliteSnapshot(browser.cookiesPath);
  } catch (error) {
    return browserCookieImportFailure(
      isMacPrivacyDenial(error) ? "macFullDiskAccess" : "databaseCopyFailed",
      { browser: browser.label },
    );
  }

  try {
    const db = new DatabaseSync(snapshot.databasePath, { readOnly: true, readBigInts: true });
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const counts: Array<{ host: string; cookies: number }> = [];
      if (browser.family === "firefox") {
        const userVersion = Number(
          (db.prepare("PRAGMA user_version").get() as { user_version?: bigint | number } | undefined)
            ?.user_version ?? 0,
        );
        const nowCompare = userVersion >= 16 ? BigInt(nowSec * 1000) : BigInt(nowSec);
        const rows = db
          .prepare(
            "SELECT host, COUNT(*) AS cnt FROM moz_cookies WHERE expiry = 0 OR expiry > ? GROUP BY host",
          )
          .all(nowCompare) as Array<{ host?: unknown; cnt?: unknown }>;
        for (const row of rows) {
          if (typeof row.host === "string") {
            counts.push({ host: row.host, cookies: Number(row.cnt ?? 0) });
          }
        }
      } else {
        const nowChromiumMicros = BigInt(nowSec) * 1_000_000n + 11_644_473_600_000_000n;
        const rows = db
          .prepare(
            "SELECT host_key, COUNT(*) AS cnt FROM cookies WHERE expires_utc = 0 OR expires_utc > ? GROUP BY host_key",
          )
          .all(nowChromiumMicros) as Array<{ host_key?: unknown; cnt?: unknown }>;
        for (const row of rows) {
          if (typeof row.host_key === "string") {
            counts.push({ host: row.host_key, cookies: Number(row.cnt ?? 0) });
          }
        }
      }
      return { ok: true, sites: groupSourceSites(counts) };
    } finally {
      db.close();
    }
  } catch (error) {
    return browserCookieImportFailure(
      "readFailed",
      { browser: browser.label },
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    snapshot.cleanup();
  }
}

/**
 * Reads ONLY host names and newest write timestamp from one browser profile (never decrypts, never touches Keychain).
 * Excludes v20 app-bound rows in SQLite via 3-byte prefix check (`X'763230'`).
 */
function readProfileNewestCookieMs(
  browser: DetectedBrowserResolved,
  host: string,
  site: string,
  nowMs: number,
): number | null {
  if (!existsSync(browser.cookiesPath)) return null;
  let snapshot: ReturnType<typeof createStableSqliteSnapshot>;
  try {
    snapshot = createStableSqliteSnapshot(browser.cookiesPath);
  } catch {
    return null;
  }

  try {
    const db = new DatabaseSync(snapshot.databasePath, { readOnly: true, readBigInts: true });
    try {
      const nowSec = Math.floor(nowMs / 1000);
      if (browser.family === "firefox") {
        const cols = new Set(
          (db.prepare("PRAGMA table_info(moz_cookies)").all() as Array<{ name: string }>).map(
            (c) => c.name,
          ),
        );
        const userVersion = Number(
          (db.prepare("PRAGMA user_version").get() as { user_version?: bigint | number } | undefined)
            ?.user_version ?? 0,
        );
        const nowCompare = userVersion >= 16 ? BigInt(nowSec * 1000) : BigInt(nowSec);
        // Never use lastAccessed — use max(updateTime, creationTime) to detect real login changes.
        const tsExpr = cols.has("updateTime")
          ? "MAX(CASE WHEN updateTime > creationTime THEN updateTime ELSE creationTime END)"
          : "MAX(creationTime)";
        const row = db
          .prepare(
            `SELECT ${tsExpr} AS newest FROM moz_cookies
             WHERE (expiry = 0 OR expiry > ?)
               AND (host = ? OR host = ? OR host = ? OR host LIKE ?)`,
          )
          .get(nowCompare, host, `.${host}`, `.${site}`, `%.${site}`) as
          | { newest?: bigint | number | null }
          | undefined;
        const raw = row?.newest;
        if (raw === null || raw === undefined) return null;
        const val = Number(raw);
        if (!Number.isFinite(val) || val <= 0) return null;
        // Firefox creationTime/updateTime is in microseconds; convert to ms.
        return val > 1e14 ? Math.floor(val / 1000) : val;
      }

      const cols = new Set(
        (db.prepare("PRAGMA table_info(cookies)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      const nowChromiumMicros = BigInt(nowSec) * 1_000_000n + 11_644_473_600_000_000n;
      const tsExpr = cols.has("last_update_utc")
        ? "MAX(CASE WHEN last_update_utc > creation_utc THEN last_update_utc ELSE creation_utc END)"
        : "MAX(creation_utc)";
      const row = db
        .prepare(
          `SELECT ${tsExpr} AS newest FROM cookies
           WHERE (expires_utc = 0 OR expires_utc > ?)
             AND (encrypted_value IS NULL OR length(encrypted_value) < 3 OR substr(encrypted_value, 1, 3) != X'763230')
             AND (host_key = ? OR host_key = ? OR host_key = ? OR host_key LIKE ?)`,
        )
        .get(nowChromiumMicros, host, `.${host}`, `.${site}`, `%.${site}`) as
        | { newest?: bigint | number | null }
        | undefined;
      const ms = chromiumTimestampToUnixMs(row?.newest);
      return ms > 0 ? ms : null;
    } finally {
      db.close();
    }
  } catch {
    return null;
  } finally {
    snapshot.cleanup();
  }
}

async function readChromiumCookies(
  browser: DetectedBrowserResolved,
  scope: CookieImportScope,
  keychain: InFlightKeychainLookup,
  signal?: AbortSignal,
): Promise<SourceReadOutcome> {
  const inScope = createScopeDomainFilter(scope);
  if (!inScope) {
    return browserCookieImportFailure("invalidScope");
  }
  if (!existsSync(browser.cookiesPath)) {
    return browserCookieImportFailure("databaseNotFound", { browser: browser.label });
  }
  if (signal?.aborted) {
    return browserCookieImportFailure("importFailed", { browser: browser.label });
  }

  let snapshot: ReturnType<typeof createStableSqliteSnapshot>;
  try {
    snapshot = createStableSqliteSnapshot(browser.cookiesPath);
  } catch (error) {
    return browserCookieImportFailure(
      isMacPrivacyDenial(error) ? "macFullDiskAccess" : "databaseCopyFailed",
      { browser: browser.label },
    );
  }

  try {
    const db = new DatabaseSync(snapshot.databasePath, { readOnly: true, readBigInts: true });
    let allRows: Array<Record<string, unknown>>;
    let columns: Set<string>;
    let schemaVersion: number | null;
    try {
      columns = new Set(
        (db.prepare("PRAGMA table_info(cookies)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      allRows = db.prepare("SELECT * FROM cookies ORDER BY rowid").all() as Array<Record<string, unknown>>;
      schemaVersion = readChromiumSchemaVersion(db);
    } finally {
      db.close();
    }

    const scopedRows = allRows.filter(
      (row) => typeof row.host_key === "string" && inScope(row.host_key),
    );
    if (scopedRows.length === 0) {
      return browserCookieImportFailure(
        scope.mode === "all" ? "noCookies" : "noCookiesForScope",
        { browser: browser.label },
      );
    }

    const needsKey = scopedRows.some((row) => {
      const domain = row.host_key as string;
      const name = row.name as string;
      if (isGoogleSourceBoundCookie(name, domain)) return false;
      const enc = row.encrypted_value;
      return enc instanceof Uint8Array && enc.length > 0;
    });

    const sourceKey =
      needsKey && browser.keychainService && browser.keychainAccount
        ? await keychain.getMacKey(browser.keychainService, browser.keychainAccount, signal)
        : null;

    if (needsKey && !sourceKey) {
      return browserCookieImportFailure("encryptionKeyDenied", { browser: browser.label });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const cookies: SourceCookieToWrite[] = [];
    const protectedSlots: ProtectedCookieSlot[] = [];
    let skipped = 0;
    let googleCookiesSkipped = 0;
    let partitionSkipped = 0;
    let decryptFailed = 0;
    let appBoundFailed = 0;

    for (const row of scopedRows) {
      const domain = row.host_key as string;
      const name = row.name as string;
      if (!domain || !name) {
        skipped += 1;
        continue;
      }
      if (isGoogleSourceBoundCookie(name, domain)) {
        googleCookiesSkipped += 1;
        skipped += 1;
        continue;
      }

      const partition = readChromiumRowPartition(row, columns);
      const expiresSec = chromiumTimestampToUnixSeconds(row.expires_utc as bigint);
      const isExpired = expiresSec > 0 && expiresSec <= nowSec;
      const path = typeof row.path === "string" && row.path ? row.path : "/";

      const encRaw = row.encrypted_value;
      const encBuf = encRaw instanceof Uint8Array ? Buffer.from(encRaw) : null;
      let value: string;
      if (encBuf && encBuf.length > 0) {
        const version = cookieEncryptionVersion(encBuf);
        const appBound = version === "v20";
        const decrypted =
          sourceKey && !appBound
            ? decryptChromiumCookieValue(encBuf, sourceKey, domain, schemaVersion)
            : null;
        if (decrypted === null) {
          decryptFailed += 1;
          if (appBound) appBoundFailed += 1;
          if (!isExpired && partition.status !== "unreadable") {
            protectedSlots.push({ name, domain, path, partition });
          }
          skipped += 1;
          continue;
        }
        value = decrypted;
      } else if (row.value instanceof Uint8Array) {
        value = decodeCookieValueBytes(Buffer.from(row.value));
      } else if (typeof row.value === "string") {
        value = row.value;
      } else {
        value = "";
      }

      if (isExpired) {
        skipped += 1;
        continue;
      }
      if (partition.status === "unreadable") {
        partitionSkipped += 1;
        skipped += 1;
        continue;
      }

      const secure = row.is_secure === 1n || row.is_secure === 1;
      const httpOnly = row.is_httponly === 1n || row.is_httponly === 1;
      const url = deriveCookieUrl(domain, secure);
      if (!url) {
        skipped += 1;
        continue;
      }

      cookies.push({
        url,
        name,
        value,
        domain,
        path,
        secure,
        httpOnly,
        sameSite: mapChromiumSameSite(Number(row.samesite ?? -1)),
        ...(expiresSec > 0 ? { expirationDate: expiresSec } : {}),
        partition,
      });
    }

    const warning = buildUndecryptableWarning({ decryptFailed, appBoundFailed });
    return {
      ok: true,
      browser,
      totalRows: scopedRows.length,
      cookies,
      protectedSlots,
      skipped,
      googleCookiesSkipped,
      partitionSkipped,
      ...(warning ? { warning } : {}),
    };
  } catch (error) {
    return browserCookieImportFailure(
      "importFailedWithDetail",
      { browser: browser.label },
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    snapshot.cleanup();
  }
}

export function createExternalCookieSources(
  options?: ExternalCookieSourcesOptions,
): ExternalCookieSourcesApi {
  const platform = options?.env?.platform ?? process.platform;
  const keychain = new InFlightKeychainLookup(options?.keychainRunner);
  const freshnessCache = new Map<string, { expiresAt: number; match: SilentSiteFreshnessMatch | null }>();

  const unsupportedOrResolve = (
    family: ExternalBrowserFamily,
    profileDirectory?: string,
  ): { browser: DetectedBrowserResolved } | { failure: ReturnType<typeof browserCookieImportFailure> } => {
    if (profileDirectory !== undefined && !isSafeProfileDirectory(profileDirectory)) {
      return { failure: browserCookieImportFailure("invalidBrowserProfile") };
    }
    if (!Object.hasOwn(BROWSER_FAMILY_LABELS, family)) {
      return { failure: browserCookieImportFailure("browserNotFound") };
    }
    if (platform !== "darwin") {
      return {
        failure: browserCookieImportFailure("unsupportedPlatformSource", {
          browser: BROWSER_FAMILY_LABELS[family],
        }),
      };
    }
    const resolved = resolveBrowserProfileOnDisk(family, profileDirectory, options?.env);
    if (!resolved) {
      return {
        failure: profileDirectory
          ? browserCookieImportFailure("browserProfileDatabaseMissing", { profile: profileDirectory })
          : browserCookieImportFailure("browserNotFound"),
      };
    }
    return { browser: resolved };
  };

  return {
    async detectInstalledBrowsers(): Promise<DetectedBrowserResolved[]> {
      return detectInstalledBrowsersOnDisk(options?.env);
    },

    async resolveBrowserProfile(
      family: ExternalBrowserFamily,
      profileDirectory?: string,
    ): Promise<DetectedBrowserResolved | null> {
      return resolveBrowserProfileOnDisk(family, profileDirectory, options?.env);
    },

    async listSourceSites(
      family: ExternalBrowserFamily,
      profileDirectory?: string,
    ): Promise<BrowserCookieSourceSitesResult> {
      const resolved = unsupportedOrResolve(family, profileDirectory);
      if ("failure" in resolved) return resolved.failure;
      return listSitesFromBrowser(resolved.browser);
    },

    async readSourceCookies({ family, profileDirectory, scope, signal }): Promise<SourceReadOutcome> {
      if (!createScopeDomainFilter(scope)) {
        return browserCookieImportFailure("invalidScope");
      }
      const resolved = unsupportedOrResolve(family, profileDirectory);
      if ("failure" in resolved) return resolved.failure;
      if (resolved.browser.family === "firefox") {
        return readFirefoxCookies(resolved.browser, scope);
      }
      return readChromiumCookies(resolved.browser, scope, keychain, signal);
    },

    async findFreshestSiteSource(
      host: string,
      site: string,
      nowMs: number = Date.now(),
    ): Promise<SilentSiteFreshnessMatch | null> {
      if (platform !== "darwin") return null;
      const cacheKey = `${host}\0${site}`;
      const cached = freshnessCache.get(cacheKey);
      if (cached && cached.expiresAt > nowMs) {
        return cached.match;
      }

      let best: SilentSiteFreshnessMatch | null = null;
      for (const browser of detectInstalledBrowsersOnDisk(options?.env)) {
        for (const profile of browser.profiles) {
          const resolved = resolveBrowserProfileOnDisk(browser.family, profile.directory, options?.env);
          if (!resolved) continue;
          const newest = readProfileNewestCookieMs(resolved, host, site, nowMs);
          if (newest !== null && (!best || newest > best.newestCookieAt)) {
            best = {
              browserFamily: browser.family,
              browserLabel: browser.label,
              profileDirectory: profile.directory,
              profileName: profile.name,
              newestCookieAt: newest,
            };
          }
        }
      }

      if (freshnessCache.size >= FRESHNESS_CACHE_MAX_ENTRIES) {
        const oldestKey = freshnessCache.keys().next().value;
        if (oldestKey !== undefined) freshnessCache.delete(oldestKey);
      }
      freshnessCache.set(cacheKey, { expiresAt: nowMs + FRESHNESS_CACHE_TTL_MS, match: best });
      return best;
    },

    forgetSiteFreshnessCache(site?: string): void {
      if (!site) {
        freshnessCache.clear();
        return;
      }
      for (const key of [...freshnessCache.keys()]) {
        if (key.endsWith(`\0${site}`)) freshnessCache.delete(key);
      }
    },
  };
}
