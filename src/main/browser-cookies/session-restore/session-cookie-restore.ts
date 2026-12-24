// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import type { Cookie, Session } from "electron";
import type { CdpCookie, CookieStorageEngineApi, SessionCookieRestoreApi, SourceCookieToWrite } from "../contracts";
import { checkSecureStorage, SnapshotStore } from "./snapshot-store";

interface RestoreOptions {
  dataDirectory: string;
  storage: CookieStorageEngineApi;
  isEnabled: () => boolean;
  log?: (msg: string) => void;
}

interface Tracker {
  partition: string;
  target: Session;
  restored: Promise<void>;
  navigation: Promise<void>;
  done: boolean;
  savedFile: "read" | "unread";
  saved: CdpCookie[];
  touched: Set<string>;
  removed: Set<string>;
  unverified: Set<string>;
  removalCount: number;
  unverifiedCount: number;
  generation: number;
  timer?: ReturnType<typeof setTimeout>;
  saving: Promise<void>;
  onChange: (event: Electron.Event, cookie: Cookie, cause: string, removed: boolean) => void;
}

function bounded(work: Promise<void>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

function boundedValue<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  return Promise.race([work.catch(() => undefined), deadline]).finally(() => clearTimeout(timer));
}

function domainOf(row: CdpCookie | Cookie): string {
  const domain = row.domain?.toLowerCase() ?? "";
  if ("hostOnly" in row && row.hostOnly !== undefined) {
    return (row.hostOnly ? "" : ".") + domain.replace(/^\./u, "");
  }
  return domain;
}

function scope(row: CdpCookie | Cookie): string {
  return JSON.stringify([row.name, domainOf(row), row.path ?? "/"]);
}

function identity(row: CdpCookie): string {
  return JSON.stringify([scope(row), row.partitionKey?.topLevelSite, row.partitionKey?.hasCrossSiteAncestor]);
}

function byScope<T extends Cookie | CdpCookie>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = scope(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function toSource(row: CdpCookie): SourceCookieToWrite {
  const { name, value, domain, path, secure, httpOnly, sameSite, partitionKey } = row;
  return {
    url: `${secure ? "https" : "http"}://${domain.replace(/^\./u, "")}/`,
    name, value, domain, path, secure, httpOnly,
    sameSite: sameSite === "None" ? "no_restriction" : sameSite === "Strict" ? "strict" :
      sameSite === "Lax" ? "lax" : "unspecified",
    partition: partitionKey ? { status: "partitioned", partitionKey } : { status: "unpartitioned" },
  };
}

function toSnapshot(row: Cookie): CdpCookie {
  const { name, value, path, httpOnly, secure, sameSite } = row;
  return {
    name, value, domain: domainOf(row), path: path ?? "/", session: true, expires: -1,
    httpOnly: !!httpOnly, secure: !!secure,
    sameSite: sameSite === "no_restriction" ? "None" : sameSite === "strict" ? "Strict" :
      sameSite === "lax" ? "Lax" : undefined,
  };
}

function isSession(cookie: Cookie): boolean {
  return cookie.expirationDate === undefined && cookie.session !== false;
}

// Electron omits CHIPS keys. Never turn a known or potentially partitioned cookie
// (any unverified Secure session cookie, or multiple twins sharing a scope) into an
// ordinary unpartitioned cookie.
function nativeRows(
  previous: CdpCookie[],
  removed: Set<string>,
  unverified: Set<string>,
  live: Cookie[],
): CdpCookie[] {
  const saved = byScope(previous);
  const groups = byScope(live);
  const rows: CdpCookie[] = [];
  for (const key of new Set([...saved.keys(), ...groups.keys()])) {
    const prior = saved.get(key) ?? [];
    const current = groups.get(key) ?? [];
    const session = current.filter(isSession).map(toSnapshot);
    if (!prior.some((c) => c.partitionKey)) {
      if (current.length === 1 && session.length === 1) {
        const knownUnpartitioned = prior.length === 1 && !removed.has(key) && !unverified.has(key);
        // CHIPS requires Secure; non-Secure cookies can never be partitioned.
        if (knownUnpartitioned || !session[0].secure) {
          rows.push(session[0]);
        }
      }
      continue;
    }
    if (!current.length && !removed.has(key)) {
      rows.push(...prior.filter((c) => c.partitionKey));
      continue;
    }
    if (prior.length === 1 && current.length === 1 && session.length === 1 && !removed.has(key)) {
      rows.push({ ...session[0], partitionKey: prior[0].partitionKey });
      continue;
    }
    const signature = (c: CdpCookie) => JSON.stringify([c.value, c.secure, c.httpOnly, c.sameSite]);
    const counts = new Map<string, number>();
    for (const c of session) counts.set(signature(c), (counts.get(signature(c)) ?? 0) + 1);
    for (const c of prior) counts.set(signature(c), (counts.get(signature(c)) ?? 0) - 1);
    rows.push(...prior.filter((c) => (counts.get(signature(c)) ?? -1) >= 0));
  }
  return rows;
}

function hasAmbiguousNativeSessionRows(
  previous: CdpCookie[],
  removed: Set<string>,
  unverified: Set<string>,
  live: Cookie[],
): boolean {
  const saved = byScope(previous);
  const groups = byScope(live);
  for (const [key, current] of groups) {
    const session = current.filter(isSession);
    if (!session.length) continue;
    const prior = saved.get(key) ?? [];
    if (!prior.some((c) => c.partitionKey)) {
      if (current.length !== 1 || session.length !== 1) return true;
      const knownUnpartitioned = prior.length === 1 && !removed.has(key) && !unverified.has(key);
      if (!knownUnpartitioned && session[0].secure) return true;
      continue;
    }
    if (!(prior.length === 1 && current.length === 1 && session.length === 1 && !removed.has(key))) {
      return true;
    }
  }
  return false;
}

function cancelTimer(t: Tracker): void {
  clearTimeout(t.timer);
  t.timer = undefined;
}

export function createSessionCookieRestore(options: RestoreOptions): SessionCookieRestoreApi {
  const { storage, log } = options;
  const store = new SnapshotStore(options.dataDirectory);
  const trackers = new Map<string, Tracker>();
  const removals = new Map<string, Promise<void>>();
  let clearingAll: Promise<void> | undefined;
  let cleanupFailed = false;
  let disabled = false;
  let disposed = false;
  let quitting = false;
  let flush: Promise<void> | undefined;

  const isEnabled = () => !disabled && !disposed && options.isEnabled() && checkSecureStorage().available;
  const active = (partition: string) =>
    !quitting && !clearingAll && !removals.has(partition) && isEnabled();

  async function restore(t: Tracker): Promise<void> {
    const generation = t.generation;
    const current = () => generation === t.generation && active(t.partition);
    const saved = await store.read(t.partition);
    if (!current()) return;
    t.saved = saved;
    t.savedFile = "read";
    if (!saved.length) return;

    let present: Set<string> | undefined;
    try {
      present = new Set((await t.target.cookies.get({})).map(scope));
    } catch {
      // An unreadable native list cannot establish that a slot is empty.
      // Defer the decision to the exact-identity read below.
    }
    if (!current()) return;
    const deferred: CdpCookie[] = [];
    const writes: Promise<void>[] = [];
    for (const [key, group] of byScope(saved)) {
      if (t.touched.has(key)) {
        if (group.some((c) => c.secure)) {
          t.unverified.add(key);
          t.unverifiedCount++;
        }
        continue;
      }
      if (present?.has(key) && group.length === 1 && !group[0].partitionKey) {
        // Native enumeration cannot prove the existing live cookie is unpartitioned.
        if (group[0].secure) {
          t.unverified.add(key);
          t.unverifiedCount++;
        }
        continue;
      }
      if (!present || group.length > 1 || group[0].partitionKey) {
        deferred.push(...group);
        continue;
      }
      const row = group[0];
      const { domain, partition: _partition, ...details } = toSource(row);
      try {
        const write = t.target.cookies.set(domain.startsWith(".") ? { ...details, domain } : details);
        writes.push(write.catch(() => { deferred.push(row); }));
      } catch {
        deferred.push(row);
      }
    }
    await Promise.all(writes);
    if (!deferred.length || !current()) return;

    // A matching Electron scope may belong to a different CHIPS partition.
    // Re-read exact identities before the fallback and keep every live value.
    const known = new Set((await storage.readAllCookiesViaCdp(t.target)).map(identity));
    if (!current()) return;
    const remaining = deferred.filter((row) => {
      const rowScope = scope(row);
      if (t.touched.has(rowScope) || (!row.partitionKey && present?.has(rowScope) && !known.has(identity(row)))) {
        if (row.secure) {
          t.unverified.add(rowScope);
          t.unverifiedCount++;
        }
        return false;
      }
      if (known.has(identity(row))) return false;
      known.add(identity(row));
      return true;
    });
    if (!remaining.length) return;
    const hosts = [...new Set(remaining.map((c) => c.domain.replace(/^\./u, "")))];
    const result = await storage.writeCookies(t.target, remaining.map(toSource), {
      scope: { mode: "selected", hosts },
      enableChips: true,
      enableShadowRemoval: false,
      shouldContinue: () => current() && !remaining.some((c) => t.touched.has(scope(c))),
    });
    if (result.confirmedCount !== remaining.length) throw new Error("Incomplete session restore.");
  }

  async function capture(
    t: Tracker,
    exit: boolean,
    exitDeadlineAt?: number,
  ): Promise<{ rows: CdpCookie[]; verified: boolean }> {
    if (!exit) {
      try {
        const rows = await storage.readAllCookiesViaCdp(t.target);
        return { rows: rows.filter((c) => c.session && !c.partitionKeyOpaque), verified: true };
      } catch (error) {
        if (!active(t.partition)) throw error;
        // Some builds have no CDP reader. Native reads preserve known partitions
        // and non-Secure rows, and drop unverified Secure rows rather than downgrading CHIPS.
        log?.("Using the native session cookie list for this snapshot.");
      }
      return {
        rows: nativeRows(t.saved, t.removed, t.unverified, await t.target.cookies.get({})),
        verified: false,
      };
    }

    const live = await t.target.cookies.get({});
    if (!hasAmbiguousNativeSessionRows(t.saved, t.removed, t.unverified, live)) {
      return { rows: nativeRows(t.saved, t.removed, t.unverified, live), verified: false };
    }

    // New, skipped, or twin Secure session cookies may carry CHIPS partition keys omitted by
    // Electron's native Cookie API. Attempt a bounded partition-aware read within the
    // shutdown budget; if unavailable or timed out, fall back without downgrading them.
    const remainingMs = exitDeadlineAt === undefined ? 2_500 : Math.min(2_500, exitDeadlineAt - Date.now() - 250);
    if (remainingMs > 0) {
      try {
        const cdpRows = await boundedValue(storage.readAllCookiesViaCdp(t.target), remainingMs);
        if (cdpRows) {
          return { rows: cdpRows.filter((c) => c.session && !c.partitionKeyOpaque), verified: true };
        }
      } catch {
        // Fall through to safe native fallback below.
      }
      log?.("Partition-aware exit read unavailable; omitting unverified Secure session cookies.");
    }
    return { rows: nativeRows(t.saved, t.removed, t.unverified, live), verified: false };
  }

  function save(t: Tracker, exit = false, exitDeadlineAt?: number): Promise<void> {
    cancelTimer(t);
    const generation = t.generation;
    const current = () => generation === t.generation && t.savedFile === "read" && t.done &&
      quitting === exit && isEnabled() && !clearingAll && !removals.has(t.partition);
    // Shutdown invalidates normal commits immediately. It can inspect the native jar
    // without waiting behind an earlier stalled helper or keyring request.
    const start = exit ? t.restored : Promise.all([t.saving, t.restored]);
    const run = start.then(async () => {
      if (!current()) return;
      const removalCount = t.removalCount;
      const unverifiedCount = t.unverifiedCount;
      const { rows, verified } = await capture(t, exit, exitDeadlineAt);
      if (!current()) return;
      await store.write(t.partition, rows, current);
      if (current()) {
        t.saved = rows;
        if (removalCount === t.removalCount) t.removed.clear();
        if (verified && unverifiedCount === t.unverifiedCount) t.unverified.clear();
      }
    });
    const settled = run.catch(() => log?.("Session snapshot save failed."));
    // Clears still join *both* operations, including the overtaken one.
    t.saving = exit ? Promise.all([t.saving, settled]).then(() => {}) : settled;
    return run;
  }

  function track(partition: string, target: Session): Tracker | undefined {
    if (quitting || disposed || (!disabled && !active(partition))) return;
    const existing = trackers.get(partition);
    if (existing) {
      if (existing.target !== target) throw new Error("Session does not match tracked partition.");
      return disabled ? undefined : existing;
    }
    const t: Tracker = {
      partition, target, done: false, generation: 0, removalCount: 0, unverifiedCount: 0,
      savedFile: "unread", saved: [], removed: new Set(), unverified: new Set(), touched: new Set(),
      saving: Promise.resolve(), restored: Promise.resolve(), navigation: Promise.resolve(),
      onChange: (_event, cookie, cause, removed) => {
        if (quitting || disposed || disabled || clearingAll || removals.has(partition)) return;
        if (!t.done) t.touched.add(scope(cookie));
        if (!isSession(cookie) || (t.done && t.savedFile === "unread")) return;
        if (removed && cause !== "overwrite") {
          t.removed.add(scope(cookie));
          t.removalCount++;
        }
        cancelTimer(t);
        t.timer = setTimeout(() => { void save(t).catch(() => {}); }, 30_000);
      },
    };
    trackers.set(partition, t);
    // The runtime registers a partition only once, even when persistence is off.
    // Remember its identity without reading the jar or attaching a listener.
    // Re-enabling can start tracking immediately after verified cleanup.
    if (disabled) {
      t.done = true;
      t.savedFile = "read";
      return;
    }
    target.cookies.on("changed", t.onChange);
    t.restored = restore(t).catch(() => {
      t.savedFile = "unread";
      log?.("Session snapshot could not be restored. Keeping the existing file.");
    }).finally(() => {
      t.touched.clear();
      t.done = true;
    });
    t.navigation = bounded(t.restored, 3_000);
    return t;
  }

  function stop(t: Tracker): void {
    t.generation++;
    cancelTimer(t);
  }

  function detach(t: Tracker): void {
    stop(t);
    t.target.cookies.off("changed", t.onChange);
  }

  function forget(t: Tracker): void {
    t.saved = [];
    t.savedFile = "read";
    t.removed.clear();
    t.unverified.clear();
  }

  function clearSnapshot(partition: string): Promise<void> {
    if (clearingAll) return clearingAll;
    const pending = removals.get(partition);
    if (pending) return pending;
    const t = trackers.get(partition);
    if (t) stop(t);
    const work = Promise.all([t?.restored, t?.saving]).then(async () => {
      await store.remove(partition);
      if (t) forget(t);
    }).finally(() => removals.delete(partition));
    removals.set(partition, work);
    return work;
  }

  function clearAllSnapshots(): Promise<void> {
    if (clearingAll) return clearingAll;
    const all = [...trackers.values()];
    for (const t of all) stop(t);
    clearingAll = Promise.allSettled([
      ...removals.values(), ...all.flatMap((t) => [t.restored, t.saving]),
    ]).then(async () => {
      await store.removeAll();
      for (const t of all) forget(t);
      cleanupFailed = false;
    }).catch((error) => {
      cleanupFailed = true;
      throw error;
    }).finally(() => { clearingAll = undefined; });
    return clearingAll;
  }

  async function setEnabled(enabled: boolean): Promise<{ ok: boolean; error?: string }> {
    if (!enabled) {
      disabled = true;
      for (const t of trackers.values()) detach(t);
    }
    try {
      if (!enabled || cleanupFailed) await clearAllSnapshots();
      else if (clearingAll) await clearingAll;
    } catch {
      return { ok: false, error: "Could not verify removal of all session snapshots." };
    }
    if (enabled) {
      const status = checkSecureStorage();
      if (!status.available) return { ok: false, error: status.reason };
      if (disabled && !disposed && !quitting) {
        disabled = false;
        for (const t of trackers.values()) t.target.cookies.on("changed", t.onChange);
      }
    }
    return { ok: true };
  }

  function flushBeforeExit(deadlineMs = 4_000): Promise<void> {
    if (flush) return flush;
    quitting = true;
    const exitDeadlineAt = Date.now() + deadlineMs;
    const work: Promise<void>[] = [];
    for (const t of trackers.values()) {
      cancelTimer(t);
      if (!t.done || t.savedFile === "unread" || !isEnabled() || clearingAll || removals.has(t.partition)) continue;
      work.push(save(t, true, exitDeadlineAt));
    }
    flush = bounded(Promise.allSettled(work).then(() => {}), deadlineMs).finally(() => {
      for (const t of trackers.values()) stop(t);
    });
    return flush;
  }

  // The setting is persisted before deletion. Retry a previous failed disable
  // on startup without ever opening the old snapshots.
  if (!options.isEnabled()) {
    void setEnabled(false).then((result) => {
      if (!result.ok) log?.("Session snapshot cleanup is still pending.");
    });
  }

  return {
    checkSecureStorage,
    isEnabled,
    ensureRestored: (partition, target) => track(partition, target)?.navigation ?? Promise.resolve(),
    trackSession: (partition, target) => { track(partition, target); },
    saveAfterImport: (partition, target) => {
      const t = track(partition, target);
      return t ? save(t) : Promise.resolve();
    },
    clearSnapshot,
    clearAllSnapshots,
    setEnabled,
    flushBeforeExit,
    dispose() {
      disposed = true;
      for (const t of trackers.values()) detach(t);
      trackers.clear();
    },
  };
}
