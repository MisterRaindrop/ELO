import { BrowserWindow, screen, shell } from "electron";
import { spawn, type ChildProcess } from "node:child_process";
import { CodeSnapState, computeNativePreviewBounds, detectSnapEdge } from "./CodeSnapState";
import { join } from "node:path";
import type {
  CodePopoutDockRequest,
  CodePopoutPayload,
  CodeTransferReceipt,
  SurfaceSnapEdge,
  SurfaceWorkbenchEvent,
} from "../../shared/surface-workbench";
import { installDesktopNavigationGuard } from "../desktop-navigation";
import { isTrustedMainWindowEvent } from "../trusted-renderer";
import { fitBoundsToWorkArea } from "../window-bounds";

// NSEvent.pressedMouseButtons is a read-only global state query. It requires no
// accessibility/event-tap permission and works inside macOS native window moves.
const MOUSE_STATE_SCRIPT = `ObjC.import('AppKit'); ObjC.import('Foundation');
var output = $.NSFileHandle.fileHandleWithStandardOutput, last = -1;
while (true) {
  var down = Number($.NSEvent.pressedMouseButtons) & 1;
  if (down !== last) { output.writeData($(String(down) + '\\n').dataUsingEncoding($.NSUTF8StringEncoding)); last = down; }
  $.NSThread.sleepForTimeInterval(0.025);
}`;

const MIN_POPUP_WIDTH = 540;
const TRANSFER_TIMEOUT_MS = 30_000;

export class CodePopoutWindowManager {
  private popup: BrowserWindow | null = null;
  private payload: CodePopoutPayload | null = null;
  private opening: Promise<{ open: boolean }> | null = null;
  private dockRequest: (CodePopoutDockRequest & { finish(ok: boolean): void }) | null = null;
  private pendingTransfer?: { id: string; toPopout: boolean; finish(ok: boolean): void };
  private lastSnapEdge: SurfaceSnapEdge | null = null;
  private snapState = new CodeSnapState();
  private snapPoll: ReturnType<typeof setInterval> | null = null;
  private lastMovement = 0;
  private mouseObserver: ChildProcess | null = null;
  private previewWindow: BrowserWindow | null = null;
  private previewLoaded = false;
  private previewLevel: "screen-saver" | "floating" | null = null;
  private mouseDown: boolean | null = null;

  constructor(
    private readonly options: {
      mainWindow(): BrowserWindow | null;
      rendererEntryUrl(): string;
      localUser(): string | undefined;
      emitToMain(event: SurfaceWorkbenchEvent): void;
      emitToAll(event: SurfaceWorkbenchEvent): void;
    },
  ) {}

  getWindow(): BrowserWindow | null {
    return this.popup && !this.popup.isDestroyed() ? this.popup : null;
  }

  getState(): { open: boolean; payload?: CodePopoutPayload } {
    const win = this.getWindow();
    if (!win || !this.payload) return { open: false };
    // The standalone renderer needs its payload during startup.
    return { open: this.opening === null, payload: this.payload };
  }

  isTrustedEvent(event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean {
    const win = this.getWindow();
    if (!win) return false;
    return isTrustedMainWindowEvent(event, win, this.options.rendererEntryUrl());
  }

  private waitForTransfer(id: string, toPopout: boolean): Promise<boolean> {
    return new Promise((resolve) => {
      const finish = (ok: boolean): void => {
        clearTimeout(timer);
        this.pendingTransfer = undefined;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), TRANSFER_TIMEOUT_MS);
      this.pendingTransfer = { id, toPopout, finish };
    });
  }

  transferReady({ id, restored }: CodeTransferReceipt, fromPopout: boolean): void {
    const pending = this.pendingTransfer;
    if (pending && pending.id === id && pending.toPopout === fromPopout) pending.finish(restored);
  }

  open(payload: CodePopoutPayload): { open: boolean } | Promise<{ open: boolean }> {
    const existing = this.getWindow();
    if (existing) {
      // Refocusing preserves the original workspace and scope. Only the paste target changes.
      if (this.payload) this.payload = { ...this.payload, targetSessionName: payload.targetSessionName };
      if (this.opening) return this.opening;
      if (existing.isMinimized()) existing.restore();
      existing.focus();
      return { open: true };
    }

    const entry = this.options.rendererEntryUrl();
    let width = Math.max(640, Math.min(1600, Math.round(payload.width ?? 1020)));
    const height = Math.max(460, Math.min(1200, Math.round(payload.height ?? 720)));
    const main = this.options.mainWindow();
    const mainBounds = main && !main.isDestroyed() ? main.getBounds() : null;
    const dropPoint = typeof payload.screenX === "number" && typeof payload.screenY === "number"
      ? { x: Math.round(payload.screenX), y: Math.round(payload.screenY) }
      : null;
    const { workArea } = dropPoint ? screen.getDisplayNearestPoint(dropPoint)
      : mainBounds ? screen.getDisplayMatching(mainBounds) : screen.getPrimaryDisplay();
    let x = workArea.x + (workArea.width - width) / 2;
    let y = workArea.y + (workArea.height - height) / 2;
    if (dropPoint) {
      x = dropPoint.x - width / 2;
      y = dropPoint.y - 24;
    } else if (mainBounds) {
      const right = mainBounds.x + mainBounds.width + 12;
      const rightSpace = workArea.x + workArea.width - right;
      const leftSpace = mainBounds.x - workArea.x - 12;
      if (rightSpace >= width || (rightSpace >= leftSpace && rightSpace >= MIN_POPUP_WIDTH)) {
        width = Math.min(width, rightSpace);
        x = right;
      } else if (leftSpace >= MIN_POPUP_WIDTH) {
        width = Math.min(width, leftSpace);
        x = mainBounds.x - width - 12;
      } else {
        x = mainBounds.x + Math.max(60, mainBounds.width - width + 40);
      }
      y = mainBounds.y + 44;
    }
    const bounds = fitBoundsToWorkArea({ x: Math.round(x), y: Math.round(y), width, height }, workArea);

    const popup = new BrowserWindow({
      ...bounds,
      minWidth: Math.min(MIN_POPUP_WIDTH, bounds.width),
      minHeight: Math.min(380, bounds.height),
      show: false,
      backgroundColor: payload.colorScheme === "light" ? "#ffffff" : "#111114",
      title: payload.workspacePath
        ? `Code · ${payload.workspacePath.split("/").pop() || payload.workspacePath}`
        : "ELO · Code",
      titleBarStyle: "hiddenInset",
      ...(process.platform === "darwin" ? { trafficLightPosition: { x: 12, y: 12 } } : {}),
      webPreferences: {
        preload: join(__dirname, "../preload/index.cjs"),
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

    this.popup = popup;
    this.payload = { ...payload };
    installDesktopNavigationGuard(popup.webContents, entry, (url) => shell.openExternal(url));
    popup.webContents.on("will-attach-webview", (event) => event.preventDefault());
    popup.webContents.on("will-prevent-unload", () => {
      this.dockRequest?.finish(false);
      this.dockRequest = null;
    });

    const { ownerScopeKey, language } = payload;
    this.opening = new Promise((resolve) => {
      const failLoad = (): void => {
        if (!popup.isDestroyed()) popup.destroy();
      };
      // The renderer can request its payload before loadURL resolves. Install the
      // acknowledgement first and leave the source editor mounted until both finish.
      const restored = payload.transfer
        ? this.waitForTransfer(payload.transfer.id, true).then(ok => { if (!ok) failLoad(); })
        : undefined;
      const onFailLoad = (_event: Electron.Event, _code: number, _description: string, _url: string, isMainFrame: boolean): void => {
        if (isMainFrame) failLoad();
      };
      popup.webContents.on("did-fail-load", onFailLoad);
      popup.once("closed", () => {
        this.pendingTransfer?.finish(false);
        const announcedOpen = this.opening === null;
        const dockRequest = this.dockRequest;
        this.clearSnapPreview();
        this.popup = null;
        this.payload = null;
        this.opening = null;
        this.dockRequest = null;
        if (dockRequest) {
          this.finishDock(dockRequest, ownerScopeKey);
          dockRequest.finish(true);
        } else if (announcedOpen) {
          this.options.emitToMain({ type: "code-popout-changed", open: false, reason: "closed", ownerScopeKey });
        }
        resolve({ open: false });
      });

      const hash = `surface-popout=${encodeURIComponent(JSON.stringify({ kind: "code" }))}`;
      void Promise.resolve().then(() => {
        if (popup.isDestroyed()) return;
        return process.env.ELECTRON_RENDERER_URL
          ? popup.loadURL(`${entry}#${hash}`)
          : popup.loadFile(join(__dirname, "../renderer/index.html"), { hash });
      }).then(() => restored).then(() => {
        if (popup.isDestroyed()) return;
        if (this.payload) delete this.payload.transfer;
        popup.webContents.removeListener("did-fail-load", onFailLoad);
        popup.show();
        if (popup.isDestroyed()) return;
        if (payload.snapDockingEnabled === true) this.startSnapTracking(popup, language);
        this.opening = null;
        this.options.emitToMain({ type: "code-popout-changed", open: true, ownerScopeKey });
        resolve({ open: true });
      }).catch(failLoad);
    });
    return this.opening;
  }

  private startSnapTracking(popup: BrowserWindow, language: string): void {
    const clearSnapPreview = (): void => this.clearSnapPreview();
    const updatePreview = (): void => {
      const owner = this.options.mainWindow();
      if (!owner || owner.isDestroyed() || owner.isMinimized() || !owner.isVisible() ||
          popup.isDestroyed() || !popup.isVisible() || !popup.isFocused()) { clearSnapPreview(); return; }
      const edge = detectSnapEdge(screen.getCursorScreenPoint(), owner.getBounds());
      this.snapState.preview(edge, Date.now());
      if (edge !== this.lastSnapEdge) {
        this.lastSnapEdge = edge;
        this.options.emitToAll({ type: "code-popout-snap-preview", edge });
      }
      if (edge) {
        if (!this.previewWindow) this.createNativePreview(language);
        this.showNativePreview(owner, edge);
      } else this.hideNativePreview();
    };
    const handleMove = (): void => {
      if (this.dockRequest || this.popup !== popup || !popup.isFocused() || !popup.isVisible()) return;
      this.lastMovement = Date.now();
      if (!this.snapPoll) this.beginDrag(updatePreview);
      this.snapState.move(this.lastMovement, this.mouseDown !== false);
      updatePreview();
    };
    popup.on("move", handleMove);
    popup.on("hide", clearSnapPreview);
    popup.on("blur", clearSnapPreview);
    popup.on("minimize", clearSnapPreview);
    popup.on("moved", () => {
      // On Windows moved is an end-of-move event. macOS additionally needs the
      // observed physical mouse-up; pauses in a native move must never dock.
      if (process.platform === "win32") this.snapState.release(Date.now());
      if (this.snapState.active) updatePreview();
    });
  }

  private beginDrag(updatePreview: () => void): void {
    if (process.platform === "darwin") {
      const observer = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", MOUSE_STATE_SCRIPT], { stdio: ["ignore", "pipe", "ignore"] });
      this.mouseObserver = observer;
      let pending = "";
      observer.stdout?.on("data", (data: Buffer) => {
        if (this.mouseObserver !== observer) return;
        pending += data.toString();
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          const down = line.trim() === "1";
          // A programmatic move, or a gesture that ended before observation,
          // cannot authorize docking. Only a witnessed down -> up may do that.
          if (this.mouseDown === null && !down) { this.clearSnapPreview(); return; }
          if (down && this.mouseDown === false) { this.clearSnapPreview(); return; }
          if (this.mouseDown === true && !down) this.snapState.release(Date.now());
          this.mouseDown = down;
        }
      });
      const observerStopped = (): void => {
        if (this.mouseObserver !== observer) return;
        this.mouseObserver = null;
        this.clearSnapPreview();
      };
      observer.on("error", observerStopped);
      observer.on("exit", observerStopped);
    }
    // Polling also clears the preview when the pointer leaves an edge during a
    // native tracking-loop pause, even if Electron emits no further move event.
    this.snapPoll = setInterval(() => {
      // No further native event is guaranteed (including on Linux). A pause
      // expires the gesture without docking. The next move starts a new one.
      if (!this.snapState.active || Date.now() - this.lastMovement >= 2_000) {
        this.clearSnapPreview();
        return;
      }
      updatePreview();
      if (this.snapState.canDock(Date.now()) && (process.platform !== "darwin" || this.mouseDown === false)) {
        const edge = this.snapState.edge!;
        void this.dock({ dockEdge: edge });
      } else if (this.snapState.releasedAndStopped(Date.now())) {
        this.clearSnapPreview();
      }
    }, 25);
  }

  async dock(req?: CodePopoutDockRequest): Promise<boolean> {
    const popup = this.getWindow();
    if (!popup) {
      this.finishDock(req);
      return !req?.transfer;
    }
    if (this.opening || this.dockRequest || this.pendingTransfer) return false;
    this.clearSnapPreview();
    const dockEdge = req?.dockEdge ?? this.payload?.dockEdge;
    if (!req?.transfer) {
      // Native snap and the main-window handle must capture the live popout too.
      this.options.emitToAll({ type: "code-popout-dock-request", dockEdge });
      return true;
    }
    const { transfer } = req;
    const ownerScopeKey = this.payload?.ownerScopeKey;
    const owner = this.options.mainWindow();
    if (!owner || owner.isDestroyed()) return false;
    const restored = this.waitForTransfer(transfer.id, false);
    this.options.emitToMain({ type: "code-popout-restore", ownerScopeKey, transfer });
    let closed = false;
    if (await restored && this.getWindow() === popup && this.options.mainWindow() === owner && !owner.isDestroyed()) {
      closed = await new Promise<boolean>((finish) => {
        this.dockRequest = { ...req, transfer: undefined, dockEdge, finish };
        popup.close();
      });
    }
    if (!closed) this.options.emitToMain({ type: "code-popout-cancel", ownerScopeKey, id: transfer.id });
    return closed;
  }

  private finishDock(req?: CodePopoutDockRequest, ownerScopeKey?: string): void {
    this.options.emitToMain({
      type: "code-popout-changed",
      open: false,
      reason: "return",
      ownerScopeKey,
      dockEdge: req?.dockEdge,
      activeFilePath: req?.activeFilePath,
      activeLine: req?.activeLine,
    });
    const owner = this.options.mainWindow();
    if (owner && !owner.isDestroyed()) {
      if (owner.isMinimized()) owner.restore();
      owner.focus();
    }
  }

  private createNativePreview(language: string): void {
    const preview = new BrowserWindow({ width: 100, height: 100, show: false, transparent: true, frame: false, focusable: false, skipTaskbar: true, resizable: false, hasShadow: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
    this.previewWindow = preview;
    preview.setIgnoreMouseEvents(true);
    preview.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    const labels = language === "zh-CN" ? { top: "松手停靠到顶部", bottom: "松手停靠到底部", left: "松手停靠到左侧", right: "松手停靠到右侧" } : { top: "Release to dock to Top", bottom: "Release to dock to Bottom", left: "Release to dock to Left", right: "Release to dock to Right" };
    const html = `<html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}body{box-sizing:border-box;border:2px solid #0a84ff;border-radius:10px;background:rgba(10,132,255,.24);display:flex;align-items:center;justify-content:center;font:12px -apple-system,sans-serif}span{border-radius:20px;background:#0a84ff;color:white;padding:7px 14px;white-space:nowrap}span{display:none}body[data-edge=top] .top,body[data-edge=bottom] .bottom,body[data-edge=left] .left,body[data-edge=right] .right{display:block}</style><body>${Object.entries(labels).map(([edge, label]) => `<span class="${edge}">${label}</span>`).join("")}</body></html>`;
    void preview.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => { if (this.previewWindow === preview) this.previewLoaded = true; }).catch(() => {});
  }

  private showNativePreview(owner: BrowserWindow, edge: SurfaceSnapEdge): void {
    const preview = this.previewWindow;
    if (!preview || preview.isDestroyed() || !this.previewLoaded) return;
    const bounds = owner.getBounds();
    const level = owner.isFullScreen() ? "screen-saver" : "floating";
    if (this.previewLevel !== level) {
      preview.setAlwaysOnTop(true, level);
      this.previewLevel = level;
    }
    preview.setBounds(computeNativePreviewBounds(bounds, edge, screen.getDisplayMatching(bounds).workArea));
    if (this.previewEdge !== edge) {
      this.previewEdge = edge;
      void preview.webContents.executeJavaScript(`document.body.dataset.edge = ${JSON.stringify(edge)}`).catch(() => {});
    }
    if (!preview.isVisible()) preview.showInactive();
  }
  private previewEdge: SurfaceSnapEdge | null = null;

  private hideNativePreview(): void {
    const preview = this.previewWindow;
    if (preview && !preview.isDestroyed() && this.previewLevel !== null) {
      preview.hide();
      preview.setAlwaysOnTop(false);
    }
    this.previewEdge = null;
    this.previewLevel = null;
  }

  private clearSnapPreview(): void {
    this.snapState.clear();
    this.stopSnapTracking();
    if (this.lastSnapEdge !== null) {
      this.lastSnapEdge = null;
      this.options.emitToAll({ type: "code-popout-snap-preview", edge: null });
    }
  }

  private stopSnapTracking(): void {
    if (this.snapPoll) clearInterval(this.snapPoll);
    this.snapPoll = null;
    const observer = this.mouseObserver;
    this.mouseObserver = null;
    observer?.kill();
    this.mouseDown = null;
    if (this.previewWindow && !this.previewWindow.isDestroyed()) this.previewWindow.destroy();
    this.previewLevel = null;
    this.previewWindow = null;
    this.previewLoaded = false;
    this.previewEdge = null;
  }

  dispose(): void {
    this.clearSnapPreview();
    const popup = this.getWindow();
    if (this.opening) popup?.destroy();
    else popup?.close();
  }
}
