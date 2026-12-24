import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserCookieTarget, BrowserSignInImportOfferAction } from "../../../shared/browser-cookies/types";
import type {
  BrowserCookieSettingsStoreApi,
  BrowserGuestDriver,
  ExternalCookieSourcesApi,
  SignInImportOffersApi,
  SignInOfferGuestDescriptor,
  SilentSiteFreshnessMatch,
} from "../contracts";
import { createBrowserCookieSettingsStore } from "../settings";
import { createSignInImportOffers } from "./index";

const source: SilentSiteFreshnessMatch = {
  browserFamily: "chrome",
  browserLabel: "Chrome",
  profileDirectory: "Default",
  profileName: "Personal",
  newestCookieAt: 100,
};
const target: BrowserCookieTarget = { kind: "surface", profileId: "a" };
const floating: BrowserCookieTarget = { kind: "floating" };
const partition = "persist:moshi-surface-profile-a";
const host = "gitlab.example.com";
const site = "example.com";
const login = `https://${host}/users/sign_in`;
const imported = { partition, sites: [site], startedAt: 100, epoch: 0 };
const find = vi.fn<ExternalCookieSourcesApi["findFreshestSiteSource"]>();
const forget = vi.fn();
const log = vi.fn();
const sources: ExternalCookieSourcesApi = {
  findFreshestSiteSource: find,
  forgetSiteFreshnessCache: forget,
  detectInstalledBrowsers: vi.fn(),
  resolveBrowserProfile: vi.fn(),
  listSourceSites: vi.fn(),
  readSourceCookies: vi.fn(),
};

let dataDirectory: string;
let settings: BrowserCookieSettingsStoreApi;
let offers: SignInImportOffersApi;

function start() {
  settings = createBrowserCookieSettingsStore({ dataDirectory, checkSecureStorage: () => ({ available: true }) });
  offers = createSignInImportOffers({ settings, sources, log });
}

beforeEach(() => {
  vi.useFakeTimers();
  find.mockReset().mockResolvedValue(source);
  forget.mockClear();
  log.mockClear();
  dataDirectory = mkdtempSync(join(tmpdir(), "sign-in-offers-"));
  start();
});
afterEach(() => {
  offers.dispose();
  vi.useRealTimers();
  rmSync(dataDirectory, { force: true, recursive: true });
});

function attach(tabId = "a", url = login, owner: BrowserCookieTarget = target, jar = partition) {
  const page = {
    url,
    visible: true,
    poppedOut: false,
    preview: false,
    driver: "user" as BrowserGuestDriver,
    loading: false,
    destroyed: false,
  };
  const events = new EventEmitter();
  const probe = vi.fn().mockResolvedValue(true);
  const webContents = Object.assign(events, {
    isDestroyed: () => page.destroyed,
    getURL: () => page.url,
    isLoadingMainFrame: () => page.loading,
    executeJavaScriptInIsolatedWorld: probe,
  });
  const emit = vi.fn<SignInOfferGuestDescriptor["emitOffer"]>();
  const detach = offers.attachGuest({
    tabId,
    webContents: webContents as unknown as WebContents,
    target: owner,
    partition: jar,
    getDriver: () => page.driver,
    isVisible: () => page.visible,
    isPoppedOut: () => page.poppedOut,
    isTunneledOrPreview: () => page.preview,
    emitOffer: emit,
  });
  return {
    page,
    events,
    probe,
    emit,
    detach,
    stop: () => events.emit("did-stop-loading"),
    navigate: () => events.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }),
    inPage: () => events.emit("did-navigate-in-page", {}, page.url, true),
  };
}

const advance = (ms = 300) => vi.advanceTimersByTimeAsync(ms);
function current(tabId = "a") {
  const offer = offers.listOffers().find((item) => item.tabId === tabId)?.offer;
  if (!offer) throw new Error(`No offer for tab ${tabId}`);
  return { tabId, offerId: offer.offerId, expectedHost: offer.host };
}
function respond(
  { tabId, offerId }: ReturnType<typeof current>,
  action: BrowserSignInImportOfferAction,
  owner = target,
) {
  return offers.respond({ target: owner, tabId, offerId, action });
}

describe("scheduling and asynchronous scans", () => {
  it("settles for 300ms after loading, matches the exact host, and publishes only source labels", async () => {
    const tab = attach();
    tab.navigate();
    await advance(500);
    expect(find).not.toHaveBeenCalled();
    tab.stop();
    await advance(299);
    expect(find).not.toHaveBeenCalled();
    await advance(1);
    expect(tab.probe).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledWith(host, site);
    expect(tab.emit).toHaveBeenCalledWith("a", {
      offerId: expect.any(String),
      host,
      site,
      source: { browserFamily: "chrome", browserLabel: "Chrome", profileDirectory: "Default", profileName: "Personal" },
    });
    tab.stop();
    await advance();
    expect(find).toHaveBeenCalledTimes(1);
    expect(sources.readSourceCookies).not.toHaveBeenCalled();
  });

  it("probes a late SPA form exactly once more after 1500ms", async () => {
    const tab = attach("a", "https://auth.example.com/welcome");
    tab.probe.mockResolvedValueOnce(false);
    await advance();
    await advance(1499);
    expect(tab.probe).toHaveBeenCalledTimes(1);
    expect(find).not.toHaveBeenCalled();
    await advance(1);
    expect(tab.probe).toHaveBeenCalledTimes(2);
    expect(find).toHaveBeenCalledWith("auth.example.com", site);
    expect(offers.listOffers()).toHaveLength(1);
  });

  it.each(["missing", "hidden", "navigated", "occluded", "destroyed"])("stops rechecking a %s form", async (reason) => {
    const tab = attach("a", "https://sso.example.com/welcome");
    tab.probe.mockResolvedValue(false);
    await advance();
    if (reason === "hidden") tab.page.visible = false;
    if (reason === "navigated") tab.navigate();
    if (reason === "occluded") offers.notifyModalOccluded("a", true);
    if (reason === "destroyed") tab.events.emit("destroyed");
    await advance(6000);
    expect(tab.probe).toHaveBeenCalledTimes(reason === "missing" ? 2 : 1);
    expect(find).not.toHaveBeenCalled();
  });

  it("drops an old isolated-world result before requesting metadata", async () => {
    let resolve!: (value: boolean) => void;
    const tab = attach("a", "https://accounts.example.com/");
    tab.probe.mockReturnValueOnce(
      new Promise<boolean>((done) => {
        resolve = done;
      }),
    );
    await advance();
    tab.inPage();
    resolve(true);
    await advance(1);
    expect(find).not.toHaveBeenCalled();
    await advance(299);
    expect(find).toHaveBeenCalledTimes(1);
  });

  it.each(["hidden", "popout", "preview", "agent", "modal", "loading"])(
    "skips a %s guest until eligible",
    async (mode) => {
      const tab = attach();
      if (mode === "hidden") tab.page.visible = false;
      if (mode === "popout") tab.page.poppedOut = true;
      if (mode === "preview") tab.page.preview = true;
      if (mode === "agent") tab.page.driver = "agent";
      if (mode === "modal") offers.notifyModalOccluded("a", true);
      if (mode === "loading") tab.page.loading = true;
      tab.stop();
      await advance();
      expect(find).not.toHaveBeenCalled();
      Object.assign(tab.page, { visible: true, poppedOut: false, preview: false, driver: "user", loading: false });
      offers.notifyModalOccluded("a", false);
      offers.notifyVisibilityChanged("a");
      await advance();
      expect(offers.listOffers()).toHaveLength(1);
    },
  );

  it.each(["agent", "host", "popout", "hidden", "modal", "navigation", "import", "clear", "disabled", "dispose"])(
    "checks for %s changes while the source lookup is in flight",
    async (change) => {
      let resolve!: (value: SilentSiteFreshnessMatch) => void;
      find.mockReturnValueOnce(
        new Promise((done) => {
          resolve = done;
        }),
      );
      const tab = attach();
      await advance();
      expect(find).toHaveBeenCalledTimes(1);
      if (change === "agent") tab.page.driver = "agent";
      if (change === "host") tab.page.url = "https://sibling.example.com/login";
      if (change === "popout") tab.page.poppedOut = true;
      if (change === "hidden") tab.page.visible = false;
      if (change === "modal") offers.notifyModalOccluded("a", true);
      if (change === "navigation") tab.navigate();
      if (change === "import") offers.recordSuccessfulImport(imported);
      if (change === "clear") await offers.clearPartitionMemory(partition);
      if (change === "disabled") await settings.updateSettings({ browserSuggestSignInImport: false });
      if (change === "dispose") offers.dispose();
      resolve(source);
      await advance();
      expect(tab.emit).not.toHaveBeenCalled();
    },
  );

  it("stays silent on scan errors and missing sources, then allows a later evaluation", async () => {
    find.mockRejectedValueOnce(new Error("private source")).mockResolvedValueOnce(null);
    const tab = attach();
    await advance();
    tab.stop();
    await advance();
    expect(tab.emit).not.toHaveBeenCalled();
    expect(log.mock.calls.flat().join(" ")).not.toContain("private source");
    tab.stop();
    await advance();
    expect(offers.listOffers()).toHaveLength(1);
  });
});

describe("page ownership and confirmation", () => {
  it("keeps the same authorization when aria-modal hides the view, including during import", async () => {
    const tab = attach();
    await advance();
    const id = current();
    tab.page.visible = false;
    offers.notifyVisibilityChanged("a");
    offers.notifyModalOccluded("a", true);
    tab.stop();
    expect(offers.verifyActiveOffer(id)).toBe(true);
    expect(tab.emit).toHaveBeenCalledTimes(1);
    tab.page.visible = true;
    offers.notifyModalOccluded("a", false);
    await advance();
    expect(current()).toEqual(id);
    offers.notifyModalOccluded("a", true);
    offers.recordSuccessfulImport(imported);
    expect(offers.verifyActiveOffer(id)).toBe(false);
    expect(offers.listOffers()).toEqual([]);
    expect(tab.emit).toHaveBeenLastCalledWith("a", null);
    expect(await respond(id, "not-now")).toEqual({ confirmed: false });
    expect(await respond(id, "imported")).toEqual({ confirmed: true });
    expect(await respond(id, "imported")).toEqual({ confirmed: false });
    expect(forget).toHaveBeenCalledExactlyOnceWith(site);
  });

  it("keeps subframes and same-document starts separate from committed main-frame SPA changes", async () => {
    const tab = attach();
    await advance();
    const first = current();
    tab.events.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    tab.events.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    tab.events.emit("did-navigate-in-page", {}, login, false);
    expect(offers.verifyActiveOffer(first)).toBe(true);
    tab.inPage();
    expect(offers.verifyActiveOffer(first)).toBe(false);
    await advance();
    expect(current().offerId).not.toBe(first.offerId);
    expect(await respond(first, "imported")).toEqual({ confirmed: false });
    expect(forget).not.toHaveBeenCalled();
  });

  it.each(["popout", "cold", "agent", "destroy", "profile", "navigation", "off"])(
    "withdraws and invalidates the current offer on %s",
    async (reason) => {
      const tab = attach();
      await advance();
      const id = current();
      if (reason === "popout") {
        tab.page.poppedOut = true;
        offers.notifyVisibilityChanged("a");
      }
      if (reason === "cold") offers.notifyReclaimed("a");
      if (reason === "agent") offers.notifyDriverChanged("a", "agent");
      if (reason === "destroy") tab.events.emit("destroyed");
      if (reason === "profile") attach("a", login, floating, "floating");
      if (reason === "navigation") tab.navigate();
      if (reason === "off") await settings.updateSettings({ browserSuggestSignInImport: false });
      expect(tab.emit).toHaveBeenLastCalledWith("a", null);
      expect(offers.verifyActiveOffer(id)).toBe(false);
      expect(await respond(id, "imported")).toEqual({ confirmed: false });
      expect(offers.listOffers()).toEqual([]);
      tab.stop();
      await advance();
      if (reason === "profile") {
        tab.detach();
        expect(offers.listOffers(floating)).toHaveLength(1);
      } else if (reason === "navigation") {
        expect(current().offerId).not.toBe(id.offerId);
      } else {
        expect(offers.listOffers()).toEqual([]);
      }
    },
  );

  it("re-evaluates docked and user-driven tabs and cleans up all listeners on dispose", async () => {
    const tab = attach();
    await advance();
    const first = current();
    tab.page.poppedOut = true;
    offers.notifyVisibilityChanged("a");
    tab.page.poppedOut = false;
    offers.notifyVisibilityChanged("a");
    await advance();
    expect(current().offerId).not.toBe(first.offerId);
    offers.notifyDriverChanged("a", "agent");
    offers.notifyDriverChanged("a", "user");
    await advance();
    expect(offers.listOffers()).toHaveLength(1);
    offers.dispose();
    expect(tab.events.eventNames()).toEqual([]);
    expect(tab.emit).toHaveBeenLastCalledWith("a", null);
    tab.detach();
    await settings.updateSettings({ browserSuggestSignInImport: false });
    await settings.updateSettings({ browserSuggestSignInImport: true });
    await advance();
    expect(offers.listOffers()).toEqual([]);
  });

  it("filters target and checks tab, profile, offer id and exact host without consuming a valid offer", async () => {
    attach();
    attach("b", login, floating, "floating");
    await advance();
    const id = current();
    expect(offers.listOffers(target).map((item) => item.tabId)).toEqual(["a"]);
    expect(offers.listOffers(floating).map((item) => item.tabId)).toEqual(["b"]);
    expect(offers.verifyActiveOffer({ ...id, expectedHost: site })).toBe(false);
    expect(offers.verifyActiveOffer({ ...id, offerId: "stale" })).toBe(false);
    expect(await respond(id, "imported", floating)).toEqual({ confirmed: false });
    expect(await respond(id, "never", { kind: "surface", profileId: "b" })).toEqual({ confirmed: false });
    expect(await respond({ ...id, tabId: "b" }, "imported", floating)).toEqual({ confirmed: false });
    expect(offers.verifyActiveOffer(id)).toBe(true);
    expect(await respond(id, "imported")).toEqual({ confirmed: true });
    expect(forget).toHaveBeenCalledExactlyOnceWith(site);
    expect(offers.listOffers(floating)).toHaveLength(1);
  });

  it.each(["agent", "setting"])(
    "checks the live %s in both respond and listOffers without notifications",
    async (reason) => {
      const a = attach();
      const b = attach("b");
      await advance();
      const id = current();
      if (reason === "agent") {
        a.page.driver = "agent";
        b.page.driver = "agent";
      } else {
        vi.spyOn(settings, "getSettings").mockReturnValue({
          ...settings.getSettings(),
          browserSuggestSignInImport: false,
        });
      }
      expect(await respond(id, "never")).toEqual({ confirmed: false });
      expect(settings.isSiteDeclined(partition, site)).toBe(false);
      expect(offers.listOffers()).toEqual([]);
    },
  );

  it.each(["before-write", "after-write", "same-host", "host-mismatch", "agent", "reclaim", "expire", "clear"])(
    "does not confirm a stale imported response after %s",
    async (reason) => {
      const tab = attach();
      await advance();
      const id = current();
      if (reason === "before-write") tab.navigate();
      offers.recordSuccessfulImport(imported);
      if (reason === "after-write") tab.navigate();
      if (reason === "same-host") tab.inPage();
      if (reason === "host-mismatch") tab.page.url = "https://sibling.example.com/login";
      if (reason === "agent") tab.page.driver = "agent";
      if (reason === "reclaim") offers.notifyReclaimed("a");
      if (reason === "expire") await advance(30_000);
      if (reason === "clear") await offers.clearPartitionMemory(partition);
      expect(await respond(id, "imported")).toEqual({ confirmed: false });
      expect(forget).not.toHaveBeenCalled();
    },
  );
});

describe("partition memory and settings", () => {
  it("compares with the highest import start time only in the matching partition and site", async () => {
    offers.recordSuccessfulImport(imported);
    offers.recordSuccessfulImport({ ...imported, startedAt: 90 });
    const tab = attach();
    attach("b", login, floating, "floating");
    attach("c", "https://other.org/login");
    await advance();
    expect(offers.listOffers().map((item) => item.tabId)).toEqual(["b", "c"]);
    find.mockResolvedValueOnce({ ...source, newestCookieAt: 99 });
    tab.stop();
    await advance();
    expect(tab.emit).not.toHaveBeenCalled();
    find.mockResolvedValueOnce({ ...source, newestCookieAt: 101 });
    tab.stop();
    await advance();
    expect(offers.listOffers()).toHaveLength(3);
    offers.recordSuccessfulImport(imported);
    expect(offers.listOffers()).toHaveLength(3);
    offers.recordSuccessfulImport({ ...imported, startedAt: 101 });
    expect(offers.listOffers().map((item) => item.tabId)).toEqual(["b", "c"]);
  });

  it("clears watermarks and rejects stale imports from the previous epoch", async () => {
    offers.recordSuccessfulImport(imported);
    await offers.clearPartitionMemory(partition);
    offers.recordSuccessfulImport(imported);
    attach();
    await advance();
    expect(offers.listOffers()).toHaveLength(1);
    offers.recordSuccessfulImport({ ...imported, epoch: 1 });
    expect(offers.listOffers()).toEqual([]);
  });

  it("withdraws every banner on opt-out and evaluates again when re-enabled", async () => {
    const tab = attach();
    const b = attach("b", login, floating, "floating");
    await advance();
    const id = current();
    await settings.updateSettings({ browserSuggestSignInImport: false });
    expect(tab.emit).toHaveBeenLastCalledWith("a", null);
    expect(b.emit).toHaveBeenLastCalledWith("b", null);
    expect(offers.listOffers()).toEqual([]);
    await settings.updateSettings({ browserSuggestSignInImport: true });
    await advance();
    expect(offers.listOffers()).toHaveLength(2);
    expect(offers.verifyActiveOffer(id)).toBe(false);
  });

  it("quiets sibling hosts on not-now only for the active partition and session", async () => {
    const tab = attach();
    const sibling = attach("b", "https://other.example.com/login");
    attach("c", login, floating, "floating");
    attach("d", "https://other.org/login");
    await advance();
    expect(await respond(current(), "not-now")).toEqual({ confirmed: true });
    expect(offers.listOffers().map((item) => item.tabId)).toEqual(["c", "d"]);
    expect(sibling.emit).toHaveBeenLastCalledWith("b", null);
    tab.inPage();
    sibling.stop();
    await advance();
    expect(find).toHaveBeenCalledTimes(4);
    expect(settings.getSettings().declinedSiteCount).toBe(0);
    await offers.clearPartitionMemory(partition);
    tab.stop();
    await advance();
    expect(await respond(current(), "not-now")).toEqual({ confirmed: true });
    offers.dispose();
    start();
    attach();
    await advance();
    expect(offers.listOffers()).toHaveLength(1);
  });

  it("persists never across restarts and resumes after resetting the list or clearing the partition", async () => {
    attach();
    const sibling = attach("b", "https://other.example.com/login");
    await advance();
    expect(await respond(current(), "never")).toEqual({ confirmed: true });
    expect(sibling.emit).toHaveBeenLastCalledWith("b", null);
    expect(settings.isSiteDeclined(partition, site)).toBe(true);
    offers.dispose();
    start();
    attach();
    attach("b", login, floating, "floating");
    await advance();
    expect(offers.listOffers().map((item) => item.tabId)).toEqual(["b"]);
    expect(find).toHaveBeenCalledTimes(3);
    expect(await settings.clearDeclinedSites()).toEqual({ cleared: 1 });
    await advance();
    expect(offers.listOffers()).toHaveLength(2);
    await respond(current(), "never");
    await respond(current("b"), "never", floating);
    await offers.clearPartitionMemory(partition);
    await advance();
    expect(offers.listOffers().map((item) => item.tabId)).toEqual(["a"]);
    expect(settings.isSiteDeclined("floating", site)).toBe(true);
    expect(settings.isSiteDeclined(partition, site)).toBe(false);
  });
});
