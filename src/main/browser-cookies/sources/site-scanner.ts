import { domainToASCII } from "node:url";
import {
  cookieDomainMatchesAuthorizedHost,
  cookieImportSite,
  isEligibleExternalCookieHost,
  MAX_COOKIE_IMPORT_HOSTS,
  normalizeCookieDomain,
} from "../../../shared/browser-cookies/sites";
import type {
  BrowserCookieSourceHostItem,
  BrowserCookieSourceSiteGroup,
  CookieImportScope,
} from "../../../shared/browser-cookies/types";

/** Recheck after IDNA conversion, which also canonicalizes e.g. 127.1 to an IPv4 address. */
function eligibleHost(raw: string): string | null {
  const normalized = normalizeCookieDomain(raw);
  if (!normalized || /%|^\.\.|\.\.$/u.test(raw.trim())) return null;
  const host = domainToASCII(normalized);
  if (!isEligibleExternalCookieHost(host)) return null;
  const validLabels = host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));
  return validLabels ? host : null;
}

/**
 * Domain membership only. Main owns the tab binding and one-time confirmation
 * check. A site group is never an authorization boundary.
 */
export function createScopeDomainFilter(scope: CookieImportScope): ((domain: string) => boolean) | null {
  if (!scope || typeof scope !== "object") return null;
  switch (scope.mode) {
    case "host": {
      const host = eligibleHost(scope.host);
      const { includeDomainCookies } = scope;
      if (!host || typeof includeDomainCookies !== "boolean") return null;
      return (domain) => {
        const source = eligibleHost(domain);
        if (!source) return false;
        const key = domain.trim().startsWith(".") ? `.${source}` : source;
        return cookieDomainMatchesAuthorizedHost(key, host, includeDomainCookies);
      };
    }
    case "selected": {
      if (!Array.isArray(scope.hosts) || scope.hosts.length === 0 || scope.hosts.length > MAX_COOKIE_IMPORT_HOSTS) {
        return null;
      }
      const hosts = new Set<string>();
      for (const raw of scope.hosts) {
        const host = eligibleHost(raw);
        if (!host) return null;
        hosts.add(host);
      }
      return (domain) => {
        const host = eligibleHost(domain);
        return host !== null && hosts.has(host);
      };
    }
    case "all":
      if (typeof scope.confirmationId !== "string" || !scope.confirmationId.trim()) return null;
      return (domain) => eligibleHost(domain) !== null;
    default:
      return null;
  }
}

/** Project only aggregate counts into the picker. Never forward a source row to IPC. */
export function groupSourceSites(
  counts: Iterable<Readonly<{ host: string; cookies: number }>>,
): BrowserCookieSourceSiteGroup[] {
  const hosts = new Map<string, BrowserCookieSourceHostItem>();
  const sites = new Map<string, BrowserCookieSourceSiteGroup>();
  for (const row of counts) {
    if (!Number.isSafeInteger(row.cookies) || row.cookies <= 0) continue;
    const host = eligibleHost(row.host);
    if (!host) continue;
    let item = hosts.get(host);
    if (!item) {
      const site = cookieImportSite(host);
      if (!site) continue;
      item = { site, host, cookies: 0, hasDomainCookies: false };
      hosts.set(host, item);
    }
    item.cookies += row.cookies;
    item.hasDomainCookies ||= row.host.trim().startsWith(".");
  }
  for (const item of [...hosts.values()].sort((a, b) => a.host.localeCompare(b.host, "en"))) {
    let group = sites.get(item.site);
    if (!group) {
      group = { site: item.site, cookies: 0, hosts: [] };
      sites.set(item.site, group);
    }
    group.cookies += item.cookies;
    group.hosts.push(item);
  }
  return [...sites.values()].sort((a, b) => a.site.localeCompare(b.site, "en"));
}
