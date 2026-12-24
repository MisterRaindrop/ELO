// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { createDecipheriv, createHash } from "node:crypto";
import type { Cookie } from "electron";
import { normalizeCookieDomain } from "../../../shared/browser-cookies/sites";
import type { BrowserCookieImportWarning } from "../../../shared/browser-cookies/types";
import type { CookiePartitionKey, SourcePartitionRead } from "../contracts";
import { isGoogleSourceBoundCookie } from "../storage/exclusions";
import type { ChromiumEncryptionKey } from "./keychain";

export { isGoogleSourceBoundCookie };

const CHROMIUM_COOKIE_HOST_HASH_LEN = 32;
const CHROMIUM_HOST_HASH_SCHEMA_VERSION = 24;
const CBC_IV = Buffer.alloc(16, " ");
const CHROMIUM_EPOCH_OFFSET_MICROSECONDS = 11_644_473_600_000_000n;

const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function cookieEncryptionVersion(encryptedBuffer: Buffer): string | null {
  if (encryptedBuffer.length < 3) return null;
  const version = encryptedBuffer.subarray(0, 3).toString("utf8");
  return /^v\d\d$/u.test(version) ? version : null;
}

export function decodeCookieValueBytes(bytes: Buffer): string {
  try {
    return strictUtf8Decoder.decode(bytes);
  } catch {
    return bytes.toString("latin1");
  }
}

function decryptAes128Cbc(ciphertext: Buffer, key: Buffer): Buffer | null {
  if (ciphertext.length === 0 || ciphertext.length % 16 !== 0) return null;
  try {
    const decipher = createDecipheriv("aes-128-cbc", key, CBC_IV);
    decipher.setAutoPadding(false);
    const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const pad = raw.at(-1) ?? 0;
    if (pad < 1 || pad > 16 || pad > raw.length) return null;
    for (let i = raw.length - pad; i < raw.length; i += 1) {
      if (raw[i] !== pad) return null;
    }
    return raw.subarray(0, raw.length - pad);
  } catch {
    return null;
  }
}

/**
 * Decrypts one Chromium `v10`/`v11` cookie value.
 * For schema >= 24, validates and strips the 32-byte `SHA-256(host_key)` prefix.
 */
export function decryptChromiumCookieValue(
  encryptedBuffer: Buffer,
  keyResult: ChromiumEncryptionKey,
  hostKey: string,
  schemaVersion: number | null,
): string | null {
  if (!encryptedBuffer || encryptedBuffer.length <= 3) return null;
  const version = cookieEncryptionVersion(encryptedBuffer);
  if (version !== "v10" && version !== "v11") return null;
  const key = keyResult.keysByVersion[version];
  if (!key) return null;

  const plaintext = decryptAes128Cbc(encryptedBuffer.subarray(3), key);
  if (!plaintext) return null;

  if (schemaVersion !== null && schemaVersion < CHROMIUM_HOST_HASH_SCHEMA_VERSION) {
    try {
      return strictUtf8Decoder.decode(plaintext);
    } catch {
      return null;
    }
  }

  const hostHash = createHash("sha256").update(hostKey).digest();
  const hashMatched =
    plaintext.length >= CHROMIUM_COOKIE_HOST_HASH_LEN &&
    plaintext.subarray(0, CHROMIUM_COOKIE_HOST_HASH_LEN).equals(hostHash);

  if (hashMatched) {
    return decodeCookieValueBytes(plaintext.subarray(CHROMIUM_COOKIE_HOST_HASH_LEN));
  }

  // Schema >= 24 requires exact host hash prefix match.
  if (schemaVersion !== null && schemaVersion >= CHROMIUM_HOST_HASH_SCHEMA_VERSION) {
    return null;
  }

  try {
    return strictUtf8Decoder.decode(plaintext);
  } catch {
    return null;
  }
}

/** Converts Chromium microsecond timestamp since 1601-01-01 to Unix seconds (0 if session cookie). */
export function chromiumTimestampToUnixSeconds(raw: bigint | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const micros = typeof raw === "bigint" ? raw : BigInt(Math.trunc(raw));
  if (micros <= 0n || micros <= CHROMIUM_EPOCH_OFFSET_MICROSECONDS) return 0;
  return Number((micros - CHROMIUM_EPOCH_OFFSET_MICROSECONDS) / 1_000_000n);
}

/** Converts Chromium microsecond timestamp since 1601-01-01 to Unix milliseconds (0 if unset). */
export function chromiumTimestampToUnixMs(raw: bigint | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const micros = typeof raw === "bigint" ? raw : BigInt(Math.trunc(raw));
  if (micros <= 0n || micros <= CHROMIUM_EPOCH_OFFSET_MICROSECONDS) return 0;
  return Number((micros - CHROMIUM_EPOCH_OFFSET_MICROSECONDS) / 1_000n);
}

export function mapChromiumSameSite(raw: number): Cookie["sameSite"] {
  switch (raw) {
    case 0:
      return "no_restriction";
    case 1:
      return "lax";
    case 2:
      return "strict";
    default:
      return "unspecified";
  }
}

export function deriveCookieUrl(domain: string, secure: boolean): string | null {
  const host = normalizeCookieDomain(domain);
  if (!host) return null;
  return `${secure ? "https" : "http"}://${host}/`;
}

export function normalizePartitionTopLevelSite(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return `${parsed.protocol}//${parsed.hostname.toLowerCase()}`;
  } catch {
    return null;
  }
}

export function readChromiumRowPartition(
  row: Record<string, unknown>,
  columns: ReadonlySet<string>,
): SourcePartitionRead {
  if (!columns.has("top_frame_site_key")) {
    return { status: "unpartitioned" };
  }
  const rawSite = row.top_frame_site_key;
  if (rawSite === null || rawSite === undefined || rawSite === "") {
    return { status: "unpartitioned" };
  }
  if (typeof rawSite !== "string") {
    return { status: "unreadable", reason: "non-string top_frame_site_key" };
  }
  const topLevelSite = normalizePartitionTopLevelSite(rawSite);
  if (!topLevelSite) {
    return { status: "unreadable", reason: `invalid top_frame_site_key: ${rawSite.slice(0, 64)}` };
  }
  const crossSiteRaw = columns.has("has_cross_site_ancestor") ? row.has_cross_site_ancestor : 0n;
  const hasCrossSiteAncestor = crossSiteRaw === 1n || crossSiteRaw === 1 || crossSiteRaw === true;
  const partitionKey: CookiePartitionKey = { topLevelSite, hasCrossSiteAncestor };
  return { status: "partitioned", partitionKey };
}

export function buildUndecryptableWarning(counts: {
  decryptFailed: number;
  appBoundFailed: number;
}): BrowserCookieImportWarning | undefined {
  if (counts.decryptFailed <= 0) return undefined;
  if (counts.appBoundFailed > 0 && counts.appBoundFailed >= counts.decryptFailed - counts.appBoundFailed) {
    const otherFailedCookies = counts.decryptFailed - counts.appBoundFailed;
    return {
      code: "cookies-undecryptable",
      failedCookies: counts.appBoundFailed,
      reason: "app-bound-encryption",
      ...(otherFailedCookies > 0 ? { otherFailedCookies } : {}),
    };
  }
  return {
    code: "cookies-undecryptable",
    failedCookies: counts.decryptFailed,
    reason: "unknown",
  };
}
