// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { parse } from "tldts";
import { normalizeCookieDomain } from "../../../shared/browser-cookies/sites";

const GOOGLE_SOURCE_BOUND = new Set(["SIDCC", "__Secure-1PSIDCC", "__Secure-3PSIDCC", "__Secure-STRP", "AEC"]);

export function isGoogleCookieDomain(domain: string): boolean {
  const host = normalizeCookieDomain(domain);
  if (!host) return false;
  if (host === "google.com" || host.endsWith(".google.com")) return true;
  const parsed = parse(host, { allowPrivateDomains: true });
  return parsed.isIcann === true && parsed.domainWithoutSuffix === "google";
}

export function isGoogleSourceBoundCookie(name: string, domain: string): boolean {
  if (!GOOGLE_SOURCE_BOUND.has(name)) return false;
  return isGoogleCookieDomain(domain);
}
