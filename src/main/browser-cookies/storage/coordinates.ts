// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { normalizeCookieDomain } from "../../../shared/browser-cookies/sites";
import type { CdpCookie, CookiePartitionKey, NormalizedCookieIdentity, ProtectedCookieSlot } from "../contracts";

type Slot = Pick<NormalizedCookieIdentity, "name" | "domain" | "path"> &
  Partial<Pick<NormalizedCookieIdentity, "hostOnly" | "partitionKey">> &
  Pick<CdpCookie, "partitionKeyOpaque">;

export type CookieCoordinate = {
  name: string;
  domain: string;
  path: string;
  hostOnly: boolean;
  partition: string;
};

function partitionId(key: CookiePartitionKey): string | null {
  if (typeof key?.topLevelSite !== "string" || typeof key.hasCrossSiteAncestor !== "boolean") return null;
  try {
    const site = new URL(key.topLevelSite);
    if (
      !["https:", "http:"].includes(site.protocol) ||
      site.username ||
      site.password ||
      site.port ||
      site.pathname !== "/" ||
      site.search ||
      site.hash
    )
      return null;
    return JSON.stringify([site.origin, key.hasCrossSiteAncestor]);
  } catch {
    return null;
  }
}

/** Unknown and opaque partitions must never alias the unpartitioned jar. */
export function cookieCoordinate(slot: Slot): CookieCoordinate | null {
  if (slot.partitionKeyOpaque !== undefined && (slot.partitionKeyOpaque !== false || !slot.partitionKey)) return null;
  const partition = slot.partitionKey === undefined ? "" : partitionId(slot.partitionKey);
  const domain = normalizeCookieDomain(slot.domain);
  if (!domain || partition === null || typeof slot.name !== "string" || !slot.path?.startsWith("/")) return null;
  const hostOnly = slot.hostOnly ?? !slot.domain.trim().startsWith(".");
  return { name: slot.name, domain, path: slot.path, hostOnly, partition };
}

export function coordinateKey(coordinate: CookieCoordinate): string {
  const { name, domain, path, hostOnly, partition } = coordinate;
  return JSON.stringify([name, domain, path, hostOnly, partition]);
}

export function cookieCoordinateKey(slot: Slot | ProtectedCookieSlot): string | null {
  if ("partition" in slot) {
    if (slot.partition.status === "unreadable") return null;
    if (slot.partition.status === "partitioned") {
      if (!slot.partition.partitionKey) return null;
      return cookieCoordinateKey({
        name: slot.name,
        domain: slot.domain,
        path: slot.path,
        partitionKey: slot.partition.partitionKey,
      });
    }
  }
  const coordinate = cookieCoordinate(slot);
  return coordinate && coordinateKey(coordinate);
}
