import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow, IpcMainInvokeEvent, Session, WebContents, WebContentsView } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";
import { browserProfilePartition } from "../../../shared/browser-agent-loop";
import type { ExternalCookieImportRequest } from "../../../shared/browser-cookies/types";
import { surfaceWorkbenchChannels as channels } from "../../../shared/surface-workbench";
import type {
  BrowserCookieSettingsStoreApi,
  HelperWindowRegistryApi,
  SessionCookieRestoreApi,
  SignInImportOffersApi,
  SignInOfferGuestDescriptor,
} from "../contracts";
import { createBrowserSessionRuntime, FLOATING_PARTITION, isolateHelperWindow } from "./browser-session-runtime";
import { installSurfaceWorkbench } from "../../surface-workbench/install-surface-workbench";

import { SurfaceWebHost } from "../../surface-workbench/SurfaceWebHost";
import { FloatingBrowserHost } from "../../floating-workspace/FloatingBrowserHost";

const electron = vi.hoisted(() => ({ getSession: vi.fn(), createView: vi.fn() }));
vi.mock("../../network/proxy-settings", () => ({
  applyElectronProxySettings: vi.fn(async () => ({})),
  getProxySessionApplicationReadiness: vi.fn(() => true),
}));
const handlers = vi.hoisted(() => new Map<string, (event: IpcMainInvokeEvent, input?: unknown) => Promise<unknown>>());
vi.mock("electron", () => ({
  session: { fromPartition: electron.getSession },
  WebContentsView: function (options: { webPreferences: { partition: string } }) {
    return electron.createView(options.webPreferences.partition);
  },
  ipcMain: { handle: handlers.set.bind(handlers), removeHandler: handlers.delete.bind(handlers) },
}));

const target = { kind: "surface", profileId: "default" } as const;
const source = { browserFamily: "chrome", browserProfile: "Default", target } as const;
const partition = browserProfilePartition();
const directories: string[] = [];
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function defer() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { resolve, promise };
}

function setup(dataDirectory = mkdtempSync(join(tmpdir(), "browser-runtime-"))) {
  if (!directories.includes(dataDirectory)) directories.push(dataDirectory);
  const steps: string[] = [];
  const cookies = { get: vi.fn(async (): Promise<unknown[]> => []), flushStore: vi.fn(async () => { steps.push("flush"); }) };
  const session = { cookies } as unknown as Session;
  const sessions = new Map<string, Session>([[partition, session]]);
  const getSession = vi.fn((partition: string) => {
    if (!sessions.has(partition)) sessions.set(partition, { cookies } as unknown as Session);
    return sessions.get(partition)!;
  });
  const restore = {
    ensureRestored: vi.fn(async () => { steps.push("restore"); }),
    trackSession: vi.fn(),
    saveAfterImport: vi.fn(async () => { steps.push("save"); }),
    clearSnapshot: vi.fn(async () => { steps.push("snapshot"); }),
    flushBeforeExit: vi.fn(async (_ms: number) => {}),
    dispose: vi.fn(),
  };
  const storage = {
    helperRegistry: {} as HelperWindowRegistryApi,
    clearSessionCookiesStrict: vi.fn(async () => {
      steps.push("clear");
      return { cleared: 3, remaining: 0 };
    }),
  };
  const offers = {
    attachGuest: vi.fn((_descriptor: SignInOfferGuestDescriptor) => vi.fn()),
    notifyDriverChanged: vi.fn(),
    notifyVisibilityChanged: vi.fn(),
    notifyReclaimed: vi.fn(),
    verifyActiveOffer: vi.fn(() => false),
    clearPartitionMemory: vi.fn(async () => { steps.push("offers"); }),
    dispose: vi.fn(),
  };
  const sources = { detectInstalledBrowsers: vi.fn(), listSourceSites: vi.fn() };
  const refresh = {
    getProtectedSites: vi.fn(async () => new Set<string>()),
    clearRecord: vi.fn(async () => { steps.push("record"); }),
    getRefreshSource: vi.fn(async () => null),
  };
  const manualImport = vi.fn(async () => {
    steps.push("manual");
    return { imported: 2, failed: 0, errors: [] };
  });
  const runtime = createBrowserSessionRuntime({
    dataDirectory, getSession, storage, refresh, sources, manualImport, manualSites: () => new Set(["example.com"]),
    sessionRestore: restore as unknown as SessionCookieRestoreApi,
    offers: offers as unknown as SignInImportOffersApi,
    settings: {
      getSettings: () => ({ browserKeepSessionCookies: true }),
      onSettingsChanged: () => vi.fn(),
    } as unknown as BrowserCookieSettingsStoreApi,
  });
  cleanup.push(() => runtime.dispose());
  return { runtime, dataDirectory, session, getSession, restore, offers, sources, refresh, storage, manualImport, steps, cookies };
}

describe("partition ownership", () => {
  it("persists the registry privately and never drops a profile after a failed deletion", async () => {
    const { runtime, dataDirectory } = setup();
    expect(runtime.resolvePartition({ kind: "floating" })).toBe(FLOATING_PARTITION);
    expect(runtime.resolvePartition(target)).toBe(partition);
    expect(runtime.createProfile({ id: "work", label: "Team" })).toMatchObject({ source: null, label: "Team" });
    expect(() => runtime.createProfile({ id: "../escape" })).toThrow();
    expect(() => runtime.createProfile({ id: "work" })).toThrow();
    const path = join(dataDirectory, "browser-cookies", "profiles.json");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8")).profiles).toHaveLength(2);
    const restarted = setup(dataDirectory);
    expect(restarted.runtime.listProfiles()).toEqual(runtime.listProfiles());
    expect(await restarted.runtime.deleteProfile({ id: "default" })).toEqual({ deleted: false });
    restarted.storage.clearSessionCookiesStrict.mockResolvedValueOnce({ cleared: 2, remaining: 1 });
    await expect(restarted.runtime.deleteProfile({ id: "work" })).rejects.toThrow(/remain/u);
    expect(restarted.runtime.listProfiles()).toHaveLength(2);
    expect(await restarted.runtime.deleteProfile({ id: "work" })).toEqual({ deleted: true });
    expect(restarted.steps).toEqual(["restore", "clear", "snapshot", "record", "offers"]);
    expect(setup(dataDirectory).runtime.listProfiles()).toHaveLength(1);
  });

  it("shares one restore across guests and never loads a stale, destroyed or replaced view", async () => {
    const { runtime, session, restore } = setup();
    const restoring = defer();
    restore.ensureRestored.mockReturnValueOnce(restoring.promise);
    const loadURL = vi.fn();
    const params = {
      partition, targetSession: session, url: "https://example.com", isStillCurrent: () => true,
      webContents: { session, loadURL, isDestroyed: () => false } as unknown as WebContents,
    };
    const stale = runtime.navigateGuest({ ...params, isStillCurrent: () => false });
    const live = runtime.navigateGuest(params);
    expect(loadURL).not.toHaveBeenCalled();
    restoring.resolve();
    expect(await stale).toBe(false);
    expect(await live).toBe(true);
    const replacement = { ...params.webContents, isDestroyed: () => false } as WebContents;
    expect(await runtime.navigateGuest({ ...params, webContents: replacement })).toBe(true);
    expect(await runtime.navigateGuest({ ...params, webContents: { ...replacement, isDestroyed: () => true } as WebContents })).toBe(false);
    expect(await runtime.navigateGuest({ ...params, webContents: { ...replacement, session: {} } as WebContents })).toBe(false);
    expect(restore.ensureRestored).toHaveBeenCalledOnce();
    expect(loadURL).toHaveBeenCalledTimes(2);
    await runtime.flushBeforeExit();
    expect(restore.flushBeforeExit).toHaveBeenCalledWith(4_000);
  });

  it("serializes a pending restore, manual write and clear without blocking another partition", async () => {
    const { runtime, session, getSession, restore, steps, manualImport, storage } = setup();
    const restoring = defer();
    const writing = defer();
    restore.ensureRestored.mockImplementationOnce(async () => { await restoring.promise; steps.push("restored"); });
    manualImport.mockImplementationOnce(async () => {
      steps.push("manual");
      await writing.promise;
      return { imported: 1, failed: 0, errors: [] };
    });
    const ready = runtime.ensureSessionReady(partition, session);
    const importing = runtime.importManualCookies({});
    const clearing = runtime.clearCookies(target);
    await runtime.ensureSessionReady(FLOATING_PARTITION, getSession(FLOATING_PARTITION));
    expect(steps).toEqual(["restore"]);
    expect(storage.clearSessionCookiesStrict).not.toHaveBeenCalled();
    restoring.resolve();
    await ready;
    await vi.waitFor(() => expect(manualImport).toHaveBeenCalledOnce());
    expect(storage.clearSessionCookiesStrict).not.toHaveBeenCalled();
    writing.resolve();
    await importing;
    expect(await clearing).toEqual({ ok: true, cleared: 3 });
    expect(steps).toEqual(["restore", "restored", "manual", "flush", "save", "clear", "snapshot", "record", "offers"]);
    expect(runtime.getEpoch(partition)).toBe(2);
    expect(await runtime.isProtectedSite(partition, "https://app.example.com")).toMatchObject({ protected: false });
  });

  it("awaits recovery inside clear, and rechecks for a late write after the snapshot barrier", async () => {
    const { runtime, restore, storage, cookies, steps } = setup();
    const restoring = defer();
    restore.ensureRestored.mockReturnValueOnce(restoring.promise);
    cookies.get.mockResolvedValueOnce([{}]);
    const clearing = runtime.clearCookies(target);
    await Promise.resolve();
    expect(runtime.getEpoch(partition)).toBe(1);
    expect(storage.clearSessionCookiesStrict).not.toHaveBeenCalled();
    restoring.resolve();
    expect(await clearing).toEqual({ ok: true, cleared: 6 });
    expect(steps).toEqual(["clear", "snapshot", "clear", "record", "offers"]);
  });

  it("does not report success or remove protection when cookies or snapshots remain", async () => {
    const { runtime, restore, storage, refresh, offers } = setup();
    storage.clearSessionCookiesStrict.mockResolvedValueOnce({ cleared: 2, remaining: 1 });
    expect(await runtime.clearCookies(target)).toMatchObject({ ok: false, cleared: 2, error: expect.any(String) });
    expect(restore.clearSnapshot).not.toHaveBeenCalled();
    restore.clearSnapshot.mockRejectedValueOnce(new Error("disk"));
    expect(await runtime.clearCookies(target)).toEqual({ ok: false, cleared: 3, error: "disk" });
    expect(refresh.clearRecord).not.toHaveBeenCalled();
    expect(offers.clearPartitionMemory).not.toHaveBeenCalled();
  });

  it("retains site protection after restart and drops it only after a successful clear", async () => {
    const { runtime, dataDirectory } = setup();
    await runtime.importManualCookies({});
    const { runtime: next } = setup(dataDirectory);
    const url = "https://a.example.com/private";
    expect(await next.isProtectedSite(partition, url)).toEqual({ protected: true, site: "example.com" });
    expect(await next.isProtectedSite(FLOATING_PARTITION, url)).toMatchObject({ protected: false });
    await next.clearCookies(target);
    expect(await setup(dataDirectory).runtime.isProtectedSite(partition, url)).toMatchObject({ protected: false });
  });
});

describe("scope and browser boundaries", () => {
  it("rejects missing, invalid, empty and local scopes before source or session access", async () => {
    const { runtime, getSession, sources } = setup();
    for (const scope of [undefined, null, [], {}, { mode: "selected", hosts: [] },
      { mode: "selected", hosts: ["127.0.0.1"] }, { mode: "selected", hosts: ["127.1"] },
      { mode: "selected", hosts: ["bad..example.com"] }, { mode: "host", host: "example.org" },
      { mode: "host", host: "localhost", includeDomainCookies: true }]) {
      const result = await runtime.importFromBrowser({ ...source, scope } as ExternalCookieImportRequest);
      expect(result).toMatchObject({ ok: false, reasonCode: "invalidScope" });
    }
    expect(getSession).not.toHaveBeenCalled();
    expect(sources.detectInstalledBrowsers).not.toHaveBeenCalled();
  });

  it("binds one-use confirmation to target, source, epoch and a strict 120 second deadline", async () => {
    vi.useFakeTimers();
    const { runtime } = setup();
    const issue = () => ({ mode: "all", ...runtime.issueAllSitesConfirmation(source) } as const);
    const scope = issue();
    expect(scope.expiresAt).toBe(Date.now() + 120_000);
    const invalid = { ok: false, reasonCode: "invalidConfirmation" };
    expect(await runtime.importFromBrowser({ ...source, scope })).toMatchObject({ reasonCode: "notAuthorized" });
    expect(await runtime.importFromBrowser({ ...source, scope })).toMatchObject(invalid);
    expect(await runtime.importFromBrowser({ ...source, scope: issue(), browserProfile: "Other" })).toMatchObject(invalid);
    expect(await runtime.importFromBrowser({ ...source, scope: issue(), browserFamily: "arc" })).toMatchObject(invalid);
    expect(await runtime.importFromBrowser({ ...source, scope: issue(), target: { kind: "floating" } })).toMatchObject(invalid);
    const beforeClear = issue();
    await runtime.clearCookies(target);
    expect(await runtime.importFromBrowser({ ...source, scope: beforeClear })).toMatchObject(invalid);
    const expired = issue();
    vi.advanceTimersByTime(120_000);
    expect(await runtime.importFromBrowser({ ...source, scope: expired })).toMatchObject(invalid);
  });

  it("executes end-to-end external import, records fingerprints & source badge, triggers session save, and authorizes reload only when page stayed on host", async () => {
    const { dataDirectory, session, getSession, restore, offers, steps } = setup();
    const recordImport = vi.fn(async () => { steps.push("recordImport"); });
    const readSourceCookies = vi.fn(async () => ({
      ok: true as const,
      browser: {
        family: "chrome" as const,
        label: "Google Chrome",
        profiles: [{ name: "Work", directory: "Default" }],
        selectedProfile: "Default",
        cookiesPath: "/tmp/Cookies",
      },
      totalRows: 1,
      cookies: [
        {
          url: "https://gitlab.example.com/",
          name: "_gitlab_session",
          value: "tok-1",
          domain: "gitlab.example.com",
          path: "/",
          secure: true,
          httpOnly: true,
          sameSite: "lax" as const,
          partition: { status: "unpartitioned" as const },
        },
      ],
      protectedSlots: [],
      skipped: 0,
      googleCookiesSkipped: 0,
      partitionSkipped: 0,
    }));
    const writeCookies = vi.fn(async () => {
      steps.push("write");
      return {
        confirmedCount: 1,
        rejectedCount: 0,
        unknownCount: 0,
        expiredCount: 0,
        partitionSkippedCount: 0,
        slotCollisions: 0,
        domains: ["gitlab.example.com"],
        confirmedKeys: ["k1"],
      };
    });
    const recordSuccessfulImport = vi.fn();
    const runtime = createBrowserSessionRuntime({
      dataDirectory,
      getSession,
      storage: {
        helperRegistry: {} as HelperWindowRegistryApi,
        clearSessionCookiesStrict: vi.fn(async () => ({ cleared: 0, remaining: 0 })),
        writeCookies,
      },
      refresh: {
        getProtectedSites: vi.fn(async () => new Set<string>()),
        clearRecord: vi.fn(async () => undefined),
        getRefreshSource: vi.fn(async () => null),
        recordImport,
      },
      sources: {
        detectInstalledBrowsers: vi.fn(async () => []),
        listSourceSites: vi.fn(async () => ({ ok: true as const, sites: [] })),
        readSourceCookies,
      },
      manualImport: vi.fn(async () => ({ imported: 0, failed: 0, errors: [] })),
      manualSites: () => new Set(),
      sessionRestore: restore as unknown as SessionCookieRestoreApi,
      offers: {
        ...offers,
        verifyActiveOffer: vi.fn(() => true),
        recordSuccessfulImport,
      } as unknown as SignInImportOffersApi,
      settings: {
        getSettings: () => ({ browserKeepSessionCookies: true }),
        onSettingsChanged: () => vi.fn(),
      } as unknown as BrowserCookieSettingsStoreApi,
    });
    cleanup.push(() => runtime.dispose());

    const detach = runtime.offers.attachGuest({
      partition,
      tabId: "tab-gl",
      target,
      isVisible: () => true,
      isPoppedOut: () => false,
      isTunneledOrPreview: () => false,
      getDriver: () => "user",
      emitOffer: vi.fn(),
      webContents: { getURL: () => "https://gitlab.example.com/users/sign_in", isDestroyed: () => false, session } as unknown as WebContents,
    });

    const result = await runtime.importFromBrowser({
      ...source,
      tabId: "tab-gl",
      offerId: "offer-gl",
      scope: { mode: "host", host: "gitlab.example.com", includeDomainCookies: true },
    });
    detach();

    expect(result).toMatchObject({
      ok: true,
      shouldReloadPage: true,
      summary: { importedCookies: 1, domains: ["gitlab.example.com"] },
    });
    expect(recordImport).toHaveBeenCalledOnce();
    expect(restore.saveAfterImport).toHaveBeenCalledOnce();
    expect(recordSuccessfulImport).toHaveBeenCalledWith(
      expect.objectContaining({ partition, sites: ["example.com"] }),
    );
    expect(runtime.listProfiles()[0].source).toMatchObject({
      browserFamily: "chrome",
      browserLabel: "Google Chrome",
      profileName: "Work",
    });
  });

  it("checks offers against a live, matching main-process guest", async () => {
    const { runtime, offers } = setup();
    const detach = runtime.offers.attachGuest({
      partition, tabId: "tab", target, isVisible: () => true, isPoppedOut: () => false,
      isTunneledOrPreview: () => false, getDriver: () => "user", emitOffer: vi.fn(),
      webContents: { getURL: () => "https://example.com/sign_in", isDestroyed: () => false } as WebContents,
    });
    const request = { ...source, tabId: "tab", scope: { mode: "host", host: "example.com", includeDomainCookies: true } } as const;
    expect(await runtime.importFromBrowser({ ...request, offerId: "old" })).toMatchObject({ reasonCode: "offerExpired" });
    expect(offers.verifyActiveOffer).toHaveBeenCalledWith({ tabId: "tab", offerId: "old", expectedHost: "example.com" });
    detach();
    expect(await runtime.importFromBrowser(request)).toMatchObject({ reasonCode: "ineligibleTarget" });
  });

  it("blocks broadcasts during helper construction and after registration without affecting real windows", () => {
    const send = vi.fn();
    const helper = { webContents: { send } } as unknown as BrowserWindow;
    const main = { webContents: { send: vi.fn() } } as unknown as BrowserWindow;
    const registry = { isCreatingHelperWindow: vi.fn(() => true), isHelperWindow: vi.fn(() => false) };
    const api = registry as unknown as HelperWindowRegistryApi;
    expect(isolateHelperWindow(api, helper)).toBe(true);
    registry.isCreatingHelperWindow.mockReturnValue(false);
    registry.isHelperWindow.mockReturnValueOnce(true);
    expect(isolateHelperWindow(api, helper)).toBe(true);
    expect(isolateHelperWindow(api, main)).toBe(false);
    for (const win of [helper, main]) win.webContents.send("app:broadcast");
    expect(send).not.toHaveBeenCalled();
    expect(main.webContents.send).toHaveBeenCalledOnce();
  });

  it("requires the main frame of the main window on all profile, cookie, settings and offer IPCs", async () => {
    const { runtime, dataDirectory } = setup();
    const owner = { webContents: { mainFrame: {} }, isDestroyed: () => false } as unknown as BrowserWindow;
    const app = installSurfaceWorkbench({
      dataDirectory, browserRuntime: runtime, localUser: undefined, rendererEntryUrl: () => "file:///test",
      findHost: async () => undefined, runner: { run: vi.fn() }, spawner: { spawnStream: vi.fn() },
      secrets: { get: vi.fn(), set: vi.fn(), clear: vi.fn() }, window: () => owner,
      trustedSender: () => true, trustedMainWindowSender: () => true,
    });
    cleanup.push(() => app.dispose());
    const sender = owner.webContents;
    const popup = { mainFrame: {} };
    const privateChannels = Object.entries(channels).filter(([key]) => /^web(Profile|Cookie|SignInOffer|ImportCookies|ClearProfile)/u.test(key));
    expect(privateChannels).toHaveLength(17);
    for (const [, channel] of privateChannels) {
      const handle = handlers.get(channel)!;
      await expect(handle({ sender: popup, senderFrame: popup.mainFrame } as IpcMainInvokeEvent)).rejects.toThrow(/Untrusted/u);
      await expect(handle({ sender, senderFrame: {} } as IpcMainInvokeEvent)).rejects.toThrow(/Untrusted/u);
    }
    expect(await handlers.get(channels.webProfileList)!({ sender, senderFrame: sender.mainFrame } as IpcMainInvokeEvent))
      .toEqual(runtime.listProfiles());
  });
});

function hosts() {
  const fixture = setup();
  const { runtime, getSession } = fixture;
  const owner = {
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentBounds: () => ({ width: 800, height: 600 }),
    webContents: { getZoomFactor: () => 1 },
  } as unknown as BrowserWindow;
  let nextViewId = 0;
  const views: ReturnType<typeof createView>[] = [];
  function createView(partition: string) {
    let url = "";
    let closed = false;
    return {
      setBounds: vi.fn(), setVisible: vi.fn(), getBounds: vi.fn(),
      webContents: Object.assign(new EventEmitter(), {
        id: ++nextViewId, session: getSession(partition), isDestroyed: () => closed,
        getTitle: () => "Test", getURL: () => url, isLoading: () => false,
        loadURL: vi.fn(async (value: string) => { url = value; }),
        setWindowOpenHandler: vi.fn(), setBackgroundThrottling: vi.fn(),
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        close: () => { closed = true; },
      }),
    };
  }
  electron.getSession.mockImplementation((partition: string) => Object.assign(getSession(partition), {
    webRequest: { onBeforeRequest: vi.fn() }, setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(),
  }));
  electron.createView.mockImplementation((partition: string) => {
    const view = createView(partition);
    views.push(view);
    return view;
  });
  const emit = vi.fn();
  const options = { owner: () => owner, emit, browserRuntime: runtime, idleTimeoutMs: 20 };
  const surface = new SurfaceWebHost(options);
  const floating = new FloatingBrowserHost({ ...options, createView: () => electron.createView(FLOATING_PARTITION) as WebContentsView });
  cleanup.push(() => { surface.detach(); floating.detach(); });
  const spec = {
    id: "browser-1", kind: "browser", url: "https://example.com/", bounds: { x: 0, y: 0, width: 300, height: 200 },
  } as const;
  return { ...fixture, surface, floating, spec, views, emit };
}

it("uses the runtime for surface replacement, driver changes and reopening the last tab", async () => {
  const { surface, spec, views, restore, offers } = hosts();
  const wait = defer();
  restore.ensureRestored.mockReturnValueOnce(wait.promise);
  await surface.sync([spec]);
  expect(views[0].webContents.loadURL).not.toHaveBeenCalled();
  await surface.sync([{ ...spec, profileId: "work" }]);
  wait.resolve();
  await vi.waitFor(() => expect(views[1].webContents.loadURL).toHaveBeenCalledWith(spec.url));
  expect(views[0].webContents.loadURL).not.toHaveBeenCalled();
  const descriptor = offers.attachGuest.mock.calls[1][0];
  surface.setDriver(spec.id, "agent");
  expect(descriptor.getDriver()).toBe("agent");
  views[1].webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
  expect(descriptor.getDriver()).toBe("user");
  surface.setDriver(spec.id, "agent");
  views[1].webContents.emit("before-input-event", {}, { type: "keyDown" });
  expect(offers.notifyDriverChanged).toHaveBeenLastCalledWith(spec.id, "user");
  surface.close(spec.id);
  await surface.sync([spec]);
  await surface.action(spec.id, "navigate", "https://example.com/next");
  expect(views[2].webContents.loadURL).toHaveBeenLastCalledWith("https://example.com/next");
  expect(restore.ensureRestored).toHaveBeenCalledTimes(2);
});

it("retains floating restore state through cold reclamation and forwards offers only to the floating host", async () => {
  vi.useFakeTimers();
  const { floating, spec, restore, offers, views, emit } = hosts();
  await floating.sync([spec]);
  await vi.advanceTimersByTimeAsync(0);
  const descriptor = offers.attachGuest.mock.calls[0][0];
  expect(descriptor.partition).toBe(FLOATING_PARTITION);
  descriptor.emitOffer(spec.id, null);
  expect(emit).toHaveBeenCalledWith({ type: "browser-sign-in-import-offer", id: spec.id, offer: null });
  floating.hide();
  await vi.advanceTimersByTimeAsync(30);
  expect(offers.notifyReclaimed).toHaveBeenCalledWith(spec.id);
  await floating.sync([spec]);
  await vi.advanceTimersByTimeAsync(0);
  expect(views[1].webContents.loadURL).toHaveBeenCalledWith(spec.url);
  expect(restore.ensureRestored).toHaveBeenCalledOnce();
});
