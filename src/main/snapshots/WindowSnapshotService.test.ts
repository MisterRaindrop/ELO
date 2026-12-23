import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  defaultWindowSnapShotSettings,
  windowSnapshotChannels,
  windowSnapshotInvokeChannels,
  WINDOW_SNAPSHOT_TEXT_LIMIT_BYTES,
} from "../../shared/window-snapshots";
import {
  isSupportedElectronAccelerator,
  registerWindowSnapshotIpc,
  WindowSnapshotService,
  type WindowCaptureSource,
  type WindowSnapshotServiceOptions,
  type WindowSnapshotShortcutRegistrar,
} from "./WindowSnapshotService";

const native = vi.hoisted(() => ({
  getSources: vi.fn(),
  getAllWindows: vi.fn(),
  getMediaAccessStatus: vi.fn(),
  isTrustedAccessibilityClient: vi.fn(),
  macScript: vi.fn(),
  registerShortcut: vi.fn(),
  unregisterShortcut: vi.fn(),
  openExternal: vi.fn(),
}));
vi.mock("electron", () => ({
  BaseWindow: { getAllWindows: native.getAllWindows },
  desktopCapturer: { getSources: native.getSources },
  globalShortcut: {
    register: native.registerShortcut,
    unregister: native.unregisterShortcut,
  },
  shell: {
    openExternal: native.openExternal,
  },
  systemPreferences: {
    getMediaAccessStatus: native.getMediaAccessStatus,
    isTrustedAccessibilityClient: native.isTrustedAccessibilityClient,
  },
}));
vi.mock("node:child_process", () => ({
  execFile: (
    executable: string,
    args: string[],
    options: { signal?: AbortSignal },
    callback: (error: Error | null, output?: { stdout: string }) => void,
  ) => {
    try {
      callback(null, { stdout: JSON.stringify(native.macScript(executable, args, options)) });
    } catch (error) {
      callback(error as Error);
    }
  },
}));

const imageDataUrl = "data:image/png;base64,thumbnail";
const thumbnail = { isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toDataURL: () => imageDataUrl };
const own = { id: "window:711:0", windowTitle: "Settings", appName: "ELO", isOwnWindow: true, thumbnail };
const target: WindowCaptureSource = { id: "window:121:0", windowTitle: "Draft", appName: "Notes", thumbnail };
const other: WindowCaptureSource = { id: "window:9:0", windowTitle: "Reference", appName: "Browser", thumbnail };

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "elo-snapshots-"));
  vi.resetAllMocks();
});
afterEach(async () => {
  vi.useRealTimers();
  await rm(directory, { recursive: true, force: true });
});

function create(options: WindowSnapshotServiceOptions = {}): WindowSnapshotService {
  return new WindowSnapshotService(directory, {
    permissionChecker: () => ({ platform: "darwin", screenRecording: "granted", accessibility: "granted" }),
    windowCapturer: async () => [own, target, other],
    ...options,
  });
}

describe("WindowSnapshotService", () => {
  it("applies defaults, merges concurrent changes and persists one complete settings file", async () => {
    const service = create();
    expect(await service.getSettings()).toEqual(defaultWindowSnapShotSettings);
    await Promise.all([
      service.setSettings({ enabled: true }),
      service.setSettings({ playSound: false, shortcut: "Command+Shift+9" }),
    ]);
    const expected = { ...defaultWindowSnapShotSettings, enabled: true, playSound: false, shortcut: "Command+Shift+9" };
    expect(await create().getSettings()).toEqual(expected);
    expect(await readdir(directory)).toEqual(["window-snapshots-settings.json"]);
    expect(JSON.parse(await readFile(join(directory, "window-snapshots-settings.json"), "utf8"))).toEqual(expected);
    await expect(service.setSettings({ shortcut: " " })).rejects.toThrow();
    expect(await create().getSettings()).toEqual(expected);
  });

  it("reads partial settings at an injected path and recovers malformed JSON", async () => {
    const settingsFilePath = join(directory, "custom.json");
    const service = create({ settingsFilePath });
    await writeFile(settingsFilePath, '{"enabled":true}');
    expect(await service.getSettings()).toEqual({ ...defaultWindowSnapShotSettings, enabled: true });
    await writeFile(settingsFilePath, '{"enabled":');
    expect(await service.getSettings()).toEqual(defaultWindowSnapShotSettings);
    await service.setSettings({ showFlash: false });
    expect(await service.getSettings()).toEqual({ ...defaultWindowSnapShotSettings, showFlash: false });
  });

  it.each([
    ["granted", true, "granted", "granted"],
    ["not-determined", false, "not-determined", "denied"],
    ["denied", false, "denied", "denied"],
    ["restricted", false, "denied", "denied"],
    ["unknown", false, "unsupported", "denied"],
  ])("reports macOS screen=%s and trusted accessibility=%s without prompting", async (screen, trusted, screenRecording, accessibility) => {
    native.getMediaAccessStatus.mockReturnValue(screen);
    native.isTrustedAccessibilityClient.mockReturnValue(trusted);
    await expect(new WindowSnapshotService(directory, { platform: "darwin" }).checkPermissions())
      .resolves.toEqual({ platform: "darwin", screenRecording, accessibility });
    expect(native.getMediaAccessStatus).toHaveBeenCalledWith("screen");
    expect(native.isTrustedAccessibilityClient).toHaveBeenCalledWith(false);
  });

  it("uses Electron capture on non-macOS even though permission queries are unsupported", async () => {
    native.getAllWindows.mockReturnValue([]);
    native.getSources.mockResolvedValue([{ id: target.id, name: target.windowTitle, thumbnail }]);
    const service = new WindowSnapshotService(directory, { platform: "win32" });
    await service.setSettings({ enabled: true });
    await expect(service.checkPermissions())
      .resolves.toEqual({ platform: "win32", screenRecording: "unsupported", accessibility: "unsupported" });
    await expect(service.captureFrontmost()).resolves.toMatchObject({
      imageDataUrl,
      windowTitle: "Draft",
      fallbackReason: "accessibility_unavailable",
    });
    expect(native.getMediaAccessStatus).not.toHaveBeenCalled();
    expect(native.macScript).not.toHaveBeenCalled();
  });

  it("uses the macOS window order, filters ELO by native identity, and extracts only the selected window", async () => {
    native.getAllWindows.mockReturnValue([{ getMediaSourceId: () => "window:711:1" }]);
    native.getMediaAccessStatus.mockReturnValue("granted");
    native.isTrustedAccessibilityClient.mockReturnValue(true);
    native.getSources.mockResolvedValue([
      { id: own.id, name: "Renamed ELO window", thumbnail },
      { id: "window:72:0", name: "Another ELO window", thumbnail },
      { id: other.id, name: "ELO", thumbnail },
      { id: target.id, name: target.windowTitle, thumbnail },
      { id: "screen:1:0", name: "Whole screen", thumbnail },
    ]);
    native.macScript.mockImplementation((_command, args: string[]) => args.length > 5
      ? { text: "Selected window text" }
      : [
        { id: "711", ownerPid: 100, appName: "ELO", frontToBack: 0 },
        { id: "72", ownerPid: process.pid, appName: "ELO", frontToBack: 1 },
        { id: "121", ownerPid: 200, appName: "Notes", frontToBack: 2 },
        { id: "9", ownerPid: 300, appName: "Browser", frontToBack: 3 },
      ]);
    const service = new WindowSnapshotService(directory, { platform: "darwin" });
    await service.setSettings({ enabled: true });

    const windows = await service.listWindows();
    expect(windows.map(({ id }) => id)).toEqual([target.id, other.id]);
    expect(await service.captureWindow(own.id)).toBeNull();
    expect(await service.captureWindow("screen:1:0")).toBeNull();
    const first = await service.captureFrontmost();
    expect(first).toMatchObject({
      appName: "Notes", windowTitle: "Draft", width: 800, height: 600, imageDataUrl, accessibilityText: "Selected window text",
    });
    expect(first?.id).not.toBe(target.id);
    expect(first?.capturedAt).toBeGreaterThan(0);
    expect(await service.captureWindow(other.id)).toMatchObject({ appName: "Browser", windowTitle: "ELO" });
    expect(native.macScript.mock.calls.at(-1)?.[1].slice(-3)).toEqual(["9", "300", "ELO"]);
    expect(native.getSources).toHaveBeenCalledWith({ types: ["window"], thumbnailSize: { width: 1920, height: 1080 } });
  });

  it("rejects disabled capture and screen permission denial before grabbing a thumbnail", async () => {
    const windowCapturer = vi.fn(async () => [target]);
    const service = create({
      windowCapturer,
      permissionChecker: () => ({ platform: "darwin", screenRecording: "denied", accessibility: "granted" }),
    });
    await expect(service.captureFrontmost()).rejects.toThrow("disabled");
    await service.setSettings({ enabled: true });
    await expect(service.listWindows()).resolves.toEqual([]);
    await expect(service.captureFrontmost()).rejects.toThrow("permission is denied");
    expect(windowCapturer).not.toHaveBeenCalled();
  });

  it("filters injected own windows and empty thumbnails before capturing or listing", async () => {
    const empty = { ...other, thumbnail: { ...thumbnail, isEmpty: () => true } };
    const service = create({ windowCapturer: async () => [own, empty, target] });
    await service.setSettings({ enabled: true, includeAppText: false });
    await expect(service.listWindows()).resolves.toEqual([
      { id: target.id, appName: target.appName, windowTitle: target.windowTitle, width: 800, height: 600 },
    ]);
    await expect(service.captureWindow(own.id)).resolves.toBeNull();
    await expect(service.captureWindow(empty.id)).resolves.toBeNull();
    await expect(service.captureFrontmost()).resolves.toMatchObject({ windowTitle: target.windowTitle, imageDataUrl });
  });

  it("caps extraction to 8 KiB and retains a truncation flag supplied by the extractor", async () => {
    const accessibilityTextExtractor = vi.fn()
      .mockResolvedValueOnce({ text: "🙂".repeat(3_000) })
      .mockResolvedValueOnce({ text: "partial", truncated: true });
    const service = create({ accessibilityTextExtractor });
    await service.setSettings({ enabled: true });
    const captured = await service.captureFrontmost();
    expect(Buffer.byteLength(captured?.accessibilityText ?? "")).toBe(WINDOW_SNAPSHOT_TEXT_LIMIT_BYTES);
    expect(captured?.accessibilityText).toBe("🙂".repeat(2_048));
    expect(captured?.accessibilityTruncated).toBe(true);
    await expect(service.captureFrontmost()).resolves.toMatchObject({
      accessibilityText: "partial",
      accessibilityTruncated: true,
    });
  });

  it("preserves the screenshot and aborts extraction at 1500ms", async () => {
    vi.useFakeTimers();
    let start!: (signal: AbortSignal) => void;
    const started = new Promise<AbortSignal>((resolve) => { start = resolve; });
    const service = create({
      accessibilityTextExtractor: (_window, signal) => {
        start(signal);
        return new Promise(() => {});
      },
    });
    await service.setSettings({ enabled: true });
    const capturing = service.captureFrontmost();
    const signal = await started;
    await vi.advanceTimersByTimeAsync(1_499);
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.aborted).toBe(true);
    const capture = await capturing;
    expect(capture).toMatchObject({ imageDataUrl, fallbackReason: "accessibility_timeout" });
    expect(capture).not.toHaveProperty("accessibilityText");
  });

  it("skips disabled or denied accessibility and tolerates a failing extractor", async () => {
    const extractor = vi.fn().mockRejectedValue(new Error("AX failure"));
    const denied = create({
      permissionChecker: () => ({ platform: "darwin", screenRecording: "granted", accessibility: "denied" }),
      accessibilityTextExtractor: extractor,
    });
    await denied.setSettings({ enabled: true, includeAppText: false });
    const withoutText = await denied.captureFrontmost();
    expect(withoutText).toMatchObject({ imageDataUrl });
    expect(withoutText).not.toHaveProperty("fallbackReason");
    await denied.setSettings({ includeAppText: true });
    await expect(denied.captureFrontmost()).resolves.toMatchObject({ imageDataUrl, fallbackReason: "accessibility_denied" });
    expect(extractor).not.toHaveBeenCalled();
    await expect(create({ accessibilityTextExtractor: extractor }).captureFrontmost())
      .resolves.toMatchObject({ imageDataUrl, fallbackReason: "accessibility_unavailable" });
  });

  it("registers just the invoke channels and validates renderer payloads", async () => {
    const externalUrlOpener = vi.fn(async () => undefined);
    const handlers = new Map<string, (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown>();
    registerWindowSnapshotIpc(
      (channel, listener) => handlers.set(channel, listener),
      create({ platform: "darwin", externalUrlOpener }),
    );
    expect([...handlers.keys()]).toEqual([...windowSnapshotInvokeChannels]);
    expect(handlers.has(windowSnapshotChannels.onCaptured)).toBe(false);
    const invoke = (channel: string, value?: unknown) => handlers.get(channel)!({} as Electron.IpcMainInvokeEvent, value);
    await expect(invoke(windowSnapshotChannels.getSettings)).resolves.toEqual(defaultWindowSnapShotSettings);
    expect(() => invoke(windowSnapshotChannels.captureWindow, {})).toThrow();
    expect(() => invoke(windowSnapshotChannels.setSettings, { includeAppText: "yes" })).toThrow();
    expect(() => invoke(windowSnapshotChannels.openPermissionSettings, { kind: "camera" })).toThrow();
    expect(() => invoke(windowSnapshotChannels.openPermissionSettings, { kind: "https://evil.example" })).toThrow();
    expect(() => invoke(windowSnapshotChannels.openPermissionSettings, {})).toThrow();
    await expect(invoke(windowSnapshotChannels.openPermissionSettings, { kind: "screen" })).resolves.toEqual({ ok: true });
    expect(externalUrlOpener).toHaveBeenCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
    await invoke(windowSnapshotChannels.setSettings, { enabled: true, includeAppText: false });
    await expect(invoke(windowSnapshotChannels.captureWindow, { windowId: target.id })).resolves.toMatchObject({ imageDataUrl });
  });

  it("opens strictly hardcoded macOS privacy settings deep links and reports unsupported on non-macOS", async () => {
    const opener = vi.fn(async () => undefined);
    const macService = create({ platform: "darwin", externalUrlOpener: opener });
    await expect(macService.openPermissionSettings("screen")).resolves.toEqual({ ok: true });
    expect(opener).toHaveBeenLastCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
    await expect(macService.openPermissionSettings("accessibility")).resolves.toEqual({ ok: true });
    expect(opener).toHaveBeenLastCalledWith(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    );
    await expect(macService.openPermissionSettings("invalid" as never)).rejects.toThrow();

    opener.mockClear();
    const winService = create({ platform: "win32", externalUrlOpener: opener });
    await expect(winService.openPermissionSettings("screen")).resolves.toEqual({ ok: false, unsupported: true });
    await expect(winService.openPermissionSettings("accessibility")).resolves.toEqual({ ok: false, unsupported: true });
    expect(opener).not.toHaveBeenCalled();

    const failingOpener = vi.fn(async () => { throw new Error("System Settings unavailable"); });
    const failingMac = create({ platform: "darwin", externalUrlOpener: failingOpener });
    await expect(failingMac.openPermissionSettings("screen")).resolves.toEqual({ ok: false });
  });

  it("registers, re-registers, triggers capture, and cleanly disposes global shortcuts", async () => {
    const callbacks = new Map<string, () => void>();
    const registrar: WindowSnapshotShortcutRegistrar = {
      register: vi.fn((accelerator: string, callback: () => void) => {
        callbacks.set(accelerator, callback);
        return true;
      }),
      unregister: vi.fn((accelerator: string) => {
        callbacks.delete(accelerator);
      }),
    };
    const onSnapshotCaptured = vi.fn();
    const service = create({
      shortcutRegistrar: registrar,
      onSnapshotCaptured,
      accessibilityTextExtractor: async () => ({ text: "Window body" }),
    });

    // Disabled by default: nothing registered
    await service.syncGlobalShortcut();
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: false,
      shortcutStatus: "disabled",
    });
    expect(registrar.register).not.toHaveBeenCalled();

    // Enabling with valid accelerator registers and captures on press
    await service.setSettings({ enabled: true, shortcut: "Alt+Shift+S" });
    expect(registrar.register).toHaveBeenCalledTimes(1);
    expect(registrar.register).toHaveBeenCalledWith("Alt+Shift+S", expect.any(Function));
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: true,
      shortcutStatus: "registered",
      registeredAccelerator: "Alt+Shift+S",
    });

    callbacks.get("Alt+Shift+S")?.();
    await vi.waitFor(() => expect(onSnapshotCaptured).toHaveBeenCalledTimes(1));
    expect(onSnapshotCaptured).toHaveBeenCalledWith(expect.objectContaining({
      appName: "Notes",
      windowTitle: "Draft",
      imageDataUrl,
      accessibilityText: "Window body",
    }));

    // Changing accelerator unregisters old and registers new
    await service.setSettings({ shortcut: "CmdOrCtrl+Shift+2" });
    expect(registrar.unregister).toHaveBeenCalledWith("Alt+Shift+S");
    expect(registrar.register).toHaveBeenLastCalledWith("CmdOrCtrl+Shift+2", expect.any(Function));
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: true,
      shortcutStatus: "registered",
      registeredAccelerator: "CmdOrCtrl+Shift+2",
    });

    // Disabling unregisters cleanly
    await service.setSettings({ enabled: false });
    expect(registrar.unregister).toHaveBeenLastCalledWith("CmdOrCtrl+Shift+2");
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: false,
      shortcutStatus: "disabled",
    });

    // Re-enable and dispose
    await service.setSettings({ enabled: true });
    expect(service.getShortcutStatus().shortcutRegistered).toBe(true);
    service.dispose();
    expect(registrar.unregister).toHaveBeenLastCalledWith("CmdOrCtrl+Shift+2");
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: false,
      shortcutStatus: "disabled",
    });
  });

  it("handles DoubleShift and unsupported accelerators gracefully without crashing", async () => {
    expect(isSupportedElectronAccelerator("Alt+Shift+S")).toBe(true);
    expect(isSupportedElectronAccelerator("CmdOrCtrl+Shift+2")).toBe(true);
    expect(isSupportedElectronAccelerator("DoubleShift")).toBe(false);
    expect(isSupportedElectronAccelerator("Shift")).toBe(false);
    expect(isSupportedElectronAccelerator("Alt+")).toBe(false);

    const registrar: WindowSnapshotShortcutRegistrar = {
      register: vi.fn(() => true),
      unregister: vi.fn(),
    };
    const service = create({ shortcutRegistrar: registrar });

    // Default shortcut is DoubleShift; enabling must not crash or invoke globalShortcut.register
    await service.setSettings({ enabled: true });
    expect(registrar.register).not.toHaveBeenCalled();
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: false,
      shortcutStatus: "unsupported-accelerator",
    });

    // Switching from a registered accelerator back to DoubleShift unregisters the old one
    await service.setSettings({ shortcut: "Alt+Shift+S" });
    expect(service.getShortcutStatus().shortcutRegistered).toBe(true);
    await service.setSettings({ shortcut: "DoubleShift" });
    expect(registrar.unregister).toHaveBeenCalledWith("Alt+Shift+S");
    expect(service.getShortcutStatus()).toEqual({
      shortcutRegistered: false,
      shortcutStatus: "unsupported-accelerator",
    });
  });
});
