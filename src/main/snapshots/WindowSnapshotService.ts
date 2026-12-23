import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { BaseWindow, desktopCapturer, globalShortcut, shell, systemPreferences, type NativeImage } from "electron";
import { z } from "zod";
import {
  boundSnapShotText,
  defaultWindowSnapShotSettings,
  windowSnapshotChannels,
  type CapturedWindowSnapShot,
  type OpenPermissionSettingsResult,
  type SnapShotPermissionSettingsKind,
  type SnapShotPermissionStatus,
  type SnapShotWindow,
  type WindowSnapShotSettings,
  type WindowSnapShotShortcutState,
} from "../../shared/window-snapshots";

const ACCESSIBILITY_TIMEOUT_MS = 1_500;
const runFile = promisify(execFile);
const settingsPatch = z.object({
  enabled: z.boolean(),
  includeAppText: z.boolean(),
  playSound: z.boolean(),
  showFlash: z.boolean(),
  shortcut: z.string().trim().min(1).max(100).regex(/^[^\0\r\n]+$/u),
}).partial();
const captureRequest = z.object({ windowId: z.string().min(1).max(200) });
const openPermissionSettingsRequest = z.object({
  kind: z.enum(["screen", "accessibility"]),
});

const MAC_PERMISSION_SETTINGS_URLS: Readonly<Record<SnapShotPermissionSettingsKind, string>> = Object.freeze({
  screen: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
  accessibility: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
});

const ELECTRON_MODIFIERS = new Set([
  "command",
  "cmd",
  "control",
  "ctrl",
  "commandorcontrol",
  "cmdorctrl",
  "alt",
  "option",
  "altgr",
  "shift",
  "super",
  "meta",
]);

const ELECTRON_NAMED_KEYS = new Set([
  "plus",
  "space",
  "tab",
  "capslock",
  "numlock",
  "scrolllock",
  "backspace",
  "delete",
  "insert",
  "return",
  "enter",
  "up",
  "down",
  "left",
  "right",
  "home",
  "end",
  "pageup",
  "pagedown",
  "escape",
  "esc",
  "volumeup",
  "volumedown",
  "volumemute",
  "medianexttrack",
  "mediaprevioustrack",
  "mediastop",
  "mediaplaypause",
  "printscreen",
]);

function isElectronFunctionKey(token: string): boolean {
  const match = /^f(\d{1,2})$/iu.exec(token);
  if (!match) return false;
  const number = Number(match[1]);
  return number >= 1 && number <= 24;
}

function isElectronKeyCode(token: string): boolean {
  if (token.length === 1) {
    const code = token.charCodeAt(0);
    return code >= 0x21 && code <= 0x7e && token !== "+";
  }
  const lower = token.toLowerCase();
  return isElectronFunctionKey(lower) || ELECTRON_NAMED_KEYS.has(lower) || /^num(?:[0-9]|dec|add|sub|mult|div)$/iu.test(token);
}

/**
 * Validates whether a shortcut string can be registered with Electron's
 * globalShortcut API. DoubleShift is intentionally rejected as unsupported so
 * it degrades cleanly instead of throwing.
 */
export function isSupportedElectronAccelerator(shortcut: string): boolean {
  const trimmed = shortcut.trim();
  if (!trimmed || trimmed.toLowerCase() === "doubleshift") return false;
  const parts = trimmed.split("+");
  if (parts.some((part) => part.length === 0 || part !== part.trim())) return false;
  if (parts.length === 1) {
    return isElectronFunctionKey(parts[0]!);
  }
  const key = parts[parts.length - 1]!;
  const modifiers = parts.slice(0, -1);
  const seen = new Set<string>();
  for (const mod of modifiers) {
    const lower = mod.toLowerCase();
    if (!ELECTRON_MODIFIERS.has(lower) || seen.has(lower)) return false;
    seen.add(lower);
  }
  return !ELECTRON_MODIFIERS.has(key.toLowerCase()) && isElectronKeyCode(key);
}

export interface WindowSnapshotShortcutRegistrar {
  register(accelerator: string, callback: () => void): boolean;
  unregister(accelerator: string): void;
}

export interface WindowCaptureSource {
  id: string;
  appName: string;
  windowTitle: string;
  thumbnail: Pick<NativeImage, "isEmpty" | "getSize" | "toDataURL">;
  isOwnWindow?: boolean;
  ownerPid?: number;
}

export interface AccessibilityText {
  text: string;
  truncated?: boolean;
}

export interface WindowSnapshotServiceOptions {
  settingsFilePath?: string;
  platform?: NodeJS.Platform;
  windowCapturer?: () => Promise<readonly WindowCaptureSource[]>;
  permissionChecker?: () => SnapShotPermissionStatus | Promise<SnapShotPermissionStatus>;
  accessibilityTextExtractor?: (window: WindowCaptureSource, signal: AbortSignal) => Promise<AccessibilityText | undefined>;
  shortcutRegistrar?: WindowSnapshotShortcutRegistrar;
  onSnapshotCaptured?: (snapshot: CapturedWindowSnapShot) => void;
  externalUrlOpener?: (url: string) => Promise<void>;
}

export class WindowSnapshotService {
  private readonly platform: NodeJS.Platform;
  private readonly settingsFilePath: string;
  private readonly windowCapturer: NonNullable<WindowSnapshotServiceOptions["windowCapturer"]>;
  private readonly permissionChecker: NonNullable<WindowSnapshotServiceOptions["permissionChecker"]>;
  private readonly accessibilityTextExtractor: NonNullable<WindowSnapshotServiceOptions["accessibilityTextExtractor"]>;
  private readonly shortcutRegistrar?: WindowSnapshotShortcutRegistrar;
  private readonly onSnapshotCaptured?: (snapshot: CapturedWindowSnapShot) => void;
  private readonly externalUrlOpener: (url: string) => Promise<void>;
  private settingsWrites = Promise.resolve();
  private registeredAccelerator?: string;
  private shortcutState: WindowSnapShotShortcutState = {
    shortcutRegistered: false,
    shortcutStatus: "disabled",
  };
  private capturingFromShortcut = false;
  private disposed = false;

  constructor(dataDirectory: string, options: WindowSnapshotServiceOptions = {}) {
    const platform = options.platform ?? process.platform;
    this.platform = platform;
    this.settingsFilePath = options.settingsFilePath ?? join(dataDirectory, "window-snapshots-settings.json");
    this.windowCapturer = options.windowCapturer ?? (() => captureSources(platform));
    this.permissionChecker = options.permissionChecker ?? (() => checkPermissions(platform));
    this.accessibilityTextExtractor = options.accessibilityTextExtractor ?? extractMacAccessibilityText;
    this.shortcutRegistrar = options.shortcutRegistrar ?? createDefaultShortcutRegistrar();
    this.onSnapshotCaptured = options.onSnapshotCaptured;
    this.externalUrlOpener = options.externalUrlOpener ?? ((url) => shell.openExternal(url));
  }

  getShortcutStatus(): WindowSnapShotShortcutState {
    return { ...this.shortcutState };
  }

  async syncGlobalShortcut(settings?: WindowSnapShotSettings): Promise<WindowSnapShotShortcutState> {
    const current = settings ?? await this.getSettings();
    return this.applyGlobalShortcut(current);
  }

  dispose(): void {
    this.disposed = true;
    this.unregisterCurrentShortcut();
    this.shortcutState = {
      shortcutRegistered: false,
      shortcutStatus: "disabled",
    };
  }

  async openPermissionSettings(kind: SnapShotPermissionSettingsKind): Promise<OpenPermissionSettingsResult> {
    const parsed = openPermissionSettingsRequest.parse({ kind });
    if (this.platform !== "darwin") {
      return { ok: false, unsupported: true };
    }
    const url = MAC_PERMISSION_SETTINGS_URLS[parsed.kind];
    try {
      await this.externalUrlOpener(url);
      return { ok: true };
    } catch {
      return { ok: false };
    }
  }

  async getSettings(): Promise<WindowSnapShotSettings> {
    await this.settingsWrites;
    return this.readSettings();
  }

  async setSettings(patch: Partial<WindowSnapShotSettings>): Promise<WindowSnapShotSettings> {
    const updates = settingsPatch.parse(patch);
    const write = this.settingsWrites.then(async () => {
      const settings = { ...await this.readSettings(), ...updates };
      const temporary = `${this.settingsFilePath}.${randomUUID()}.tmp`;
      await mkdir(dirname(this.settingsFilePath), { recursive: true });
      try {
        await writeFile(temporary, `${JSON.stringify(settings, null, 2)}\n`, { flag: "wx", mode: 0o600, flush: true });
        await rename(temporary, this.settingsFilePath);
      } finally {
        await rm(temporary, { force: true });
      }
      this.applyGlobalShortcut(settings);
      return settings;
    });
    this.settingsWrites = write.then(() => undefined, () => undefined);
    return write;
  }

  async checkPermissions(): Promise<SnapShotPermissionStatus> {
    return this.permissionChecker();
  }

  async listWindows(): Promise<SnapShotWindow[]> {
    if ((await this.checkPermissions()).screenRecording === "denied") return [];
    return (await this.availableWindows()).map(windowInfo);
  }

  async captureFrontmost(): Promise<CapturedWindowSnapShot | null> {
    return this.capture();
  }

  async captureWindow(windowId: string): Promise<CapturedWindowSnapShot | null> {
    return this.capture(windowId);
  }

  private async capture(windowId?: string): Promise<CapturedWindowSnapShot | null> {
    const settings = await this.getSettings();
    if (!settings.enabled) throw new Error("Window SnapShots are disabled");
    const permissions = await this.checkPermissions();
    if (permissions.screenRecording === "denied") throw new Error("Screen recording permission is denied");
    const windows = await this.availableWindows();
    const source = windowId === undefined ? windows[0] : windows.find((window) => window.id === windowId);
    if (!source) return null;

    const snapshot: CapturedWindowSnapShot = {
      ...windowInfo(source),
      id: randomUUID(),
      capturedAt: Date.now(),
      imageDataUrl: source.thumbnail.toDataURL(),
    };
    if (!settings.includeAppText) return snapshot;
    if (permissions.accessibility !== "granted") {
      snapshot.fallbackReason = permissions.accessibility === "denied"
        ? "accessibility_denied"
        : "accessibility_unavailable";
      return snapshot;
    }

    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => {
        resolve("timeout");
        controller.abort();
      }, ACCESSIBILITY_TIMEOUT_MS);
    });
    try {
      const result = await Promise.race([
        timeout,
        this.accessibilityTextExtractor(source, controller.signal),
      ]);
      if (result === "timeout") {
        snapshot.fallbackReason = "accessibility_timeout";
      } else if (result?.text) {
        const bounded = boundSnapShotText(result.text);
        snapshot.accessibilityText = bounded.text;
        if (bounded.truncated || result.truncated) snapshot.accessibilityTruncated = true;
      } else {
        snapshot.fallbackReason = "accessibility_unavailable";
      }
    } catch {
      snapshot.fallbackReason = "accessibility_unavailable";
    } finally {
      clearTimeout(timer);
    }
    return snapshot;
  }

  private async availableWindows(): Promise<WindowCaptureSource[]> {
    return (await this.windowCapturer()).filter((source) => !source.isOwnWindow && !source.thumbnail.isEmpty());
  }

  private unregisterCurrentShortcut(): void {
    const current = this.registeredAccelerator;
    this.registeredAccelerator = undefined;
    if (!current || !this.shortcutRegistrar) return;
    try {
      this.shortcutRegistrar.unregister(current);
    } catch {
      // Ignore Electron unregister errors during teardown or re-registration.
    }
  }

  private applyGlobalShortcut(settings: WindowSnapShotSettings): WindowSnapShotShortcutState {
    if (this.disposed || !settings.enabled) {
      this.unregisterCurrentShortcut();
      this.shortcutState = {
        shortcutRegistered: false,
        shortcutStatus: "disabled",
      };
      return this.getShortcutStatus();
    }

    const accelerator = settings.shortcut.trim();
    if (!isSupportedElectronAccelerator(accelerator)) {
      this.unregisterCurrentShortcut();
      this.shortcutState = {
        shortcutRegistered: false,
        shortcutStatus: "unsupported-accelerator",
      };
      return this.getShortcutStatus();
    }

    if (this.registeredAccelerator === accelerator && this.shortcutState.shortcutRegistered) {
      return this.getShortcutStatus();
    }

    this.unregisterCurrentShortcut();

    if (!this.shortcutRegistrar) {
      this.shortcutState = {
        shortcutRegistered: false,
        shortcutStatus: "registration-failed",
      };
      return this.getShortcutStatus();
    }

    let registered = false;
    try {
      registered = this.shortcutRegistrar.register(accelerator, () => {
        void this.handleGlobalShortcutTrigger();
      });
    } catch {
      registered = false;
    }

    if (registered) {
      this.registeredAccelerator = accelerator;
      this.shortcutState = {
        shortcutRegistered: true,
        shortcutStatus: "registered",
        registeredAccelerator: accelerator,
      };
    } else {
      this.shortcutState = {
        shortcutRegistered: false,
        shortcutStatus: "registration-failed",
      };
    }
    return this.getShortcutStatus();
  }

  private async handleGlobalShortcutTrigger(): Promise<void> {
    if (this.disposed || this.capturingFromShortcut) return;
    this.capturingFromShortcut = true;
    try {
      const snapshot = await this.captureFrontmost();
      if (snapshot && !this.disposed) {
        this.onSnapshotCaptured?.(snapshot);
      }
    } catch {
      // Best-effort global shortcut trigger: never crash on denied permissions or missing windows.
    } finally {
      this.capturingFromShortcut = false;
    }
  }

  private async readSettings(): Promise<WindowSnapShotSettings> {
    try {
      const data = JSON.parse(await readFile(this.settingsFilePath, "utf8"));
      const parsed = settingsPatch.safeParse(data);
      return { ...defaultWindowSnapShotSettings, ...parsed.data };
    } catch (error) {
      if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ...defaultWindowSnapShotSettings };
      }
      throw error;
    }
  }
}

function windowInfo(window: WindowCaptureSource): SnapShotWindow {
  return {
    id: window.id,
    appName: window.appName,
    windowTitle: window.windowTitle,
    ...window.thumbnail.getSize(),
  };
}

function checkPermissions(platform: NodeJS.Platform): SnapShotPermissionStatus {
  if (platform !== "darwin") {
    return { platform, screenRecording: "unsupported", accessibility: "unsupported" };
  }
  const screen = systemPreferences.getMediaAccessStatus("screen");
  return {
    platform,
    screenRecording: screen === "restricted" ? "denied" : screen === "unknown" ? "unsupported" : screen,
    accessibility: systemPreferences.isTrustedAccessibilityClient(false) ? "granted" : "denied",
  };
}

interface MacWindowInfo {
  id: string;
  ownerPid: number;
  appName: string;
  frontToBack?: number;
}

function nativeWindowId(sourceId: string): string | undefined {
  return /^window:([^:]+):/u.exec(sourceId)?.[1];
}

async function captureSources(platform: NodeJS.Platform): Promise<WindowCaptureSource[]> {
  const ownIds = new Set(BaseWindow.getAllWindows().map((window) => nativeWindowId(window.getMediaSourceId())));
  const [sources, metadata] = await Promise.all([
    desktopCapturer.getSources({ types: ["window"], thumbnailSize: { width: 1920, height: 1080 } }),
    platform === "darwin"
      ? executeMacScript<MacWindowInfo[]>(MAC_WINDOW_LIST, [], { timeout: 750 }).catch(() => [])
      : [],
  ]);
  const windowById = new Map(metadata.map((window) => [window.id, window]));
  return sources.flatMap((source) => {
    const id = nativeWindowId(source.id);
    if (id === undefined) return [];
    const info = windowById.get(id);
    return [{
      id: source.id,
      windowTitle: source.name,
      appName: info?.appName || "Unknown app",
      thumbnail: source.thumbnail,
      isOwnWindow: ownIds.has(id) || info?.ownerPid === process.pid,
      ownerPid: info?.ownerPid,
      order: info?.frontToBack ?? Number.MAX_SAFE_INTEGER,
    }];
  }).sort((first, second) => first.order - second.order);
}

async function extractMacAccessibilityText(window: WindowCaptureSource, signal: AbortSignal): Promise<AccessibilityText | undefined> {
  const windowId = nativeWindowId(window.id);
  if (!windowId || !window.ownerPid) return undefined;
  return (await executeMacScript<AccessibilityText | null>(
    MAC_ACCESSIBILITY_TEXT, [windowId, String(window.ownerPid), window.windowTitle], { signal },
  )) ?? undefined;
}

async function executeMacScript<T>(
  script: string,
  args: string[],
  options: { timeout?: number; signal?: AbortSignal },
): Promise<T> {
  const { stdout } = await runFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", script, "--", ...args], {
    encoding: "utf8",
    maxBuffer: 128 * 1024,
    ...options,
  });
  return JSON.parse(stdout) as T;
}

// CoreGraphics supplies app ownership and the front-to-back order of on-screen windows.
const MAC_WINDOW_LIST = `
ObjC.import("CoreGraphics");
function windows(options) {
  return ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(options, 0))) || [];
}
function run() {
  const order = Object.create(null);
  windows(17).filter(w => w.kCGWindowLayer === 0 && w.kCGWindowAlpha > 0)
    .forEach((w, index) => { order[w.kCGWindowNumber] = index; });
  return JSON.stringify(windows(16).map(w => ({
    id: String(w.kCGWindowNumber),
    ownerPid: w.kCGWindowOwnerPID,
    appName: w.kCGWindowOwnerName,
    frontToBack: order[w.kCGWindowNumber],
  })));
}
`;

// Direct AX calls use Accessibility permission. Match the selected window by
// owner and title, and avoid guessing if that app exposes several equal titles.
const MAC_ACCESSIBILITY_TEXT = `
ObjC.import("ApplicationServices");
// Bridge the CFTypeRef out parameter as a toll-free bridged Objective-C object.
ObjC.bindFunction("AXUIElementCopyAttributeValue", ["int", ["id", "id", "id*"]]);
function attribute(element, name) {
  const result = Ref();
  return $.AXUIElementCopyAttributeValue(element, $(name), result) === 0 ? result[0] : null;
}
function stringAttribute(element, name) {
  const value = attribute(element, name);
  if (value == null || $.CFGetTypeID(value) !== $.CFStringGetTypeID()) return "";
  return ObjC.unwrap(value);
}
function children(element, name, limit) {
  const array = attribute(element, name);
  if (array == null || $.CFGetTypeID(array) !== $.CFArrayGetTypeID()) return [];
  const result = [];
  for (let i = 0; i < Math.min(Number(array.count), limit); i++) result.push(array.objectAtIndex(i));
  return result;
}
function run([id, ownerPid, title]) {
  const rows = ObjC.deepUnwrap(ObjC.castRefToObject($.CGWindowListCopyWindowInfo(8, Number(id)))) || [];
  const metadata = rows.find(w => String(w.kCGWindowNumber) === id && w.kCGWindowOwnerPID === Number(ownerPid));
  if (!metadata) return "null";
  const app = $.AXUIElementCreateApplication(Number(ownerPid));
  const windowTitle = metadata.kCGWindowName || title;
  const matching = children(app, "AXWindows", 200)
    .filter(w => stringAttribute(w, "AXTitle") === windowTitle);
  if (matching.length !== 1) return "null";

  const limit = 8192;
  let text = "";
  let visited = 0;
  let truncated = false;
  const seen = new Set();
  const pending = [matching[0]];
  while (pending.length && visited < 400 && !truncated) {
    const element = pending.pop();
    visited++;
    if (stringAttribute(element, "AXSubrole") === "AXSecureTextField") continue;
    for (const name of ["AXTitle", "AXValue", "AXDescription"]) {
      const value = stringAttribute(element, name).trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      const line = text ? "\\n" + value : value;
      const remaining = limit - text.length;
      let part = line.slice(0, remaining);
      if (/[\\uD800-\\uDBFF]$/.test(part)) part = part.slice(0, -1);
      text += part;
      truncated = part.length < line.length;
      if (truncated) break;
    }
    if (!truncated) {
      const items = children(element, "AXChildren", 401);
      pending.push(...items.reverse());
    }
  }
  return JSON.stringify({ text, truncated: truncated || pending.length > 0 });
}
`;

function createDefaultShortcutRegistrar(): WindowSnapshotShortcutRegistrar | undefined {
  if (!globalShortcut || typeof globalShortcut.register !== "function" || typeof globalShortcut.unregister !== "function") {
    return undefined;
  }
  return {
    register: (accelerator, callback) => globalShortcut.register(accelerator, callback),
    unregister: (accelerator) => globalShortcut.unregister(accelerator),
  };
}

type Handle = (channel: string, listener: (event: Electron.IpcMainInvokeEvent, value: unknown) => unknown) => void;

export function registerWindowSnapshotIpc(handle: Handle, service: WindowSnapshotService): void {
  handle(windowSnapshotChannels.getSettings, () => service.getSettings());
  handle(windowSnapshotChannels.setSettings, (_event, value) => service.setSettings(settingsPatch.parse(value)));
  handle(windowSnapshotChannels.checkPermissions, () => service.checkPermissions());
  handle(windowSnapshotChannels.listWindows, () => service.listWindows());
  handle(windowSnapshotChannels.captureFrontmost, () => service.captureFrontmost());
  handle(windowSnapshotChannels.captureWindow, (_event, value) => service.captureWindow(captureRequest.parse(value).windowId));
  handle(windowSnapshotChannels.openPermissionSettings, (_event, value) =>
    service.openPermissionSettings(openPermissionSettingsRequest.parse(value).kind),
  );
}
