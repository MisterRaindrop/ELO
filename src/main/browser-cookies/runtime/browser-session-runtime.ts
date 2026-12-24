import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow, Session } from "electron";
import {
  browserProfilePartition,
  BROWSER_PROFILE_PARTITION_PREFIX,
  DEFAULT_BROWSER_PROFILE_ID,
  isValidBrowserProfileId,
  normalizeBrowserProfileId,
  type BrowserImportCookiesRequest,
  type BrowserImportCookiesResult,
  type BrowserProfileInfo,
} from "../../../shared/browser-agent-loop";
import {
  cookieImportSite,
  extractEligibleHttpsHost,
  isEligibleExternalCookieHost,
  MAX_COOKIE_IMPORT_HOSTS,
  parseAuthorizedHosts,
} from "../../../shared/browser-cookies/sites";
import {
  browserCookieImportFailure as failure,
  type AllSitesConfirmationRequest,
  type BrowserClearCookiesResult,
  type BrowserCookieTarget,
  type BrowserProfileSourceBadge,
  type ExternalCookieImportRequest,
} from "../../../shared/browser-cookies/types";
import type {
  BrowserCookieSettingsStoreApi,
  BrowserSessionRuntimeApi,
  CookieRefreshServiceApi,
  CookieStorageEngineApi,
  ExternalCookieSourcesApi,
  HelperWindowRegistryApi,
  SessionCookieRestoreApi,
  SignInImportOffersApi,
} from "../contracts";

export const FLOATING_PARTITION = "persist:moshi-floating-browser-v1";
const CONFIRMATION_TTL_MS = 120_000;

interface RuntimeOptions {
  dataDirectory: string;
  storage: Pick<CookieStorageEngineApi, "helperRegistry" | "clearSessionCookiesStrict"> &
    Partial<Pick<CookieStorageEngineApi, "writeCookies">>;
  refresh: Pick<CookieRefreshServiceApi, "clearRecord" | "getProtectedSites" | "getRefreshSource"> &
    Partial<Pick<CookieRefreshServiceApi, "recordImport" | "refresh">>;
  sources: Pick<ExternalCookieSourcesApi, "detectInstalledBrowsers"> &
    Partial<Pick<ExternalCookieSourcesApi, "listSourceSites" | "readSourceCookies">>;
  settings: BrowserCookieSettingsStoreApi;
  sessionRestore: SessionCookieRestoreApi;
  offers: SignInImportOffersApi;
  getSession(partition: string): Session;
  manualImport(request: BrowserImportCookiesRequest, target: Session): Promise<BrowserImportCookiesResult>;
  manualSites(request: BrowserImportCookiesRequest): Set<string>;
}

interface StoredProfile {
  id: string;
  label: string;
  source: BrowserProfileSourceBadge | null;
  manualSites: string[];
}

function validHost(host: unknown): host is string {
  if (typeof host !== "string" || !isEligibleExternalCookieHost(host)) return false;
  if (!host.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(label))) return false;
  try {
    // URL parsing canonicalizes shortened, hexadecimal and octal IPv4 addresses.
    return new URL(`https://${host}`).hostname === host.toLowerCase();
  } catch {
    return false;
  }
}

function makeProfile(id: string, label?: string): StoredProfile {
  if (!isValidBrowserProfileId(id) || id === "." || id === "..") throw new Error("Invalid browser profile ID");
  if (label !== undefined && (typeof label !== "string" || label.length > 200)) throw new Error("Invalid profile label");
  return { id, label: label?.trim() || (id === DEFAULT_BROWSER_PROFILE_ID ? "Default" : id), source: null, manualSites: [] };
}

function profileInfo({ id, label, source }: StoredProfile): BrowserProfileInfo {
  return { id, label, partition: browserProfilePartition(id), isDefault: id === DEFAULT_BROWSER_PROFILE_ID,
    source: source ? { ...source } : null };
}

function readBadge(value: BrowserProfileSourceBadge | null): BrowserProfileSourceBadge | null {
  if (!value) return null;
  const { browserFamily, browserLabel, profileDirectory, profileName, importedAt } = value;
  if (![browserFamily, browserLabel, profileDirectory, profileName].every((field) => typeof field === "string")
    || !Number.isFinite(importedAt)) throw new Error("Invalid browser profile source");
  return { browserFamily, browserLabel, profileDirectory, profileName, importedAt };
}

function profileRegistry(directory: string) {
  const file = join(directory, "profiles.json");
  const profiles = new Map<string, StoredProfile>();
  const persist = (id: string, profile?: StoredProfile): void => {
    const next = new Map(profiles);
    if (profile) next.set(id, profile);
    else next.delete(id);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify({ profiles: [...next.values()] }), {
        mode: 0o600, flag: "wx", flush: true,
      });
      renameSync(temporary, file);
    } finally {
      rmSync(temporary, { force: true });
    }
    if (profile) profiles.set(id, profile);
    else profiles.delete(id);
  };
  try {
    const stored: { profiles: StoredProfile[] } = JSON.parse(readFileSync(file, "utf8"));
    for (const entry of stored.profiles) {
      const profile = makeProfile(entry.id, entry.label);
      profile.source = readBadge(entry.source);
      profile.manualSites = entry.manualSites ?? [];
      if (!Array.isArray(profile.manualSites) || !profile.manualSites.every((site) => typeof site === "string")
        || profiles.has(profile.id)) throw new Error("Invalid browser profile registry");
      profiles.set(profile.id, profile);
    }
  } catch (error) {
    // Never overwrite an unreadable registry with an empty set of protected sites.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (!profiles.has(DEFAULT_BROWSER_PROFILE_ID)) persist(DEFAULT_BROWSER_PROFILE_ID, makeProfile(DEFAULT_BROWSER_PROFILE_ID));
  return { profiles, persist };
}

export function isHelperWindow(registry: HelperWindowRegistryApi | undefined, win: BrowserWindow): boolean {
  return !!registry && (registry.isCreatingHelperWindow() || registry.isHelperWindow(win));
}

export function isolateHelperWindow(registry: HelperWindowRegistryApi | undefined, win: BrowserWindow): boolean {
  if (!isHelperWindow(registry, win)) return false;
  // Legacy fan-outs in other subsystems enumerate every BrowserWindow. This
  // dedicated, preload-free helper has no renderer IPC contract. Drop those
  // sends on this one WebContents without changing Electron's window inventory.
  win.webContents.send = () => {};
  return true;
}

export function createBrowserSessionRuntime(options: RuntimeOptions): BrowserSessionRuntimeApi & {
  cachedProtection(partition: string, url: string): { protected: boolean; site?: string } | undefined;
} {
  const { storage, refresh, settings, sessionRestore, offers } = options;
  const { profiles, persist } = profileRegistry(join(options.dataDirectory, "browser-cookies"));
  const locks = new Map<string, Promise<void>>();
  const epochs = new Map<string, number>();
  const restored = new Map<string, { target: Session; ready: Promise<void> }>();
  const confirmations = new Map<string, { binding: string; expiresAt: number }>();
  const protectedSites = new Map<string, Set<string>>();
  const loadingSites = new Map<string, Promise<void>>();
  const guests = new Map<string, Parameters<SignInImportOffersApi["attachGuest"]>[0]>();
  let disposed = false;

  function resolvePartition(target: BrowserCookieTarget): string {
    if (target?.kind === "floating") return FLOATING_PARTITION;
    if (target?.kind !== "surface" || !profiles.has(target.profileId)) throw new Error("Browser profile not found");
    return browserProfilePartition(target.profileId);
  }

  function exclusive<T>(partition: string, fn: () => Promise<T>): Promise<T> {
    const result = (locks.get(partition) ?? Promise.resolve()).then(() => {
      if (disposed) throw new Error("Browser runtime disposed");
      return fn();
    });
    const tail = result.then(() => undefined, () => undefined);
    locks.set(partition, tail);
    void tail.then(() => { if (locks.get(partition) === tail) locks.delete(partition); });
    return result;
  }

  const getEpoch = (partition: string): number => epochs.get(partition) ?? 0;
  function invalidate(partition: string): void {
    epochs.set(partition, getEpoch(partition) + 1);
    protectedSites.delete(partition);
    loadingSites.delete(partition);
  }

  function warmProtection(partition: string): Promise<void> {
    if (protectedSites.has(partition)) return Promise.resolve();
    const existing = loadingSites.get(partition);
    if (existing) return existing;
    const epoch = getEpoch(partition);
    const load = refresh.getProtectedSites(partition).then((sites) => {
      if (disposed || epoch !== getEpoch(partition) || loadingSites.get(partition) !== load) return;
      const result = new Set(sites);
      for (const profile of profiles.values()) {
        if (browserProfilePartition(profile.id) === partition) {
          for (const site of profile.manualSites) result.add(site);
        }
      }
      protectedSites.set(partition, result);
    }).finally(() => {
      if (loadingSites.get(partition) === load) loadingSites.delete(partition);
    });
    loadingSites.set(partition, load);
    return load;
  }

  function cachedProtection(partition: string, url: string) {
    if (disposed) return undefined;
    const site = cookieImportSite(new URL(url).hostname);
    if (!site) return { protected: false };
    const sites = protectedSites.get(partition);
    if (!sites || locks.has(partition)) return undefined;
    return { protected: sites.has(site), site };
  }

  async function ensureSessionReady(partition: string, target: Session): Promise<void> {
    if (disposed || (partition !== FLOATING_PARTITION && (!partition.startsWith(BROWSER_PROFILE_PARTITION_PREFIX) ||
      !profiles.has(partition.slice(BROWSER_PROFILE_PARTITION_PREFIX.length))))) throw new Error("Invalid browser partition");
    const previous = restored.get(partition);
    if (previous) {
      if (previous.target !== target) throw new Error("Browser partition mismatch");
      return previous.ready;
    }
    if (options.getSession(partition) !== target) throw new Error("Invalid browser session");
    void warmProtection(partition).catch(() => undefined);
    const ready = sessionRestore.ensureRestored(partition, target).then(() => {
      if (!disposed) sessionRestore.trackSession(partition, target);
    });
    restored.set(partition, { target, ready });
    try {
      await ready;
    } catch (error) {
      restored.delete(partition);
      throw error;
    }
  }

  // A session first opened while persistence was off has no restore tracker.
  let keep = settings.getSettings().browserKeepSessionCookies;
  const unsubscribe = settings.onSettingsChanged((next) => {
    const enabling = !keep && next.browserKeepSessionCookies;
    keep = next.browserKeepSessionCookies;
    if (enabling) {
      for (const [partition, { target }] of restored) sessionRestore.trackSession(partition, target);
    }
  });

  async function clearLocked(target: BrowserCookieTarget, partition: string, remove = false): Promise<BrowserClearCookiesResult> {
    let cleared = 0;
    try {
      if (resolvePartition(target) !== partition) throw new Error("Browser profile changed");
      invalidate(partition);
      const session = options.getSession(partition);
      await ensureSessionReady(partition, session);
      const result = await storage.clearSessionCookiesStrict(session);
      cleared = result.cleared;
      if (result.remaining !== 0) throw new Error(`${result.remaining} cookies remain`);
      // The strict storage engine flushes the jar. clearSnapshot also drains any
      // restore that outlived the navigation timeout. Check again after that barrier.
      await sessionRestore.clearSnapshot(partition);
      if ((await session.cookies.get({})).length) {
        const late = await storage.clearSessionCookiesStrict(session);
        cleared += late.cleared;
        if (late.remaining !== 0) throw new Error("Late session cookies remain");
      }
      await refresh.clearRecord(partition);
      await offers.clearPartitionMemory(partition);
      if (target.kind === "surface") {
        const profile = profiles.get(target.profileId)!;
        persist(profile.id, remove ? undefined : { ...profile, source: null, manualSites: [] });
      }
      return { ok: true, cleared };
    } catch (error) {
      return { ok: false, cleared, error: error instanceof Error ? error.message : "Could not clear browser cookies" };
    } finally {
      // Discard lookups started during the mutation, including on partial failure.
      protectedSites.delete(partition);
      loadingSites.delete(partition);
      void warmProtection(partition).catch(() => undefined);
    }
  }

  function binding(req: AllSitesConfirmationRequest, partition: string): string {
    return JSON.stringify([partition, getEpoch(partition), req.browserFamily, req.browserProfile]);
  }

  function checkScope(req: ExternalCookieImportRequest, partition: string) {
    const scope = req?.scope;
    if (!scope || typeof scope !== "object") return failure("invalidScope");
    if (scope.mode === "all") {
      const token = confirmations.get(scope.confirmationId);
      confirmations.delete(scope.confirmationId);
      if (!token || Date.now() >= token.expiresAt || !req.browserProfile ||
        token.binding !== binding({ ...req, browserProfile: req.browserProfile }, partition)) {
        return failure("invalidConfirmation");
      }
    } else if (scope.mode === "selected") {
      if (!Array.isArray(scope.hosts) || scope.hosts.length > MAX_COOKIE_IMPORT_HOSTS ||
        !scope.hosts.every(validHost) || !parseAuthorizedHosts(scope.hosts).ok) return failure("invalidScope");
    } else if (scope.mode === "host") {
      if (typeof scope.includeDomainCookies !== "boolean" || !validHost(scope.host)) {
        return failure("invalidScope");
      }
    } else return failure("invalidScope");
    if (req.offerId !== undefined && (!req.offerId || !req.tabId || scope.mode !== "host")) return failure("offerExpired");
    if (req.tabId !== undefined) {
      const guest = guests.get(req.tabId);
      if (!guest || guest.partition !== partition || guest.webContents.isDestroyed() || guest.isTunneledOrPreview()) {
        return failure(req.offerId ? "offerExpired" : "ineligibleTarget");
      }
      const host = extractEligibleHttpsHost(guest.webContents.getURL());
      if (!host || (scope.mode === "host" && scope.host.toLowerCase() !== host)) return failure(req.offerId ? "offerExpired" : "ineligibleTarget");
      if (req.offerId && !offers.verifyActiveOffer({ tabId: req.tabId, offerId: req.offerId, expectedHost: host })) {
        return failure("offerExpired");
      }
    }
    return undefined;
  }

  return {
    helperRegistry: storage.helperRegistry, settings, sessionRestore,
    offers: {
      ...offers,
      attachGuest(descriptor) {
        const detach = offers.attachGuest(descriptor);
        guests.set(descriptor.tabId, descriptor);
        return () => {
          if (guests.get(descriptor.tabId) === descriptor) guests.delete(descriptor.tabId);
          detach();
        };
      },
    },
    resolvePartition, getEpoch, ensureSessionReady, cachedProtection,
    listProfiles: () => Array.from(profiles.values(), profileInfo),
    createProfile(req) {
      const profile = makeProfile(req?.id, req?.label);
      if (profiles.has(profile.id)) throw new Error("Browser profile already exists");
      persist(profile.id, profile);
      return profileInfo(profile);
    },
    async deleteProfile(req) {
      const id = req?.id;
      if (!profiles.has(id) || id === DEFAULT_BROWSER_PROFILE_ID) return { deleted: false };
      const target = { kind: "surface", profileId: id } as const;
      const partition = resolvePartition(target);
      return exclusive(partition, async () => {
        if ([...guests.values()].some((guest) => guest.partition === partition)) return { deleted: false };
        const result = await clearLocked(target, partition, true);
        if (!result.ok) throw new Error(result.error);
        return { deleted: true };
      });
    },
    async navigateGuest({ partition, targetSession, webContents, url, isStillCurrent }) {
      await ensureSessionReady(partition, targetSession);
      if (disposed || !isStillCurrent() || webContents.isDestroyed() || webContents.session !== targetSession) return false;
      await webContents.loadURL(url);
      return true;
    },
    issueAllSitesConfirmation(req) {
      const partition = resolvePartition(req?.target);
      if (!req.browserFamily || typeof req.browserProfile !== "string" || !req.browserProfile.trim()) {
        throw new Error("Invalid browser profile");
      }
      const now = Date.now();
      for (const [id, item] of confirmations) if (item.expiresAt <= now) confirmations.delete(id);
      const confirmationId = randomUUID();
      const expiresAt = now + CONFIRMATION_TTL_MS;
      confirmations.set(confirmationId, { binding: binding(req, partition), expiresAt });
      return { confirmationId, expiresAt };
    },
    async detectBrowsers() {
      const browsers = await options.sources.detectInstalledBrowsers();
      return browsers.map(({ family, label, profiles, selectedProfile, experimental }) => ({
        family, label, selectedProfile, experimental,
        profiles: profiles.map(({ name, directory, account }) => ({ name, directory, account })),
      }));
    },
    async listSourceSites(family, profileDirectory) {
      if (!options.sources.listSourceSites) return failure("notAuthorized");
      return options.sources.listSourceSites(family, profileDirectory);
    },
    async importFromBrowser(req) {
      let partition: string;
      try { partition = resolvePartition(req?.target); } catch { return failure("ineligibleTarget"); }
      return exclusive(partition, async () => {
        const scopeError = checkScope(req, partition);
        if (scopeError) return scopeError;
        if (!options.sources.readSourceCookies || !storage.writeCookies) {
          return failure("notAuthorized");
        }
        const startedAt = Date.now();
        const epoch = getEpoch(partition);
        const targetSession = options.getSession(partition);
        await ensureSessionReady(partition, targetSession);

        const readResult = await options.sources.readSourceCookies({
          family: req.browserFamily,
          profileDirectory: req.browserProfile,
          scope: req.scope,
        });
        if (!readResult.ok) return readResult;

        const writeOutcome = await storage.writeCookies(targetSession, readResult.cookies, {
          scope: req.scope,
          enableChips: true,
          enableShadowRemoval: true,
          protectedSlots: readResult.protectedSlots,
          shouldContinue: () => !disposed && getEpoch(partition) === epoch,
        });

        const profileName =
          readResult.browser.profiles.find((p) => p.directory === readResult.browser.selectedProfile)?.name ??
          readResult.browser.selectedProfile;
        const sourceBadge: BrowserProfileSourceBadge = {
          browserFamily: readResult.browser.family,
          browserLabel: readResult.browser.label,
          profileDirectory: readResult.browser.selectedProfile,
          profileName,
          importedAt: Date.now(),
        };

        if (writeOutcome.confirmedCount > 0) {
          if (refresh.recordImport) {
            await refresh.recordImport({
              partition,
              targetSession,
              source: {
                browserFamily: sourceBadge.browserFamily,
                browserLabel: sourceBadge.browserLabel,
                profileDirectory: sourceBadge.profileDirectory,
                profileName: sourceBadge.profileName,
              },
              scope: req.scope,
              importedDomains: writeOutcome.domains,
              expectedEpoch: epoch,
              currentEpoch: () => getEpoch(partition),
            });
          }
          if (req.target.kind === "surface") {
            const currentProfile = profiles.get(req.target.profileId);
            if (currentProfile) {
              persist(currentProfile.id, { ...currentProfile, source: sourceBadge });
            }
          }
          protectedSites.delete(partition);
          loadingSites.delete(partition);
          void warmProtection(partition).catch(() => undefined);
          await sessionRestore.saveAfterImport(partition, targetSession);
          const importedSites = [
            ...new Set(
              writeOutcome.domains
                .map((domain) => cookieImportSite(domain))
                .filter((site): site is string => site !== null),
            ),
          ];
          if (importedSites.length > 0) {
            offers.recordSuccessfulImport({ partition, sites: importedSites, startedAt, epoch });
          }
        }

        let shouldReloadPage = false;
        if (req.tabId && writeOutcome.confirmedCount > 0) {
          const guest = guests.get(req.tabId);
          if (guest && guest.partition === partition && !guest.webContents.isDestroyed() && !guest.isTunneledOrPreview()) {
            const currentHost = extractEligibleHttpsHost(guest.webContents.getURL());
            if (
              currentHost &&
              (req.scope.mode !== "host" || req.scope.host.toLowerCase() === currentHost)
            ) {
              shouldReloadPage = true;
            }
          }
        }

        return {
          ok: true,
          targetPartition: partition,
          shouldReloadPage,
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
          },
        };
      });
    },
    async refreshCookies(req) {
      let partition: string;
      try { partition = resolvePartition(req?.target); } catch { return failure("ineligibleTarget"); }
      return exclusive(partition, async () => {
        if (!refresh.refresh || !options.sources.readSourceCookies || !storage.writeCookies) {
          return (await refresh.getRefreshSource(partition))
            ? failure("notAuthorized")
            : failure("noRefreshSource");
        }
        const targetSession = options.getSession(partition);
        await ensureSessionReady(partition, targetSession);
        const epoch = getEpoch(partition);
        const result = await refresh.refresh({
          partition,
          targetSession,
          includeChanged: req.includeChanged === true,
          expectedEpoch: epoch,
          currentEpoch: () => getEpoch(partition),
          readSource: options.sources.readSourceCookies,
          writeCookies: storage.writeCookies,
          saveAfterImport: () => sessionRestore.saveAfterImport(partition, targetSession),
        });
        protectedSites.delete(partition);
        loadingSites.delete(partition);
        void warmProtection(partition).catch(() => undefined);
        return result;
      });
    },
    async importManualCookies(request) {
      const id = normalizeBrowserProfileId(request.profileId);
      const profile = profiles.get(id);
      if (!profile) throw new Error("Browser profile not found");
      const partition = browserProfilePartition(id);
      return exclusive(partition, async () => {
        const current = profiles.get(id);
        if (!current) throw new Error("Browser profile deleted");
        const target = options.getSession(partition);
        await ensureSessionReady(partition, target);
        // Fail closed even if a partial write or process crash prevents a success receipt.
        const sites = new Set([...current.manualSites, ...options.manualSites(request)]);
        persist(id, { ...current, manualSites: [...sites] });
        invalidate(partition);
        void warmProtection(partition).catch(() => undefined);
        const result = await options.manualImport(request, target);
        if (result.imported) {
          await target.cookies.flushStore();
          await sessionRestore.saveAfterImport(partition, target);
        }
        return result;
      });
    },
    async clearCookies(target) {
      try {
        const partition = resolvePartition(target);
        return await exclusive(partition, () => clearLocked(target, partition));
      } catch {
        return { ok: false, cleared: 0, error: "Browser profile unavailable" };
      }
    },
    getRefreshSource: (target) => refresh.getRefreshSource(resolvePartition(target)),
    async isProtectedSite(partition, url) {
      await warmProtection(partition);
      const result = cachedProtection(partition, url);
      if (!result) throw new Error("Browser site protection unavailable");
      return result;
    },
    flushBeforeExit: (deadlineMs = 4_000) => sessionRestore.flushBeforeExit(deadlineMs),
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      restored.clear();
      confirmations.clear();
      guests.clear();
      offers.dispose();
      sessionRestore.dispose();
    },
  };
}
