import { normalize } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CoreRpcError,
  type ShellBrowserRequestParams,
  type ShellClipboardReadParams,
  type ShellClipboardReadResult,
  type ShellClipboardWriteParams,
  type ShellNotifyParams,
  type ShellOpenDialogParams,
  type ShellOpenDialogResult,
  type ShellOpenExternalParams,
  type ShellPushPanelEventParams,
  type ShellServicesHandler,
  type ShellSetBadgeParams,
} from "./core-launcher";

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  isMaximized?: boolean;
}

export interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface WindowBoundsStore {
  load(windowKey: string): WindowBounds | null | Promise<WindowBounds | null>;
  save(windowKey: string, bounds: WindowBounds): void | Promise<void>;
}

export interface SaveDialogParams {
  title?: string;
  defaultPath?: string;
  buttonLabel?: string;
  filters?: Array<{ name: string; extensions: string[] }>;
}

export interface SaveDialogResult {
  canceled: boolean;
  filePath?: string;
}

export interface MenuItemSpec {
  id?: string;
  label?: string;
  type?: "normal" | "separator" | "submenu" | "checkbox" | "radio";
  accelerator?: string;
  enabled?: boolean;
  checked?: boolean;
  submenu?: MenuItemSpec[];
  click?: () => void;
}

export interface ManagedWindowLike {
  readonly id: number;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  isMaximized(): boolean;
  restore(): void;
  maximize(): void;
  show(): void;
  hide(): void;
  focus(): void;
  close(): void;
  getBounds(): WindowBounds;
  setBounds(bounds: Pick<WindowBounds, "x" | "y" | "width" | "height">): void;
  on(event: "resize" | "move" | "close" | "closed" | "focus" | "blur", listener: () => void): void;
  removeListener?(event: string, listener: () => void): void;
}

export interface TrayLike {
  setToolTip(tooltip: string): void;
  setContextMenu(menu: unknown): void;
  on(event: "click" | "double-click" | "right-click", listener: () => void): void;
  destroy(): void;
}

export interface CreateWindowOptions {
  key: string;
  isMain?: boolean;
  title?: string;
  defaultBounds: Pick<WindowBounds, "width" | "height"> & Partial<Pick<WindowBounds, "x" | "y">>;
  minWidth?: number;
  minHeight?: number;
  show?: boolean;
}

export interface ElectronShellDeps {
  createBrowserWindow(options: {
    x?: number;
    y?: number;
    width: number;
    height: number;
    minWidth?: number;
    minHeight?: number;
    title?: string;
    show?: boolean;
  }): ManagedWindowLike;
  getDisplays(): DisplayWorkArea[];
  openExternal(url: string): Promise<void>;
  showOpenDialog(window: ManagedWindowLike | null, options: ShellOpenDialogParams): Promise<ShellOpenDialogResult>;
  showSaveDialog(window: ManagedWindowLike | null, options: SaveDialogParams): Promise<SaveDialogResult>;
  clipboard: {
    readText(): string;
    writeText(text: string): void;
    readImageDataUrl(): string | null;
    writeImageDataUrl(dataUrl: string): void;
  };
  showNotification(params: { title: string; body?: string }): void;
  setBadgeCount?(count: number): boolean | void;
  buildMenu?(template: MenuItemSpec[]): unknown;
  setApplicationMenu?(menu: unknown): void;
  createTray?(iconPath: string): TrayLike;
  getPathForFile?(file: unknown): string;
}

export interface WindowShellOptions {
  deps: ElectronShellDeps;
  boundsStore?: WindowBoundsStore;
  boundsSaveDebounceMs?: number;
  onBrowserRequest?: (params: ShellBrowserRequestParams, signal: AbortSignal) => Promise<unknown>;
  onPanelEvent?: (params: ShellPushPanelEventParams, signal: AbortSignal) => Promise<void>;
  onTrayClick?: () => void;
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(["https:", "http:", "mailto:"]);

export function validateExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new CoreRpcError("INVALID_ARGUMENT", "external URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new CoreRpcError("INVALID_ARGUMENT", `invalid external URL: ${trimmed}`);
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    throw new CoreRpcError("FORBIDDEN", `disallowed external URL protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}

/**
 * Clamp persisted window bounds into the nearest visible display work area so restored windows
 * never appear completely offscreen after display reconfiguration.
 */
export function clampBoundsToDisplays(
  bounds: WindowBounds,
  displays: readonly DisplayWorkArea[],
  minWidth = 320,
  minHeight = 240,
): WindowBounds {
  const width = Math.max(minWidth, Math.round(bounds.width));
  const height = Math.max(minHeight, Math.round(bounds.height));
  if (displays.length === 0) {
    return { x: Math.round(bounds.x), y: Math.round(bounds.y), width, height, isMaximized: bounds.isMaximized };
  }

  const intersecting = displays.find(
    (display) =>
      bounds.x < display.x + display.width - 40 &&
      bounds.x + width > display.x + 40 &&
      bounds.y < display.y + display.height - 40 &&
      bounds.y + height > display.y + 40,
  );
  const target = intersecting ?? displays[0]!;
  const clampedWidth = Math.min(width, target.width);
  const clampedHeight = Math.min(height, target.height);
  const clampedX = Math.max(target.x, Math.min(Math.round(bounds.x), target.x + target.width - clampedWidth));
  const clampedY = Math.max(target.y, Math.min(Math.round(bounds.y), target.y + target.height - clampedHeight));
  return {
    x: clampedX,
    y: clampedY,
    width: clampedWidth,
    height: clampedHeight,
    ...(bounds.isMaximized !== undefined ? { isMaximized: bounds.isMaximized } : {}),
  };
}

export type DroppedItem = string | { path?: string; url?: string } | unknown;

/**
 * Thin desktop-only OS/UI primitive adapter implementing `ShellServicesHandler`.
 */
export class WindowShell implements ShellServicesHandler {
  private readonly windows = new Map<string, ManagedWindowLike>();
  private readonly pendingOpens = new Map<string, Promise<ManagedWindowLike>>();
  private readonly boundsTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly badgeCounts = new Map<string, number>();
  private readonly boundsSaveDebounceMs: number;
  private mainWindowKey: string | null = null;
  private tray: TrayLike | null = null;

  constructor(private readonly options: WindowShellOptions) {
    this.boundsSaveDebounceMs = options.boundsSaveDebounceMs ?? 250;
  }

  getMainWindow(): ManagedWindowLike | null {
    if (!this.mainWindowKey) return null;
    const win = this.windows.get(this.mainWindowKey) ?? null;
    if (!win || win.isDestroyed()) {
      this.windows.delete(this.mainWindowKey);
      this.mainWindowKey = null;
      return null;
    }
    return win;
  }

  getWindow(key: string): ManagedWindowLike | null {
    const win = this.windows.get(key) ?? null;
    if (!win || win.isDestroyed()) {
      this.windows.delete(key);
      return null;
    }
    return win;
  }

  listWindowKeys(): string[] {
    for (const [key, win] of this.windows) {
      if (win.isDestroyed()) this.windows.delete(key);
    }
    return [...this.windows.keys()];
  }

  createWindow(config: CreateWindowOptions): Promise<ManagedWindowLike> {
    const key = config.key;
    const pending = this.pendingOpens.get(key);
    if (pending) return pending;

    let resolveOpen!: (window: Promise<ManagedWindowLike>) => void;
    const opening = new Promise<ManagedWindowLike>((resolve) => {
      resolveOpen = resolve;
    }).finally(() => this.pendingOpens.delete(key));
    this.pendingOpens.set(key, opening);
    resolveOpen(this.openWindow(config));
    return opening;
  }

  private async openWindow(config: CreateWindowOptions): Promise<ManagedWindowLike> {
    const existing = this.getWindow(config.key);
    if (existing) {
      this.focusWindow(config.key);
      return existing;
    }

    const saved = this.options.boundsStore ? await this.options.boundsStore.load(config.key) : null;
    const displays = this.options.deps.getDisplays();
    const initialBounds = saved
      ? clampBoundsToDisplays(saved, displays, config.minWidth ?? 320, config.minHeight ?? 240)
      : {
          x: config.defaultBounds.x,
          y: config.defaultBounds.y,
          width: config.defaultBounds.width,
          height: config.defaultBounds.height,
          isMaximized: false,
        };

    const win = this.options.deps.createBrowserWindow({
      x: initialBounds.x,
      y: initialBounds.y,
      width: initialBounds.width,
      height: initialBounds.height,
      minWidth: config.minWidth,
      minHeight: config.minHeight,
      title: config.title,
      show: config.show ?? true,
    });

    if (saved?.isMaximized) {
      win.maximize();
    }

    this.windows.set(config.key, win);
    if (config.isMain || this.mainWindowKey === null) {
      this.mainWindowKey = config.key;
    }

    const scheduleSave = (): void => {
      if (!this.options.boundsStore || win.isDestroyed()) return;
      const existingTimer = this.boundsTimers.get(config.key);
      if (existingTimer) clearTimeout(existingTimer);
      const timer = setTimeout(() => {
        this.boundsTimers.delete(config.key);
        this.persistBoundsNow(config.key, win);
      }, this.boundsSaveDebounceMs);
      this.boundsTimers.set(config.key, timer);
    };

    win.on("resize", scheduleSave);
    win.on("move", scheduleSave);
    win.on("close", () => {
      this.flushBoundsSave(config.key, win);
    });
    win.on("closed", () => {
      const pendingTimer = this.boundsTimers.get(config.key);
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        this.boundsTimers.delete(config.key);
      }
      if (this.windows.get(config.key) === win) {
        this.windows.delete(config.key);
      }
      if (this.mainWindowKey === config.key) {
        this.mainWindowKey = null;
      }
    });

    return win;
  }

  focusWindow(key?: string): boolean {
    const win = key ? this.getWindow(key) : this.getMainWindow();
    if (!win) return false;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return true;
  }

  closeWindow(key: string): void {
    const win = this.getWindow(key);
    if (!win) return;
    this.flushBoundsSave(key, win);
    win.close();
  }

  setApplicationMenu(template: MenuItemSpec[]): void {
    if (!this.options.deps.buildMenu || !this.options.deps.setApplicationMenu) return;
    const menu = this.options.deps.buildMenu(template);
    this.options.deps.setApplicationMenu(menu);
  }

  ensureTray(config: { iconPath: string; tooltip: string; menu?: MenuItemSpec[]; onClick?: () => void }): TrayLike | null {
    if (!this.options.deps.createTray) return null;
    if (!this.tray) {
      this.tray = this.options.deps.createTray(config.iconPath);
      this.tray.on("click", () => {
        if (config.onClick) {
          config.onClick();
        } else if (this.options.onTrayClick) {
          this.options.onTrayClick();
        } else {
          this.focusWindow();
        }
      });
    }
    this.tray.setToolTip(config.tooltip);
    if (config.menu && this.options.deps.buildMenu) {
      this.tray.setContextMenu(this.options.deps.buildMenu(config.menu));
    }
    return this.tray;
  }

  updateTrayMenu(menu: MenuItemSpec[]): void {
    if (!this.tray || !this.options.deps.buildMenu) return;
    this.tray.setContextMenu(this.options.deps.buildMenu(menu));
  }

  destroyTray(): void {
    if (!this.tray) return;
    this.tray.destroy();
    this.tray = null;
  }

  /**
   * Resolve dropped Electron File objects, `file://` URLs, or local path strings into normalized,
   * deduplicated absolute/local filesystem paths, rejecting null bytes and unsafe schemes.
   */
  resolveDroppedPaths(items: readonly DroppedItem[]): string[] {
    const resolved: string[] = [];
    const seen = new Set<string>();

    for (const item of items) {
      let candidate: string | null = null;
      if (typeof item === "string") {
        candidate = parseDroppedString(item);
      } else if (item && typeof item === "object") {
        if (this.options.deps.getPathForFile) {
          try {
            const fromWebUtils = this.options.deps.getPathForFile(item);
            if (fromWebUtils) candidate = parseDroppedString(fromWebUtils);
          } catch {
            // Fall through to object properties.
          }
        }
        if (!candidate) {
          const obj = item as { path?: unknown; url?: unknown };
          if (typeof obj.path === "string") {
            candidate = parseDroppedString(obj.path);
          } else if (typeof obj.url === "string") {
            candidate = parseDroppedString(obj.url);
          }
        }
      }

      if (!candidate || candidate.includes("\0")) continue;
      const clean = normalize(candidate);
      if (!seen.has(clean)) {
        seen.add(clean);
        resolved.push(clean);
      }
    }
    return resolved;
  }

  async openExternal(params: ShellOpenExternalParams, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "openExternal aborted");
    const safeUrl = validateExternalUrl(params.url);
    await this.options.deps.openExternal(safeUrl);
  }

  async showOpenDialog(params: ShellOpenDialogParams, signal: AbortSignal): Promise<ShellOpenDialogResult> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "showOpenDialog aborted");
    return await this.options.deps.showOpenDialog(this.getMainWindow(), params);
  }

  async showSaveDialog(params: SaveDialogParams, signal?: AbortSignal): Promise<SaveDialogResult> {
    if (signal?.aborted) throw new CoreRpcError("CANCELLED", "showSaveDialog aborted");
    return await this.options.deps.showSaveDialog(this.getMainWindow(), params);
  }

  async clipboardRead(params: ShellClipboardReadParams, signal: AbortSignal): Promise<ShellClipboardReadResult> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "clipboardRead aborted");
    if (params.format === "image") {
      return { imageDataUrl: this.options.deps.clipboard.readImageDataUrl() };
    }
    return { text: this.options.deps.clipboard.readText() };
  }

  async clipboardWrite(params: ShellClipboardWriteParams, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "clipboardWrite aborted");
    if (params.text !== undefined) {
      this.options.deps.clipboard.writeText(params.text);
    }
    if (params.imageDataUrl !== undefined) {
      this.options.deps.clipboard.writeImageDataUrl(params.imageDataUrl);
    }
  }

  async notify(params: ShellNotifyParams, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "notify aborted");
    this.options.deps.showNotification({
      title: params.title,
      ...(params.body ? { body: params.body } : {}),
    });
  }

  async setBadge(params: ShellSetBadgeParams, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "setBadge aborted");
    const sanitized = Math.max(0, Math.floor(params.count));
    if (sanitized === 0) {
      this.badgeCounts.delete(params.scope);
    } else {
      this.badgeCounts.set(params.scope, sanitized);
    }
    let total = 0;
    for (const value of this.badgeCounts.values()) total += value;
    this.options.deps.setBadgeCount?.(total);
  }

  async pushPanelEvent(params: ShellPushPanelEventParams, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "pushPanelEvent aborted");
    if (!this.options.onPanelEvent) {
      throw new CoreRpcError("UNAVAILABLE", "panel event sink not attached", true);
    }
    await this.options.onPanelEvent(params, signal);
  }

  async browserRequest(params: ShellBrowserRequestParams, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw new CoreRpcError("CANCELLED", "browserRequest aborted");
    if (!this.options.onBrowserRequest) {
      throw new CoreRpcError("UNAVAILABLE", "browser host not attached", true);
    }
    return await this.options.onBrowserRequest(params, signal);
  }

  dispose(): void {
    for (const timer of this.boundsTimers.values()) {
      clearTimeout(timer);
    }
    this.boundsTimers.clear();
    for (const [key, win] of [...this.windows.entries()]) {
      if (!win.isDestroyed()) {
        this.persistBoundsNow(key, win);
        win.close();
      }
    }
    this.windows.clear();
    this.mainWindowKey = null;
    this.destroyTray();
  }

  private flushBoundsSave(key: string, win: ManagedWindowLike): void {
    const timer = this.boundsTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.boundsTimers.delete(key);
    }
    this.persistBoundsNow(key, win);
  }

  private persistBoundsNow(key: string, win: ManagedWindowLike): void {
    if (!this.options.boundsStore || win.isDestroyed()) return;
    const raw = win.getBounds();
    const bounds: WindowBounds = {
      x: raw.x,
      y: raw.y,
      width: raw.width,
      height: raw.height,
      isMaximized: win.isMaximized(),
    };
    void Promise.resolve(this.options.boundsStore.save(key, bounds)).catch(() => undefined);
  }
}

function parseDroppedString(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//iu.test(trimmed)) {
    return null;
  }
  return trimmed;
}
