import { app, BrowserWindow, dialog, Menu, MenuItem, nativeTheme, screen, shell, type Session } from "electron";
import { initialWindowMaterial } from "./performance-window";
import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Rectangle } from "electron";
import type { Language } from "../../shared/contracts";
import { releaseOnRendererReset } from "../desktop-lifecycle";
import { installDesktopNavigationGuard } from "../desktop-navigation";
import { scheduleForcedExit, threadpoolStuckDialog } from "../health/threadpool-watchdog";
import type { KeychainService } from "../hosts";
import { currentLocalUser } from "../local-user";
import type { PluginFrameHost } from "../plugins/plugin-frame-host";
import type { ProductIdentity } from "../runtime-profile";
import { isTrustedMainWindowEvent, isTrustedRendererUrl, trustedRendererEntry } from "../trusted-renderer";
import { DEFAULT_RELEASES_URL, UpdateService, createElectronUpdaterDriver, createSimulatedUpdaterDriver } from "../updater";
import {
  computeOutwardCollapseBounds,
  computeOutwardExpandBounds,
  fitBoundsToWorkArea,
  type SurfaceWindowExpansionAnchor,
} from "../window-bounds";
import type { SurfaceWindowAdjustRequest, SurfaceWindowAdjustResult } from "../../shared/surface-workbench";

const WINDOW_BOUNDS_FILE = "window-bounds.json";
const WINDOW_BOUNDS_SAVE_DEBOUNCE_MS = 250;
const MAX_RENDERER_RECOVERY_RELOADS = 2;
const RENDERER_RECOVERY_WINDOW_MS = 60_000;
const MAIN_WINDOW_MIN_WIDTH = 820;
const MAIN_WINDOW_MIN_HEIGHT = 600;

export interface PersistedWindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PersistedWindowState {
  bounds?: PersistedWindowBounds;
  isMaximized?: boolean;
}

/** Window geometry is deliberately disabled for GUI and isolated profile runs. */
export function shouldPersistWindowState(testMode: boolean): boolean {
  return testMode !== true && process.env.MOSHI_TEST_MODE !== "1" && !process.env.MOSHI_TEST_PROFILE_DIR?.trim();
}

function finiteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

export function parsePersistedWindowState(value: unknown): PersistedWindowState | undefined {
  if (!value || typeof value !== "object") return undefined;
  const input = value as { bounds?: unknown; isMaximized?: unknown };
  let bounds: PersistedWindowBounds | undefined;
  if (input.bounds && typeof input.bounds === "object") {
    const candidate = input.bounds as Partial<PersistedWindowBounds>;
    if (finiteNumber(candidate.x) && finiteNumber(candidate.y) && finiteNumber(candidate.width) && finiteNumber(candidate.height)
      && candidate.width > 0 && candidate.height > 0) {
      bounds = {
        x: Math.round(candidate.x),
        y: Math.round(candidate.y),
        width: Math.round(candidate.width),
        height: Math.round(candidate.height),
      };
    }
  }
  const isMaximized = typeof input.isMaximized === "boolean" ? input.isMaximized : undefined;
  if (!bounds && isMaximized === undefined) return undefined;
  return { ...(bounds ? { bounds } : {}), ...(isMaximized !== undefined ? { isMaximized } : {}) };
}

export function clampPersistedWindowBounds(bounds: PersistedWindowBounds, workArea: Rectangle): PersistedWindowBounds {
  const width = Math.min(workArea.width, Math.max(MAIN_WINDOW_MIN_WIDTH, bounds.width));
  const height = Math.min(workArea.height, Math.max(MAIN_WINDOW_MIN_HEIGHT, bounds.height));
  return fitBoundsToWorkArea({ ...bounds, width, height }, workArea);
}

export function allowRendererRecoveryReload(attempts: number[], now = Date.now()): boolean {
  while (attempts.length > 0 && now - attempts[0]! >= RENDERER_RECOVERY_WINDOW_MS) attempts.shift();
  if (attempts.length >= MAX_RENDERER_RECOVERY_RELOADS) return false;
  attempts.push(now);
  return true;
}

function windowBoundsPath(userData: string): string {
  return join(userData, WINDOW_BOUNDS_FILE);
}

function loadPersistedWindowState(userData: string): PersistedWindowState | undefined {
  try {
    return parsePersistedWindowState(JSON.parse(readFileSync(windowBoundsPath(userData), "utf8")));
  } catch {
    return undefined;
  }
}

function savePersistedWindowState(userData: string, state: PersistedWindowState): void {
  try {
    writeFileSync(windowBoundsPath(userData), `${JSON.stringify(state)}\n`, { mode: 0o600 });
  } catch (error) {
    console.warn("Could not save window bounds", error);
  }
}

interface DesktopWindowOptions {
  appName: string;
  development: boolean;
  testMode: boolean;
  rendererPath: string;
  preloadPath: string;
  logWindow(window: BrowserWindow): void;
  pluginFrames(): PluginFrameHost | undefined;
  forgetPanelOwner(ownerId: number): void;
  detachWorkspaces(): void;
  closeTerminals(): void;
  onWindowFocused(): void;
  extraTrustedWindows?: () => readonly (BrowserWindow | null)[];
}

export function createDesktopWindow({
  appName, development, testMode, rendererPath, preloadPath, logWindow, pluginFrames,
  forgetPanelOwner, detachWorkspaces, closeTerminals, onWindowFocused, extraTrustedWindows,
}: DesktopWindowOptions) {
  let mainWindow: BrowserWindow | null = null;
  let windowFitTimer: ReturnType<typeof setTimeout> | undefined;
  let windowBoundsSaveTimer: ReturnType<typeof setTimeout> | undefined;
  let surfaceExpansionAnchor: (SurfaceWindowExpansionAnchor & {
    reportedWidthCss: number;
    collapseWidthDip: number;
  }) | null = null;
  const persistWindowState = shouldPersistWindowState(testMode);

  function collapseSurfaceExpansionOnReset(window: BrowserWindow): void {
    const anchor = surfaceExpansionAnchor;
    surfaceExpansionAnchor = null;
    if (!anchor || window.isDestroyed() || window.isMaximized() || window.isFullScreen()) return;
    const bounds = window.getBounds();
    const nextBounds = computeOutwardCollapseBounds(
      bounds,
      anchor,
      anchor.collapseWidthDip,
      screen.getDisplayMatching(bounds).workArea,
      MAIN_WINDOW_MIN_WIDTH,
    );
    window.setBounds(nextBounds, false);
  }

  function adjustSurfaceWindow(request: SurfaceWindowAdjustRequest): SurfaceWindowAdjustResult {
    if (!mainWindow || mainWindow.isDestroyed()) {
      surfaceExpansionAnchor = null;
      return { expanded: false, appliedDeltaWidth: 0 };
    }
    const widthCss = Number.isFinite(request.panelWidth) ? Math.max(0, Math.min(1600, request.panelWidth)) : 0;
    const zoomFactor = mainWindow.webContents.getZoomFactor();
    const toDip = (css: number) => Math.round(css * zoomFactor);
    if (surfaceExpansionAnchor && widthCss > 0 && widthCss !== surfaceExpansionAnchor.reportedWidthCss) {
      // Zoom alone never resizes the native window. Account only for actual splitter
      // movement, converting both ends of the drag at the same zoom.
      surfaceExpansionAnchor.collapseWidthDip += toDip(widthCss) - toDip(surfaceExpansionAnchor.reportedWidthCss);
      surfaceExpansionAnchor.reportedWidthCss = widthCss;
    }
    if (request.expanded) {
      if (surfaceExpansionAnchor) {
        return { expanded: true, appliedDeltaWidth: surfaceExpansionAnchor.appliedDeltaWidth };
      }
      if (mainWindow.isMaximized() || mainWindow.isFullScreen()) {
        return { expanded: true, appliedDeltaWidth: 0 };
      }
      const bounds = mainWindow.getBounds();
      const workArea = screen.getDisplayMatching(bounds).workArea;
      const { bounds: nextBounds, anchor } = computeOutwardExpandBounds(bounds, toDip(widthCss), workArea);
      if (!anchor) {
        return { expanded: true, appliedDeltaWidth: 0 };
      }
      surfaceExpansionAnchor = { ...anchor, reportedWidthCss: widthCss, collapseWidthDip: anchor.panelWidth };
      mainWindow.setBounds(nextBounds, false);
      return { expanded: true, appliedDeltaWidth: anchor.appliedDeltaWidth };
    }
    const anchor = surfaceExpansionAnchor;
    surfaceExpansionAnchor = null;
    if (!anchor || mainWindow.isMaximized() || mainWindow.isFullScreen()) {
      return { expanded: false, appliedDeltaWidth: 0 };
    }
    const bounds = mainWindow.getBounds();
    const workArea = screen.getDisplayMatching(bounds).workArea;
    const nextBounds = computeOutwardCollapseBounds(bounds, anchor, anchor.collapseWidthDip, workArea, MAIN_WINDOW_MIN_WIDTH);
    mainWindow.setBounds(nextBounds, false);
    return { expanded: false, appliedDeltaWidth: 0 };
  }

  function normalBounds(window: BrowserWindow): PersistedWindowBounds {
    const rawBounds = window.isMaximized() && typeof window.getNormalBounds === "function"
      ? window.getNormalBounds()
      : window.getBounds();
    const bounds = surfaceExpansionAnchor && !window.isMaximized() && !window.isFullScreen()
      ? computeOutwardCollapseBounds(
          rawBounds,
          surfaceExpansionAnchor,
          surfaceExpansionAnchor.collapseWidthDip,
          screen.getDisplayMatching(rawBounds).workArea,
          MAIN_WINDOW_MIN_WIDTH,
        )
      : rawBounds;
    return {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
    };
  }

  function saveWindowState(window: BrowserWindow): void {
    if (!persistWindowState || window.isDestroyed()) return;
    savePersistedWindowState(app.getPath("userData"), {
      bounds: normalBounds(window),
      isMaximized: window.isMaximized(),
    });
  }

  function flushWindowState(window: BrowserWindow): void {
    if (windowBoundsSaveTimer !== undefined) {
      clearTimeout(windowBoundsSaveTimer);
      windowBoundsSaveTimer = undefined;
    }
    saveWindowState(window);
  }

  function scheduleWindowStateSave(window: BrowserWindow): void {
    if (!persistWindowState || window.isDestroyed()) return;
    if (windowBoundsSaveTimer !== undefined) clearTimeout(windowBoundsSaveTimer);
    windowBoundsSaveTimer = setTimeout(() => {
      windowBoundsSaveTimer = undefined;
      saveWindowState(window);
    }, WINDOW_BOUNDS_SAVE_DEBOUNCE_MS);
  }

  function ensureMainWindowFitsCurrentDisplay(): void {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized() || mainWindow.isFullScreen()) return;
    const bounds = mainWindow.getBounds();
    const nextBounds = fitBoundsToWorkArea(bounds, screen.getDisplayMatching(bounds).workArea);
    if (
      nextBounds.x !== bounds.x ||
      nextBounds.y !== bounds.y ||
      nextBounds.width !== bounds.width ||
      nextBounds.height !== bounds.height
    ) {
      mainWindow.setBounds(nextBounds, false);
    }
  }

  function scheduleWindowFit(): void {
    if (windowFitTimer !== undefined) clearTimeout(windowFitTimer);
    windowFitTimer = setTimeout(() => {
      windowFitTimer = undefined;
      ensureMainWindowFitsCurrentDisplay();
    }, 120);
  }

  function rendererEntryUrl(): string {
    return trustedRendererEntry(process.env.ELECTRON_RENDERER_URL, rendererPath);
  }

  const trustedMainWindowSender = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
    isTrustedMainWindowEvent(event, mainWindow, rendererEntryUrl());

  function createWindow(): BrowserWindow {
    if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;
    const entry = rendererEntryUrl();
    const persisted = persistWindowState ? loadPersistedWindowState(app.getPath("userData")) : undefined;
    const restoredBounds = persisted?.bounds
      ? clampPersistedWindowBounds(persisted.bounds, screen.getDisplayMatching(persisted.bounds).workArea)
      : undefined;

    const window = new BrowserWindow({
      width: restoredBounds?.width ?? 1500,
      height: restoredBounds?.height ?? 960,
      ...(restoredBounds ? { x: restoredBounds.x, y: restoredBounds.y } : {}),
      minWidth: MAIN_WINDOW_MIN_WIDTH,
      minHeight: MAIN_WINDOW_MIN_HEIGHT,
      show: false,
      ...initialWindowMaterial(app.getPath("userData"), nativeTheme.shouldUseDarkColors, process.platform),
      ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const, trafficLightPosition: { x: 14, y: 17 } } : {}),
      title: appName,
      webPreferences: {
        preload: preloadPath,
        additionalArguments: [`--moshi-renderer-entry=${encodeURIComponent(entry)}`, `--moshi-local-user=${encodeURIComponent(currentLocalUser() ?? "")}`],
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Plugin panels only: every <webview> passes the attach gate below or never attaches.
        webviewTag: true,
      },
    });

    mainWindow = window;
    logWindow(window);
    const frames = pluginFrames();
    if (frames) frames.installAttachGate(window.webContents);
    else window.webContents.on("will-attach-webview", (event) => event.preventDefault());
    // A reload or a crashed renderer drops its panels; their tokens stop working.
    const ownerId = window.webContents.id;
    releaseOnRendererReset(window.webContents, () => {
      collapseSurfaceExpansionOnReset(window);
      forgetPanelOwner(ownerId);
      detachWorkspaces();
    });
    window.webContents.once("destroyed", () => forgetPanelOwner(ownerId));

    window.on("ready-to-show", () => {
      if (persisted?.isMaximized && !window.isMaximized()) window.maximize();
      else ensureMainWindowFitsCurrentDisplay();
      window.show();
    });
    const onWindowGeometryChanged = (): void => {
      scheduleWindowFit();
      scheduleWindowStateSave(window);
    };
    window.on("move", onWindowGeometryChanged);
    window.on("resize", onWindowGeometryChanged);
    window.on("maximize", () => scheduleWindowStateSave(window));
    window.on("unmaximize", () => scheduleWindowStateSave(window));
    window.on("focus", () => { if (!testMode) onWindowFocused(); });
    // `closed` can arrive after BrowserWindow has released its native handle,
    // so flush while the normal bounds are still queryable.
    window.on("close", () => flushWindowState(window));
    window.on("closed", () => {
      if (windowFitTimer !== undefined) {
        clearTimeout(windowFitTimer);
        windowFitTimer = undefined;
      }
      if (windowBoundsSaveTimer !== undefined) {
        clearTimeout(windowBoundsSaveTimer);
        windowBoundsSaveTimer = undefined;
      }
      if (mainWindow === window) {
        mainWindow = null;
        surfaceExpansionAnchor = null;
      }
      // TerminalManager owns renderer-facing PTYs. The remote tmux sessions and
      // their agents continue running, while abandoned local transports are
      // released when the UI disappears.
      closeTerminals();
      detachWorkspaces();
    });
    const rendererRecoveryTimes: number[] = [];
    window.webContents.on("render-process-gone", (_event, details) => {
      if (details.reason === "clean-exit" || window.isDestroyed() || window.webContents.isDestroyed()) return;
      const now = Date.now();
      if (!allowRendererRecoveryReload(rendererRecoveryTimes, now)) {
        console.error("Renderer crashed repeatedly; automatic reload limit reached.", details.reason);
        return;
      }
      try {
        window.webContents.reload();
      } catch (error) {
        console.error("Could not reload the renderer after a crash", error);
      }
    });
    releaseOnRendererReset(window.webContents, () => closeTerminals());
    window.on("page-title-updated", (event) => {
      if (!development && !testMode) return;
      event.preventDefault();
      window.setTitle(appName);
    });
    installDesktopNavigationGuard(window.webContents, entry, (url) => shell.openExternal(url));

    if (process.env.ELECTRON_RENDERER_URL) {
      void window.loadURL(entry);
    } else {
      void window.loadFile(rendererPath);
    }

    return window;
  }

  function showMainWindow(): BrowserWindow {
    const window = createWindow();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return window;
  }

  function installPermissions(session: Session): void {
    // Local fonts & audio: allowed only for Moshi's own trusted top-level renderer windows
    // (main workspace + floating voice companion).
    const ownWindow = (contents: Electron.WebContents | null): boolean => {
      if (!contents || contents.isDestroyed()) return false;
      const matchesMain = contents === mainWindow?.webContents;
      const matchesExtra = extraTrustedWindows?.().some((win) => win && !win.isDestroyed() && contents === win.webContents) ?? false;
      return (matchesMain || matchesExtra) && isTrustedRendererUrl(contents.getURL(), rendererEntryUrl());
    };
    const trustedMainFrame = (
      contents: Electron.WebContents | null,
      details: { isMainFrame: boolean; requestingUrl?: string },
    ): boolean => ownWindow(contents) && details.isMainFrame &&
      isTrustedRendererUrl(details.requestingUrl ?? "", rendererEntryUrl());
    session.setPermissionCheckHandler((webContents, permission, _origin, details) =>
      (!testMode && permission === "media" && details.mediaType === "audio" && trustedMainFrame(webContents, details)) ||
      (permission === "local-fonts" && ownWindow(webContents)));
    session.setPermissionRequestHandler((webContents, permission, callback, details) => {
      if (permission === "local-fonts") { callback(ownWindow(webContents)); return; }
      const mediaTypes = ("mediaTypes" in details ? details.mediaTypes : undefined) ?? [];
      callback(!testMode && permission === "media" && trustedMainFrame(webContents, details) &&
        mediaTypes.length > 0 && mediaTypes.every((type) => type === "audio"));
    });
  }

  function watchDisplays(): void {
    screen.on("display-added", scheduleWindowFit);
    screen.on("display-removed", scheduleWindowFit);
    screen.on("display-metrics-changed", scheduleWindowFit);
  }

  return {
    createWindow, showMainWindow, rendererEntryUrl, trustedMainWindowSender, installPermissions, watchDisplays,
    adjustSurfaceWindow,
    getMainWindow: () => mainWindow,
  };
}

const updateMenuId = "moshi-check-for-updates";

function updateMenuItem(language: Language, click: () => void): MenuItem {
  return new MenuItem({
    id: updateMenuId,
    label: language === "en" ? "Check for Updates…" : "检查更新…",
    click,
  });
}

export function refreshUpdateMenuItem(language: Language, checkForUpdates: () => void): void {
  const appMenu = Menu.getApplicationMenu();
  const firstSubmenu = appMenu?.items[0]?.submenu;
  if (!firstSubmenu) return;
  const existingIndex = firstSubmenu.items.findIndex((item) => item.id === updateMenuId);
  if (existingIndex === -1) return;
  const rebuiltSubmenu = new Menu();
  firstSubmenu.items.forEach((item, index) => {
    rebuiltSubmenu.append(index === existingIndex ? updateMenuItem(language, checkForUpdates) : item);
  });
  const rebuiltAppMenu = new Menu();
  appMenu.items.forEach((item, index) => {
    rebuiltAppMenu.append(index === 0 ? new MenuItem({ label: item.label, role: item.role, submenu: rebuiltSubmenu }) : item);
  });
  Menu.setApplicationMenu(rebuiltAppMenu);
}

export function installUpdateMenuItem(language: Language, checkForUpdates: () => void): void {
  const appMenu = Menu.getApplicationMenu();
  const firstSubmenu = appMenu?.items[0]?.submenu;
  if (firstSubmenu && !firstSubmenu.items.some((item) => item.id === updateMenuId)) {
    firstSubmenu.insert(Math.min(1, firstSubmenu.items.length), updateMenuItem(language, checkForUpdates));
    Menu.setApplicationMenu(appMenu);
  }
}

export function createThreadpoolRestartDialog(showMainWindow: () => BrowserWindow) {
  let activeDialog: AbortController | undefined;

  /**
   * Asks once per stuck episode. A normal quit is tried first (the Bot records its running steps
   * in the database, which does not need the thread pool), but Electron's exit itself waits for the
   * stuck pool, so a shell outside Moshi ends it after 10 s and, for the installed app, opens it
   * again. A development build is not reopened: electron-vite owns that process.
   */
  async function offerRestart(language: Language): Promise<void> {
    const canRelaunch = app.isPackaged && process.platform === "darwin";
    const text = threadpoolStuckDialog(language, canRelaunch);
    activeDialog?.abort();
    const closer = new AbortController();
    activeDialog = closer;
    const result = await dialog.showMessageBox(showMainWindow(), {
      signal: closer.signal, type: "error", title: text.title, message: text.message, detail: text.detail,
      buttons: text.buttons, defaultId: 0, cancelId: 1, noLink: true,
    });
    if (activeDialog === closer) activeDialog = undefined;
    if (closer.signal.aborted || result.response !== 0) return;
    // …/Moshi Hub.app/Contents/MacOS/Moshi Hub → …/Moshi Hub.app
    const bundle = resolve(process.execPath, "../../..");
    scheduleForcedExit(
      (command, args) => spawn(command, args, { detached: true, stdio: "ignore" }).unref(),
      { pid: process.pid, afterMs: 10_000, ...(canRelaunch ? { relaunch: ["/usr/bin/open", bundle] } : {}) },
    );
    app.quit();
  }

  return { offerRestart, dismiss: () => activeDialog?.abort() };
}

interface DesktopUpdaterOptions {
  dataDirectory: string;
  development: boolean;
  testMode: boolean;
  productIdentity: ProductIdentity;
  keychain: KeychainService;
  activeExecutionCount(): number;
  busyChatCount(): number;
  activeCliUpdateCount(): number;
  prepareForQuit(): Promise<void>;
}

export function createDesktopUpdater({
  dataDirectory, development, testMode, productIdentity, keychain,
  activeExecutionCount, busyChatCount, activeCliUpdateCount, prepareForQuit,
}: DesktopUpdaterOptions): UpdateService {
  const simulateUpdater = testMode || (!app.isPackaged && process.env.MOSHI_UPDATER_SIMULATE === "1");
  const updaterTokenRef = keychain.referenceForUpdater("github-token");
  return new UpdateService({
    currentVersion: app.getVersion(),
    dataDirectory,
    isPackaged: app.isPackaged,
    development: development,
    platform: process.platform,
    exePath: app.getPath("exe"),
    simulate: simulateUpdater,
    driver: simulateUpdater
      ? createSimulatedUpdaterDriver(app.getVersion(), DEFAULT_RELEASES_URL)
      : createElectronUpdaterDriver(productIdentity),
    privateTokenStore: {
      get: () => keychain.getSecret(updaterTokenRef).catch(() => null),
      set: (token) => keychain.setSecret(updaterTokenRef, token),
      clear: async () => {
        await keychain.deleteSecret(updaterTokenRef).catch(() => undefined);
      },
    },
    inspectActiveWork: () => {
      const activeExecutions = activeExecutionCount();
      const busyChats = busyChatCount();
      const runningCliUpdates = activeCliUpdateCount();
      const activeReasons: string[] = [];
      if (activeExecutions > 0) activeReasons.push(`${activeExecutions} 个正在推进的 Bot 任务`);
      if (busyChats > 0) activeReasons.push(`${busyChats} 个正在回复的对话`);
      if (runningCliUpdates > 0) activeReasons.push(`${runningCliUpdates} 个正在执行的 CLI 更新`);
      return { activeExecutions: activeExecutions + busyChats + runningCliUpdates, activeReasons };
    },
    prepareForQuit,
    onInstallOnQuitFallback: (reason) => {
      console.error("退出时安装更新失败，继续正常退出", reason);
      app.quit();
    },
  });
}
