import { randomUUID } from "node:crypto";
import { join, posix } from "node:path";
import { BrowserWindow, screen, shell } from "electron";
import {
  checkedTransfer, markdownPopoutChannels as md,
  type MarkdownAppearance, type MarkdownPopoutEvent, type MarkdownPopoutOpen, type MarkdownPopoutOwner,
  type MarkdownPopoutState, type MarkdownPopoutTransfer, type MarkdownRestoreReceipt,
} from "../../shared/markdown-popout";
import type { SurfaceWorkbenchEvent } from "../../shared/surface-workbench";
import { installDesktopNavigationGuard } from "../desktop-navigation";
import { isTrustedMainWindowEvent } from "../trusted-renderer";
import { fitBoundsToWorkArea } from "../window-bounds";
import { markdownPath } from "./MarkdownDocumentService";

const HANDOFF_TIMEOUT = 30_000;
type Timer = ReturnType<typeof setTimeout>;
interface Handoff {
  requestId: string;
  resolve(ok: boolean): void;
  timer: Timer;
}

export interface MarkdownWindowRecord {
  windowId: string;
  documentId: string;
  owner: MarkdownPopoutOwner;
  canonicalPath: string;
  subscriberId: string;
  popup: BrowserWindow;
  contents: Electron.WebContents;
  route: string;
  state?: MarkdownPopoutState;
  loaded: boolean;
  ready: boolean;
  announced: boolean;
  opening: Promise<boolean>;
  settle(open: boolean): void;
  timer?: Timer;
  returning?: Handoff;
  closeId?: string;
  reason?: "return" | "closed";
  lifetime: AbortController;
}

interface Options {
  mainWindow(): BrowserWindow | null;
  rendererEntryUrl(): string;
  emitToMain(event: SurfaceWorkbenchEvent): void;
  release(contents: Electron.WebContents): void;
}

function send(record: MarkdownWindowRecord, event: MarkdownPopoutEvent) {
  if (!record.contents.isDestroyed()) record.contents.send(md.event, event);
}

function focus(win: BrowserWindow) {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function boundsFor(main: BrowserWindow | null, drop: MarkdownPopoutOpen["drop"], count: number) {
  const owner = main && !main.isDestroyed() ? main.getBounds() : undefined;
  const width = 920, height = 760;
  if (drop && [drop.screenX, drop.screenY, drop.grabOffsetX, drop.grabOffsetY].every(Number.isFinite)) {
    const point = { x: Math.round(drop.screenX), y: Math.round(drop.screenY) };
    const x = point.x - Math.round(Math.max(0, Math.min(width - 1, drop.grabOffsetX)));
    const y = point.y - Math.round(Math.max(0, Math.min(40, drop.grabOffsetY)));
    return fitBoundsToWorkArea({ x, y, width, height }, screen.getDisplayNearestPoint(point).workArea);
  }
  const { workArea } = owner ? screen.getDisplayMatching(owner) : screen.getPrimaryDisplay();
  const anchor = owner ?? workArea;
  const offset = (count % 8) * 26;
  const x = Math.round(anchor.x + (anchor.width - width) / 2 + offset);
  const y = Math.round(anchor.y + (anchor.height - height) / 2 + offset);
  return fitBoundsToWorkArea({ x, y, width, height }, workArea);
}

export class MarkdownPopoutWindowManager {
  private readonly windows = new Map<string, MarkdownWindowRecord>();
  private readonly documents = new Map<string, string>();
  private appearance?: MarkdownAppearance;

  constructor(private readonly options: Options) {}

  resolveTrustedWindow(event: Electron.IpcMainInvokeEvent): MarkdownWindowRecord | undefined {
    for (const record of this.windows.values()) {
      if (event.sender !== record.contents || record.popup.isDestroyed() || record.contents.isDestroyed()) continue;
      if (isTrustedMainWindowEvent(event, record.popup, record.route) &&
          event.senderFrame?.url === record.route && event.sender.getURL() === record.route) return record;
    }
    return undefined;
  }

  updateAppearance(value: MarkdownAppearance) {
    if (value?.theme !== "dark" && value?.theme !== "light") return;
    const palette: Record<string, string> = {};
    for (const [key, color] of Object.entries(value.palette ?? {})) {
      if (/^--skin-(base|text|muted|accent|border|card|panel|on-accent)$/u.test(key) &&
          typeof color === "string" && /^(?:#[\da-f]{3,8}|rgba?\([\d., %]+\))$/iu.test(color)) palette[key] = color;
    }
    const skin = typeof value.skin === "string" && /^[\w.-]{1,96}$/u.test(value.skin) ? value.skin : undefined;
    const appearance = this.appearance = { theme: value.theme, skin, palette };
    for (const record of this.windows.values()) {
      if (record.state) record.state.appearance = appearance;
      if (record.loaded) send(record, { type: "appearance", appearance });
    }
  }

  private find(hostId: string, canonicalPath: string) {
    const id = this.documents.get(JSON.stringify([hostId, markdownPath(canonicalPath)]));
    return id ? this.windows.get(id) : undefined;
  }

  async focusDocument(hostId: string, filePath: string, line?: number): Promise<boolean> {
    const path = markdownPath(filePath);
    const record = this.find(hostId, path) ?? [...this.windows.values()].find(
      r => r.owner.hostId === hostId && r.owner.filePath === path);
    if (!record || !await record.opening || record.popup.isDestroyed()) return false;
    focus(record.popup);
    if (line && Number.isSafeInteger(line) && line > 0) send(record, { type: "target-line", line });
    return true;
  }

  async open(payload: MarkdownPopoutOpen, hostName: string, canonicalPath = payload.filePath) {
    const { hostId, ownerScopeKey, ownerTabId, workspaceRoot, colorScheme, language } = payload;
    const owner = { hostId, filePath: markdownPath(payload.filePath), workspaceRoot, ownerScopeKey, ownerTabId };
    canonicalPath = markdownPath(canonicalPath);
    const existing = this.find(hostId, canonicalPath);
    if (existing) {
      const open = await this.focusDocument(hostId, canonicalPath);
      return { open, reused: true, windowId: existing.windowId };
    }

    const transfer = checkedTransfer(payload.transfer);
    const windowId = randomUUID();
    const documentId = JSON.stringify([hostId, canonicalPath]);
    const entry = this.options.rendererEntryUrl();
    const route = new URL(entry + "#surface-popout=" + encodeURIComponent(JSON.stringify({ kind: "markdown", windowId }))).href;
    const appearance = this.appearance ?? { theme: colorScheme, palette: {} };
    const popup = new BrowserWindow({
      ...boundsFor(this.options.mainWindow(), payload.drop, this.windows.size),
      minWidth: 480, minHeight: 360, show: false, title: posix.basename(owner.filePath),
      backgroundColor: appearance.theme === "light" ? "#ffffff" : "#1b1b1d",
      titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
      webPreferences: {
        preload: join(__dirname, "../preload/markdown-popout.cjs"),
        additionalArguments: ["--moshi-markdown-entry=" + encodeURIComponent(route)],
        partition: "markdown-" + windowId,
        contextIsolation: true, nodeIntegration: false, sandbox: true, webviewTag: false,
      },
    });
    const contents = popup.webContents;
    let settle!: (open: boolean) => void;
    const opening = new Promise<boolean>(resolve => { settle = resolve; });
    const record: MarkdownWindowRecord = {
      owner, canonicalPath, popup, contents, route, windowId, documentId, subscriberId: randomUUID(),
      state: { hostId, filePath: owner.filePath, hostName, language, appearance, transfer, windowId, platform: process.platform },
      opening, settle, announced: false, loaded: false, ready: false, lifetime: new AbortController(),
    };
    this.windows.set(windowId, record);
    this.documents.set(documentId, windowId);
    popup.once("closed", () => this.release(record));
    popup.on("close", event => {
      if (!record.announced) return;
      event.preventDefault();
      if (record.returning || record.closeId) return;
      record.closeId = randomUUID();
      send(record, { type: "close-request", requestId: record.closeId });
    });
    record.timer = setTimeout(() => this.destroy(record), HANDOFF_TIMEOUT);
    try {
      installDesktopNavigationGuard(contents, entry, url => shell.openExternal(url));
      contents.on("will-attach-webview", event => event.preventDefault());
      contents.on("will-navigate", event => event.preventDefault());
      contents.on("page-title-updated", event => event.preventDefault());
      contents.on("before-input-event", (event, input) => {
        if (input.key === "F5" || ((input.meta || input.control) && input.key.toLowerCase() === "r")) event.preventDefault();
      });
      contents.once("render-process-gone", () => this.destroy(record));
      contents.on("did-fail-load", (_event, _code, _description, _url, mainFrame) => {
        if (mainFrame && !record.announced) this.destroy(record);
      });
      void popup.loadURL(route).then(() => {
        record.loaded = true;
        this.reveal(record);
      }).catch(() => this.destroy(record));
    } catch {
      this.destroy(record);
    }
    return { open: await opening, windowId, reused: false };
  }

  ready(record: MarkdownWindowRecord, restored: boolean) {
    if (record.announced) return true;
    if (!restored) this.destroy(record);
    else {
      record.ready = true;
      this.reveal(record);
    }
    return record.opening;
  }

  private reveal(record: MarkdownWindowRecord) {
    if (!record.ready || !record.loaded || record.announced || !this.windows.has(record.windowId)) return;
    clearTimeout(record.timer);
    focus(record.popup);
    record.state = undefined;
    record.announced = true;
    this.options.emitToMain({ type: "markdown-popout-changed", ...record.owner, windowId: record.windowId, open: true });
    record.settle(true);
  }

  returnToSidebar(record: MarkdownWindowRecord, value: MarkdownPopoutTransfer): Promise<boolean> {
    const transfer = checkedTransfer(value);
    if (!record.announced || record.returning || record.closeId) return Promise.resolve(false);
    const { windowId } = record;
    const requestId = randomUUID();
    return new Promise(resolve => {
      record.returning = { requestId, resolve, timer: setTimeout(() => this.cancel(record), HANDOFF_TIMEOUT) };
      const main = this.options.mainWindow();
      if (!main || main.isDestroyed() || main.webContents.isDestroyed()) return this.cancel(record);
      try {
        this.options.emitToMain({ type: "markdown-popout-restore", ...record.owner, windowId, requestId, transfer });
      } catch { this.cancel(record); }
    });
  }

  restored({ windowId, requestId, restored }: MarkdownRestoreReceipt) {
    const record = this.windows.get(windowId);
    if (!record?.returning || record.returning.requestId !== requestId) return false;
    const main = this.options.mainWindow();
    if (restored !== true || !main || main.isDestroyed() || main.webContents.isDestroyed()) {
      this.cancel(record);
      return false;
    }
    clearTimeout(record.returning.timer);
    record.returning.resolve(true);
    record.returning = undefined;
    record.reason = "return";
    this.destroy(record);
    focus(main);
    return true;
  }

  private cancel(record: MarkdownWindowRecord) {
    const handoff = record.returning;
    if (!handoff) return;
    clearTimeout(handoff.timer);
    record.returning = undefined;
    handoff.resolve(false);
    const event = { type: "markdown-popout-cancel" as const, windowId: record.windowId, requestId: handoff.requestId };
    send(record, event);
    this.options.emitToMain(event);
  }

  confirmClose(record: MarkdownWindowRecord, requestId: string, close: boolean) {
    if (!record.closeId || record.closeId !== requestId) throw new Error("Invalid close request");
    record.closeId = undefined;
    if (close === true) this.destroy(record);
  }

  private destroy(record: MarkdownWindowRecord) {
    if (!record.popup.isDestroyed()) record.popup.destroy();
    this.release(record);
  }

  private release(record: MarkdownWindowRecord) {
    if (!this.windows.delete(record.windowId)) return;
    this.documents.delete(record.documentId);
    clearTimeout(record.timer);
    record.lifetime.abort();
    this.options.release(record.contents);
    record.state = undefined;
    record.settle(false);
    this.cancel(record);
    if (record.announced) this.options.emitToMain({
      type: "markdown-popout-changed", ...record.owner, windowId: record.windowId, open: false, reason: record.reason ?? "closed",
    });
  }

  dispose() {
    for (const record of this.windows.values()) this.destroy(record);
    this.appearance = undefined;
  }
}
