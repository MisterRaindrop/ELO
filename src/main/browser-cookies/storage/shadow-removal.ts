// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import {
  cookieDomainMatchesAuthorizedHost,
  isEligibleExternalCookieHost,
  normalizeCookieDomain,
  parseAuthorizedHosts,
} from "../../../shared/browser-cookies/sites";
import type { CdpCookie, CookieWriteOptions, ProtectedCookieSlot } from "../contracts";
import { type CookieCoordinate, cookieCoordinate, cookieCoordinateKey, coordinateKey } from "./coordinates";
import { isGoogleSourceBoundCookie } from "./exclusions";

function covers(slot: CookieCoordinate, host: string, includeDomainCookies: boolean) {
  return cookieDomainMatchesAuthorizedHost(slot.hostOnly ? slot.domain : `.${slot.domain}`, host, includeDomainCookies);
}

/** Both slots must apply to the same authorized host. A shared eTLD+1 is insufficient. */
function authorizedTogether(old: CookieCoordinate, next: CookieCoordinate, scope: CookieWriteOptions["scope"]) {
  if (!isEligibleExternalCookieHost(old.domain) || !isEligibleExternalCookieHost(next.domain)) return false;
  switch (scope?.mode) {
    case "host":
      return (
        typeof scope.includeDomainCookies === "boolean" &&
        isEligibleExternalCookieHost(scope.host) &&
        covers(old, scope.host, scope.includeDomainCookies) &&
        covers(next, scope.host, scope.includeDomainCookies)
      );
    case "selected": {
      const selected = parseAuthorizedHosts(scope.hosts);
      return selected.ok && selected.hosts.some((host) => covers(old, host, true) && covers(next, host, true));
    }
    case "all":
      return (
        typeof scope.confirmationId === "string" &&
        !!scope.confirmationId.trim() &&
        (covers(old, next.domain, true) || covers(next, old.domain, true))
      );
    default:
      return false;
  }
}

function protectedBy(slot: ProtectedCookieSlot, candidate: CookieCoordinate, key: string): boolean {
  const protectedKey = cookieCoordinateKey(slot);
  if (protectedKey !== null) return protectedKey === key;
  // An unreadable partition cannot tell us which partition is safe to delete.
  return (
    slot.name === candidate.name &&
    normalizeCookieDomain(slot.domain) === candidate.domain &&
    (slot.path || "/") === candidate.path
  );
}

export interface ShadowCheck {
  before: CdpCookie;
  current: CdpCookie;
  replacement: CdpCookie;
  /** Exact coordinate -> value confirmed by readback, including all other confirmed slots. */
  confirmed: ReadonlyMap<string, string>;
}

/** Pure authorization check. A baseline of keys alone cannot detect a concurrent change of value. */
export function canRemoveShadow(
  { before, current, replacement, confirmed }: ShadowCheck,
  options: CookieWriteOptions,
): boolean {
  if (options.enableShadowRemoval !== true || options.shouldContinue?.() === false) return false;
  const old = cookieCoordinate(current);
  const next = cookieCoordinate(replacement);
  if (!old || !next || old.name !== next.name || old.partition !== next.partition) return false;
  if (old.partition && !options.enableChips) return false;
  const oldKey = coordinateKey(old);
  const nextKey = coordinateKey(next);
  if (confirmed.has(oldKey) || !confirmed.has(nextKey) || confirmed.get(nextKey) !== replacement.value) return false;
  if (!authorizedTogether(old, next, options.scope) || isGoogleSourceBoundCookie(old.name, old.domain)) return false;
  if (options.protectedSlots?.some((slot) => protectedBy(slot, old, oldKey))) return false;
  if (options.baselineCoordinates && !options.baselineCoordinates.has(oldKey)) return false;
  if (
    cookieCoordinateKey(before) !== oldKey ||
    before.value !== current.value ||
    before.expires !== current.expires ||
    before.secure !== current.secure ||
    before.httpOnly !== current.httpOnly ||
    before.session !== current.session ||
    before.sameSite !== current.sameSite
  )
    return false;

  // A longer path can shadow only on a component boundary (/app vs /app/x, never /apple).
  return old.path === next.path || old.path.startsWith(next.path.endsWith("/") ? next.path : `${next.path}/`);
}
