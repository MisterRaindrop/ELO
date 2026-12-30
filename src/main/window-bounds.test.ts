import { describe, expect, it, vi } from "vitest";
import { createDesktopWindow } from "./bootstrap/desktop-bootstrap";
import { CodePopoutWindowManager } from "./surface-workbench/CodePopoutWindowManager";
import {
  computeOutwardCollapseBounds,
  computeOutwardExpandBounds,
  fitBoundsToWorkArea,
} from "./window-bounds";

vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    app: { getPath: () => "/unused" },
    nativeTheme: { shouldUseDarkColors: true },
    screen: { getDisplayMatching: () => ({ workArea: { x: 0, y: 25, width: 1728, height: 1080 } }) },
    BrowserWindow: class extends EventEmitter {
      constructor(readonly options: Electron.BrowserWindowConstructorOptions) { super(); }
      webContents = Object.assign(new EventEmitter(), {
        id: 1, getZoomFactor: vi.fn(() => 1), setWindowOpenHandler: vi.fn(),
      });
      bounds = { x: 700, y: 80, width: 1000, height: 820 };
      getBounds() { return this.bounds; }
      setBounds(bounds: Electron.Rectangle) { this.bounds = bounds; }
      isDestroyed() { return false; }
      isMaximized() { return false; }
      isFullScreen() { return false; }
      show() {}
      loadFile() {}
      loadURL() {}
    },
  };
});

function surfaceWindow(zoom: number) {
  const desktop = createDesktopWindow({
    appName: "Test", development: false, testMode: true, rendererPath: "/renderer.html", preloadPath: "/preload.js",
    logWindow: vi.fn(), pluginFrames: () => undefined, forgetPanelOwner: vi.fn(), detachWorkspaces: vi.fn(),
    closeTerminals: vi.fn(), onWindowFocused: vi.fn(),
  });
  const win = desktop.createWindow();
  const setZoom = (factor: number) => vi.mocked(win.webContents.getZoomFactor).mockReturnValue(factor);
  setZoom(zoom);
  return { win, setZoom, adjust: desktop.adjustSurfaceWindow };
}

describe("desktop surface zoom", () => {
  it("positions macOS window buttons for each header and boots the dark code popout in the shell color", async () => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    try {
      const { win } = surfaceWindow(1);
      expect(win).toMatchObject({ options: { trafficLightPosition: { x: 14, y: 17 } } });
      const popout = new CodePopoutWindowManager({
        mainWindow: () => win, rendererEntryUrl: () => "file:///renderer.html",
        localUser: () => undefined, emitToMain: vi.fn(), emitToAll: vi.fn(),
      });
      await popout.open({ language: "en", colorScheme: "dark" });
      expect(popout.getWindow()).toMatchObject({
        options: { backgroundColor: "#111114", trafficLightPosition: { x: 12, y: 12 } },
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    [1.25, 1.5, 700],
    [0.75, 1.25, 420],
    [1.5, 0.75, 728], // Limited by the display.
  ])("expands at %sx zoom and restores the exact bounds after changing to %sx", (initial, next, delta) => {
    const { win, adjust, setZoom } = surfaceWindow(initial);
    const base = win.getBounds();
    expect(adjust({ expanded: true, panelWidth: 560 })).toEqual({ expanded: true, appliedDeltaWidth: delta });
    expect(win.getBounds().width).toBe(base.width + delta);
    setZoom(next);
    adjust({ expanded: true, panelWidth: 560 });
    adjust({ expanded: false, panelWidth: 560 });
    expect(win.getBounds()).toEqual(base);
  });

  it("counts splitter movement at the drag zoom and ignores subsequent zoom changes on collapse or reset", () => {
    const { win, adjust, setZoom } = surfaceWindow(1);
    const base = win.getBounds();
    adjust({ expanded: true, panelWidth: 560 });
    setZoom(1.25);
    adjust({ expanded: true, panelWidth: 420 });
    setZoom(1.5);
    adjust({ expanded: false, panelWidth: 420 });
    expect(win.getBounds().width).toBe(base.width + 175);

    win.setBounds(base);
    setZoom(1.25);
    adjust({ expanded: true, panelWidth: 560 });
    adjust({ expanded: true, panelWidth: 420 });
    setZoom(1);
    win.webContents.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
    expect(win.getBounds().width).toBe(base.width + 175);
  });
});

describe("fitBoundsToWorkArea", () => {
  it("shrinks an external-display window to the laptop work area", () => {
    expect(
      fitBoundsToWorkArea(
        { x: 1800, y: 40, width: 1900, height: 1200 },
        { x: 0, y: 25, width: 1512, height: 957 },
      ),
    ).toEqual({ x: 0, y: 25, width: 1512, height: 957 });
  });

  it("keeps an already visible window unchanged", () => {
    const bounds = { x: 120, y: 80, width: 1200, height: 800 };
    expect(
      fitBoundsToWorkArea(bounds, { x: 0, y: 25, width: 1512, height: 957 }),
    ).toEqual(bounds);
  });
});

describe("outward surface window expansion", () => {
  const workArea = { x: 0, y: 25, width: 1728, height: 1080 };

  it("expands purely rightward when display space allows and collapses back to the exact original bounds", () => {
    const base = { x: 100, y: 80, width: 1000, height: 820 };
    const expanded = computeOutwardExpandBounds(base, 560, workArea);
    expect(expanded.bounds).toEqual({ x: 100, y: 80, width: 1560, height: 820 });
    expect(expanded.anchor).toMatchObject({ appliedDeltaWidth: 560, shiftedLeft: 0 });

    const collapsed = computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 560, workArea, 820);
    expect(collapsed).toEqual(base);
  });

  it("shifts left when near the right display edge and restores original x on collapse unless manually moved", () => {
    const base = { x: 700, y: 80, width: 1000, height: 820 };
    const expanded = computeOutwardExpandBounds(base, 560, workArea);
    expect(expanded.bounds).toEqual({ x: 168, y: 80, width: 1560, height: 820 });
    expect(expanded.anchor).toMatchObject({ appliedDeltaWidth: 560, shiftedLeft: 532, expandedX: 168 });

    // Unmoved window restores exact pre-expand coordinates.
    expect(computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 560, workArea, 820)).toEqual(base);

    // Manually dragged window keeps the user's new horizontal position.
    const dragged = { ...expanded.bounds, x: 40 };
    expect(computeOutwardCollapseBounds(dragged, expanded.anchor!, 560, workArea, 820)).toEqual({
      x: 40,
      y: 80,
      width: 1000,
      height: 820,
    });
  });

  it("shrinks by the updated panel width after an inner splitter resize and respects minWidth", () => {
    const base = { x: 100, y: 80, width: 1000, height: 820 };
    const expanded = computeOutwardExpandBounds(base, 560, workArea);
    // User dragged the inner splitter from 560 -> 420 (main grew by +140).
    expect(computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 420, workArea, 820)).toEqual({
      x: 100,
      y: 80,
      width: 1140,
      height: 820,
    });
    // Never collapses below minWidth.
    expect(computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 900, workArea, 820)).toEqual({
      x: 100,
      y: 80,
      width: 820,
      height: 820,
    });
  });

  it("degrades to a no-op when the window already fills the work area width", () => {
    const full = { x: 0, y: 25, width: 1728, height: 1080 };
    const expanded = computeOutwardExpandBounds(full, 560, workArea);
    expect(expanded).toEqual({ bounds: full, anchor: null });
  });
});
