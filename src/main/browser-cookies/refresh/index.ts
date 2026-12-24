// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Cookie } from "electron";
import {
  cookieDomainMatchesAuthorizedHost,
  cookieImportSite,
  isEligibleExternalCookieHost,
  parseAuthorizedHosts,
} from "../../../shared/browser-cookies/sites";
import { browserCookieImportFailure, type CookieImportScope } from "../../../shared/browser-cookies/types";
import type { CookieRefreshServiceApi, PartitionImportRecord, SiteImportRecord, SourceCookieToWrite } from "../contracts";
import { fingerprint, siteChangedSinceImport, type SiteObservation } from "./refresh-model";
import { RefreshStore } from "./refresh-store";

type Hosts = SiteImportRecord["hosts"];
type Import = Parameters<CookieRefreshServiceApi["recordImport"]>[0];

function importedHosts(scope: CookieImportScope, domains: readonly string[]): Map<string, Hosts> {
  const result = new Map<string, Hosts>();
  const parsed = scope.mode === "all" ? undefined :
    parseAuthorizedHosts(scope.mode === "host" ? [scope.host] : scope.hosts);
  if (parsed && !parsed.ok) throw new Error("Invalid cookie import hosts.");
  for (const domain of domains) {
    if (!isEligibleExternalCookieHost(domain)) continue;
    const site = cookieImportSite(domain);
    if (!site) continue;
    if (!parsed) {
      result.set(site, "all");
      continue;
    }
    const hosts = parsed.hosts.filter((host) => cookieImportSite(host) === site);
    if (hosts.length) result.set(site, hosts);
  }
  return result;
}

function hostOnlySet(record?: Pick<SiteImportRecord, "hosts" | "hostOnlyHosts">): Set<string> {
  if (!record || record.hosts === "all" || !record.hostOnlyHosts?.length) return new Set();
  return new Set(record.hostOnlyHosts);
}

function authorized(domain: string, hosts: Hosts, includeDomainCookies = true): boolean {
  return hosts === "all" ||
    hosts.some((host) => cookieDomainMatchesAuthorizedHost(domain, host, includeDomainCookies));
}

function authorizedForBaseline(
  domain: string,
  baseline: Pick<SiteImportRecord, "hosts" | "hostOnlyHosts">,
): boolean {
  if (baseline.hosts === "all") return true;
  const hostOnly = hostOnlySet(baseline);
  return baseline.hosts.some((host) =>
    cookieDomainMatchesAuthorizedHost(domain, host, !hostOnly.has(host)),
  );
}

function groupLocal(rows: Cookie[]): Map<string, Cookie[]> {
  const grouped = new Map<string, Cookie[]>();
  for (const row of rows) {
    if (!row.domain || !isEligibleExternalCookieHost(row.domain)) continue;
    const site = cookieImportSite(row.domain);
    if (!site) continue;
    const list = grouped.get(site);
    if (list) list.push(row);
    else grouped.set(site, [row]);
  }
  return grouped;
}

function mergeImport(
  previous: PartitionImportRecord | undefined,
  params: Import,
  imported: Map<string, Hosts>,
  local: Map<string, Cookie[]>,
): PartitionImportRecord {
  const { browserFamily, browserLabel, profileDirectory, profileName } = params.source;
  const same = previous?.source.browserFamily === browserFamily &&
    previous.source.profileDirectory === profileDirectory ? previous : undefined;
  const at = Date.now();
  const sites = { ...same?.sites };
  const includeDomain = params.scope.mode !== "host" || params.scope.includeDomainCookies;
  for (const [site, hosts] of imported) {
    const prior = sites[site];
    const matches = (domain: string) => authorized(domain, hosts, includeDomain);
    const merged: Hosts = hosts === "all" || prior?.hosts === "all"
      ? "all" : [...new Set([...(prior?.hosts ?? []), ...hosts])].sort();
    let mergedHostOnly: string[] | undefined;
    if (merged !== "all") {
      const nextHostOnly = hostOnlySet(prior);
      for (const h of hosts) {
        if (includeDomain) nextHostOnly.delete(h);
        else nextHostOnly.add(h);
      }
      const sorted = [...nextHostOnly].filter((h) => merged.includes(h)).sort();
      if (sorted.length > 0) mergedHostOnly = sorted;
    }
    const nextScope = {
      hosts: merged,
      ...(mergedHostOnly ? { hostOnlyHosts: mergedHostOnly } : {}),
    };
    // A second import for a sibling host must not adopt unrelated local changes
    // on a previously imported host as the new baseline, nor retain parent-domain
    // fingerprints after a host narrows to host-only scope.
    const untouched =
      prior?.cookies.filter((c) => !matches(c.d) && authorizedForBaseline(c.d, nextScope)) ?? [];
    const cookies = (local.get(site) ?? []).filter((c) => matches(c.domain!)).map(fingerprint);
    sites[site] = { ...nextScope, importedAt: at, cookies: [...untouched, ...cookies] };
  }
  return {
    source: { browserFamily, browserLabel, profileDirectory, profileName },
    full: params.scope.mode === "all" || !!same?.full,
    lastImportAt: at,
    lastRefreshedAt: same?.lastRefreshedAt ?? null,
    sites,
  };
}

export function createCookieRefreshService(options: {
  dataDirectory: string;
  log?: (msg: string) => void;
}): CookieRefreshServiceApi {
  const store = new RefreshStore(options.dataDirectory);
  return {
    async getRefreshSource(partition) {
      const record = await store.read(partition);
      if (!record) return null;
      const { browserFamily, browserLabel, profileDirectory, profileName } = record.source;
      return {
        browserFamily, browserLabel, profileDirectory, profileName,
        siteCount: Object.keys(record.sites).length,
        allSites: record.full,
        lastImportAt: record.lastImportAt,
        lastRefreshedAt: record.lastRefreshedAt,
      };
    },

    async getProtectedSites(partition) {
      const record = await store.read(partition);
      return new Set(Object.keys(record?.sites ?? {}));
    },

    async recordImport(params) {
      const { partition, targetSession, scope, importedDomains, expectedEpoch, currentEpoch } = params;
      const current = store.guard(partition, expectedEpoch, currentEpoch);
      if (!current()) return;
      const imported = importedHosts(scope, importedDomains);
      if (!imported.size) return;
      const local = groupLocal(await targetSession.cookies.get({}));
      if (!current()) return;
      await store.update(partition, current, (previous) => mergeImport(previous, params, imported, local));
    },

    clearRecord: (partition) => store.clear(partition),

    async refresh({
      partition,
      targetSession,
      includeChanged,
      expectedEpoch,
      currentEpoch,
      readSource,
      writeCookies,
      saveAfterImport,
    }) {
      const current = store.guard(partition, expectedEpoch, currentEpoch);
      if (!current()) return browserCookieImportFailure("notAuthorized");
      const record = await store.read(partition);
      if (!current()) return browserCookieImportFailure("notAuthorized");
      if (!record) return browserCookieImportFailure("noRefreshSource");

      let local: Map<string, Cookie[]>;
      try {
        local = groupLocal(await targetSession.cookies.get({}));
      } catch {
        options.log?.("Could not read local cookie fingerprints.");
        return browserCookieImportFailure("readFailed", { browser: record.source.browserLabel });
      }
      if (!current()) return browserCookieImportFailure("notAuthorized");

      const nowMs = Date.now();
      const nowSec = nowMs / 1000;
      const siteEntries = Object.entries(record.sites);
      const localBySite = new Map<string, ReturnType<typeof fingerprint>[]>();
      const keptSites = new Set<string>();
      const targetSites: Array<[string, SiteImportRecord]> = [];

      for (const [site, baseline] of siteEntries) {
        const rows = (local.get(site) ?? []).filter((row) => authorizedForBaseline(row.domain!, baseline));
        const fps = rows.map(fingerprint);
        localBySite.set(site, fps);
        if (!includeChanged && siteChangedSinceImport(baseline.cookies, fps, nowSec)) {
          keptSites.add(site);
        } else {
          targetSites.push([site, baseline]);
        }
      }

      if (targetSites.length === 0) {
        const observations: Array<Omit<SiteObservation, "baseline" | "nowMs">> = siteEntries.map(([site]) => ({
          site,
          includeChanged,
          local: localBySite.get(site) ?? [],
          source: [],
          confirmed: [],
          failure: { reason: "Skipped locally changed site" },
        }));
        const refresh = await store.applyObservations(partition, current, record, observations, nowMs);
        if (!refresh || !current()) return browserCookieImportFailure("notAuthorized");
        return {
          ok: true,
          targetPartition: partition,
          summary: {
            totalCookies: 0,
            importedCookies: 0,
            skippedCookies: 0,
            writeRejectedCookies: 0,
            unknownOutcomeCookies: 0,
            domains: [],
            refresh,
          },
        };
      }

      const targetHosts = new Set<string>();
      const targetHostOnly = new Set<string>();
      let needsAllScope = false;
      for (const [site, baseline] of targetSites) {
        if (baseline.hosts === "all") {
          needsAllScope = true;
          targetHosts.add(site);
        } else {
          const hostOnly = hostOnlySet(baseline);
          for (const h of baseline.hosts) {
            targetHosts.add(h);
            if (hostOnly.has(h)) targetHostOnly.add(h);
          }
        }
      }
      const sortedTargetHosts = [...targetHosts].sort();
      const readScope: CookieImportScope = needsAllScope
        ? { mode: "all", confirmationId: "refresh-recorded-scope" }
        : sortedTargetHosts.length === 1 && targetHostOnly.has(sortedTargetHosts[0])
          ? { mode: "host", host: sortedTargetHosts[0], includeDomainCookies: false }
          : { mode: "selected", hosts: sortedTargetHosts };

      const readResult = await readSource({
        family: record.source.browserFamily,
        profileDirectory: record.source.profileDirectory,
        scope: readScope,
      });
      if (!current()) return browserCookieImportFailure("notAuthorized");

      const emptyCodes = new Set(["noCookies", "noCookiesForScope", "noValidCookies", "allCookiesExpired"]);
      if (!readResult.ok) {
        if (!emptyCodes.has(readResult.reasonCode)) {
          return readResult;
        }
        const observations: Array<Omit<SiteObservation, "baseline" | "nowMs">> = siteEntries.map(([site]) => ({
          site,
          includeChanged,
          local: localBySite.get(site) ?? [],
          source: [],
          confirmed: [],
          ...(keptSites.has(site) ? { failure: { reason: "Skipped locally changed site" } } : {}),
        }));
        const refresh = await store.applyObservations(partition, current, record, observations, nowMs);
        if (!refresh || !current()) return browserCookieImportFailure("notAuthorized");
        return {
          ok: true,
          targetPartition: partition,
          summary: {
            totalCookies: 0,
            importedCookies: 0,
            skippedCookies: 0,
            writeRejectedCookies: 0,
            unknownOutcomeCookies: 0,
            domains: [],
            refresh,
          },
        };
      }

      // Recheck target fingerprints immediately before writing so local logins or
      // cookie rotations made while awaiting source decryption/Keychain are never overwritten.
      let activeTargetSites = targetSites;
      if (!includeChanged) {
        let freshLocal: Map<string, Cookie[]>;
        try {
          freshLocal = groupLocal(await targetSession.cookies.get({}));
        } catch {
          options.log?.("Could not recheck local cookie fingerprints before writing.");
          return browserCookieImportFailure("readFailed", { browser: record.source.browserLabel });
        }
        if (!current()) return browserCookieImportFailure("notAuthorized");
        const recheckSec = Date.now() / 1000;
        local = freshLocal;
        activeTargetSites = [];
        for (const [site, baseline] of targetSites) {
          const rows = (freshLocal.get(site) ?? []).filter((row) => authorizedForBaseline(row.domain!, baseline));
          const fps = rows.map(fingerprint);
          localBySite.set(site, fps);
          if (siteChangedSinceImport(baseline.cookies, fps, recheckSec)) {
            keptSites.add(site);
          } else {
            activeTargetSites.push([site, baseline]);
          }
        }
      }

      // Filter source cookies strictly to the recorded sites, authorized hosts, and host-only rules.
      const sourceBySite = new Map<string, SourceCookieToWrite[]>();
      const writable: SourceCookieToWrite[] = [];
      for (const [site, baseline] of activeTargetSites) {
        const matches = readResult.cookies.filter((c) => {
          const cSite = cookieImportSite(c.domain);
          return cSite === site && authorizedForBaseline(c.domain, baseline);
        });
        sourceBySite.set(site, matches);
        writable.push(...matches);
      }

      let writeOutcome = {
        confirmedCount: 0,
        rejectedCount: 0,
        unknownCount: 0,
        expiredCount: 0,
        partitionSkippedCount: 0,
        slotCollisions: 0,
        domains: [] as string[],
        confirmedKeys: [] as string[],
      };

      let writeError: string | undefined;
      if (writable.length > 0) {
        try {
          writeOutcome = await writeCookies(targetSession, writable, {
            scope: readScope,
            enableChips: true,
            enableShadowRemoval: false,
            protectedSlots: readResult.protectedSlots,
            shouldContinue: current,
            log: options.log,
          });
        } catch (error) {
          writeError = error instanceof Error ? error.message : String(error);
        }
      }
      if (!current()) return browserCookieImportFailure("notAuthorized");

      let afterLocal = local;
      try {
        afterLocal = groupLocal(await targetSession.cookies.get({}));
      } catch {
        // Fall back to pre-write local map
      }
      if (!current()) return browserCookieImportFailure("notAuthorized");

      const toSourceFp = (c: SourceCookieToWrite) =>
        fingerprint({
          name: c.name,
          value: c.value,
          domain: c.domain,
          path: c.path,
          secure: c.secure,
          httpOnly: c.httpOnly,
          sameSite: c.sameSite,
          ...(c.expirationDate !== undefined ? { expirationDate: c.expirationDate } : {}),
        });

      const observations: Array<Omit<SiteObservation, "baseline" | "nowMs">> = siteEntries.map(
        ([site, baseline]) => {
          if (keptSites.has(site)) {
            return {
              site,
              includeChanged,
              local: localBySite.get(site) ?? [],
              source: [],
              confirmed: [],
              failure: { reason: "Skipped locally changed site" },
            };
          }
          const srcRows = sourceBySite.get(site) ?? [];
          const srcFps = srcRows.map(toSourceFp);
          const afterFps = (afterLocal.get(site) ?? [])
            .filter((row) => authorizedForBaseline(row.domain!, baseline))
            .map(fingerprint);
          return {
            site,
            includeChanged,
            local: localBySite.get(site) ?? [],
            source: srcFps,
            confirmed: afterFps,
            ...(writeError ? { failure: { reason: writeError } } : {}),
          };
        },
      );

      const refresh = await store.applyObservations(partition, current, record, observations, nowMs);
      if (!refresh || !current()) return browserCookieImportFailure("notAuthorized");
      if (writeOutcome.confirmedCount > 0) {
        await saveAfterImport().catch(() => undefined);
      }

      return {
        ok: true,
        targetPartition: partition,
        summary: {
          totalCookies: readResult.totalRows,
          importedCookies: writeOutcome.confirmedCount,
          skippedCookies: readResult.skipped + writeOutcome.expiredCount + writeOutcome.slotCollisions,
          writeRejectedCookies: writeOutcome.rejectedCount,
          unknownOutcomeCookies: writeOutcome.unknownCount,
          ...(readResult.googleCookiesSkipped > 0
            ? { googleCookiesSkipped: readResult.googleCookiesSkipped }
            : {}),
          ...(readResult.partitionSkipped + writeOutcome.partitionSkippedCount > 0
            ? { partitionSkippedCookies: readResult.partitionSkipped + writeOutcome.partitionSkippedCount }
            : {}),
          domains: writeOutcome.domains,
          ...(readResult.warning ? { warning: readResult.warning } : {}),
          refresh,
        },
      };
    },
  };
}
