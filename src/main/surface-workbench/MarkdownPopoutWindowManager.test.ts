import { EventEmitter } from "node:events";
import { BrowserWindow, screen } from "electron";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { markdownPopoutChannels as md, type MarkdownPopoutOpen } from "../../shared/markdown-popout";
import { MarkdownPopoutWindowManager } from "./MarkdownPopoutWindowManager";

vi.mock("electron", () => ({
  BrowserWindow: vi.fn(),
  screen: { getDisplayMatching: vi.fn(), getDisplayNearestPoint: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

const payload: MarkdownPopoutOpen = {
  ownerScopeKey: "session:alpha", ownerTabId: "md-1", language: "en", colorScheme: "light",
  hostId: "host", filePath: "/private/a.md", workspaceRoot: "/private",
  transfer: {
    draft: "unsaved secret", diskVersion: "v1", dirty: true, mode: "live", outlineVisible: true,
    topSourceLine: 1, cursor: { anchor: 1, head: 2 }, scrollTop: 20,
  },
};

function fakeWindow() {
  let destroyed = false;
  const mainFrame = { url: "" };
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame, getURL: () => mainFrame.url, isDestroyed: () => destroyed,
    send: vi.fn(), setWindowOpenHandler: vi.fn(),
  });
  const win = Object.assign(new EventEmitter(), {
    webContents, getBounds: () => ({ x: 100, y: 120, width: 1240, height: 840 }),
    loadURL: vi.fn(async (url: string) => { mainFrame.url = url; }),
    isDestroyed: () => destroyed, isMinimized: () => true,
    restore: vi.fn(), focus: vi.fn(), show: vi.fn(),
    destroy: vi.fn(() => { destroyed = true; win.emit("closed"); }),
  });
  return win;
}
type FakeWindow = ReturnType<typeof fakeWindow>;
const created: FakeWindow[] = [];
const emitToMain = vi.fn(), release = vi.fn();
let main: FakeWindow, manager: MarkdownPopoutWindowManager;

function sender(win: FakeWindow, frame = win.webContents.mainFrame) {
  return { sender: win.webContents, senderFrame: frame } as unknown as Electron.IpcMainInvokeEvent;
}
function record(index = 0) {
  return manager.resolveTrustedWindow(sender(created[index]))!;
}
async function open() {
  const opening = manager.open(payload, "dev");
  const grant = record();
  await manager.ready(grant, true);
  await opening;
  return grant;
}

beforeEach(() => {
  vi.useFakeTimers();
  created.length = 0;
  main = fakeWindow();
  vi.mocked(BrowserWindow).mockImplementation(function () {
    const win = fakeWindow();
    created.push(win);
    return win as unknown as BrowserWindow;
  });
  vi.mocked(screen.getDisplayMatching).mockReturnValue({ workArea: { x: 0, y: 0, width: 1920, height: 1200 } } as Electron.Display);
  vi.mocked(screen.getDisplayNearestPoint).mockReturnValue({ workArea: { x: -1600, y: 20, width: 1600, height: 1000 } } as Electron.Display);
  manager = new MarkdownPopoutWindowManager({
    mainWindow: () => main as unknown as BrowserWindow, rendererEntryUrl: () => "file:///app/renderer/index.html",
    emitToMain, release,
  });
});
afterEach(() => { manager.dispose(); vi.useRealTimers(); vi.clearAllMocks(); });

it("opens different documents concurrently and deduplicates pending, normalized and minimized windows", async () => {
  const a = manager.open(payload, "dev");
  const duplicate = manager.open({ ...payload, filePath: "/private//./a.md" }, "dev");
  const b = manager.open({ ...payload, filePath: "/private/b.md" }, "dev");
  const c = manager.open({ ...payload, hostId: "another" }, "another");
  expect(created).toHaveLength(3);
  expect(created[0].show).not.toHaveBeenCalled();
  expect(emitToMain).not.toHaveBeenCalled();
  const [one, two] = [record(), record(1)];
  expect(one.subscriberId).not.toBe(two.subscriberId);
  expect(one.state?.transfer).toMatchObject(payload.transfer);
  expect(vi.mocked(BrowserWindow).mock.calls[0][0]).toMatchObject({
    show: false, width: 920, height: 760, minWidth: 480, minHeight: 360, backgroundColor: "#ffffff",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: { preload: expect.stringMatching(/markdown-popout\.cjs$/u), contextIsolation: true,
      nodeIntegration: false, sandbox: true, webviewTag: false, partition: "markdown-" + one.windowId },
  });
  expect(vi.mocked(BrowserWindow).mock.calls[1][0]?.x).not.toEqual(vi.mocked(BrowserWindow).mock.calls[0][0]?.x);
  expect(JSON.parse(decodeURIComponent(one.route.split("#surface-popout=")[1]))).toEqual({ kind: "markdown", windowId: one.windowId });
  await manager.ready(two, true);
  expect(created[0].show).not.toHaveBeenCalled();
  await manager.ready(one, true);
  await manager.ready(record(2), true);
  const results = await Promise.all([a, duplicate, b, c]);
  expect(results[1]).toEqual({ open: true, reused: true, windowId: results[0].windowId });
  expect(one.state).toBeUndefined();
  await manager.open(payload, "dev");
  expect(created).toHaveLength(3);
  expect(created[0].restore).toHaveBeenCalled();
  expect(await manager.focusDocument("host", payload.filePath, 15)).toBe(true);
  expect(created[0].webContents.send).toHaveBeenCalledWith(md.event, { type: "target-line", line: 15 });
  expect(emitToMain).toHaveBeenCalledTimes(3);
});

it("anchors to the drop point on a negative-origin screen and clamps to its work area", async () => {
  const drop = { screenX: -1400, screenY: 24, grabOffsetX: 72, grabOffsetY: 16 };
  const opening = manager.open({ ...payload, drop }, "dev");
  expect(screen.getDisplayNearestPoint).toHaveBeenCalledWith({ x: -1400, y: 24 });
  expect(BrowserWindow).toHaveBeenCalledWith(expect.objectContaining({ x: -1472, y: 20 }));
  await manager.ready(record(), true);
  await opening;
});

it("rejects other windows, subframes, stale routes and webviews even on the trusted entry", async () => {
  const first = await open();
  const second = manager.open({ ...payload, filePath: "/private/b.md" }, "dev");
  const other = record(1);
  await manager.ready(other, true);
  await second;
  expect(manager.resolveTrustedWindow(sender(main))).toBeUndefined();
  expect(manager.resolveTrustedWindow(sender(created[0], { url: first.route }))).toBeUndefined();
  expect(manager.resolveTrustedWindow(sender(created[1], created[0].webContents.mainFrame))).toBeUndefined();
  created[0].webContents.mainFrame.url = other.route;
  expect(record()).toBeUndefined();
  expect(record(1)).toBe(other);
  const preventDefault = vi.fn();
  created[0].webContents.emit("will-attach-webview", { preventDefault });
  expect(preventDefault).toHaveBeenCalledOnce();
  expect(created[0].webContents.setWindowOpenHandler).toHaveBeenCalledOnce();
});

it.each(["load", "negative receipt", "timeout"])("rolls back hidden windows on %s without announcing a move", async failure => {
  const opening = manager.open(payload, "dev");
  if (failure === "load") created[0].webContents.emit("did-fail-load", {}, -2, "", "", true);
  if (failure === "negative receipt") await manager.ready(record(), false);
  if (failure === "timeout") await vi.advanceTimersByTimeAsync(30_001);
  expect(await opening).toMatchObject({ open: false });
  expect(created[0].show).not.toHaveBeenCalled();
  expect(created[0].destroy).toHaveBeenCalledOnce();
  expect(emitToMain).not.toHaveBeenCalled();
  expect(await manager.focusDocument("host", payload.filePath)).toBe(false);
});

it("requires the exact return receipt before closing and focusing the owner", async () => {
  const grant = await open();
  const transfer = { ...payload.transfer, draft: "next draft" };
  const pending = manager.returnToSidebar(grant, transfer);
  const event = emitToMain.mock.lastCall![0];
  expect(event).toMatchObject({ type: "markdown-popout-restore", ownerScopeKey: "session:alpha", ownerTabId: "md-1", transfer });
  expect(manager.restored({ ...event, requestId: "stale", restored: true })).toBe(false);
  expect(manager.restored({ ...event, windowId: "other", restored: true })).toBe(false);
  expect(created[0].destroy).not.toHaveBeenCalled();
  expect(main.focus).not.toHaveBeenCalled();
  expect(manager.restored({ ...event, restored: true })).toBe(true);
  expect(await pending).toBe(true);
  expect(emitToMain).toHaveBeenLastCalledWith(expect.objectContaining({ type: "markdown-popout-changed", open: false, reason: "return" }));
  expect(created[0].destroy).toHaveBeenCalledOnce();
  expect(main.focus).toHaveBeenCalledOnce();
  expect(manager.restored({ ...event, restored: true })).toBe(false);
});

it.each(["negative receipt", "timeout"])("cancels a return on %s and keeps the editable popup", async failure => {
  const grant = await open();
  const returning = manager.returnToSidebar(grant, payload.transfer);
  const request = emitToMain.mock.lastCall![0];
  if (failure === "timeout") await vi.advanceTimersByTimeAsync(30_001);
  else manager.restored({ ...request, restored: false });
  expect(await returning).toBe(false);
  expect(created[0].destroy).not.toHaveBeenCalled();
  expect(emitToMain).toHaveBeenLastCalledWith(expect.objectContaining({ type: "markdown-popout-cancel", requestId: request.requestId }));
  expect(created[0].webContents.send).toHaveBeenCalledWith(md.event, expect.objectContaining({ type: "markdown-popout-cancel" }));
  expect(record()).toBe(grant);
});

it("checks a fresh close id for a red-cross request and never reveals the main window", async () => {
  const grant = await open();
  const preventDefault = vi.fn();
  created[0].emit("close", { preventDefault });
  expect(preventDefault).toHaveBeenCalled();
  const { requestId } = created[0].webContents.send.mock.lastCall![1];
  expect(() => manager.confirmClose(grant, "other", true)).toThrow();
  manager.confirmClose(grant, requestId, false);
  expect(created[0].destroy).not.toHaveBeenCalled();
  created[0].emit("close", { preventDefault });
  manager.confirmClose(grant, created[0].webContents.send.mock.lastCall![1].requestId, true);
  expect(main.focus).not.toHaveBeenCalled();
  expect(emitToMain).toHaveBeenCalledTimes(2);
  expect(emitToMain).toHaveBeenLastCalledWith(expect.objectContaining({ open: false, reason: "closed" }));
});

it("filters appearance and releases grants, subscriptions, timers and pending promises on disposal", async () => {
  const grant = await open();
  const pending = manager.open({ ...payload, filePath: "/private/b.md" }, "dev");
  manager.updateAppearance({ theme: "light", skin: "iris", palette: {
    "--skin-base": "#aabbcc", "--skin-panel": "url(wallpaper)", "--skin-wallpaper": "data:image/png",
  } });
  expect(created[0].webContents.send).toHaveBeenCalledWith(md.event, {
    type: "appearance", appearance: { theme: "light", skin: "iris", palette: { "--skin-base": "#aabbcc" } },
  });
  const returning = manager.returnToSidebar(grant, payload.transfer);
  manager.dispose();
  expect(await pending).toMatchObject({ open: false });
  expect(await returning).toBe(false);
  expect(grant.lifetime.signal.aborted).toBe(true);
  expect(record()).toBeUndefined();
  expect(release).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});
