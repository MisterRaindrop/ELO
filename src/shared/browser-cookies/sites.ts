// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { parse as parseDomain } from "tldts";

/** Keep private PSL suffixes (e.g. foo.github.io vs bar.github.io) distinct. */
export const PUBLIC_SUFFIX_OPTIONS = { allowPrivateDomains: true } as const;

export const MAX_COOKIE_IMPORT_HOSTS = 200;
const MAX_COOKIE_IMPORT_RAW_ENTRIES = 1000;
const MAX_COOKIE_IMPORT_HOST_LENGTH = 253;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "::1", "[::1]"]);

export function normalizeCookieDomain(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_COOKIE_IMPORT_HOST_LENGTH) return null;
  const stripped = trimmed.replace(/^\.+/u, "").replace(/\.+$/u, "");
  if (!stripped || /[\s/\\:?#@[\]\0]/u.test(stripped)) return null;
  return stripped;
}

export function isIpAddressHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/gu, "");
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(bare)) return true;
  if (bare.includes(":")) return true;
  return false;
}

export function isLoopbackOrIpHost(rawHost: string): boolean {
  const normalized = normalizeCookieDomain(rawHost);
  if (!normalized) return true;
  if (LOOPBACK_HOSTS.has(normalized) || normalized.endsWith(".localhost")) return true;
  return isIpAddressHost(normalized);
}

/** Whether a hostname is eligible for external browser cookie import / sign-in offer (non-loopback, non-IP, multi-label). */
export function isEligibleExternalCookieHost(rawHost: string): boolean {
  const normalized = normalizeCookieDomain(rawHost);
  if (!normalized || !normalized.includes(".")) return false;
  if (isLoopbackOrIpHost(normalized)) return false;
  const parsed = parseDomain(normalized, PUBLIC_SUFFIX_OPTIONS);
  if (parsed.isIp === true || parsed.hostname === null) return false;
  if (parsed.domain === null && (parsed.isIcann === true || parsed.isPrivate === true)) {
    return false;
  }
  return true;
}

/**
 * Extract the registrable site (eTLD+1) for grouping and search.
 * Returns null for bare public suffixes or invalid hosts.
 */
export function cookieImportSite(domain: string): string | null {
  const host = normalizeCookieDomain(domain);
  if (!host) return null;
  const parsed = parseDomain(host, PUBLIC_SUFFIX_OPTIONS);
  if (parsed.isIp === true) return host;
  if (parsed.hostname === null) return null;
  if (parsed.domain === null) {
    return parsed.isIcann === true || parsed.isPrivate === true ? null : host;
  }
  return parsed.domain;
}

/** Extract normalized hostname from a valid https:// URL for current-host import. */
export function extractEligibleHttpsHost(rawUrl: string | undefined): string | null {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return null;
    const host = normalizeCookieDomain(parsed.hostname);
    return host && isEligibleExternalCookieHost(host) ? host : null;
  } catch {
    return null;
  }
}

/**
 * RFC 6265 §5.1.3 domain matching for host-scoped imports.
 * - Host-only source cookie (no leading ".") matches only exact host.
 * - Domain source cookie (leading ".") matches exact host or any subdomain when `includeDomainCookies` is true.
 */
export function cookieDomainMatchesAuthorizedHost(
  cookieDomain: string,
  authorizedHost: string,
  includeDomainCookies: boolean,
): boolean {
  const target = normalizeCookieDomain(authorizedHost);
  if (!target || typeof cookieDomain !== "string") return false;
  const isDomainCookie = cookieDomain.trim().startsWith(".");
  const normalizedCookieDomain = normalizeCookieDomain(cookieDomain);
  if (!normalizedCookieDomain) return false;
  if (normalizedCookieDomain === target) return true;
  if (!isDomainCookie || !includeDomainCookies) return false;
  return target.endsWith(`.${normalizedCookieDomain}`);
}

export type ParsedHostList =
  | { ok: true; hosts: string[] }
  | { ok: false; reason: string };

export function parseAuthorizedHosts(
  raw: unknown,
  max: number = MAX_COOKIE_IMPORT_HOSTS,
): ParsedHostList {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, reason: "Choose at least one host to import." };
  }
  if (raw.length > Math.max(max, MAX_COOKIE_IMPORT_RAW_ENTRIES)) {
    return { ok: false, reason: `Choose at most ${max} hosts to import.` };
  }
  const hosts = new Set<string>();
  for (const entry of raw) {
    const host =
      typeof entry === "string" && entry.length <= MAX_COOKIE_IMPORT_HOST_LENGTH
        ? normalizeCookieDomain(entry)
        : null;
    if (!host || !isEligibleExternalCookieHost(host)) {
      const label = String(entry).slice(0, 64);
      return { ok: false, reason: `"${label}" is not an eligible host for cookie import.` };
    }
    hosts.add(host);
    if (hosts.size > max) {
      return { ok: false, reason: `Choose at most ${max} hosts to import.` };
    }
  }
  return { ok: true, hosts: [...hosts].sort() };
}
