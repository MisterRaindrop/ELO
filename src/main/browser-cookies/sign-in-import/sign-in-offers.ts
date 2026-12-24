// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { randomUUID } from "node:crypto";
import type {
  BrowserCookieTarget,
  BrowserSignInImportOffer,
  BrowserSignInImportOfferEventItem,
} from "../../../shared/browser-cookies/types";
import type {
  BrowserCookieSettingsStoreApi,
  ExternalCookieSourcesApi,
  SignInImportOffersApi,
  SignInOfferGuestDescriptor,
} from "../contracts";
import { matchSignInPage, pageShowsSignInField } from "./sign-in-page";

const SETTLE_MS = 300;
const RECHECK_MS = 1500;
const IMPORT_CONFIRMATION_MS = 30_000;

interface PublishedOffer {
  offer: BrowserSignInImportOffer;
  generation: number;
  newestCookieAt: number;
}

interface GuestState {
  guest: SignInOfferGuestDescriptor;
  generation: number;
  scan: number;
  timer?: ReturnType<typeof setTimeout>;
  navigating: boolean;
  occluded: boolean;
  agent: boolean;
  published?: PublishedOffer;
  imported?: PublishedOffer & { expiresAt: number };
  detach: () => void;
}

interface PartitionMemory {
  epoch: number;
  quiet: Set<string>;
  lastImportAt: Map<string, number>;
}

function sameTarget(a: BrowserCookieTarget, b: BrowserCookieTarget): boolean {
  return a.kind === "floating" ? b?.kind === "floating" : b?.kind === "surface" && a.profileId === b.profileId;
}

export function createSignInImportOffers({
  settings,
  sources,
  log,
}: {
  settings: BrowserCookieSettingsStoreApi;
  sources: ExternalCookieSourcesApi;
  log?: (msg: string) => void;
}): SignInImportOffersApi {
  const tabs = new Map<string, GuestState>();
  const partitions = new Map<string, PartitionMemory>();
  let disposed = false;

  function memory(partition: string): PartitionMemory {
    let current = partitions.get(partition);
    if (!current) {
      current = { epoch: 0, quiet: new Set(), lastImportAt: new Map() };
      partitions.set(partition, current);
    }
    return current;
  }

  function emit({ guest }: GuestState, offer: BrowserSignInImportOffer | null): void {
    try {
      guest.emitOffer(guest.tabId, offer);
    } catch {
      log?.("Could not deliver sign-in offer change.");
    }
  }

  // Hiding a native view cancels pending probes, but preserves the page's authorization.
  function cancelScan(state: GuestState): void {
    clearTimeout(state.timer);
    state.timer = undefined;
    state.scan++;
  }

  function withdraw(state: GuestState): void {
    if (!state.published) return;
    state.published = undefined;
    emit(state, null);
  }

  function invalidate(state: GuestState): void {
    cancelScan(state);
    state.generation++;
    state.imported = undefined;
    withdraw(state);
  }

  function eligible(state: GuestState): boolean {
    const { guest } = state;
    return (
      tabs.get(guest.tabId) === state &&
      !guest.webContents.isDestroyed() &&
      !state.navigating &&
      !state.agent &&
      guest.getDriver() !== "agent" &&
      !guest.isPoppedOut() &&
      !guest.isTunneledOrPreview() &&
      !guest.partition.startsWith("moshi-html-preview-") &&
      settings.getSettings().browserSuggestSignInImport
    );
  }

  function active(state: GuestState, includeImported = false): PublishedOffer | undefined {
    if (state.imported && Date.now() >= state.imported.expiresAt) state.imported = undefined;
    const candidate = state.published ?? (includeImported ? state.imported : undefined);
    if (!candidate) return;
    if (
      !eligible(state) ||
      candidate.generation !== state.generation ||
      matchSignInPage(state.guest.webContents.getURL())?.host !== candidate.offer.host
    ) {
      invalidate(state);
      return;
    }
    return candidate;
  }

  function canScan(state: GuestState): boolean {
    return (
      !state.published && !state.occluded && state.guest.isVisible() && !state.guest.webContents.isLoadingMainFrame()
    );
  }

  function schedule(state: GuestState): void {
    if (!eligible(state)) {
      invalidate(state);
      return;
    }
    cancelScan(state);
    if (state.published && active(state)) return;
    if (!canScan(state)) return;
    const match = matchSignInPage(state.guest.webContents.getURL());
    if (!match) return;
    const { guest, generation, scan } = state;
    const { partition, webContents } = guest;
    const { host, site, needsField } = match;

    function stillCurrent(): boolean {
      return (
        state.generation === generation &&
        state.scan === scan &&
        eligible(state) &&
        canScan(state) &&
        matchSignInPage(webContents.getURL())?.host === host &&
        !partitions.get(partition)?.quiet.has(site) &&
        !settings.isSiteDeclined(partition, site)
      );
    }

    async function evaluate(retry: boolean): Promise<void> {
      if (!stillCurrent()) return;
      if (needsField) {
        const visible = await pageShowsSignInField(webContents);
        if (!stillCurrent()) return;
        if (!visible) {
          if (!retry) queue(true);
          return;
        }
      }
      const source = await sources.findFreshestSiteSource(host, site);
      if (!source || !stillCurrent()) return;
      const { newestCookieAt, browserFamily, browserLabel, profileDirectory, profileName } = source;
      const lastImportAt = partitions.get(partition)?.lastImportAt.get(site);
      if (!Number.isFinite(newestCookieAt) || (lastImportAt !== undefined && newestCookieAt <= lastImportAt)) return;
      const offer: BrowserSignInImportOffer = {
        offerId: randomUUID(),
        host,
        site,
        source: { browserFamily, browserLabel, profileDirectory, profileName },
      };
      state.imported = undefined;
      state.published = { offer, generation, newestCookieAt };
      emit(state, offer);
    }

    function queue(retry: boolean): void {
      state.timer = setTimeout(
        () => {
          state.timer = undefined;
          void evaluate(retry).catch(() => log?.("Could not evaluate sign-in offer."));
        },
        retry ? RECHECK_MS : SETTLE_MS,
      );
    }
    queue(false);
  }

  function attachGuest(guest: SignInOfferGuestDescriptor): () => void {
    if (disposed) return () => {};
    const { tabId, webContents } = guest;
    tabs.get(tabId)?.detach();
    if (webContents.isDestroyed()) return () => {};
    const state: GuestState = {
      guest,
      generation: 0,
      scan: 0,
      navigating: false,
      occluded: false,
      agent: false,
      detach,
    };
    function start({ isMainFrame, isSameDocument }: Electron.WebContentsDidStartNavigationEventParams): void {
      if (!isMainFrame || isSameDocument) return;
      state.navigating = true;
      invalidate(state);
    }
    function stop(): void {
      state.navigating = false;
      schedule(state);
    }
    function inPage(_event: Electron.Event, _url: string, isMainFrame: boolean): void {
      if (!isMainFrame) return;
      invalidate(state);
      schedule(state);
    }
    function detach(): void {
      if (tabs.get(tabId) !== state) return;
      tabs.delete(tabId);
      webContents.removeListener("did-start-navigation", start);
      webContents.removeListener("did-stop-loading", stop);
      webContents.removeListener("did-navigate-in-page", inPage);
      webContents.removeListener("destroyed", detach);
      invalidate(state);
    }
    tabs.set(tabId, state);
    webContents.on("did-start-navigation", start);
    webContents.on("did-stop-loading", stop);
    webContents.on("did-navigate-in-page", inPage);
    webContents.once("destroyed", detach);
    schedule(state);
    return detach;
  }

  let previous = settings.getSettings();
  const unsubscribe = settings.onSettingsChanged((next) => {
    const resume = !previous.browserSuggestSignInImport || next.declinedSiteCount < previous.declinedSiteCount;
    previous = next;
    for (const state of tabs.values()) {
      if (!next.browserSuggestSignInImport) invalidate(state);
      else if (resume) schedule(state);
    }
  });

  return {
    attachGuest,
    notifyVisibilityChanged(tabId) {
      const state = tabs.get(tabId);
      if (state) schedule(state);
    },
    notifyModalOccluded(tabId, occluded) {
      const state = tabs.get(tabId);
      if (!state || state.occluded === occluded) return;
      state.occluded = occluded;
      if (occluded) cancelScan(state);
      else schedule(state);
    },
    notifyDriverChanged(tabId, driver) {
      const state = tabs.get(tabId);
      if (!state) return;
      state.agent = driver === "agent";
      if (state.agent) invalidate(state);
      else schedule(state);
    },
    notifyReclaimed(tabId) {
      tabs.get(tabId)?.detach();
    },
    recordSuccessfulImport({ partition, sites, startedAt, epoch }) {
      const current = memory(partition);
      if (epoch < current.epoch || !Number.isFinite(startedAt)) return;
      current.epoch = epoch;
      const imported = new Set(sites);
      for (const site of imported) {
        current.lastImportAt.set(site, Math.max(current.lastImportAt.get(site) ?? 0, startedAt));
      }
      for (const state of tabs.values()) {
        const { published } = state;
        if (state.guest.partition !== partition || !published || !imported.has(published.offer.site)) continue;
        if (published.newestCookieAt > startedAt) continue;
        // A successful write may withdraw the banner before the renderer receives its response.
        state.imported = { ...published, expiresAt: Date.now() + IMPORT_CONFIRMATION_MS };
        withdraw(state);
      }
    },
    async clearPartitionMemory(partition) {
      const current = memory(partition);
      current.epoch++;
      current.quiet.clear();
      current.lastImportAt.clear();
      for (const state of tabs.values()) {
        if (state.guest.partition === partition) invalidate(state);
      }
      await settings.clearPartitionDeclinedSites(partition);
    },
    listOffers(target) {
      const items: BrowserSignInImportOfferEventItem[] = [];
      for (const state of tabs.values()) {
        if (target !== undefined && !sameTarget(state.guest.target, target)) continue;
        const published = active(state);
        if (published) items.push({ tabId: state.guest.tabId, offer: published.offer });
      }
      return items;
    },
    verifyActiveOffer({ tabId, offerId, expectedHost }) {
      const state = tabs.get(tabId);
      const published = state && active(state);
      return !!published && published.offer.offerId === offerId && published.offer.host === expectedHost;
    },
    async respond({ target, tabId, offerId, action }) {
      const state = tabs.get(tabId);
      if (!state || !sameTarget(state.guest.target, target)) return { confirmed: false };
      const published = active(state, action === "imported");
      if (!published || published.offer.offerId !== offerId) return { confirmed: false };
      const { site } = published.offer;
      const { partition } = state.guest;
      if (action === "imported") {
        state.imported = undefined;
        withdraw(state);
        sources.forgetSiteFreshnessCache(site);
        return { confirmed: true };
      }
      if (action !== "not-now" && action !== "never") return { confirmed: false };
      const { quiet } = memory(partition);
      quiet.add(site);
      for (const other of tabs.values()) {
        if (other.guest.partition !== partition) continue;
        if (other.published?.offer.site === site || other.imported?.offer.site === site) invalidate(other);
      }
      if (action === "never") {
        try {
          await settings.declineSitePermanently(partition, site);
        } finally {
          // Once persisted, clearing the decline list should immediately allow this site again.
          quiet.delete(site);
        }
      }
      return { confirmed: true };
    },
    dispose() {
      disposed = true;
      unsubscribe();
      for (const state of tabs.values()) state.detach();
      partitions.clear();
    },
  };
}
