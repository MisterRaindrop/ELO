import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  assertIsolatedPreviewPartition,
  createEphemeralPreviewPartition,
  EPHEMERAL_PREVIEW_PARTITION_PREFIX,
  isEphemeralPreviewPartition,
  isWorkspaceHtmlPreviewUrl,
  PERSISTENT_FLOATING_PARTITION,
  WebHostFacade,
  type PluginFrameHostLike,
  type WebBounds,
  type WebHostRuntimeDeps,
  type WebOwnerWindowLike,
  type WebPreferencesSpec,
  type WebSessionLike,
  type WebViewLike,
} from "./web-hosts";

const PREVIEW_TOKEN = "a".repeat(64);
const PREVIEW_LEASE = "12345678-1234-4123-8123-123456789abc";
const PREVIEW_URL = `http://127.0.0.1:41234/${PREVIEW_TOKEN}/${PREVIEW_LEASE}/index.html`;
const PREVIEW_ASSET_URL = `http://127.0.0.1:41234/${PREVIEW_TOKEN}/${PREVIEW_LEASE}/app.js`;
const OTHER_LEASE_URL = `http://127.0.0.1:41234/${PREVIEW_TOKEN}/99999999-1234-4123-8123-123456789abc/secret.html`;

interface RecordedSession {
  partition: string;
  options?: { cache?: boolean };
  session: WebSessionLike;
  clearStorageData: ReturnType<typeof vi.fn>;
  permissionCheck?: (wc: unknown, permission: string) => boolean;
  permissionRequest?: (wc: unknown, permission: string, callback: (allowed: boolean) => void) => void;
  devicePermission?: () => boolean;
  beforeRequest?: (details: { url: string }, callback: (res: { cancel?: boolean }) => void) => void;
}

class FakeWebView implements WebViewLike {
  destroyed = false;
  visible = false;
  bounds: WebBounds = { x: 0, y: 0, width: 0, height: 0 };
  url = "";
  readonly partition: string;
  readonly webContents = Object.assign(new EventEmitter(), {
    isDestroyed: () => this.destroyed,
    loadURL: vi.fn(async (url: string) => {
      this.url = url;
    }),
    getURL: () => this.url,
    getTitle: () => "Test Page",
    isLoading: () => false,
    reload: vi.fn(),
    focus: vi.fn(),
    close: vi.fn(() => {
      this.destroyed = true;
    }),
    setWindowOpenHandler: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    capturePage: vi.fn(async () => ({ toDataURL: () => "data:image/png;base64,FAKEPNG" })),
    executeJavaScript: vi.fn(async () => ({
      url: this.url,
      selector: "#hero",
      tagName: "section",
      textSnippet: "Hello Autopilot",
      outerHtml: "<section id=\"hero\">Hello Autopilot</section>",
      computedStyles: { display: "block" },
      boundingBox: { x: 10, y: 20, width: 300, height: 120 },
    })),
    navigationHistory: {
      canGoBack: () => false,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
  });

  constructor(readonly preferences: WebPreferencesSpec) {
    this.partition = preferences.partition;
  }

  setBounds = vi.fn((next: WebBounds) => {
    this.bounds = next;
  });
  getBounds(): WebBounds {
    return this.bounds;
  }
  setVisible = vi.fn((visible: boolean) => {
    this.visible = visible;
  });
}

function createMockRuntime() {
  const sessions = new Map<string, RecordedSession>();
  const views: FakeWebView[] = [];
  const applyProxy = vi.fn(async () => undefined);

  const deps: WebHostRuntimeDeps = {
    fromPartition: vi.fn((partition: string, options?: { cache?: boolean }) => {
      const existing = sessions.get(partition);
      if (existing) return existing.session;
      const clearStorageData = vi.fn(async () => undefined);
      const recorded: RecordedSession = {
        partition,
        options,
        clearStorageData,
        session: {
          setPermissionCheckHandler(handler) {
            recorded.permissionCheck = handler;
          },
          setPermissionRequestHandler(handler) {
            recorded.permissionRequest = handler;
          },
          setDevicePermissionHandler(handler) {
            recorded.devicePermission = handler;
          },
          on: vi.fn(),
          clearStorageData,
          webRequest: {
            onBeforeRequest(listener) {
              recorded.beforeRequest = listener;
            },
          },
        },
      };
      sessions.set(partition, recorded);
      return recorded.session;
    }),
    createWebView: vi.fn((preferences: WebPreferencesSpec) => {
      const view = new FakeWebView(preferences);
      views.push(view);
      return view;
    }),
    applyProxy,
    getProxyReadiness: () => true,
  };

  const owner: WebOwnerWindowLike = {
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 1200, height: 800 }),
    webContents: { getZoomFactor: () => 1 },
    contentView: {
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    },
  };

  const pluginFrames: PluginFrameHostLike = {
    prepare: vi.fn(async (key: string) => ({ frameKey: `fk-${key}`, partition: `moshi-plugin-frame-fk-${key}` })),
    installAttachGate: vi.fn(),
    closeGuests: vi.fn(),
    dispose: vi.fn(),
  };

  return { deps, owner, sessions, views, applyProxy, pluginFrames };
}

function checkRequestAllowed(
  beforeRequest: RecordedSession["beforeRequest"],
  url: string,
): boolean {
  let result: { cancel?: boolean } = {};
  beforeRequest!({ url }, (response) => {
    result = response;
  });
  return result.cancel !== true;
}

describe("WebHostFacade & HTML Preview Session Partition Isolation", () => {
  it("enforces strict ephemeral preview partition invariants", () => {
    const partition = createEphemeralPreviewPartition("surface:preview-1");
    expect(partition.startsWith(EPHEMERAL_PREVIEW_PARTITION_PREFIX)).toBe(true);
    expect(partition.startsWith("persist:")).toBe(false);
    expect(isEphemeralPreviewPartition(partition)).toBe(true);
    expect(() => assertIsolatedPreviewPartition(partition)).not.toThrow();

    expect(() => assertIsolatedPreviewPartition("persist:moshi-floating-browser-v1")).toThrow(/MUST NOT use a persistent/u);
    expect(() => assertIsolatedPreviewPartition("persist:elo-preview-ephemeral:123")).toThrow(/MUST NOT use a persistent/u);
    expect(() => assertIsolatedPreviewPartition(PERSISTENT_FLOATING_PARTITION)).toThrow(/MUST NOT use a persistent/u);
    expect(() => assertIsolatedPreviewPartition("custom-unverified-partition")).toThrow(/must use an/u);
    expect(isWorkspaceHtmlPreviewUrl(PREVIEW_URL)).toBe(true);
    expect(isWorkspaceHtmlPreviewUrl("https://example.com/index.html")).toBe(false);
  });

  it("isolates workspace HTML previews in ephemeral non-persistent partitions with restricted network policy", async () => {
    const { deps, owner, sessions, views, applyProxy } = createMockRuntime();
    const facade = new WebHostFacade({ owner: () => owner, deps });

    await facade.syncSurface([
      { id: "editor-surface", url: "https://docs.example.com", bounds: { x: 0, y: 0, width: 600, height: 600 } },
      { id: "html-preview", url: PREVIEW_URL, bounds: { x: 600, y: 0, width: 600, height: 600 } },
    ]);

    const editorInfo = facade.getGuestInfo("surface", "editor-surface")!;
    const previewInfo = facade.getGuestInfo("surface", "html-preview")!;

    // Persistent surface vs ephemeral preview MUST NEVER share partition
    expect(editorInfo.partition.startsWith("persist:")).toBe(true);
    expect(previewInfo.partition.startsWith(EPHEMERAL_PREVIEW_PARTITION_PREFIX)).toBe(true);
    expect(previewInfo.partition.startsWith("persist:")).toBe(false);
    expect(previewInfo.partition).not.toBe(editorInfo.partition);
    expect(previewInfo.trustZone).toBe("preview-ephemeral");

    // Ephemeral preview session MUST disable disk cache and deny all permissions + external network
    const previewRec = sessions.get(previewInfo.partition)!;
    expect(previewRec.options).toEqual({ cache: false });
    expect(previewRec.permissionCheck?.(null, "clipboard-sanitized-write")).toBe(false);
    expect(previewRec.devicePermission?.()).toBe(false);
    expect(checkRequestAllowed(previewRec.beforeRequest, PREVIEW_ASSET_URL)).toBe(true);
    expect(checkRequestAllowed(previewRec.beforeRequest, "data:image/png;base64,abc")).toBe(true);
    expect(checkRequestAllowed(previewRec.beforeRequest, "https://evil.example/exfil")).toBe(false);
    expect(checkRequestAllowed(previewRec.beforeRequest, OTHER_LEASE_URL)).toBe(false);

    // Persistent surface session MUST block preview lease URLs from ever loading inside it
    const editorRec = sessions.get(editorInfo.partition)!;
    expect(checkRequestAllowed(editorRec.beforeRequest, "https://docs.example.com/api")).toBe(true);
    expect(checkRequestAllowed(editorRec.beforeRequest, PREVIEW_URL)).toBe(false);

    // Proxy updates propagate ONLY to persistent sessions, NEVER to ephemeral preview sessions
    applyProxy.mockClear();
    await facade.setProxy({ httpProxyUrl: "http://127.0.0.1:8080" });
    expect(applyProxy).toHaveBeenCalledTimes(1);
    expect(applyProxy).toHaveBeenCalledWith(editorRec.session, { httpProxyUrl: "http://127.0.0.1:8080" });

    // Preview view enforces WebRTC non-proxied UDP disabling and hardened preferences
    const previewView = views.find((v) => v.partition === previewInfo.partition)!;
    expect(previewView.webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith("disable_non_proxied_udp");
    expect(previewView.preferences.sandbox).toBe(true);
    expect(previewView.preferences.nodeIntegration).toBe(false);
    expect(previewView.preferences.contextIsolation).toBe(true);
  });

  it("CRITICAL AUDIT FIX: floating browser previews also use ephemeral isolated partitions and replace views across trust boundaries", async () => {
    const { deps, owner, sessions, views } = createMockRuntime();
    const facade = new WebHostFacade({ owner: () => owner, deps });

    await facade.syncFloating([
      {
        id: "tab-normal",
        url: "https://example.com",
        bounds: { x: 0, y: 0, width: 400, height: 400 },
      },
      {
        id: "tab-preview",
        url: PREVIEW_URL,
        bounds: { x: 400, y: 0, width: 400, height: 400 },
        reclaimPolicy: "ephemeral-preview",
      },
    ]);

    const normalTab = facade.getGuestInfo("floating", "tab-normal")!;
    const previewTab = facade.getGuestInfo("floating", "tab-preview")!;

    expect(normalTab.partition).toBe(PERSISTENT_FLOATING_PARTITION);
    expect(previewTab.partition.startsWith(EPHEMERAL_PREVIEW_PARTITION_PREFIX)).toBe(true);
    expect(previewTab.partition).not.toBe(PERSISTENT_FLOATING_PARTITION);
    expect(sessions.get(previewTab.partition)?.options).toEqual({ cache: false });

    // Navigating the preview tab to a normal external site MUST destroy the ephemeral view and allocate a persistent view
    const oldPreviewView = views.find((v) => v.partition === previewTab.partition)!;
    await facade.action("floating", "tab-preview", "navigate", "https://github.com");

    expect(oldPreviewView.webContents.close).toHaveBeenCalledTimes(1);
    const updatedTab = facade.getGuestInfo("floating", "tab-preview")!;
    expect(updatedTab.trustZone).toBe("floating-persistent");
    expect(updatedTab.partition).toBe(PERSISTENT_FLOATING_PARTITION);
  });

  it("routes ShellServices browserRequest calls and disposes all hosts cleanly", async () => {
    const { deps, owner, pluginFrames } = createMockRuntime();
    const facade = new WebHostFacade({ owner: () => owner, deps, pluginFrames });
    const signal = new AbortController().signal;

    const prepared = await facade.handleBrowserRequest(
      { action: "plugin-frame.prepare", params: { pluginKey: "acme.charts" } },
      signal,
    );
    expect(prepared).toEqual({ frameKey: "fk-acme.charts", partition: "moshi-plugin-frame-fk-acme.charts" });

    await facade.handleBrowserRequest(
      {
        action: "surface.sync",
        params: {
          specs: [{ id: "s1", url: "https://example.org", bounds: { x: 0, y: 0, width: 500, height: 400 } }],
        },
      },
      signal,
    );
    expect(facade.getGuestInfo("surface", "s1")?.url).toBe("https://example.org/");

    facade.dispose();
    expect(facade.getGuestInfo("surface", "s1")).toBeNull();
    expect(pluginFrames.dispose).toHaveBeenCalledTimes(1);
  });

  it("P2-8: generates unique UUID ephemeral partitions on reopen and calls clearStorageData on close and view replacement", async () => {
    const p1 = createEphemeralPreviewPartition("surface:same-id");
    const p2 = createEphemeralPreviewPartition("surface:same-id");
    expect(p1).not.toBe(p2);
    expect(p1).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);
    expect(p2).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu);

    const { deps, owner, sessions } = createMockRuntime();
    const facade = new WebHostFacade({ owner: () => owner, deps });

    // Open preview -> close -> reopen exact same URL: partition MUST differ and prior storage MUST be cleared
    await facade.syncSurface([
      { id: "html-preview", url: PREVIEW_URL, bounds: { x: 0, y: 0, width: 500, height: 500 } },
    ]);
    const firstPartition = facade.getGuestInfo("surface", "html-preview")!.partition;
    const firstSession = sessions.get(firstPartition)!;

    facade.close("surface", "html-preview");
    expect(firstSession.clearStorageData).toHaveBeenCalledTimes(1);

    await facade.syncSurface([
      { id: "html-preview", url: PREVIEW_URL, bounds: { x: 0, y: 0, width: 500, height: 500 } },
    ]);
    const secondPartition = facade.getGuestInfo("surface", "html-preview")!.partition;
    const secondSession = sessions.get(secondPartition)!;
    expect(secondPartition).not.toBe(firstPartition);

    // Replace view across trust boundary (ephemeral preview -> persistent URL): clears storage on replaced preview session
    await facade.action("surface", "html-preview", "navigate", "https://example.com");
    expect(secondSession.clearStorageData).toHaveBeenCalledTimes(1);
    expect(facade.getGuestInfo("surface", "html-preview")?.trustZone).toBe("surface-persistent");

    facade.dispose();
  });

  it("P2-13: handles Autopilot open, inspect, screenshot, and close browserRequest actions cleanly", async () => {
    const { deps, owner, views } = createMockRuntime();
    const facade = new WebHostFacade({ owner: () => owner, deps });
    const signal = new AbortController().signal;

    // Invalid open URL fails cleanly
    await expect(
      facade.handleBrowserRequest({ action: "open", params: { runId: "run-1", url: "file:///etc/passwd" } }, signal),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

    // Open
    const openRes = (await facade.handleBrowserRequest(
      { action: "open", params: { runId: "run-1", requestId: "req-1", url: "https://app.example.test/dashboard" } },
      signal,
    )) as { ok: boolean; result: { id: string; url: string; runId: string } };
    expect(openRes.ok).toBe(true);
    expect(openRes.result).toMatchObject({
      runId: "run-1",
      id: "autopilot:run-1",
      url: "https://app.example.test/dashboard",
    });
    expect(facade.getGuestInfo("floating", "autopilot:run-1")?.visible).toBe(true);

    // Inspect
    const inspectRes = (await facade.handleBrowserRequest(
      { action: "inspect", params: { runId: "run-1", requestId: "req-2", selector: "#hero" } },
      signal,
    )) as { ok: boolean; result: Record<string, unknown> };
    expect(inspectRes.ok).toBe(true);
    expect(inspectRes.result).toMatchObject({
      url: "https://app.example.test/dashboard",
      selector: "#hero",
      tagName: "section",
      textSnippet: "Hello Autopilot",
    });
    expect(typeof inspectRes.result.capturedAt).toBe("string");

    // Screenshot
    const shotRes = (await facade.handleBrowserRequest(
      { action: "screenshot", params: { runId: "run-1", requestId: "req-3" } },
      signal,
    )) as { ok: boolean; result: Record<string, unknown> };
    expect(shotRes.ok).toBe(true);
    expect(shotRes.result).toMatchObject({
      runId: "run-1",
      id: "autopilot:run-1",
      url: "https://app.example.test/dashboard",
      screenshotDataUrl: "data:image/png;base64,FAKEPNG",
    });
    expect(views[0]!.webContents.capturePage).toHaveBeenCalledTimes(1);

    // Close
    const closeRes = (await facade.handleBrowserRequest(
      { action: "close", params: { runId: "run-1", requestId: "req-4" } },
      signal,
    )) as { ok: boolean; result: Record<string, unknown> };
    expect(closeRes).toEqual({
      ok: true,
      result: { runId: "run-1", id: "autopilot:run-1", closed: true },
    });
    expect(facade.getGuestInfo("floating", "autopilot:run-1")).toBeNull();

    // Inspect/screenshot on closed session returns NOT_FOUND
    await expect(
      facade.handleBrowserRequest({ action: "screenshot", params: { runId: "run-1" } }, signal),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
