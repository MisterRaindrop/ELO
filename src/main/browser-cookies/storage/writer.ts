// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Session } from "electron";
import type {
  CdpCookie,
  CookieWriteOptions,
  CookieWriteOutcome,
  HelperWindowRegistryApi,
  NormalizedCookieIdentity,
  SourceCookieToWrite,
} from "../contracts";
import { createHelperWindowRegistry } from "../runtime/helper-window-registry";
import { CookieSessionFatalError, openCookieClearStore } from "./cdp-store";
import { cookieCoordinateKey } from "./coordinates";
import { canRemoveShadow } from "./shadow-removal";

const COOKIE_BATCH_SIZE = 250;

interface PlannedRow {
  row: SourceCookieToWrite;
  identity: NormalizedCookieIdentity;
  key: string;
}

function summaryDomain(domain: string): string {
  return domain.startsWith(".") ? domain.slice(1) : domain;
}

function toNormalizedIdentity(row: SourceCookieToWrite): NormalizedCookieIdentity {
  const isHostPrefixed = row.name.startsWith("__Host-");
  const sameSite = row.sameSite === "no_restriction" && !row.secure ? "unspecified" : row.sameSite;
  return {
    url: row.url,
    name: row.name,
    value: row.value,
    domain: row.domain,
    hostOnly: isHostPrefixed || !row.domain.trim().startsWith("."),
    path: isHostPrefixed ? "/" : row.path || "/",
    secure: row.secure,
    httpOnly: row.httpOnly,
    sameSite,
    ...(row.expirationDate !== undefined ? { expirationDate: row.expirationDate } : {}),
    ...(row.partition.status === "partitioned" ? { partitionKey: row.partition.partitionKey } : {}),
  };
}

function isFatalError(error: unknown): boolean {
  if (error instanceof CookieSessionFatalError) return true;
  return /debugger is not attached|target (?:was )?closed|webcontents.*destroyed/iu.test(String(error));
}

export async function writeCookiesWithRegistry(
  targetSession: Session,
  cookies: readonly SourceCookieToWrite[],
  options: CookieWriteOptions,
  helperRegistry: HelperWindowRegistryApi = createHelperWindowRegistry(),
): Promise<CookieWriteOutcome> {
  if (options.shouldContinue?.() === false) {
    throw new Error("Cookie operation cancelled");
  }

  const outcome: CookieWriteOutcome = {
    confirmedCount: 0,
    rejectedCount: 0,
    unknownCount: 0,
    expiredCount: 0,
    partitionSkippedCount: 0,
    slotCollisions: 0,
    domains: [],
    confirmedKeys: [],
  };

  const nowSec = Date.now() / 1000;
  const groupedByKey = new Map<string, PlannedRow[]>();
  for (const row of cookies) {
    if (row.expirationDate !== undefined && row.expirationDate <= nowSec) {
      outcome.expiredCount += 1;
      continue;
    }
    if (
      row.partition.status === "unreadable" ||
      (row.partition.status === "partitioned" && !options.enableChips)
    ) {
      outcome.partitionSkippedCount += 1;
      continue;
    }
    const identity = toNormalizedIdentity(row);
    const key = cookieCoordinateKey(identity);
    if (!key) {
      outcome.partitionSkippedCount += 1;
      continue;
    }
    const bucket = groupedByKey.get(key) ?? [];
    bucket.push({ row, identity, key });
    groupedByKey.set(key, bucket);
  }

  if (groupedByKey.size === 0) {
    return outcome;
  }

  // Last row in each slot wins; earlier rows act as fallbacks if Chromium rejects the preferred row.
  const primary: PlannedRow[] = [];
  const fallbacksByKey = new Map<string, PlannedRow[]>();
  for (const [key, list] of groupedByKey) {
    primary.push(list[list.length - 1]);
    if (list.length > 1) {
      fallbacksByKey.set(key, list.slice(0, -1));
    }
  }

  const confirmedValues = new Map<string, string>();
  const confirmedRows: PlannedRow[] = [];
  const domains = new Set<string>();

  const confirm = (item: PlannedRow): void => {
    outcome.confirmedCount += 1;
    confirmedValues.set(item.key, item.identity.value);
    confirmedRows.push(item);
    outcome.confirmedKeys.push(item.key);
    domains.add(summaryDomain(item.identity.domain));
    const remainingFallbacks = fallbacksByKey.get(item.key);
    if (remainingFallbacks && remainingFallbacks.length > 0) {
      outcome.slotCollisions += remainingFallbacks.length;
      fallbacksByKey.delete(item.key);
    }
  };

  const nextFallback = (item: PlannedRow): PlannedRow | undefined => fallbacksByKey.get(item.key)?.pop();

  const store = await openCookieClearStore(targetSession, helperRegistry);
  let fatalEncountered = false;
  try {
    const beforeSnapshot = options.enableShadowRemoval ? await store.readAllCookies() : [];
    const beforeByKey = new Map<string, CdpCookie>();
    for (const c of beforeSnapshot) {
      const key = cookieCoordinateKey(c);
      if (key) beforeByKey.set(key, c);
    }

    const writeOneByOne = async (items: readonly PlannedRow[]): Promise<void> => {
      for (let i = 0; i < items.length; i += 1) {
        if (options.shouldContinue?.() === false) {
          outcome.unknownCount += items.length - i;
          return;
        }
        const item = items[i];
        for (let current: PlannedRow | undefined = item; current; current = nextFallback(current)) {
          if (current.identity.expirationDate !== undefined && current.identity.expirationDate <= Date.now() / 1000) {
            outcome.expiredCount += 1;
            continue;
          }
          try {
            await store.setCookie(current.identity);
            confirm(current);
            break;
          } catch (error) {
            if (isFatalError(error)) {
              fatalEncountered = true;
              outcome.unknownCount += items.length - i;
              return;
            }
            outcome.rejectedCount += 1;
            options.log?.(`Cookie write rejected for domain=${summaryDomain(current.identity.domain)}`);
          }
        }
      }
    };

    const batchSubmitted: PlannedRow[] = [];
    for (let offset = 0; offset < primary.length; offset += COOKIE_BATCH_SIZE) {
      if (options.shouldContinue?.() === false) {
        outcome.unknownCount += primary.length - offset;
        break;
      }
      const chunk = primary.slice(offset, offset + COOKIE_BATCH_SIZE);
      try {
        await store.setCookies(chunk.map((item) => item.identity));
        batchSubmitted.push(...chunk);
      } catch (error) {
        if (isFatalError(error)) {
          fatalEncountered = true;
          outcome.unknownCount += primary.length - offset;
          break;
        }
        await writeOneByOne(chunk);
        if (fatalEncountered) {
          outcome.unknownCount += Math.max(0, primary.length - (offset + chunk.length));
          break;
        }
      }
    }

    let postWriteCookies: CdpCookie[] | undefined;
    if (!fatalEncountered && batchSubmitted.length > 0) {
      try {
        postWriteCookies = await store.readAllCookies();
      } catch (error) {
        if (isFatalError(error)) {
          fatalEncountered = true;
          outcome.unknownCount += batchSubmitted.length;
        } else {
          throw error;
        }
      }
    }

    if (!fatalEncountered && postWriteCookies && batchSubmitted.length > 0) {
      const liveValues = new Map<string, string>();
      for (const live of postWriteCookies) {
        const key = cookieCoordinateKey(live);
        if (key) liveValues.set(key, live.value);
      }
      const unconfirmed: PlannedRow[] = [];
      for (const item of batchSubmitted) {
        if (liveValues.get(item.key) === item.identity.value) {
          confirm(item);
        } else {
          unconfirmed.push(item);
        }
      }
      if (unconfirmed.length > 0) {
        await writeOneByOne(unconfirmed);
        postWriteCookies = undefined;
      }
    }

    if (!fatalEncountered && options.enableShadowRemoval && confirmedRows.length > 0) {
      const liveCookies = postWriteCookies ?? (await store.readAllCookies());
      const liveByKey = new Map<string, CdpCookie>();
      for (const live of liveCookies) {
        const key = cookieCoordinateKey(live);
        if (key) liveByKey.set(key, live);
      }

      const deletedKeys = new Set<string>();
      for (const confirmed of confirmedRows) {
        const replacement = liveByKey.get(confirmed.key);
        if (!replacement) continue;
        for (const [candidateKey, current] of liveByKey) {
          if (candidateKey === confirmed.key || deletedKeys.has(candidateKey)) continue;
          const before = beforeByKey.get(candidateKey);
          if (!before) continue;
          if (
            canRemoveShadow(
              { before, current, replacement, confirmed: confirmedValues },
              options,
            )
          ) {
            await store.deleteCookie(current).catch(() => undefined);
            deletedKeys.add(candidateKey);
          }
        }
      }
    }
  } finally {
    store.dispose();
  }

  outcome.domains = [...domains].sort();
  if (outcome.confirmedCount > 0) {
    await targetSession.cookies.flushStore();
  }
  return outcome;
}

export const writeCookies = writeCookiesWithRegistry;
