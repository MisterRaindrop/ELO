// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  browserCookieImportFailure,
  type CookieImportScope,
} from "../../../shared/browser-cookies/types";
import type {
  DetectedBrowserResolved,
  SourceCookieToWrite,
  SourcePartitionRead,
  SourceReadOutcome,
} from "../contracts";
import {
  deriveCookieUrl,
  mapChromiumSameSite,
  normalizePartitionTopLevelSite,
} from "./decryption";
import { isProfilePathContained } from "./profiles";
import { createScopeDomainFilter } from "./site-scanner";
import { createStableSqliteSnapshot, isMacPrivacyDenial } from "./snapshot";

const MOZ_LZ4_MAGIC = Buffer.from("mozLz40\0", "ascii");
export const MAX_MOZ_LZ4_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_MOZ_LZ4_OUTPUT_BYTES = 256 * 1024 * 1024;

/**
 * Bounded Mozilla `mozLz40\0` block decompressor (pure TypeScript, zero native deps).
 * Enforces strict 256 MB uncompressed output limit against zip-bomb/corrupt files.
 */
export function decompressMozLz4(input: Buffer): Buffer {
  if (input.length < 12) {
    throw new Error("mozLz4 input too short");
  }
  if (input.length > MAX_MOZ_LZ4_INPUT_BYTES) {
    throw new Error("mozLz4 input exceeds size limit");
  }
  if (!input.subarray(0, 8).equals(MOZ_LZ4_MAGIC)) {
    throw new Error("Invalid mozLz4 header");
  }
  const expectedSize = input.readUInt32LE(8);
  if (expectedSize > MAX_MOZ_LZ4_OUTPUT_BYTES) {
    throw new Error(`mozLz4 output size ${expectedSize} exceeds 256MB limit`);
  }
  const output = Buffer.allocUnsafe(expectedSize);
  let src = 12;
  let dst = 0;

  while (src < input.length) {
    const token = input[src++];
    let literalLen = token >>> 4;
    if (literalLen === 15) {
      while (src < input.length) {
        const extra = input[src++];
        literalLen += extra;
        if (extra !== 255) break;
      }
    }
    if (src + literalLen > input.length || dst + literalLen > expectedSize) {
      throw new Error("Corrupt mozLz4 literal segment");
    }
    input.copy(output, dst, src, src + literalLen);
    src += literalLen;
    dst += literalLen;

    if (src >= input.length) break;

    if (src + 2 > input.length) {
      throw new Error("Truncated mozLz4 match offset");
    }
    const offset = input.readUInt16LE(src);
    src += 2;
    if (offset === 0 || offset > dst) {
      throw new Error("Invalid mozLz4 match offset");
    }

    let matchLen = (token & 0x0f) + 4;
    if ((token & 0x0f) === 15) {
      while (src < input.length) {
        const extra = input[src++];
        matchLen += extra;
        if (extra !== 255) break;
      }
    }
    if (dst + matchLen > expectedSize) {
      throw new Error("mozLz4 match exceeds declared output size");
    }
    for (let i = 0; i < matchLen; i += 1) {
      output[dst] = output[dst - offset];
      dst += 1;
    }
  }

  if (dst !== expectedSize) {
    throw new Error(`mozLz4 decoded length mismatch: expected ${expectedSize}, got ${dst}`);
  }
  return output;
}

interface FirefoxRecoveryCookie {
  host?: string;
  name?: string;
  value?: string;
  path?: string;
  expiry?: number;
  secure?: boolean;
  httponly?: boolean;
  sameSite?: number;
  originAttributes?: Record<string, unknown>;
}

function firefoxExpirySeconds(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  // Firefox 142+ (schema 16) stores expiry in milliseconds.
  return raw > 1e11 ? Math.floor(raw / 1000) : Math.floor(raw);
}

function isIsolatedOriginAttributes(raw: unknown): boolean {
  if (typeof raw === "string") {
    return /userContextId=\d+|privateBrowsingId=\d+/u.test(raw);
  }
  if (raw && typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (typeof rec.userContextId === "number" && rec.userContextId > 0) return true;
    if (typeof rec.privateBrowsingId === "number" && rec.privateBrowsingId > 0) return true;
  }
  return false;
}

function extractFirefoxPartitionKey(raw: unknown): SourcePartitionRead {
  let partitionKeyStr = "";
  if (typeof raw === "string") {
    const match = raw.match(/partitionKey=([^&]+)/u);
    if (match) {
      try {
        partitionKeyStr = decodeURIComponent(match[1]);
      } catch {
        return { status: "unreadable", reason: "malformed Firefox partitionKey" };
      }
    }
  } else if (raw && typeof raw === "object") {
    const candidate = (raw as Record<string, unknown>).partitionKey;
    if (typeof candidate === "string") partitionKeyStr = candidate;
  }
  if (!partitionKeyStr) return { status: "unpartitioned" };
  // Format: "(https,example.com)" or "(https,example.com,8443)"
  const tuple = partitionKeyStr.match(/^\((https?),([^,)]+)/u);
  if (!tuple) {
    return { status: "unreadable", reason: `unsupported Firefox partitionKey: ${partitionKeyStr.slice(0, 64)}` };
  }
  const topLevelSite = normalizePartitionTopLevelSite(`${tuple[1]}://${tuple[2]}`);
  if (!topLevelSite) {
    return { status: "unreadable", reason: "invalid Firefox topLevelSite" };
  }
  return {
    status: "partitioned",
    partitionKey: { topLevelSite, hasCrossSiteAncestor: true },
  };
}

/** Reads ONLY live `sessionstore-backups/recovery.jsonlz4` (never stale `sessionstore.jsonlz4`). */
export function readFirefoxRecoverySessionCookies(profileDir: string): FirefoxRecoveryCookie[] {
  const recoveryPath = join(profileDir, "sessionstore-backups", "recovery.jsonlz4");
  if (!existsSync(recoveryPath)) return [];
  if (!isProfilePathContained(profileDir, recoveryPath)) return [];
  try {
    const st = statSync(recoveryPath);
    if (!st.isFile() || st.size > MAX_MOZ_LZ4_INPUT_BYTES) return [];
    const compressed = readFileSync(recoveryPath);
    const jsonText = decompressMozLz4(compressed).toString("utf8");
    const parsed = JSON.parse(jsonText) as { cookies?: unknown };
    return Array.isArray(parsed?.cookies) ? (parsed.cookies as FirefoxRecoveryCookie[]) : [];
  } catch {
    return [];
  }
}

export function readFirefoxCookies(
  browser: DetectedBrowserResolved,
  scope: CookieImportScope,
): SourceReadOutcome {
  const inScope = createScopeDomainFilter(scope);
  if (!inScope) {
    return browserCookieImportFailure("invalidScope");
  }
  if (!existsSync(browser.cookiesPath)) {
    return browserCookieImportFailure("databaseNotFound", { browser: "Firefox" });
  }

  let snapshot: ReturnType<typeof createStableSqliteSnapshot>;
  try {
    snapshot = createStableSqliteSnapshot(browser.cookiesPath);
  } catch (error) {
    return browserCookieImportFailure(
      isMacPrivacyDenial(error) ? "macFullDiskAccess" : "databaseCopyFailed",
      { browser: "Firefox" },
    );
  }

  try {
    const db = new DatabaseSync(snapshot.databasePath, { readOnly: true });
    let rows: Array<Record<string, unknown>>;
    try {
      const cols = new Set(
        (db.prepare("PRAGMA table_info(moz_cookies)").all() as Array<{ name: string }>).map((c) => c.name),
      );
      const originCol = cols.has("originAttributes") ? ", originAttributes" : "";
      const userVersion = Number(
        (db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined)?.user_version ?? 0,
      );
      const expiryExpr = userVersion >= 16 ? "expiry / 1000.0" : "expiry";
      rows = db
        .prepare(
          `SELECT name, value, host, path, ${expiryExpr} AS expiry, isSecure, isHttpOnly, sameSite${originCol} FROM moz_cookies`,
        )
        .all() as Array<Record<string, unknown>>;
    } finally {
      db.close();
    }

    const recoveryCookies = readFirefoxRecoverySessionCookies(dirname(browser.cookiesPath));
    const nowSec = Math.floor(Date.now() / 1000);
    const cookies: SourceCookieToWrite[] = [];
    let skipped = 0;
    let partitionSkipped = 0;
    let totalRows = 0;

    // Session-store cookies first so persisted moz_cookies wins on collision.
    for (const item of recoveryCookies) {
      const host = typeof item.host === "string" ? item.host : "";
      const name = typeof item.name === "string" ? item.name : "";
      if (!host || !name || !inScope(host)) continue;
      totalRows += 1;
      if (isIsolatedOriginAttributes(item.originAttributes)) {
        skipped += 1;
        continue;
      }
      const exp = firefoxExpirySeconds(Number(item.expiry ?? 0));
      if (exp > 0 && exp <= nowSec) {
        skipped += 1;
        continue;
      }
      const secure = Boolean(item.secure);
      const url = deriveCookieUrl(host, secure);
      if (!url) {
        skipped += 1;
        continue;
      }
      const partition = extractFirefoxPartitionKey(item.originAttributes);
      if (partition.status === "unreadable" || (partition.status === "partitioned" && !secure)) {
        partitionSkipped += 1;
        skipped += 1;
        continue;
      }
      const sameSite = mapChromiumSameSite(Number(item.sameSite ?? -1));
      cookies.push({
        url,
        name,
        value: typeof item.value === "string" ? item.value : "",
        domain: host,
        path: typeof item.path === "string" && item.path ? item.path : "/",
        secure,
        httpOnly: Boolean(item.httponly),
        sameSite: partition.status === "partitioned" && sameSite === "unspecified" ? "no_restriction" : sameSite,
        partition,
      });
    }

    for (const row of rows) {
      const host = typeof row.host === "string" ? row.host : "";
      const name = typeof row.name === "string" ? row.name : "";
      if (!host || !name || !inScope(host)) continue;
      totalRows += 1;
      if (isIsolatedOriginAttributes(row.originAttributes)) {
        skipped += 1;
        continue;
      }
      const exp = firefoxExpirySeconds(Number(row.expiry ?? 0));
      if (exp > 0 && exp <= nowSec) {
        skipped += 1;
        continue;
      }
      const secure = Number(row.isSecure ?? 0) === 1;
      const url = deriveCookieUrl(host, secure);
      if (!url) {
        skipped += 1;
        continue;
      }
      const partition = extractFirefoxPartitionKey(row.originAttributes);
      if (partition.status === "unreadable" || (partition.status === "partitioned" && !secure)) {
        partitionSkipped += 1;
        skipped += 1;
        continue;
      }
      const sameSite = mapChromiumSameSite(Number(row.sameSite ?? -1));
      cookies.push({
        url,
        name,
        value: typeof row.value === "string" ? row.value : "",
        domain: host,
        path: typeof row.path === "string" && row.path ? row.path : "/",
        secure,
        httpOnly: Number(row.isHttpOnly ?? 0) === 1,
        sameSite: partition.status === "partitioned" && sameSite === "unspecified" ? "no_restriction" : sameSite,
        ...(exp > 0 ? { expirationDate: exp } : {}),
        partition,
      });
    }

    if (totalRows === 0) {
      return browserCookieImportFailure(
        scope.mode === "all" ? "noCookies" : "noCookiesForScope",
        { browser: "Firefox" },
      );
    }

    return {
      ok: true,
      browser,
      totalRows,
      cookies,
      protectedSlots: [],
      skipped,
      googleCookiesSkipped: 0,
      partitionSkipped,
    };
  } catch (error) {
    return browserCookieImportFailure(
      "importFailedTryClosing",
      { browser: "Firefox" },
      error instanceof Error ? error.message : String(error),
    );
  } finally {
    snapshot.cleanup();
  }
}
