import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clampBoundsToDisplays,
  validateExternalUrl,
  WindowShell,
  type ElectronShellDeps,
  type ManagedWindowLike,
  type TrayLike,
  type WindowBounds,
  type WindowBoundsStore,
} from "./window-shell";

class FakeWindow extends EventEmitter implements ManagedWindowLike {
  private destroyed = false;
  private minimized = false;
  private maximized = false;
  private bounds: WindowBounds;

  constructor(
    readonly id: number,
    initial: WindowBounds,
  ) {
    super();
    this.bounds = { ...initial };
  }

  isDestroyed(): boolean {
    return this.destroyed;
  }
  isMinimized(): boolean {
    return this.minimized;
  }
  isMaximized(): boolean {
    return this.maximized;
  }
  setMinimized(val: boolean): void {
    this.minimized = val;
  }
  restore = vi.fn(() => {
    this.minimized = false;
  });
  maximize = vi.fn(() => {
    this.maximized = true;
  });
  show = vi.fn();
  hide = vi.fn();
  focus = vi.fn();
  close = vi.fn(() => {
    if (this.destroyed) return;
    this.emit("close");
    this.destroyed = true;
    this.emit("closed");
  });
  getBounds(): WindowBounds {
    return { ...this.bounds };
  }
  setBounds = vi.fn((next: Pick<WindowBounds, "x" | "y" | "width" | "height">) => {
    this.bounds = { ...this.bounds, ...next };
  });
}

class FakeTray extends EventEmitter implements TrayLike {
  setToolTip = vi.fn();
  setContextMenu = vi.fn();
  destroy = vi.fn();
}

function createFakeDeps() {
  let nextId = 1;
  const createdWindows: FakeWindow[] = [];
  let createdTray: FakeTray | null = null;
  let clipboardText = "initial text";
  let clipboardImage: string | null = "data:image/png;base64,AAA";

  const deps: ElectronShellDeps = {
    createBrowserWindow: vi.fn((opts) => {
      const win = new FakeWindow(nextId++, {
        x: opts.x ?? 0,
        y: opts.y ?? 0,
        width: opts.width,
        height: opts.height,
      });
      createdWindows.push(win);
      return win;
    }),
    getDisplays: vi.fn(() => [{ x: 0, y: 0, width: 1920, height: 1080 }]),
    openExternal: vi.fn(async () => undefined),
    showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ["/Users/dev/project"] })),
    showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: "/Users/dev/out.json" })),
    clipboard: {
      readText: vi.fn(() => clipboardText),
      writeText: vi.fn((text: string) => {
        clipboardText = text;
      }),
      readImageDataUrl: vi.fn(() => clipboardImage),
      writeImageDataUrl: vi.fn((dataUrl: string) => {
        clipboardImage = dataUrl;
      }),
    },
    showNotification: vi.fn(),
    setBadgeCount: vi.fn(),
    buildMenu: vi.fn((template) => ({ template })),
    setApplicationMenu: vi.fn(),
    createTray: vi.fn(() => {
      createdTray = new FakeTray();
      return createdTray;
    }),
    getPathForFile: vi.fn((file: unknown) => {
      const record = file as { nativePath?: string };
      return record.nativePath ?? "";
    }),
  };

  return {
    deps,
    createdWindows,
    getTray: () => createdTray,
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("WindowShell", () => {
  it("shares a pending open by key while loading saved bounds", async () => {
    const { deps } = createFakeDeps();
    let resolveBounds!: (bounds: WindowBounds) => void;
    const savedBounds = new Promise<WindowBounds>((resolve) => {
      resolveBounds = resolve;
    });
    const boundsStore: WindowBoundsStore = {
      load: vi.fn((key) => (key === "main" ? savedBounds : null)),
      save: vi.fn(),
    };
    const shell = new WindowShell({ deps, boundsStore });
    const config = { key: "main", isMain: true, defaultBounds: { width: 900, height: 600 } };

    const first = shell.createWindow(config);
    await Promise.resolve();
    const second = shell.createWindow(config);
    expect(second).toBe(first);
    expect(boundsStore.load).toHaveBeenCalledExactlyOnceWith("main");
    expect(deps.createBrowserWindow).not.toHaveBeenCalled();

    const other = await shell.createWindow({ ...config, key: "other", isMain: false });
    resolveBounds({ x: 50, y: 60, width: 1000, height: 700 });
    const [main, sameWindow] = await Promise.all([first, second]);
    expect(sameWindow).toBe(main);
    expect(other).not.toBe(main);
    expect(shell.getMainWindow()).toBe(main);
    expect(main.getBounds()).toEqual({ x: 50, y: 60, width: 1000, height: 700 });
    expect(deps.createBrowserWindow).toHaveBeenCalledTimes(2);

    shell.closeWindow("main");
    expect(await shell.createWindow(config)).not.toBe(main);
    shell.dispose();
  });

  it("clears a failed pending open so the same key can be retried", async () => {
    const { deps } = createFakeDeps();
    const failure = new Error("bounds store unavailable");
    const load = vi.fn<WindowBoundsStore["load"]>().mockRejectedValueOnce(failure).mockReturnValue(null);
    const shell = new WindowShell({ deps, boundsStore: { load, save: vi.fn() } });
    const config = { key: "main", defaultBounds: { width: 900, height: 600 } };

    const first = shell.createWindow(config);
    const second = shell.createWindow(config);
    expect(await Promise.allSettled([first, second])).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(deps.createBrowserWindow).not.toHaveBeenCalled();

    expect(await shell.createWindow(config)).toBe(shell.getMainWindow());
    expect(load).toHaveBeenCalledTimes(2);
    shell.dispose();
  });

  it("clamps offscreen saved bounds into visible display and persists debounced bounds updates", async () => {
    vi.useFakeTimers();
    const { deps, createdWindows } = createFakeDeps();
    const savedMap = new Map<string, WindowBounds>([
      ["main", { x: 5000, y: -500, width: 1200, height: 800, isMaximized: true }],
    ]);
    const boundsStore: WindowBoundsStore = {
      load: vi.fn((key) => savedMap.get(key) ?? null),
      save: vi.fn((key, bounds) => {
        savedMap.set(key, bounds);
      }),
    };

    const shell = new WindowShell({ deps, boundsStore, boundsSaveDebounceMs: 100 });
    const win = await shell.createWindow({
      key: "main",
      isMain: true,
      defaultBounds: { width: 1000, height: 700 },
    });

    expect(deps.createBrowserWindow).toHaveBeenCalledWith(
      expect.objectContaining({ x: 720, y: 0, width: 1200, height: 800 }),
    );
    expect(win.maximize).toHaveBeenCalledTimes(1);
    expect(shell.getMainWindow()).toBe(win);

    // Trigger resize -> debounced save
    const fakeWin = createdWindows[0]!;
    fakeWin.setBounds({ x: 100, y: 120, width: 1100, height: 750 });
    fakeWin.emit("resize");
    expect(boundsStore.save).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(120);
    expect(boundsStore.save).toHaveBeenCalledWith("main", {
      x: 100,
      y: 120,
      width: 1100,
      height: 750,
      isMaximized: true,
    });

    // Closing removes window tracking
    shell.closeWindow("main");
    expect(shell.getMainWindow()).toBeNull();
    expect(shell.listWindowKeys()).toEqual([]);
  });

  it("restores minimized windows on focusWindow and wires tray & native menu callbacks", async () => {
    const { deps, createdWindows, getTray } = createFakeDeps();
    const shell = new WindowShell({ deps });
    await shell.createWindow({ key: "main", isMain: true, defaultBounds: { width: 900, height: 600 } });

    createdWindows[0]!.setMinimized(true);
    shell.setApplicationMenu([{ label: "File", submenu: [{ label: "Quit" }] }]);
    expect(deps.setApplicationMenu).toHaveBeenCalledTimes(1);

    shell.ensureTray({ iconPath: "/icons/tray.png", tooltip: "ELO", menu: [{ label: "Open" }] });
    const tray = getTray()!;
    expect(tray.setToolTip).toHaveBeenCalledWith("ELO");
    expect(tray.setContextMenu).toHaveBeenCalledTimes(1);

    // Clicking tray focuses and restores the minimized main window by default
    tray.emit("click");
    expect(createdWindows[0]!.restore).toHaveBeenCalledTimes(1);
    expect(createdWindows[0]!.focus).toHaveBeenCalledTimes(1);

    shell.destroyTray();
    expect(tray.destroy).toHaveBeenCalledTimes(1);
  });

  it("validates external URL protocols strictly and implements ShellServicesHandler primitives", async () => {
    const { deps } = createFakeDeps();
    const onBrowserRequest = vi.fn(async ({ action }) => ({ ok: true, action }));
    const onPanelEvent = vi.fn(async () => undefined);
    const shell = new WindowShell({ deps, onBrowserRequest, onPanelEvent });
    const signal = new AbortController().signal;

    expect(validateExternalUrl("https://github.com/org/repo")).toBe("https://github.com/org/repo");
    expect(() => validateExternalUrl("file:///etc/passwd")).toThrow(/disallowed external URL protocol/u);
    expect(() => validateExternalUrl("javascript:alert(1)")).toThrow(/disallowed external URL protocol/u);

    await shell.openExternal({ url: "https://example.com" }, signal);
    expect(deps.openExternal).toHaveBeenCalledWith("https://example.com/");

    await expect(shell.openExternal({ url: "file:///etc/hosts" }, signal)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    expect(await shell.showOpenDialog({ properties: ["openDirectory"] }, signal)).toEqual({
      canceled: false,
      filePaths: ["/Users/dev/project"],
    });
    expect(await shell.showSaveDialog({ defaultPath: "out.json" }, signal)).toEqual({
      canceled: false,
      filePath: "/Users/dev/out.json",
    });

    expect(await shell.clipboardRead({ format: "text" }, signal)).toEqual({ text: "initial text" });
    await shell.clipboardWrite({ text: "updated" }, signal);
    expect(await shell.clipboardRead({ format: "text" }, signal)).toEqual({ text: "updated" });
    expect(await shell.clipboardRead({ format: "image" }, signal)).toEqual({
      imageDataUrl: "data:image/png;base64,AAA",
    });

    await shell.notify({ title: "Alert", body: "Ready" }, signal);
    expect(deps.showNotification).toHaveBeenCalledWith({ title: "Alert", body: "Ready" });

    // Badge aggregation across scopes
    await shell.setBadge({ scope: "chat", count: 3 }, signal);
    await shell.setBadge({ scope: "tasks", count: 2 }, signal);
    expect(deps.setBadgeCount).toHaveBeenLastCalledWith(5);
    await shell.setBadge({ scope: "chat", count: 0 }, signal);
    expect(deps.setBadgeCount).toHaveBeenLastCalledWith(2);

    expect(await shell.browserRequest({ action: "reload", params: { id: "s1" } }, signal)).toEqual({
      ok: true,
      action: "reload",
    });
    await shell.pushPanelEvent({ pluginKey: "acme.demo", event: "refresh", payload: { n: 1 } }, signal);
    expect(onPanelEvent).toHaveBeenCalledTimes(1);
  });

  it("resolves dropped files from webUtils, file:// URLs, and raw paths while filtering unsafe inputs", () => {
    const { deps } = createFakeDeps();
    const shell = new WindowShell({ deps });

    const paths = shell.resolveDroppedPaths([
      { nativePath: "/tmp/a/../a/file1.ts" },
      "file:///tmp/file2.md",
      "/tmp/file2.md", // duplicate
      "https://evil.example/not-a-file",
      "/tmp/bad\0null.txt",
      { path: "/tmp/file3.rs" },
    ]);

    expect(paths).toEqual(["/tmp/a/file1.ts", "/tmp/file2.md", "/tmp/file3.rs"]);
  });

  it("clamps oversized bounds to the display dimensions", () => {
    const clamped = clampBoundsToDisplays({ x: -100, y: -100, width: 3000, height: 2000 }, [
      { x: 0, y: 0, width: 1440, height: 900 },
    ]);
    expect(clamped).toEqual({ x: 0, y: 0, width: 1440, height: 900 });
  });
});
