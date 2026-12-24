import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContentsView, WebPreferences } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SurfaceWebSyncItem, SurfaceWorkbenchEvent } from "../../shared/surface-workbench";
import { FloatingBrowserHost } from "../floating-workspace/FloatingBrowserHost";
import { hiddenPreviewReclaimMs, SurfaceWebHost } from "./SurfaceWebHost";

const fake = vi.hoisted(() => ({
  partition: {
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
  },
  previewPartition: {
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
  },
  sessions: new Map<string, unknown>(),
  apply: vi.fn(async () => ({})),
  readiness: vi.fn((): boolean | Promise<boolean> => true),
  views: [] as FakeView[],
  popups: [] as FakeWindow[],
}));

vi.mock("../network/proxy-settings", () => ({
  applyElectronProxySettings: fake.apply,
  getProxySessionApplicationReadiness: fake.readiness,
}));
vi.mock("electron", () => ({
  session: { fromPartition: vi.fn((name: string) => {
    if (!fake.sessions.has(name)) {
      const persistent = name.startsWith("persist:");
      const firstOfKind = ![...fake.sessions.keys()].some((key) => key.startsWith("persist:") === persistent);
      fake.sessions.set(name, firstOfKind ? (persistent ? fake.partition : fake.previewPartition) : {
        setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(), webRequest: { onBeforeRequest: vi.fn() },
      });
    }
    return fake.sessions.get(name);
  }) },
  WebContentsView: function (options: { webPreferences: WebPreferences }) {
    const view = new FakeView(options.webPreferences);
    fake.views.push(view);
    return view;
  },
  BrowserWindow: function (options: { width: number; height: number; title: string }) {
    const popup = new FakeWindow(options.title);
    popup.bounds = { width: options.width, height: options.height };
    fake.popups.push(popup);
    return popup;
  },
}));

class FakeView {
  destroyed = false;
  visible = false;
  url = "";
  webContents = Object.assign(new EventEmitter(), {
    loadURL: vi.fn(async (url: string) => { this.url = url; }),
    isDestroyed: () => this.destroyed,
    getURL: () => this.url,
    getTitle: () => "Example",
    isLoading: vi.fn(() => false),
    setWindowOpenHandler: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    close: vi.fn(() => { this.destroyed = true; }),
    reload: vi.fn(),
    focus: vi.fn(),
    navigationHistory: {
      canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false),
      goBack: vi.fn(), goForward: vi.fn(),
    },
  });
  setBounds = vi.fn();
  getBounds() { return this.setBounds.mock.lastCall?.[0] ?? { x: 0, y: 0, width: 0, height: 0 }; }
  setVisible = vi.fn((visible: boolean) => { this.visible = visible; });

  constructor(readonly preferences: WebPreferences) {}
}

class FakeWindow extends EventEmitter {
  destroyed = false;
  bounds = { width: 800, height: 600 };
  children = new Set<FakeView>();
  contentView = {
    addChildView: vi.fn((view: FakeView) => this.children.add(view)),
    removeChildView: vi.fn((view: FakeView) => this.children.delete(view)),
  };
  webContents = { getZoomFactor: vi.fn(() => 1) };
  focus = vi.fn();
  close = vi.fn(() => {
    this.destroyed = true;
    this.children.clear();
    this.emit("closed");
  });

  constructor(readonly title = "Main") { super(); }
  isDestroyed() { return this.destroyed; }
  getContentBounds() { return this.bounds; }
}

const hosts: SurfaceWebHost[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  fake.sessions.clear();
  fake.views.length = 0;
  fake.popups.length = 0;
  fake.readiness.mockReturnValue(true);
});
afterEach(() => {
  for (const web of hosts.splice(0)) web.detach();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

const item: SurfaceWebSyncItem = {
  id: "browser-test", kind: "browser", url: "https://example.test/",
  bounds: { x: 0, y: 0, width: 400, height: 300 },
};
const spec = [item];

function setup() {
  const owner = new FakeWindow();
  const window = vi.fn<() => FakeWindow | null>(() => owner);
  const emit = vi.fn<(event: SurfaceWorkbenchEvent) => void>();
  const web = new SurfaceWebHost({
    owner: () => window() as unknown as BrowserWindow | null,
    emit,
    initialProxySettings: { httpProxyUrl: "http://app-initial:8080" },
  });
  hosts.push(web);
  return { web, owner, window, emit };
}

it("denies clipboard reads and other guest permissions while allowing sanitized writes", async () => {
  const { web } = setup();
  await web.sync(spec);
  const check = fake.partition.setPermissionCheckHandler.mock.calls[0][0];
  const request = fake.partition.setPermissionRequestHandler.mock.calls[0][0];
  for (const permission of ["clipboard-read", "clipboard-read-write", "media", "notifications", "local-fonts"]) {
    expect(check(null, permission)).toBe(false);
    const reply = vi.fn();
    request(null, permission, reply);
    expect(reply).toHaveBeenCalledWith(false);
  }
  expect(check(null, "clipboard-sanitized-write")).toBe(true);
  const reply = vi.fn();
  request(null, "clipboard-sanitized-write", reply);
  expect(reply).toHaveBeenCalledWith(true);
});

it("applies the latest App proxy on lazy session creation and propagates subsequent reloads", async () => {
  const { web } = setup();
  const env = async () => ({ HTTP_PROXY: "http://environment:8080" });
  expect(web.getProxySession()).toBeNull();
  await web.setProxy({ httpProxyUrl: "http://app-before-open:8080" }, env);
  expect(fake.apply).not.toHaveBeenCalled();
  await web.sync(spec);
  expect(web.getProxySession()).toBe(fake.partition);
  expect(fake.apply).toHaveBeenLastCalledWith({ httpProxyUrl: "http://app-before-open:8080" }, { proxySession: fake.partition, env });
  await web.setProxy({ httpProxyUrl: "http://app-reloaded:8080" });
  expect(fake.apply).toHaveBeenLastCalledWith({ httpProxyUrl: "http://app-reloaded:8080" }, { proxySession: fake.partition, env });
  const guard = fake.partition.webRequest.onBeforeRequest.mock.calls[0][0];
  fake.readiness.mockReturnValue(false);
  const denied = vi.fn();
  guard({ url: "https://example.test/" }, denied);
  expect(denied).toHaveBeenCalledWith({ cancel: true });
  fake.readiness.mockReturnValue(Promise.resolve(true));
  const allowed = vi.fn();
  guard({ url: "https://example.test/" }, allowed);
  expect(allowed).not.toHaveBeenCalled();
  await Promise.resolve();
  expect(allowed).toHaveBeenCalledWith({});
});

it("shares persistent storage within a profile, isolates across profiles, and reuses it when reopening a surface", async () => {
  const { web } = setup();
  const sameProfile = { ...item, id: "browser-same-profile" };
  const otherProfile = { ...item, id: item.id.toUpperCase(), profileId: "staging" };
  await web.sync([item, sameProfile, otherProfile]);
  const [first, shared, second] = fake.views.map((view) => view.preferences.partition!);
  expect([first, shared, second]).toEqual([
    "persist:moshi-surface-profile-default",
    "persist:moshi-surface-profile-default",
    "persist:moshi-surface-profile-staging",
  ]);
  expect(first).toBe(shared);
  expect(first).not.toBe(second);
  expect(fake.sessions.get(first)).not.toBe(fake.sessions.get(second));
  await web.action(item.id, "reload");
  expect(fake.views[0].webContents.reload).toHaveBeenCalledOnce();
  web.close(item.id);
  await web.sync([item, otherProfile]);
  expect(fake.views.at(-1)?.preferences.partition).toBe(first);
  const settings = { httpProxyUrl: "http://updated:8080" };
  await web.setProxy(settings);
  for (const name of [first, second]) {
    expect(fake.apply).toHaveBeenCalledWith(settings, { proxySession: fake.sessions.get(name), env: undefined });
  }
});

it("releases closed sessions from proxy updates and reapplies the latest settings on reopen", async () => {
  const { web } = setup();
  await web.sync(spec);
  const partition = fake.views[0].preferences.partition;
  web.close(item.id);
  expect(web.getProxySession()).toBeNull();
  fake.apply.mockClear();
  const settings = { httpProxyUrl: "http://updated:8080" };
  await web.setProxy(settings);
  expect(fake.apply).not.toHaveBeenCalled();
  await web.sync(spec);
  expect(fake.views[1].preferences.partition).toBe(partition);
  expect(fake.apply).toHaveBeenCalledExactlyOnceWith(settings, { proxySession: fake.partition, env: undefined });
});

it("blocks disallowed network schemes before checking proxy readiness", async () => {
  const { web } = setup();
  await web.sync(spec);
  const guard = fake.partition.webRequest.onBeforeRequest.mock.calls[0][0];
  for (const url of ["file:///tmp/secret", "javascript:void(0)"]) {
    const reply = vi.fn();
    guard({ url }, reply);
    expect(reply).toHaveBeenCalledExactlyOnceWith({ cancel: true });
  }
  expect(fake.readiness).not.toHaveBeenCalled();
  for (const url of ["data:text/plain,hello", "blob:https://example.test/id", "wss://example.test/", "vscode-remote-resource://host/asset"]) {
    const reply = vi.fn();
    guard({ url }, reply);
    expect(reply).toHaveBeenCalledExactlyOnceWith({});
  }
});

it("validates specs, clamps zoomed bounds, hides absent views and moves guests to a new owner", async () => {
  const { web, owner, window } = setup();
  window.mockReturnValueOnce(null);
  await web.sync(spec);
  expect(fake.views).toHaveLength(0);
  owner.webContents.getZoomFactor.mockReturnValue(2);
  await web.sync([
    { ...item, id: "bad id" },
    { ...item, id: "bad-url", url: "file:///tmp/a" },
    { ...item, id: "bad-bounds", bounds: { x: NaN, y: 0, width: 40, height: 40 } },
    { ...item, id: "zero-height", bounds: { x: 0, y: 0, width: 40, height: 0 } },
    { ...item, bounds: { x: -10, y: 275, width: 500, height: 120 } },
  ]);
  expect(fake.views).toHaveLength(1);
  const [view] = fake.views;
  expect(view.preferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, webviewTag: false });
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 550, width: 800, height: 50 });
  expect(view.visible).toBe(true);
  expect(owner.children.has(view)).toBe(true);
  await web.sync([]);
  expect(view.visible).toBe(false);

  const replacement = new FakeWindow();
  window.mockReturnValue(replacement);
  await web.sync(spec);
  expect(owner.children.size).toBe(0);
  expect(replacement.children.has(view)).toBe(true);
  expect(view.visible).toBe(true);
  expect(view.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(item.url);
  web.detach();
  web.detach();
  expect(replacement.children.size).toBe(0);
  expect(view.webContents.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
});

it("denies guest windows and unsafe navigation and reports navigation and renderer failures", async () => {
  const { web, emit } = setup();
  await web.sync(spec);
  const [view] = fake.views;
  const wc = view.webContents;
  expect(wc.setWindowOpenHandler.mock.calls[0][0]()).toEqual({ action: "deny" });
  const preventDefault = vi.fn();
  wc.emit("will-navigate", { preventDefault }, "https://permitted.test/");
  expect(preventDefault).not.toHaveBeenCalled();
  wc.emit("will-redirect", { preventDefault }, "file:///tmp/test");
  wc.emit("will-attach-webview", { preventDefault });
  expect(preventDefault).toHaveBeenCalledTimes(2);

  await expect(web.action(item.id, "navigate", "javascript:void(0)")).rejects.toThrow("Invalid URL");
  await web.action(item.id, "navigate", "https://another.test/path");
  wc.navigationHistory.canGoBack.mockReturnValue(true);
  wc.navigationHistory.canGoForward.mockReturnValue(true);
  wc.isLoading.mockReturnValue(true);
  wc.emit("did-start-loading");
  expect(emit).toHaveBeenLastCalledWith({
    type: "web-state", id: item.id, url: "https://another.test/path", title: "Example",
    loading: true, back: true, forward: true, failed: false,
  });
  wc.emit("did-fail-load", {}, -3);
  expect(emit).toHaveBeenCalledOnce();
  wc.emit("did-fail-load", {}, -2, "ERR_FAILED", "https://another.test/path", true);
  expect(emit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      failed: true,
      failureCode: -2,
      failureDescription: "ERR_FAILED",
      failedUrl: "https://another.test/path",
    }),
  );
  wc.isLoading.mockReturnValue(false);
  wc.emit("did-stop-loading");
  expect(emit).toHaveBeenLastCalledWith(
    expect.objectContaining({
      failed: true,
      loading: false,
      failureCode: -2,
      failureDescription: "ERR_FAILED",
    }),
  );
  wc.emit("did-navigate", {}, "https://another.test/path");
  expect(emit).toHaveBeenLastCalledWith(expect.objectContaining({ failed: false, loading: false }));
  wc.emit("render-process-gone");
  expect(emit).toHaveBeenLastCalledWith(
    expect.objectContaining({ failed: true, failureDescription: "RENDER_PROCESS_GONE" }),
  );

  wc.loadURL.mockRejectedValueOnce(new Error("Failed to connect"));
  await web.action(item.id, "navigate", "https://unreachable.test/");
  expect(emit).toHaveBeenCalledTimes(6);
  expect(emit).toHaveBeenLastCalledWith(
    expect.objectContaining({ failed: true, failedUrl: "https://unreachable.test/", failureDescription: "Failed to connect" }),
  );
  for (const action of ["back", "forward", "reload", "focus"]) await web.action(item.id, action);
  expect(wc.navigationHistory.goBack).toHaveBeenCalledOnce();
  expect(wc.navigationHistory.goForward).toHaveBeenCalledOnce();
  expect(wc.reload).toHaveBeenCalledOnce();
  expect(wc.focus).toHaveBeenCalledOnce();
  web.close(item.id);
  wc.emit("did-navigate");
  await web.action(item.id, "focus");
  expect(emit).toHaveBeenCalledTimes(6);
  expect(wc.focus).toHaveBeenCalledOnce();
});

it("keeps a popped-out guest in its window until dock or native close", async () => {
  const { web, owner, emit } = setup();
  expect(web.popout("missing")).toBe(false);
  await web.sync(spec);
  const [view] = fake.views;
  expect(web.popout(item.id, " Browser popup ")).toBe(true);
  const [popup] = fake.popups;
  expect(popup.title).toBe("Browser popup");
  expect(owner.children.size).toBe(0);
  expect(popup.children.has(view)).toBe(true);
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 1080, height: 760 });
  expect(web.popout(item.id)).toBe(true);
  expect(popup.focus).toHaveBeenCalledOnce();
  popup.bounds = { width: 600, height: 480 };
  popup.emit("resize");
  await web.sync(spec);
  await web.sync([]);
  expect(view.setBounds).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 600, height: 480 });
  expect(view.visible).toBe(true);

  web.dock(item.id);
  web.dock(item.id);
  expect(popup.close).toHaveBeenCalledOnce();
  expect(owner.children.has(view)).toBe(true);
  expect(view.visible).toBe(false);
  expect(emit.mock.calls.map(([event]) => event)).toEqual([
    { type: "popout-changed", id: item.id, poppedOut: true },
    { type: "popout-changed", id: item.id, poppedOut: false },
  ]);

  web.popout(item.id);
  const reopened = fake.popups[1];
  expect(reopened.title).toBe("ELO Surface");
  reopened.close();
  expect(owner.children.has(view)).toBe(true);
  expect(view.visible).toBe(false);
  expect(emit).toHaveBeenLastCalledWith({ type: "popout-changed", id: item.id, poppedOut: false });
  await web.sync(spec);
  expect(view.visible).toBe(true);
});

it("closes a popped-out guest without reattaching it and tolerates destroyed contents and owners", async () => {
  const { web, owner, emit } = setup();
  await web.sync(spec);
  const [view] = fake.views;
  web.popout(item.id);
  web.close(item.id);
  expect(fake.popups[0].close).toHaveBeenCalledOnce();
  expect(owner.children.size).toBe(0);
  expect(view.webContents.close).toHaveBeenCalledOnce();
  expect(emit).toHaveBeenCalledExactlyOnceWith({ type: "popout-changed", id: item.id, poppedOut: true });

  await web.sync(spec);
  const secondView = fake.views[1];
  secondView.destroyed = true;
  owner.destroyed = true;
  expect(web.popout(item.id)).toBe(false);
  await web.action(item.id, "reload");
  await web.sync([{ ...item, id: "other" }]);
  expect(fake.views).toHaveLength(2);
  web.detach();
  expect(secondView.webContents.reload).not.toHaveBeenCalled();
  expect(secondView.webContents.close).not.toHaveBeenCalled();
});

const preview = { ...spec[0], id: "preview-one", url: `http://127.0.0.1:43210/${"a".repeat(64)}/12345678-abcd-4000-8012-123456789abc/index.html` };

it("reclaims and recreates a registered hidden HTML preview while keeping interactive guests", async () => {
  vi.useFakeTimers();
  const { web } = setup();
  const unregistered = { ...preview, id: "browser-unregistered", reclaimPolicy: "ephemeral-preview" as const };
  const code = { ...spec[0], id: "code-one", kind: "code" as const, url: "http://127.0.0.1:8080/" };
  await web.action(preview.id, "navigate-preview", preview.url);
  await web.sync([preview, spec[0], code, unregistered]);
  const [initialPreview, interactive, codeEditor, unregisteredView] = fake.views;
  await web.sync([]);
  vi.advanceTimersByTime(hiddenPreviewReclaimMs - 1);
  await web.sync([]); // Repeated hidden geometry syncs do not postpone reclaim.
  expect(interactive.webContents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true);
  expect(initialPreview.webContents.close).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(initialPreview.webContents.close).toHaveBeenCalledExactlyOnceWith({ waitForBeforeUnload: false });
  for (const view of [interactive, codeEditor, unregisteredView]) expect(view.webContents.close).not.toHaveBeenCalled();

  await web.sync([preview, spec[0]]);
  expect(interactive.webContents.loadURL).toHaveBeenCalledOnce();
  expect(fake.views).toHaveLength(5);
  expect(fake.views[4].webContents.loadURL).toHaveBeenCalledWith(preview.url);
  web.detach();
});

it("keeps ordinary navigations, explicit interactive views and previews that leave their document", async () => {
  vi.useFakeTimers();
  const { web } = setup();
  const ordinary = { ...preview, id: "ordinary", reclaimPolicy: "ephemeral-preview" as const };
  const interactive = { ...preview, id: "interactive", reclaimPolicy: "stateful-interactive" as const };
  await web.action(ordinary.id, "navigate", ordinary.url);
  await web.action(interactive.id, "navigate-preview", interactive.url);
  await web.action(preview.id, "navigate-preview", preview.url);
  await web.sync([ordinary, interactive, preview]);
  await web.sync([]);
  const linked = new URL("editor.html", preview.url).href;
  const view = fake.views[2];
  view.url = linked;
  vi.advanceTimersByTime(hiddenPreviewReclaimMs);
  for (const candidate of fake.views) expect(candidate.webContents.close).not.toHaveBeenCalled();
  view.webContents.emit("did-navigate", {}, linked);
  view.webContents.emit("did-navigate", {}, preview.url);
  view.url = preview.url;
  await web.sync([]);
  vi.advanceTimersByTime(hiddenPreviewReclaimMs);
  expect(view.webContents.close).not.toHaveBeenCalled();
});

it("disables hidden preview reclaim in both hosts when MOSHI_DISABLE_WEB_RECLAIM is set", async () => {
  vi.stubEnv("MOSHI_DISABLE_WEB_RECLAIM", "1");
  vi.useFakeTimers();
  const timeouts = vi.spyOn(globalThis, "setTimeout");
  const { web } = setup();
  const floatingOwner = new FakeWindow();
  const floatingView = new FakeView({});
  const floating = new FloatingBrowserHost({
    owner: () => floatingOwner as unknown as BrowserWindow,
    emit: vi.fn(),
    createView: () => floatingView as unknown as WebContentsView,
  });
  await web.action(preview.id, "navigate-preview", preview.url);
  await web.sync([preview]);
  await floating.sync([{ ...preview, reclaimPolicy: "ephemeral-preview" }]);
  await web.sync([]);
  floating.hide();

  expect(timeouts.mock.calls.some(([, delay]) => delay === hiddenPreviewReclaimMs)).toBe(false);
  vi.advanceTimersByTime(hiddenPreviewReclaimMs);
  for (const view of [fake.views[0], floatingView]) {
    expect(view.setVisible).toHaveBeenLastCalledWith(false);
    expect(view.webContents.close).not.toHaveBeenCalled();
  }
  web.detach();
  floating.detach();
});

it.each(["show", "popout", "dock", "navigate", "change owner", "reparent", "destroy"])(
  "ignores an already-queued hidden timeout after %s", async (transition) => {
    vi.useFakeTimers();
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    const { web, owner: originalOwner, window } = setup();
    let owner = originalOwner;
    await web.action(preview.id, "navigate-preview", preview.url);
    await web.sync([preview]);
    const view = fake.views[0];
    await web.sync([]);
    const stale = timeouts.mock.calls.find(([, ms]) => ms === hiddenPreviewReclaimMs)?.[0] as () => void;
    expect(stale).toBeTypeOf("function");
    if (transition === "show") await web.sync([preview]);
    if (transition === "popout" || transition === "dock") {
      expect(web.popout(preview.id)).toBe(true);
      expect(fake.popups[0].contentView.addChildView).toHaveBeenCalledWith(view);
      if (transition === "dock") web.dock(preview.id);
    }
    if (transition === "navigate") {
      view.webContents.emit("did-start-navigation", { url: `${preview.url}#section`, isMainFrame: true });
    }
    if (transition === "change owner" || transition === "reparent") {
      owner = new FakeWindow();
      window.mockReturnValue(owner);
    }
    if (transition === "reparent") {
      await web.sync([preview]);
      expect(owner.contentView.addChildView).toHaveBeenCalledWith(view);
      await web.sync([]);
    }
    if (transition === "destroy") {
      view.destroyed = true;
      view.webContents.emit("destroyed");
      await web.sync([preview]);
      expect(fake.views).toHaveLength(2);
    }
    stale();
    for (const candidate of fake.views) expect(candidate.webContents.close).not.toHaveBeenCalled();
    if (["dock", "navigate", "reparent"].includes(transition)) {
      vi.advanceTimersByTime(hiddenPreviewReclaimMs);
      expect(view.webContents.close).toHaveBeenCalledOnce();
    }
    web.detach();
  },
);

it("blocks a preview page redirect and keeps the same preview reclaim policy", async () => {
  vi.useFakeTimers();
  const { web } = setup();
  await web.action(preview.id, "navigate-preview", preview.url);
  await web.sync([preview]);
  const view = fake.views[0];
  await web.sync([]);
  const preventDefault = vi.fn();
  view.webContents.emit("will-redirect", { preventDefault }, spec[0].url);
  expect(preventDefault).toHaveBeenCalledOnce();
  vi.advanceTimersByTime(2 * hiddenPreviewReclaimMs);
  expect(view.webContents.close).toHaveBeenCalledOnce();
  web.detach();
});

it("keeps previews in an in-memory session and confines requests to the exact preview origin", async () => {
  const { web } = setup();
  await web.action(preview.id, "navigate-preview", preview.url);
  await web.sync([preview, ...spec]);
  const [previewView, normalView] = fake.views;
  expect(previewView.preferences.partition).toMatch(/^moshi-html-preview-/u);
  expect(normalView.preferences.partition).toMatch(/^persist:/u);
  const anotherPreview = { ...preview, id: "browser-preview-other", url: preview.url.replace("12345678-abcd", "54321678-abcd") };
  await web.sync([preview, anotherPreview, ...spec]);
  expect(fake.views[2].preferences.partition).toMatch(/^moshi-html-preview-/u);
  expect(fake.views[2].preferences.partition).not.toBe(previewView.preferences.partition);
  expect(web.getProxySession()).toBe(fake.partition);
  expect(fake.previewPartition.setPermissionCheckHandler.mock.calls[0][0](null, "clipboard-sanitized-write")).toBe(false);
  const guard = fake.previewPartition.webRequest.onBeforeRequest.mock.calls[0][0];
  const check = (url: string, cancel: boolean) => {
    const reply = vi.fn();
    guard({ url }, reply);
    expect(reply).toHaveBeenCalledExactlyOnceWith(cancel ? { cancel: true } : {});
  };
  check(new URL("assets/site.css", preview.url).href, false);
  check("data:image/png;base64,AA==", false);
  for (const url of [
    "https://example.test/", "http://example.test/", "ws://example.test/socket", "wss://example.test/",
    "ws://127.0.0.1:43210/", "http://127.0.0.1:43211/", "http://localhost:43211/",
    "http://127.0.0.1:43210.example.test/", "https://127.0.0.1:43210/", "file:///tmp/local.txt",
    preview.url.replace("12345678-abcd", "54321678-abcd"),
  ]) check(url, true);
});

it("replaces a browser view before loading a preview and uses a clean view when browsing again", async () => {
  const { web, owner } = setup();
  await web.sync(spec);
  const [first] = fake.views;
  await web.action(item.id, "navigate-preview", preview.url);
  const [, isolated] = fake.views;
  expect(first.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(item.url);
  expect(first.webContents.close).toHaveBeenCalledOnce();
  expect(isolated.webContents.loadURL).toHaveBeenCalledExactlyOnceWith(preview.url);
  expect(isolated.preferences.partition).toMatch(/^moshi-html-preview-/u);
  expect(owner.children.has(isolated)).toBe(true);
  await web.action(item.id, "navigate", "https://other.test/");
  const [, , interactive] = fake.views;
  expect(isolated.webContents.close).toHaveBeenCalledOnce();
  expect(interactive.preferences.partition).toBe(first.preferences.partition);
  expect(interactive.webContents.loadURL).toHaveBeenCalledExactlyOnceWith("https://other.test/");
});

it("evicts the oldest hidden tab, preserves navigation, and protects active and popped-out slots", async () => {
  vi.useFakeTimers();
  const owner = new FakeWindow();
  const web = new SurfaceWebHost({ owner: () => owner as unknown as BrowserWindow, emit: vi.fn(), idleTimeoutMs: 100, maxHiddenViews: 1 });
  hosts.push(web);
  const second = { ...item, id: "second" };
  const third = { ...item, id: "third" };
  await web.sync([item, second, third]);
  fake.views[0].url = "https://example.test/new";
  await web.sync([second, third]);
  await web.sync([third]);
  expect(fake.views.map((view) => view.destroyed)).toEqual([true, false, false]);
  expect(web.listTabSummaries()).toContainEqual(expect.objectContaining({ id: item.id, url: fake.views[0].url, title: "Example", visible: false }));
  expect(web.popout(second.id)).toBe(true);
  vi.advanceTimersByTime(500);
  expect(fake.views[1].destroyed || fake.views[2].destroyed).toBe(false);
  await web.sync([third, item]);
  expect(fake.views[3].webContents.loadURL).toHaveBeenCalledWith("https://example.test/new");
  await web.sync([third]);
  vi.advanceTimersByTime(99);
  await web.sync([third]);
  vi.advanceTimersByTime(1);
  expect(fake.views[3].destroyed).toBe(true);
  web.close(item.id);
  expect(web.listTabs().map(({ id }) => id)).not.toContain(item.id);
});

it("reconnects a still-warm code view and releases the server on navigation away", async () => {
  const owner = new FakeWindow();
  const code = { ...item, kind: "code" as const, url: "http://127.0.0.1:8080/" };
  const ref = { show: vi.fn(), hide: vi.fn(), needsRestore: () => true, restore: vi.fn(async () => "http://127.0.0.1:8081/") };
  const web = new SurfaceWebHost({
    owner: () => owner as unknown as BrowserWindow, emit: vi.fn(),
    bindCodeSurface: (url) => url.startsWith("http://127.0.0.1:") ? ref : undefined,
  });
  hosts.push(web);
  await web.sync([code]);
  await web.sync([]);
  await web.sync([code]);
  expect(fake.views).toHaveLength(1);
  expect(fake.views[0].url).toBe("http://127.0.0.1:8081/");
  await web.action(code.id, "navigate", "https://example.test/");
  expect(ref.hide).toHaveBeenCalledTimes(2);
  await web.sync([]);
  await web.sync([code]);
  expect(ref.restore).toHaveBeenCalledOnce();
  expect(fake.views[0].url).toBe("https://example.test/");
});

it("restores cold code slots with the new server URL and ignores late restores after close", async () => {
  vi.useFakeTimers();
  const owner = new FakeWindow();
  const code = { ...item, kind: "code" as const };
  const ref = { show: vi.fn(), hide: vi.fn(), restore: vi.fn(async () => "http://127.0.0.1:8081/") };
  const web = new SurfaceWebHost({ owner: () => owner as unknown as BrowserWindow, emit: vi.fn(), idleTimeoutMs: 10, bindCodeSurface: () => ref });
  hosts.push(web);
  await web.sync([code]);
  await web.sync([]);
  vi.advanceTimersByTime(10);
  await web.sync([code]);
  expect(fake.views[1].webContents.loadURL).toHaveBeenCalledWith("http://127.0.0.1:8081/");
  await web.sync([]);
  vi.advanceTimersByTime(10);
  const showing = web.sync([code]);
  web.close(code.id);
  await showing;
  expect(fake.views[2].webContents.loadURL).not.toHaveBeenCalled();
});
