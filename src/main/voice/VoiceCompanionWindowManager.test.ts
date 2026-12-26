import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen } from "electron";
import { voiceCompanionChannels } from "../../shared/voice-companion";

const electronState = vi.hoisted(() => {
  const createdWindows: MockBrowserWindow[] = [];
  const shortcuts = new Map<string, () => void>();

  class SimpleEmitter {
    private readonly listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    on(event: string, listener: (...args: unknown[]) => void) {
      let set = this.listeners.get(event);
      if (!set) { set = new Set(); this.listeners.set(event, set); }
      set.add(listener);
      return this;
    }
    once(event: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => { this.off(event, wrapped); listener(...args); };
      return this.on(event, wrapped);
    }
    off(event: string, listener: (...args: unknown[]) => void) {
      this.listeners.get(event)?.delete(listener);
      return this;
    }
    emit(event: string, ...args: unknown[]) {
      for (const listener of [...(this.listeners.get(event) ?? [])]) listener(...args);
      return true;
    }
  }

  class MockWebContents extends SimpleEmitter {
    id = Math.floor(Math.random() * 10_000) + 100;
    send = vi.fn();
    isDestroyed = vi.fn(() => false);
    getURL = vi.fn(() => "file:///app/out/renderer/index.html#voice-companion");
    mainFrame = { url: "file:///app/out/renderer/index.html#voice-companion" };
    setWindowOpenHandler = vi.fn();
  }

  class MockBrowserWindow extends SimpleEmitter {
    webContents = new MockWebContents();
    bounds: { x: number; y: number; width: number; height: number };
    visible = false;
    focused = false;
    destroyed = false;
    alwaysOnTopLevel: string | undefined;
    alwaysOnTopFlag = false;
    visibleOnAllWorkspaces = false;
    resizable = true;
    readonly geometryCalls: unknown[][] = [];

    constructor(readonly opts: Electron.BrowserWindowConstructorOptions) {
      super();
      this.bounds = { x: opts.x ?? 0, y: opts.y ?? 0, width: opts.width ?? 420, height: opts.height ?? 620 };
      this.resizable = opts.resizable !== false;
      createdWindows.push(this);
    }

    isDestroyed() { return this.destroyed; }
    isVisible() { return this.visible && !this.destroyed; }
    isFocused() { return this.focused && !this.destroyed; }
    isMinimized() { return false; }
    restore() { /* noop */ }
    show() { this.visible = true; this.focused = true; }
    showInactive() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; }
    destroy() {
      this.destroyed = true;
      this.visible = false;
      this.emit("closed");
    }
    getBounds() { return { ...this.bounds }; }
    setBounds(next: Electron.Rectangle, animate?: boolean) {
      this.geometryCalls.push(["setBounds", next, animate]);
      this.bounds = { ...next };
    }
    setPosition(x: number, y: number, animate?: boolean) {
      this.geometryCalls.push(["setPosition", x, y, animate]);
      this.bounds = { ...this.bounds, x, y };
    }
    setResizable(value: boolean) {
      this.geometryCalls.push(["setResizable", value]);
      this.resizable = value;
    }
    setMinimumSize(width: number, height: number) {
      this.geometryCalls.push(["setMinimumSize", width, height]);
    }
    setAlwaysOnTop(flag: boolean, level?: string) {
      this.alwaysOnTopFlag = flag;
      this.alwaysOnTopLevel = level;
    }
    setVisibleOnAllWorkspaces(flag: boolean) {
      this.visibleOnAllWorkspaces = flag;
    }
    loadFile = vi.fn(async () => undefined);
    loadURL = vi.fn(async () => undefined);
  }

  return {
    createdWindows,
    shortcuts,
    MockBrowserWindow,
  };
});

vi.mock("electron", () => ({
  BrowserWindow: electronState.MockBrowserWindow,
  globalShortcut: {
    register: vi.fn((accel: string, cb: () => void) => {
      electronState.shortcuts.set(accel, cb);
      return true;
    }),
    unregister: vi.fn((accel: string) => {
      electronState.shortcuts.delete(accel);
    }),
  },
  screen: {
    getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
    getCursorScreenPoint: () => ({ x: 700, y: 400 }),
  },
  shell: { openExternal: vi.fn(async () => undefined) },
}));

import { VoiceCompanionWindowManager } from "./VoiceCompanionWindowManager";

describe("VoiceCompanionWindowManager", () => {
  beforeEach(() => {
    electronState.createdWindows.length = 0;
    electronState.shortcuts.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createManager(options: { testMode?: boolean } = {}) {
    const mainWin = new electronState.MockBrowserWindow({ x: 40, y: 40, width: 1200, height: 800 });
    const onFocusUpdated = vi.fn();
    const manager = new VoiceCompanionWindowManager({
      mainWindow: () => mainWin as unknown as Electron.BrowserWindow,
      rendererEntryUrl: () => "file:///app/out/renderer/index.html",
      localUser: () => "xiaoyu",
      testMode: options.testMode ?? false,
      onFocusUpdated,
    });
    return { manager, mainWin, onFocusUpdated };
  }

  it("opens an always-on-top floating window, toggles orb/expanded geometry, and keeps window warm on close", async () => {
    const { manager, mainWin } = createManager();
    const opened = await manager.open({ mode: "expanded" });
    expect(opened.open).toBe(true);
    expect(opened.mode).toBe("expanded");
    expect(opened.alwaysOnTop).toBe(true);
    const companionWin = electronState.createdWindows[1]!;
    expect(companionWin.opts).toMatchObject({
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
    });
    expect(companionWin.alwaysOnTopFlag).toBe(true);
    expect(companionWin.bounds.width).toBe(420);
    expect(companionWin.bounds.height).toBe(620);
    expect(mainWin.webContents.send).toHaveBeenCalledWith(voiceCompanionChannels.changed, expect.objectContaining({ open: true, mode: "expanded" }));

    const orb = await manager.setMode("orb");
    expect(orb.mode).toBe("orb");
    expect(companionWin.bounds).toMatchObject({ width: 84, height: 84 });
    expect(companionWin.resizable).toBe(false);

    // Active call widens orb into a compact live pill.
    manager.setCallActive(true);
    expect(companionWin.bounds).toMatchObject({ width: 220, height: 72 });
    expect(companionWin.geometryCalls.slice(-2)).toEqual([
      ["setMinimumSize", 220, 72],
      ["setResizable", false],
    ]);

    // Pending approval expands orb into a floating confirmation popover, then shrinks back.
    manager.setPendingApprovalCount(1);
    expect(companionWin.bounds.width).toBe(376);
    expect(companionWin.bounds.height).toBe(288);
    manager.setPendingApprovalCount(0);
    expect(companionWin.bounds.width).toBe(220);

    // Closing hides instead of destroying so live calls remain warm.
    manager.close();
    expect(companionWin.isVisible()).toBe(false);
    expect(companionWin.isDestroyed()).toBe(false);

    manager.dispose();
    expect(companionWin.isDestroyed()).toBe(true);
  });

  it("relaxes constraints before shrinking to the idle orb and shows it without taking focus", async () => {
    const { manager, mainWin } = createManager();
    await manager.open({ mode: "expanded" });
    const win = electronState.createdWindows[1]!;
    const expandedBounds = win.getBounds();
    win.geometryCalls.length = 0;
    win.focused = false;
    const showInactive = vi.spyOn(win, "showInactive");
    mainWin.webContents.send.mockClear();
    win.webContents.send.mockClear();

    const orb = await manager.setMode("orb");
    expect(win.geometryCalls).toEqual([
      ["setResizable", true],
      ["setMinimumSize", 84, 84],
      ["setBounds", expect.objectContaining({ width: 84, height: 84 }), false],
      ["setMinimumSize", 84, 84],
      ["setResizable", false],
    ]);
    expect(showInactive).toHaveBeenCalledOnce();
    expect(win.isFocused()).toBe(false);
    expect(orb).toMatchObject({ open: true, mode: "orb" });
    expect(mainWin.webContents.send).toHaveBeenCalledExactlyOnceWith(voiceCompanionChannels.changed, orb);
    expect(win.webContents.send).toHaveBeenCalledExactlyOnceWith(voiceCompanionChannels.changed, orb);

    win.geometryCalls.length = 0;
    await manager.setMode("expanded");
    expect(win.geometryCalls).toEqual([
      ["setResizable", true],
      ["setMinimumSize", 84, 84],
      ["setBounds", expandedBounds, false],
      ["setMinimumSize", 340, 420],
      ["setResizable", true],
    ]);
    manager.dispose();
  });

  it("moves the floating orb freely via moveBy and preserves the dragged anchor across transitions", async () => {
    const { manager } = createManager();
    await manager.open({ mode: "orb" });
    const win = electronState.createdWindows[1]!;
    const start = win.getBounds();

    manager.moveBy(-180, -240);
    expect(win.getBounds()).toMatchObject({ x: start.x - 180, y: start.y - 240, width: 84, height: 84 });

    // Expanding and returning to orb keeps the dragged bottom-right anchor.
    await manager.setMode("expanded");
    await manager.setMode("orb");
    expect(win.getBounds()).toMatchObject({ x: start.x - 180, y: start.y - 240, width: 84, height: 84 });
    manager.dispose();
  });

  it("clamps every drag step and rechecks native bounds at release on the pointer display", async () => {
    const { manager } = createManager();
    await manager.open({ mode: "orb" });
    const win = electronState.createdWindows[1]!;
    manager.moveBy(1000, 1000);
    expect(win.getBounds()).toMatchObject({ x: 1356, y: 816 });
    manager.moveBy(-3000, -3000);
    expect(win.getBounds()).toMatchObject({ x: 0, y: 0 });
    const workArea = { x: -1512, y: 25, width: 1512, height: 820 };
    vi.spyOn(screen, "getDisplayNearestPoint").mockReturnValue({ workArea } as Electron.Display);
    manager.moveBy(-80, -80);
    expect(win.getBounds()).toMatchObject({ x: -84, y: 25 });
    win.setPosition(-35, 835);
    manager.moveBy(0, 0);
    expect(win.getBounds()).toMatchObject({ x: -84, y: 761 });
    manager.moveBy(-3000, 70);
    expect(win.getBounds()).toMatchObject({ x: -1512, y: 761 });
    manager.dispose();
  });

  it("auto-surfaces floating orb confirmation when a pending approval arrives while closed", async () => {
    const { manager } = createManager();
    manager.setPendingApprovalCount(1);
    await vi.waitFor(() => expect(manager.getState().open).toBe(true));
    expect(manager.getState().mode).toBe("orb");
    expect(manager.getState().pendingApprovalCount).toBe(1);
    manager.dispose();
  });

  it("registers global shortcut, forwards focus updates, and requests settings in main window", () => {
    const { manager, mainWin, onFocusUpdated } = createManager();
    expect(manager.registerShortcut()).toBe(true);
    expect(electronState.shortcuts.size).toBe(1);

    const focus = { kind: "session" as const, sessionId: "s1", sessionName: "Claude", updatedAt: "2026-12-25T00:00:00Z" };
    manager.setFocus(focus);
    expect(onFocusUpdated).toHaveBeenCalledWith(focus);

    manager.requestOpenSettings();
    expect(mainWin.webContents.send).toHaveBeenCalledWith(voiceCompanionChannels.openSettingsRequested);

    manager.dispose();
    expect(electronState.shortcuts.size).toBe(0);
  });
});
