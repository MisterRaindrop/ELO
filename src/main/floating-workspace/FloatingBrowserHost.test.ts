import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("electron", () => ({ WebContentsView: function () { return viewFixture(); }, session: { fromPartition: vi.fn() } }));
import { FloatingBrowserHost, floatingBrowserPreferences } from "./FloatingBrowserHost";
import { hiddenPreviewReclaimMs } from "../surface-workbench/SurfaceWebHost";
import { session, type BrowserWindow, type Session, type WebContentsView } from "electron";

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function windowFixture() {
  return Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    getContentBounds: () => ({ width: 1000, height: 800 }),
    webContents: { getZoomFactor: () => 1 },
  });
}

function viewFixture() {
  let url = "";
  const contents = Object.assign(new EventEmitter(), { loadURL: vi.fn(async (target: string) => { url = target; }), reload: vi.fn(), isDestroyed: () => false, close: vi.fn(), setWindowOpenHandler: vi.fn(), setBackgroundThrottling: vi.fn(), getURL: () => url, getTitle: () => "Example", navigationHistory: { canGoBack: () => true, canGoForward: () => true, goBack: vi.fn(), goForward: vi.fn() }, isLoading: () => false });
  return { webContents: contents, setBounds: vi.fn(), setVisible: vi.fn() };
}

describe("floating browser isolation and lifecycle", () => {
  it("pins sandboxed preferences with no app preload or node, and a separate partition", () => {
    expect(floatingBrowserPreferences).toMatchObject({ partition: "persist:moshi-floating-browser-v1", sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, webSecurity: true });
    expect(floatingBrowserPreferences).not.toHaveProperty("preload");
  });
  it("releases the shared session after its last tab and reopens with a single download guard", async () => {
    const partition = Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), setDevicePermissionHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() }, setProxy: vi.fn(async () => undefined),
    });
    vi.mocked(session.fromPartition).mockReturnValue(partition as unknown as Session);
    const owner = windowFixture();
    const host = new FloatingBrowserHost({ owner: () => owner as unknown as BrowserWindow, emit: vi.fn() });
    const tab = { id: "one", url: "https://example.test/", bounds: { x: 0, y: 0, width: 300, height: 200 } };
    await host.sync([tab, { ...tab, id: "two" }]);
    host.closeTab("one");
    expect(host.getProxySession()).toBe(partition);
    host.closeTab("two");
    expect(host.getProxySession()).toBeNull();
    await host.sync([tab]);
    expect(host.getProxySession()).toBe(partition);
    expect(partition.listenerCount("will-download")).toBe(1);
    host.detach();
  });
  it("hides without destroying, denies unsafe navigation/popups, and forwards panel shortcuts", async () => {
    const view = viewFixture();
    const contents = view.webContents;
    const owner = windowFixture();
    const emit = vi.fn();
    const host = new FloatingBrowserHost({ owner: () => owner as unknown as BrowserWindow, emit, createView: () => view as unknown as WebContentsView });
    await host.sync([{ id: "one", url: "https://example.test/", bounds: { x: 100, y: 100, width: 500, height: 400 } }]);
    host.hide(); expect(view.setVisible).toHaveBeenLastCalledWith(false); expect(contents.close).not.toHaveBeenCalled();
    expect(contents.setBackgroundThrottling).toHaveBeenCalledExactlyOnceWith(true);
    const preventDefault = vi.fn(); contents.emit("will-navigate", { preventDefault }, "file:///etc/passwd"); expect(preventDefault).toHaveBeenCalled();
    const popup = contents.setWindowOpenHandler.mock.calls[0][0] as (details: unknown) => unknown; expect(popup({ url: "https://example.test/" })).toEqual({ action: "deny" });
    contents.emit("before-input-event", { preventDefault }, { type: "keyDown", code: "KeyT", meta: process.platform === "darwin", control: process.platform !== "darwin", alt: false, shift: false });
    expect(emit).toHaveBeenCalledWith({ type: "shortcut", id: "one", action: "terminal" });
    await host.action("one", "navigate", "https://second.test/"); expect(contents.loadURL).toHaveBeenLastCalledWith("https://second.test/");
    await host.action("one", "back"); await host.action("one", "forward"); await host.action("one", "reload");
    expect(contents.navigationHistory.goBack).toHaveBeenCalled(); expect(contents.navigationHistory.goForward).toHaveBeenCalled(); expect(contents.reload).toHaveBeenCalled();
    await expect(host.action("one", "navigate", "javascript:alert(1)")).rejects.toThrow();
    host.closeTab("one"); expect(contents.close).toHaveBeenCalled();
  });

  it("reclaims only explicitly classified local previews and protects a view reparented and hidden again", async () => {
    vi.useFakeTimers();
    const timeouts = vi.spyOn(globalThis, "setTimeout");
    let owner = windowFixture();
    const views: ReturnType<typeof viewFixture>[] = [];
    const host = new FloatingBrowserHost({
      owner: () => owner as unknown as BrowserWindow,
      emit: vi.fn(),
      createView: () => {
        const view = viewFixture();
        views.push(view);
        return view as unknown as WebContentsView;
      },
    });
    const bounds = { x: 0, y: 0, width: 400, height: 300 };
    const url = `http://127.0.0.1:43210/${"b".repeat(64)}/12345678-abcd-4000-8012-123456789abc/index.html`;
    const preview = { id: "preview", url, bounds, reclaimPolicy: "ephemeral-preview" as const };
    const unmarked = { id: "unmarked", url, bounds };
    const interactive = { ...preview, id: "interactive", url: "http://127.0.0.1:8080/login" };
    await host.sync([preview, unmarked, interactive]);
    host.hide();
    const stale = timeouts.mock.calls.find(([, ms]) => ms === hiddenPreviewReclaimMs)?.[0] as () => void;
    expect(stale).toBeTypeOf("function");
    const previousOwner = owner;
    owner = windowFixture();
    await host.sync([preview]);
    expect(previousOwner.contentView.removeChildView).toHaveBeenCalledWith(views[0]);
    expect(owner.contentView.addChildView).toHaveBeenCalledWith(views[0]);
    host.hide();
    stale();
    expect(views[0].webContents.close).not.toHaveBeenCalled();
    vi.advanceTimersByTime(hiddenPreviewReclaimMs);
    expect(views[0].webContents.close).toHaveBeenCalledOnce();
    expect(views[1].webContents.close).not.toHaveBeenCalled();
    expect(views[2].webContents.close).not.toHaveBeenCalled();

    await host.sync([preview]);
    expect(views).toHaveLength(4);
    expect(views[3].webContents.loadURL).toHaveBeenCalledWith(url);
    host.hide();
    views[3].webContents.emit("did-start-navigation", { isMainFrame: true, url: interactive.url });
    vi.advanceTimersByTime(hiddenPreviewReclaimMs);
    expect(views[3].webContents.close).not.toHaveBeenCalled();
    // The page may have committed a new URL before its navigation event is delivered.
    await host.sync([{ ...preview, id: "late-navigation" }]);
    host.hide();
    await views[4].webContents.loadURL(interactive.url);
    vi.advanceTimersByTime(hiddenPreviewReclaimMs);
    expect(views[4].webContents.close).not.toHaveBeenCalled();
    host.detach();
  });
});

it("caps hidden views, keeps the latest URL through idle reclaim and forgets closed slots", async () => {
  vi.useFakeTimers();
  const owner = windowFixture();
  const views: ReturnType<typeof viewFixture>[] = [];
  const host = new FloatingBrowserHost({
    owner: () => owner as unknown as BrowserWindow, emit: vi.fn(), idleTimeoutMs: 50, maxHiddenViews: 1,
    createView: () => {
      const view = viewFixture();
      views.push(view);
      return view as unknown as WebContentsView;
    },
  });
  const tab = { id: "one", url: "https://example.test/", bounds: { x: 0, y: 0, width: 300, height: 200 } };
  await host.sync([tab, { ...tab, id: "two" }]);
  await host.action("one", "navigate", "https://second.test/");
  host.hide();
  expect(views[0].webContents.close).toHaveBeenCalledOnce();
  expect(views[1].webContents.close).not.toHaveBeenCalled();
  await host.sync([tab]);
  expect(views[2].webContents.loadURL).toHaveBeenCalledWith("https://second.test/");
  vi.advanceTimersByTime(50);
  expect(views[1].webContents.close).toHaveBeenCalledOnce();
  expect(views[2].webContents.close).not.toHaveBeenCalled();
  host.hide();
  vi.advanceTimersByTime(50);
  expect(views[2].webContents.close).toHaveBeenCalledOnce();
  host.closeTab("one");
  await host.sync([tab]);
  expect(views[3].webContents.loadURL).toHaveBeenCalledWith(tab.url);
  host.detach();
});
