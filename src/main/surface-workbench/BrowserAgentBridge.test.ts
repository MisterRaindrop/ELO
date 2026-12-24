import { EventEmitter } from "node:events";
import type { Session, WebContents } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  browserProfilePartition,
  formatAnnotatedScreenshotPrompt,
  formatBrowserDiagnosticsForPrompt,
  formatCaptureForPrompt,
  normalizeBrowserProfileId,
} from "../../shared/browser-agent-loop";
import type { SurfaceWorkbenchEvent } from "../../shared/surface-workbench";
import {
  BrowserAgentBridge,
  clampCaptureRect,
  MAX_DIAGNOSTIC_ENTRIES,
  MOSHI_PICK_CANCEL,
  MOSHI_PICK_PREFIX,
  parseNetscapeCookies,
  PICKER_INSTALL_SCRIPT,
} from "./BrowserAgentBridge";

const fakeElectron = vi.hoisted(() => {
  const sessions = new Map<string, FakeSession>();
  class FakeSession {
    errorHandlers: Array<(details: Record<string, unknown>) => void> = [];
    completedHandlers: Array<(details: Record<string, unknown>) => void> = [];
    webRequest = {
      onErrorOccurred: vi.fn((cb: (details: Record<string, unknown>) => void) => {
        this.errorHandlers = [cb];
      }),
      onCompleted: vi.fn((cb: (details: Record<string, unknown>) => void) => {
        this.completedHandlers = [cb];
      }),
    };
    cookies = {
      set: vi.fn(async () => undefined),
      get: vi.fn(async () => [
        { name: "sid", domain: ".example.test", path: "/", secure: true },
        { name: "pref", domain: "localhost", path: "/app", secure: false },
      ]),
      remove: vi.fn(async () => undefined),
    };
    clearStorageData = vi.fn(async () => undefined);
  }
  return {
    sessions,
    FakeSession,
    fromPartition: vi.fn((partition: string) => {
      let existing = sessions.get(partition);
      if (!existing) {
        existing = new FakeSession();
        sessions.set(partition, existing);
      }
      return existing;
    }),
  };
});

vi.mock("electron", () => ({
  session: {
    fromPartition: fakeElectron.fromPartition,
  },
}));

function createFakeWebContents(id: number, pngDataUrl = "data:image/png;base64,QUFB") {
  let destroyed = false;
  let devToolsOpen = false;
  const emitter = new EventEmitter();
  const wc = Object.assign(emitter, {
    id,
    isDestroyed: vi.fn(() => destroyed),
    isDevToolsOpened: vi.fn(() => devToolsOpen),
    openDevTools: vi.fn(() => {
      devToolsOpen = true;
    }),
    closeDevTools: vi.fn(() => {
      devToolsOpen = false;
    }),
    executeJavaScript: vi.fn(async () => undefined),
    capturePage: vi.fn(async (rect?: { width: number; height: number }) => ({
      toDataURL: () => pngDataUrl,
      getSize: () => ({ width: rect?.width ?? 1280, height: rect?.height ?? 720 }),
    })),
    destroyNow: () => {
      destroyed = true;
    },
  });
  return wc;
}

describe("BrowserAgentBridge", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fakeElectron.sessions.clear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("validates profile IDs and builds profile-scoped partitions", () => {
    expect(normalizeBrowserProfileId(undefined)).toBe("default");
    expect(normalizeBrowserProfileId("  ")).toBe("default");
    expect(normalizeBrowserProfileId("staging_1.0-us")).toBe("staging_1.0-us");
    expect(browserProfilePartition("work")).toBe("persist:moshi-surface-profile-work");
    expect(() => normalizeBrowserProfileId("../escape")).toThrow(/Invalid browser profile ID/u);
    expect(() => normalizeBrowserProfileId("bad profile")).toThrow(/Invalid browser profile ID/u);
  });

  it("caps console & network ring buffers at 200 and emits debounced diagnostics summaries", () => {
    vi.useFakeTimers();
    const emit = vi.fn<(event: SurfaceWorkbenchEvent) => void>();
    const bridge = new BrowserAgentBridge(emit);
    const wc = createFakeWebContents(101);
    const sess = fakeElectron.fromPartition(browserProfilePartition("default"));
    bridge.attachSession(sess as unknown as Session);
    bridge.attachGuest("tab-1", wc as unknown as WebContents, () => "http://127.0.0.1:5173/");

    for (let i = 0; i < MAX_DIAGNOSTIC_ENTRIES + 25; i += 1) {
      wc.emit("console-message", {
        level: i % 2 === 0 ? "error" : "warning",
        message: `msg-${i}`,
        sourceId: "http://127.0.0.1:5173/app.js",
        lineNumber: i + 1,
      });
    }

    expect(emit).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenLastCalledWith({
      type: "web-diagnostics-summary",
      id: "tab-1",
      consoleErrorCount: 100,
      consoleWarningCount: 100,
      networkErrorCount: 0,
    });

    const diag = bridge.getDiagnostics("tab-1");
    expect(diag.consoleEntries).toHaveLength(MAX_DIAGNOSTIC_ENTRIES);
    expect(diag.consoleEntries[0].message).toBe("msg-25");
    expect(diag.consoleEntries.at(-1)?.message).toBe("msg-224");

    const onlyErrors = bridge.getDiagnostics("tab-1", { levels: ["error"], limit: 5 });
    expect(onlyErrors.consoleEntries).toHaveLength(5);
    expect(onlyErrors.consoleEntries.every((e) => e.level === "error")).toBe(true);

    bridge.clearDiagnostics("tab-1");
    expect(bridge.getDiagnostics("tab-1").consoleEntries).toHaveLength(0);
    expect(emit).toHaveBeenLastCalledWith({
      type: "web-diagnostics-summary",
      id: "tab-1",
      consoleErrorCount: 0,
      consoleWarningCount: 0,
      networkErrorCount: 0,
    });
    bridge.dispose();
  });

  it("filters Electron internal dev CSP warnings while keeping genuine site warnings", () => {
    vi.useFakeTimers();
    const emit = vi.fn<(event: SurfaceWorkbenchEvent) => void>();
    const bridge = new BrowserAgentBridge(emit);
    const wc = createFakeWebContents(102);
    bridge.attachGuest("tab-csp", wc as unknown as WebContents, () => "https://example.com/");

    wc.emit("console-message", {
      level: "warning",
      message:
        '%cElectron Security Warning (Insecure Content-Security-Policy) font-weight: bold; This renderer process has either no Content Security Policy set or a policy with "unsafe-eval" enabled.',
      sourceId: "node:electron/js2c/sandbox_bundle",
      lineNumber: 2,
    });
    wc.emit("console-message", {
      level: "warning",
      message: "Site warning mentioning Electron Security Warning (Insecure Content-Security-Policy)",
      sourceId: "https://example.com/app.js",
      lineNumber: 10,
    });

    vi.advanceTimersByTime(100);
    const diag = bridge.getDiagnostics("tab-csp");
    expect(diag.consoleEntries).toHaveLength(1);
    expect(diag.consoleEntries[0].sourceId).toBe("https://example.com/app.js");
    expect(diag.consoleWarningCount).toBe(1);
    bridge.dispose();
  });

  it("routes shared-session webRequest errors to the owning tab without clobbering listeners", () => {
    vi.useFakeTimers();
    const emit = vi.fn<(event: SurfaceWorkbenchEvent) => void>();
    const bridge = new BrowserAgentBridge(emit);
    const sess = fakeElectron.fromPartition(browserProfilePartition("default"));
    // Attaching the same session multiple times must register only one dispatcher.
    bridge.attachSession(sess as unknown as Session);
    bridge.attachSession(sess as unknown as Session);
    expect(sess.webRequest.onErrorOccurred).toHaveBeenCalledOnce();
    expect(sess.webRequest.onCompleted).toHaveBeenCalledOnce();

    const wcA = createFakeWebContents(11);
    const wcB = createFakeWebContents(22);
    bridge.attachGuest("tab-a", wcA as unknown as WebContents, () => "http://localhost:3000/a");
    bridge.attachGuest("tab-b", wcB as unknown as WebContents, () => "http://localhost:3000/b");

    // ERR_ABORTED is ignored
    sess.errorHandlers[0]({
      webContentsId: 11,
      url: "http://localhost:3000/cancelled",
      method: "GET",
      error: "net::ERR_ABORTED",
    });
    // Real network error routed to tab-a
    sess.errorHandlers[0]({
      webContentsId: 11,
      url: "http://localhost:3000/api/fail",
      method: "POST",
      resourceType: "xhr",
      error: "net::ERR_CONNECTION_REFUSED",
    });
    // HTTP 200 ignored, HTTP 500 routed to tab-b
    sess.completedHandlers[0]({
      webContentsId: 22,
      url: "http://localhost:3000/api/ok",
      method: "GET",
      statusCode: 200,
    });
    sess.completedHandlers[0]({
      webContentsId: 22,
      url: "http://localhost:3000/api/boom",
      method: "GET",
      resourceType: "fetch",
      statusCode: 500,
    });

    vi.advanceTimersByTime(100);
    const diagA = bridge.getDiagnostics("tab-a");
    const diagB = bridge.getDiagnostics("tab-b");
    expect(diagA.networkErrors).toHaveLength(1);
    expect(diagA.networkErrors[0]).toMatchObject({
      url: "http://localhost:3000/api/fail",
      method: "POST",
      error: "net::ERR_CONNECTION_REFUSED",
    });
    expect(diagB.networkErrors).toHaveLength(1);
    expect(diagB.networkErrors[0]).toMatchObject({
      url: "http://localhost:3000/api/boom",
      statusCode: 500,
    });
    bridge.dispose();
  });

  it("toggles detached DevTools and captures direct screenshots", async () => {
    const emit = vi.fn<(event: SurfaceWorkbenchEvent) => void>();
    const bridge = new BrowserAgentBridge(emit);
    const wc = createFakeWebContents(33, "data:image/png;base64,QkJC");
    bridge.attachGuest("tab-dev", wc as unknown as WebContents, () => "http://127.0.0.1:4173/");

    expect(bridge.toggleDevTools("tab-dev")).toEqual({ open: true });
    expect(wc.openDevTools).toHaveBeenCalledWith({ mode: "detach" });
    expect(bridge.toggleDevTools("tab-dev")).toEqual({ open: false });
    expect(wc.closeDevTools).toHaveBeenCalledOnce();

    const shot = await bridge.captureScreenshot("tab-dev", { x: 10.4, y: 20.6, width: 200, height: 100 });
    expect(wc.capturePage).toHaveBeenCalledWith({ x: 10, y: 20, width: 201, height: 101 });
    expect(shot).toEqual({
      dataUrl: "data:image/png;base64,QkJC",
      width: 201,
      height: 101,
      url: "http://127.0.0.1:4173/",
    });

    await expect(bridge.captureScreenshot("missing")).rejects.toThrow(/not found/u);
    bridge.dispose();
  });

  it("injects native element picker, handles __MOSHI_PICK__ with cropped screenshot, and hides pick logs from console buffer", async () => {
    const emit = vi.fn<(event: SurfaceWorkbenchEvent) => void>();
    const bridge = new BrowserAgentBridge(emit);
    const wc = createFakeWebContents(44, "data:image/png;base64,Q1JPUA==");
    bridge.attachGuest("tab-pick", wc as unknown as WebContents, () => "http://127.0.0.1:5173/home");

    await expect(bridge.setInspectMode("tab-pick", true)).resolves.toEqual({ enabled: true });
    expect(wc.executeJavaScript).toHaveBeenCalledWith(PICKER_INSTALL_SCRIPT, true);

    const payload = {
      url: "http://127.0.0.1:5173/home",
      selector: "#hero > button.cta",
      tagName: "BUTTON",
      textSnippet: "Launch",
      outerHtml: `<button class="cta">${"x".repeat(5000)}</button>`,
      computedStyles: { color: "rgb(255, 255, 255)", padding: "8px 16px" },
      boundingBox: { x: 40, y: 80, width: 120, height: 40 },
      viewport: { width: 1000, height: 700 },
    };

    wc.emit("console-message", {
      level: "debug",
      message: `${MOSHI_PICK_PREFIX}${JSON.stringify(payload)}`,
    });

    await vi.waitFor(() => {
      expect(emit).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "web-element-picked",
          id: "tab-pick",
        }),
      );
    });

    // Cropped screenshot includes 8px padding clamped to viewport
    expect(wc.capturePage).toHaveBeenCalledWith({ x: 32, y: 72, width: 136, height: 56 });
    const captured = bridge.getLastCapture("tab-pick");
    expect(captured).not.toBeNull();
    expect(captured?.selector).toBe("#hero > button.cta");
    expect(captured?.tagName).toBe("button");
    expect(captured?.outerHtml.length).toBeLessThanOrEqual(4096);
    expect(captured?.screenshotDataUrl).toBe("data:image/png;base64,Q1JPUA==");
    expect(bridge.getLastCapture()).toEqual(captured);

    // Cancel message and pick messages must not pollute console buffer
    wc.emit("console-message", { level: "debug", message: MOSHI_PICK_CANCEL });
    expect(bridge.getDiagnostics("tab-pick").consoleEntries).toHaveLength(0);

    await expect(bridge.setInspectMode("tab-pick", false)).resolves.toEqual({ enabled: false });
    bridge.dispose();
  });

  it("parses Netscape cookies.txt, imports JSON/Netscape cookies, and clears profile cookies", async () => {
    const netscape = [
      "# Netscape HTTP Cookie File",
      ".example.test\tTRUE\t/\tTRUE\t1900000000\tsession\tabc123",
      "#HttpOnly_api.example.test\tFALSE\t/v1\tFALSE\t0\ttoken\txyz",
    ].join("\n");

    const parsed = parseNetscapeCookies(netscape);
    expect(parsed).toEqual([
      {
        url: "https://example.test/",
        name: "session",
        value: "abc123",
        domain: ".example.test",
        path: "/",
        secure: true,
        httpOnly: false,
        expirationDate: 1900000000,
      },
      {
        url: "http://api.example.test/v1",
        name: "token",
        value: "xyz",
        path: "/v1",
        secure: false,
        httpOnly: true,
      },
    ]);

    const bridge = new BrowserAgentBridge(vi.fn());
    const result = await bridge.importCookies({
      profileId: "staging",
      cookies: [{ name: "theme", value: "dark", domain: "localhost", path: "/" }],
      netscapeText: netscape,
    });
    expect(result).toEqual({ imported: 3, failed: 0, errors: [] });

    const sess = fakeElectron.sessions.get("persist:moshi-surface-profile-staging")!;
    expect(sess.cookies.set).toHaveBeenCalledTimes(3);
    expect(bridge.listProfiles().map((p) => p.id)).toContain("staging");

    const cleared = await bridge.clearProfileCookies("staging");
    expect(cleared).toEqual({ cleared: 2 });
    expect(sess.cookies.remove).toHaveBeenCalledTimes(2);
    bridge.dispose();
  });

  it("clamps capture rectangles safely and formats prompts cleanly", () => {
    expect(clampCaptureRect({ x: -10, y: -5, width: 50, height: 40 }, { width: 100, height: 100 }, 4)).toEqual({
      x: 0,
      y: 0,
      width: 44,
      height: 39,
    });
    expect(clampCaptureRect({ x: 0, y: 0, width: 0, height: 10 })).toBeNull();

    const capPrompt = formatCaptureForPrompt(
      {
        url: "http://localhost:5173",
        selector: "#submit",
        tagName: "button",
        textSnippet: "Save",
        outerHtml: "<button id='submit'>Save</button>",
        computedStyles: { color: "red" },
        boundingBox: { x: 1, y: 2, width: 80, height: 32 },
        capturedAt: "2026-12-12T00:00:00Z",
      },
      "Make it blue",
    );
    expect(capPrompt).toContain("#submit");
    expect(capPrompt).toContain("Make it blue");

    const diagPrompt = formatBrowserDiagnosticsForPrompt({
      url: "http://localhost:5173",
      consoleEntries: [{ id: "1", level: "error", message: "TypeError: boom", timestamp: 1 }],
      networkErrors: [{ id: "2", method: "GET", url: "http://localhost:5173/api", statusCode: 500, timestamp: 2 }],
    });
    expect(diagPrompt).toContain("TypeError: boom");
    expect(diagPrompt).toContain("HTTP 500");

    const annPrompt = formatAnnotatedScreenshotPrompt({
      url: "http://localhost:5173",
      annotations: [
        {
          id: "a1",
          index: 1,
          kind: "box",
          x: 10,
          y: 20,
          width: 100,
          height: 50,
          color: "#ff3b30",
          note: "Fix alignment",
        },
        { id: "a2", index: 2, kind: "pin", x: 50, y: 60, color: "#0a84ff", note: "Change icon" },
      ],
      note: "Polish header",
    });
    expect(annPrompt).toContain("#1 [Box (10, 20, 100x50)]: Fix alignment");
    expect(annPrompt).toContain("#2 [Pin (50, 60)]: Change icon");
    expect(annPrompt).toContain("Polish header");
  });
});
