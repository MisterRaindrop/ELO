import { BrowserWindow, globalShortcut, screen, shell, type Rectangle } from "electron";
import { join } from "node:path";
import {
  VOICE_COMPANION_DEFAULT_SHORTCUT,
  voiceCompanionChannels,
  type VoiceCompanionFocus,
  type VoiceCompanionOpenOptions,
  type VoiceCompanionState,
  type VoiceCompanionWindowMode,
} from "../../shared/voice-companion";
import { installDesktopNavigationGuard } from "../desktop-navigation";
import { isTrustedMainWindowEvent } from "../trusted-renderer";
import { fitBoundsToWorkArea } from "../window-bounds";

const EXPANDED_DEFAULT_WIDTH = 420;
const EXPANDED_DEFAULT_HEIGHT = 620;
const EXPANDED_MIN_WIDTH = 340;
const EXPANDED_MIN_HEIGHT = 420;

const ORB_IDLE_SIZE = { width: 84, height: 84 };
const ORB_CALL_SIZE = { width: 220, height: 72 };
const ORB_APPROVAL_SIZE = { width: 376, height: 288 };
const EDGE_MARGIN = 22;

export interface VoiceCompanionWindowManagerOptions {
  mainWindow(): BrowserWindow | null;
  rendererEntryUrl(): string;
  localUser(): string | undefined;
  testMode?: boolean;
  shortcut?: string;
  preloadPath?: string;
  rendererPath?: string;
  onFocusUpdated?(focus: VoiceCompanionFocus | undefined): void;
  onOpenSettingsRequested?(): void;
}

export class VoiceCompanionWindowManager {
  private win: BrowserWindow | null = null;
  private ready: Promise<void> | null = null;
  private openState = false;
  private mode: VoiceCompanionWindowMode = "expanded";
  private alwaysOnTop = true;
  private pendingApprovalCount = 0;
  private callActive = false;
  private focus: VoiceCompanionFocus | undefined;
  private expandedBounds: Rectangle | null = null;
  private orbAnchor: { right: number; bottom: number } | null = null;
  private resizingProgrammatically = false;
  private disposed = false;
  private shortcutRegistered = false;
  private readonly shortcut: string;

  constructor(private readonly options: VoiceCompanionWindowManagerOptions) {
    this.shortcut = options.shortcut ?? VOICE_COMPANION_DEFAULT_SHORTCUT;
  }

  registerShortcut(): boolean {
    if (this.disposed || this.options.testMode || this.shortcutRegistered) return this.shortcutRegistered;
    if (!globalShortcut || typeof globalShortcut.register !== "function") return false;
    try {
      this.shortcutRegistered = globalShortcut.register(this.shortcut, () => {
        void this.toggle();
      });
    } catch {
      this.shortcutRegistered = false;
    }
    return this.shortcutRegistered;
  }

  getWindow(): BrowserWindow | null {
    return this.win && !this.win.isDestroyed() ? this.win : null;
  }

  isTrustedEvent(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
    const win = this.getWindow();
    if (!win) return false;
    return isTrustedMainWindowEvent(event, win, this.options.rendererEntryUrl());
  }

  getState(): VoiceCompanionState {
    return {
      open: this.openState && Boolean(this.getWindow()?.isVisible()),
      mode: this.mode,
      alwaysOnTop: this.alwaysOnTop,
      pendingApprovalCount: this.pendingApprovalCount,
      callActive: this.callActive,
      shortcut: this.shortcut,
      ...(this.focus ? { focus: this.focus } : {}),
    };
  }

  async open(opts?: VoiceCompanionOpenOptions): Promise<VoiceCompanionState> {
    if (this.disposed) return this.getState();
    this.mode = opts?.mode ?? this.mode;
    const win = await this.ensureWindow();
    if (!win || win.isDestroyed() || this.disposed) return this.getState();
    return this.showWindow(win);
  }

  close(): VoiceCompanionState {
    const win = this.getWindow();
    if (win) {
      this.captureCurrentGeometry(win);
      win.hide();
    }
    this.openState = false;
    this.broadcastState();
    return this.getState();
  }

  async toggle(): Promise<VoiceCompanionState> {
    const win = this.getWindow();
    if (this.openState && win?.isVisible()) {
      if (this.mode === "orb") {
        return this.setMode("expanded");
      }
      if (win.isFocused()) {
        return this.close();
      }
      win.show();
      win.focus();
      return this.getState();
    }
    return this.open({ mode: "expanded" });
  }

  async setMode(nextMode: VoiceCompanionWindowMode): Promise<VoiceCompanionState> {
    if (this.disposed) return this.getState();
    const win = this.getWindow();
    if (!this.openState || !win) return this.open({ mode: nextMode });
    if (win.isVisible()) this.captureCurrentGeometry(win);
    this.mode = nextMode;
    return this.showWindow(win);
  }

  setAlwaysOnTop(value: boolean): VoiceCompanionState {
    this.alwaysOnTop = value;
    const win = this.getWindow();
    if (win) this.applyFloatingBehavior(win);
    this.broadcastState();
    return this.getState();
  }

  setCallActive(active: boolean): VoiceCompanionState {
    if (this.callActive === active) return this.getState();
    this.callActive = active;
    const win = this.getWindow();
    if (win && this.openState && this.mode === "orb" && this.pendingApprovalCount === 0) {
      this.applyWindowGeometry(win);
    }
    this.broadcastState();
    return this.getState();
  }

  setPendingApprovalCount(count: number): VoiceCompanionState {
    const normalized = Math.max(0, Math.floor(count));
    const hadApprovals = this.pendingApprovalCount > 0;
    const hasApprovals = normalized > 0;
    if (this.pendingApprovalCount === normalized) return this.getState();
    this.pendingApprovalCount = normalized;
    const win = this.getWindow();
    if (hasApprovals && !this.openState && !this.options.testMode) {
      // Automatically surface the floating orb confirmation card when an action needs approval.
      void this.open({ mode: "orb" });
      return this.getState();
    }
    if (win && this.openState && this.mode === "orb" && hadApprovals !== hasApprovals) {
      this.applyWindowGeometry(win);
      if (hasApprovals) win.showInactive();
    }
    this.broadcastState();
    return this.getState();
  }

  setFocus(focus: VoiceCompanionFocus | undefined): VoiceCompanionState {
    this.focus = focus;
    this.options.onFocusUpdated?.(focus);
    this.broadcastState();
    return this.getState();
  }

  moveBy(dx: number, dy: number): void {
    const win = this.getWindow();
    if (!win || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
    const stepX = Math.round(dx);
    const stepY = Math.round(dy);
    const bounds = win.getBounds();
    // Follow the pointer onto adjacent displays. A zero delta is the drag-end
    // check, when the native window position may have settled asynchronously.
    const target = { ...bounds, x: bounds.x + stepX, y: bounds.y + stepY };
    const next = this.mode === "orb"
      ? fitBoundsToWorkArea(target, screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea)
      : target;
    if (next.x === bounds.x && next.y === bounds.y) return;
    this.resizingProgrammatically = true;
    try {
      win.setPosition(next.x, next.y, false);
      this.captureCurrentGeometry(win);
    } finally {
      this.resizingProgrammatically = false;
    }
  }

  requestOpenSettings(): void {
    this.options.onOpenSettingsRequested?.();
    const main = this.options.mainWindow();
    if (main && !main.isDestroyed() && !main.webContents.isDestroyed()) {
      if (main.isMinimized()) main.restore();
      main.show();
      main.focus();
      main.webContents.send(voiceCompanionChannels.openSettingsRequested);
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.shortcutRegistered && globalShortcut && typeof globalShortcut.unregister === "function") {
      try { globalShortcut.unregister(this.shortcut); } catch { /* Ignore teardown failure. */ }
      this.shortcutRegistered = false;
    }
    const win = this.win;
    this.win = null;
    this.ready = null;
    this.openState = false;
    if (win && !win.isDestroyed()) {
      win.destroy();
    }
  }

  private showWindow(win: BrowserWindow): VoiceCompanionState {
    this.applyWindowGeometry(win);
    this.applyFloatingBehavior(win);
    if (win.isMinimized()) win.restore();
    if (this.mode === "expanded") {
      win.show();
      win.focus();
    } else {
      win.showInactive();
    }
    this.openState = true;
    return this.broadcastState();
  }

  private broadcastState(): VoiceCompanionState {
    const state = this.getState();
    for (const target of [this.options.mainWindow(), this.getWindow()]) {
      if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
        try { target.webContents.send(voiceCompanionChannels.changed, state); }
        catch { /* Ignore transient teardown errors. */ }
      }
    }
    return state;
  }

  private targetWorkArea(): Rectangle {
    const win = this.getWindow();
    if (win && win.isVisible()) return screen.getDisplayMatching(win.getBounds()).workArea;
    const main = this.options.mainWindow();
    if (main && !main.isDestroyed()) return screen.getDisplayMatching(main.getBounds()).workArea;
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
  }

  private orbSize(): { width: number; height: number } {
    if (this.pendingApprovalCount > 0) return ORB_APPROVAL_SIZE;
    if (this.callActive) return ORB_CALL_SIZE;
    return ORB_IDLE_SIZE;
  }

  private computeBounds(): Rectangle {
    const workArea = this.targetWorkArea();
    if (this.mode === "expanded") {
      const base: Rectangle = this.expandedBounds ?? {
        x: workArea.x + workArea.width - EXPANDED_DEFAULT_WIDTH - EDGE_MARGIN,
        y: workArea.y + workArea.height - EXPANDED_DEFAULT_HEIGHT - EDGE_MARGIN,
        width: EXPANDED_DEFAULT_WIDTH,
        height: EXPANDED_DEFAULT_HEIGHT,
      };
      return fitBoundsToWorkArea({
        x: base.x,
        y: base.y,
        width: Math.max(EXPANDED_MIN_WIDTH, Math.min(workArea.width - 24, base.width)),
        height: Math.max(EXPANDED_MIN_HEIGHT, Math.min(workArea.height - 24, base.height)),
      }, workArea);
    }

    const { width, height } = this.orbSize();
    const right = this.orbAnchor?.right ?? (workArea.x + workArea.width - EDGE_MARGIN);
    const bottom = this.orbAnchor?.bottom ?? (workArea.y + workArea.height - EDGE_MARGIN);
    return fitBoundsToWorkArea({
      x: Math.round(right - width),
      y: Math.round(bottom - height),
      width,
      height,
    }, workArea);
  }

  private captureCurrentGeometry(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const bounds = win.getBounds();
    if (this.mode === "expanded") {
      this.expandedBounds = { ...bounds };
    } else {
      this.orbAnchor = { right: bounds.x + bounds.width, bottom: bounds.y + bounds.height };
    }
  }

  private applyWindowGeometry(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const bounds = this.computeBounds();
    this.resizingProgrammatically = true;
    try {
      // AppKit can clamp the new bounds to the previous mode's size constraints.
      win.setResizable(true);
      win.setMinimumSize(Math.min(bounds.width, ORB_IDLE_SIZE.width), Math.min(bounds.height, ORB_IDLE_SIZE.height));
      win.setBounds(bounds, false);
      if (this.mode === "expanded") {
        win.setMinimumSize(EXPANDED_MIN_WIDTH, EXPANDED_MIN_HEIGHT);
        win.setResizable(true);
      } else {
        win.setMinimumSize(bounds.width, bounds.height);
        win.setResizable(false);
      }
    } finally {
      this.resizingProgrammatically = false;
    }
  }

  private applyFloatingBehavior(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    if (this.alwaysOnTop) {
      win.setAlwaysOnTop(true, process.platform === "darwin" ? "floating" : "screen-saver");
    } else {
      win.setAlwaysOnTop(false);
    }
    if (process.platform === "darwin" && typeof win.setVisibleOnAllWorkspaces === "function") {
      win.setVisibleOnAllWorkspaces(this.alwaysOnTop, { visibleOnFullScreen: true });
    }
  }

  private async ensureWindow(): Promise<BrowserWindow | null> {
    const existing = this.getWindow();
    if (existing) {
      if (this.ready) await this.ready;
      return this.getWindow();
    }

    const entry = this.options.rendererEntryUrl();
    const bounds = this.computeBounds();
    const preloadPath = this.options.preloadPath ?? join(__dirname, "../preload/index.cjs");
    const rendererPath = this.options.rendererPath ?? join(__dirname, "../renderer/index.html");

    const win = new BrowserWindow({
      ...bounds,
      minWidth: this.mode === "expanded" ? EXPANDED_MIN_WIDTH : ORB_IDLE_SIZE.width,
      minHeight: this.mode === "expanded" ? EXPANDED_MIN_HEIGHT : ORB_IDLE_SIZE.height,
      frame: false,
      transparent: true,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: this.mode === "expanded",
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      show: false,
      title: "ELO Voice",
      webPreferences: {
        preload: preloadPath,
        additionalArguments: [
          `--moshi-renderer-entry=${encodeURIComponent(entry)}`,
          `--moshi-local-user=${encodeURIComponent(this.options.localUser() ?? "")}`,
        ],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    });

    this.win = win;
    this.applyFloatingBehavior(win);
    installDesktopNavigationGuard(win.webContents, entry, (url) => shell.openExternal(url));
    win.webContents.on("will-attach-webview", (event) => event.preventDefault());

    win.on("move", () => {
      if (!this.resizingProgrammatically) this.captureCurrentGeometry(win);
    });
    win.on("resize", () => {
      if (!this.resizingProgrammatically) this.captureCurrentGeometry(win);
    });
    // Hide instead of destroying on user close so active voice sessions stay warm.
    win.on("close", (event) => {
      if (!this.disposed) {
        event.preventDefault();
        this.close();
      }
    });
    win.once("closed", () => {
      if (this.win === win) {
        this.win = null;
        this.ready = null;
        this.openState = false;
        this.broadcastState();
      }
    });

    const hash = "voice-companion";
    this.ready = (async () => {
      if (win.isDestroyed()) return;
      if (process.env.ELECTRON_RENDERER_URL) {
        await win.loadURL(`${entry}#${hash}`);
      } else {
        await win.loadFile(rendererPath, { hash });
      }
    })();

    try {
      await this.ready;
    } catch (error) {
      console.error("加载语音伴随悬浮窗失败", error);
      if (!win.isDestroyed()) win.destroy();
      return null;
    }
    return this.getWindow();
  }
}
