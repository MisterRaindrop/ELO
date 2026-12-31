import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markdownPopoutChannels } from "../../shared/markdown-popout";
import { BrowserWindow, ipcMain, screen } from "electron";
import type { RemoteCommandRunner } from "../providers/ccmux/ssh-runner";
import { git, LocalHostRunner, makeScratch } from "../workbench/git-actions/git-actions-test-support";
import { WorkspaceSymbolIndexService, scanWorkspaceFile } from "./WorkspaceSymbolIndexService";
import { CodePopoutWindowManager } from "./CodePopoutWindowManager";
import { CodeSnapState, detectSnapEdge } from "./CodeSnapState";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isValidSurfaceId,
  normalizeSurfaceHttpUrl,
  parseLoopbackHttpUrl,
  surfaceWorkbenchChannels as ch,
  type CodePopoutPayload,
} from "../../shared/surface-workbench";
import { buildCodeSurfaceUrl } from "./EmbeddedCodeServerManager";
import { CodeSearchService } from "./CodeSearchService";
import { extractEditedCodeBlock } from "./InlineAiService";
import { LiteCodeService, parseGitBlamePorcelain, parseUnifiedZeroGutter } from "./LiteCodeService";
import { installSurfaceWorkbench } from "./install-surface-workbench";
import { formatShortcutCombo, normalizeCodeEditorSettings } from "../../shared/code-editor-settings";
import type { HostRecord } from "../../shared/contracts";

vi.mock("electron", () => ({
  BrowserWindow: vi.fn(),
  ipcMain: { handle: vi.fn(), removeHandler: vi.fn() },
  screen: { getCursorScreenPoint: vi.fn(), getDisplayMatching: vi.fn(), getDisplayNearestPoint: vi.fn(), getPrimaryDisplay: vi.fn() },
  shell: { openExternal: vi.fn() },
}));
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  return { ...original, spawn: vi.fn(original.spawn) };
});

const mockHost: HostRecord = {
  id: "host-1",
  displayName: "prod-gpu-01",
  address: "10.0.0.5",
  sshPort: 22,
  username: "dev",
  authKind: "ssh-agent",
  preferredTransport: "ssh",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

describe("standalone Code window lifecycle", () => {
  const entry = "http://localhost/";
  const payload: CodePopoutPayload = { language: "en", colorScheme: "dark", ownerScopeKey: "session:a", dockEdge: "left" };
  const workArea = { x: 0, y: 30, width: 2200, height: 1100 };
  const transfer = { id: "tx", time: 1, drafts: [], tabs: [], activeTabId: null };
  const windows: ReturnType<typeof mockWindow>[] = [];
  let manager: CodePopoutWindowManager;

  function mockWindow() {
    let destroyed = false;
    let visible = false;
    const events = new EventEmitter();
    const webContents = Object.assign(new EventEmitter(), {
      mainFrame: { url: `${entry}#surface-popout=code` },
      getURL: () => `${entry}#surface-popout=code`,
      setWindowOpenHandler: vi.fn(),
      executeJavaScript: vi.fn(async () => {}),
    });
    return Object.assign(events, {
      webContents,
      isDestroyed: () => destroyed,
      isMinimized: () => false,
      isVisible: () => visible,
      isFocused: () => true,
      loadURL: vi.fn(async () => {}),
      loadFile: vi.fn(async () => {}),
      show: vi.fn(() => { visible = true; }),
      showInactive: vi.fn(),
      hide: vi.fn(),
      focus: vi.fn(),
      close: vi.fn(),
      setIgnoreMouseEvents: vi.fn(),
      setVisibleOnAllWorkspaces: vi.fn(),
      setAlwaysOnTop: vi.fn(),
      setBounds: vi.fn(),
      destroy: vi.fn(() => {
        if (destroyed) return;
        destroyed = true;
        events.emit("closed");
      }),
    });
  }

  function setup(mainBounds = { x: 30, y: 60, width: 950, height: 700 }) {
    const main = {
      getBounds: () => mainBounds, isDestroyed: () => false, isMinimized: () => false,
      isVisible: () => true, isFullScreen: () => false, focus: vi.fn(),
    };
    const emitToMain = vi.fn();
    const emitToAll = vi.fn();
    const observer = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), kill: vi.fn() });
    vi.mocked(spawn).mockReturnValue(observer as unknown as ChildProcess);
    vi.mocked(BrowserWindow).mockClear().mockImplementation(function () {
      const popup = mockWindow();
      windows.push(popup);
      return popup as unknown as BrowserWindow;
    });
    const display = { workArea } as Electron.Display;
    vi.mocked(screen.getDisplayMatching).mockClear().mockReturnValue(display);
    vi.mocked(screen.getPrimaryDisplay).mockReturnValue(display);
    vi.stubEnv("ELECTRON_RENDERER_URL", entry);
    manager = new CodePopoutWindowManager({
      mainWindow: () => main as unknown as BrowserWindow,
      rendererEntryUrl: () => entry,
      localUser: () => undefined,
      emitToMain,
      emitToAll,
    });
    return { main, emitToMain, emitToAll, observer };
  }

  afterEach(() => {
    manager?.dispose();
    for (const popup of windows.splice(0)) if (!popup.isDestroyed()) popup.destroy();
    vi.mocked(spawn).mockReset();
    vi.unstubAllEnvs();
  });

  it("fits the window inside the display nearest the drag release and shares the pending open", async () => {
    const { emitToMain } = setup();
    const dragWorkArea = { x: -780, y: 45, width: 780, height: 420 };
    vi.mocked(screen.getDisplayNearestPoint).mockClear().mockReturnValue({ workArea: dragWorkArea } as Electron.Display);
    const opening = manager.open({ ...payload, screenX: -4, screenY: 55 });
    expect(screen.getDisplayNearestPoint).toHaveBeenCalledExactlyOnceWith({ x: -4, y: 55 });
    expect(BrowserWindow).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...dragWorkArea, show: false }));
    const popup = windows[0];
    let finishLoad!: () => void;
    popup.loadURL.mockReturnValueOnce(new Promise((resolve) => { finishLoad = resolve; }));
    expect(manager.open({ ...payload, ownerScopeKey: "session:b" })).toBe(opening);
    expect(popup.focus).not.toHaveBeenCalled();
    expect(popup.show).not.toHaveBeenCalled();
    expect(emitToMain).not.toHaveBeenCalled();
    expect(manager.getState()).toMatchObject({ open: false, payload: { ownerScopeKey: "session:a" } });
    await Promise.resolve();
    finishLoad();
    expect(await opening).toEqual({ open: true });
    expect(popup.show).toHaveBeenCalledOnce();
    expect(emitToMain).toHaveBeenCalledExactlyOnceWith({ type: "code-popout-changed", open: true, ownerScopeKey: "session:a" });
    expect(manager.getState()).toMatchObject({ open: true, payload: { ownerScopeKey: "session:a" } });
  });

  it.each([[30, 992, 1020], [1180, 148, 1020], [400, 1362, 838]])(
    "places the toolbar popout beside the main window at x=%s", async (mainX, expectedX, expectedWidth) => {
    const mainBounds = { x: mainX, y: 320, width: 950, height: 700 };
    setup(mainBounds);
    expect(await manager.open(payload)).toEqual({ open: true });
    expect(screen.getDisplayMatching).toHaveBeenCalledWith(mainBounds);
    expect(BrowserWindow).toHaveBeenNthCalledWith(1, expect.objectContaining({ x: expectedX, y: 364, width: expectedWidth, height: 720 }));
  });

  it.each(["loadURL", "loadFile", "did-fail-load"] as const)("cleans up after %s fails and retries", async (failure) => {
    const { emitToMain } = setup();
    if (failure === "loadFile") vi.stubEnv("ELECTRON_RENDERER_URL", undefined);
    const opening = manager.open(payload);
    const popup = windows[0];
    if (failure === "did-fail-load") {
      popup.loadURL.mockReturnValueOnce(new Promise(() => {}));
      await Promise.resolve();
      popup.webContents.emit("did-fail-load", {}, -2, "Failed", entry, false);
      expect(popup.destroy).not.toHaveBeenCalled();
      popup.webContents.emit("did-fail-load", {}, -2, "Failed", entry, true);
    } else {
      popup[failure].mockRejectedValueOnce(new Error("Failed to load"));
    }
    expect(await opening).toEqual({ open: false });
    expect(popup.destroy).toHaveBeenCalledOnce();
    expect(popup.show).not.toHaveBeenCalled();
    expect(manager.getWindow()).toBeNull();
    expect(manager.getState()).toEqual({ open: false });
    expect(emitToMain).not.toHaveBeenCalled();
    expect(await manager.open(payload)).toEqual({ open: true });
    expect(windows[1].show).toHaveBeenCalledOnce();
    expect(emitToMain).toHaveBeenCalledExactlyOnceWith({ type: "code-popout-changed", open: true, ownerScopeKey: "session:a" });
  });

  it("keeps the source mounted until the popout editor confirms its transfer", async () => {
    const { emitToMain } = setup();
    const opening = manager.open({ ...payload, transfer });
    await vi.waitFor(() => expect(windows[0].loadURL).toHaveBeenCalled());
    manager.transferReady({ id: transfer.id, restored: true }, false);
    manager.transferReady({ id: "stale", restored: true }, true);
    expect(manager.getState()).toMatchObject({ open: false, payload: { transfer } });
    expect(emitToMain).not.toHaveBeenCalled();
    manager.transferReady({ id: transfer.id, restored: true }, true);
    expect(await opening).toEqual({ open: true });
    expect(manager.getState().payload?.transfer).toBeUndefined();
    expect(emitToMain).toHaveBeenCalledExactlyOnceWith({ type: "code-popout-changed", open: true, ownerScopeKey: "session:a" });
  });

  it("keeps the original editor on either side when the receiver rejects a transfer", async () => {
    const { emitToMain } = setup();
    const opening = manager.open({ ...payload, transfer });
    manager.transferReady({ id: transfer.id, restored: false }, true);
    expect(await opening).toEqual({ open: false });
    expect(windows[0].destroy).toHaveBeenCalledOnce();
    expect(emitToMain).not.toHaveBeenCalled();
    await manager.open(payload);
    const docking = manager.dock({ transfer });
    manager.transferReady({ id: transfer.id, restored: false }, false);
    expect(await docking).toBe(false);
    expect(windows[1].close).not.toHaveBeenCalled();
    expect(manager.getState().open).toBe(true);
    expect(emitToMain).toHaveBeenLastCalledWith({ type: "code-popout-cancel", ownerScopeKey: "session:a", id: transfer.id });
  });

  it("rolls back both directions when the receiving editor never acknowledges", async () => {
    vi.useFakeTimers();
    try {
      const { emitToMain } = setup();
      const opening = manager.open({ ...payload, transfer });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await opening).toEqual({ open: false });
      expect(emitToMain).not.toHaveBeenCalled();
      expect(windows[0].destroy).toHaveBeenCalledOnce();
      await manager.open(payload);
      const docking = manager.dock({ transfer });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await docking).toBe(false);
      expect(windows[1].close).not.toHaveBeenCalled();
      expect(manager.getState().open).toBe(true);
      expect(emitToMain).toHaveBeenLastCalledWith({ type: "code-popout-cancel", ownerScopeKey: "session:a", id: "tx" });
    } finally { vi.useRealTimers(); }
  });

  it("routes native docking through the source and retains IPC trust until the main editor is ready", async () => {
    const { emitToMain, emitToAll, main } = setup();
    await manager.open({ ...payload, snapDockingEnabled: true });
    emitToMain.mockClear();
    const popup = windows[0];
    const event = { sender: popup.webContents, senderFrame: popup.webContents.mainFrame } as unknown as Electron.IpcMainInvokeEvent;
    const dock = { dockEdge: "top", activeFilePath: "/a/file.ts", activeLine: 7 } as const;
    popup.close.mockImplementation(() => expect(manager.isTrustedEvent(event)).toBe(true));
    await manager.dock(dock);
    expect(emitToAll).toHaveBeenCalledWith({ type: "code-popout-dock-request", dockEdge: "top" });
    const result = manager.dock({ ...dock, transfer });
    expect(emitToMain).toHaveBeenCalledExactlyOnceWith({ type: "code-popout-restore", ownerScopeKey: "session:a", transfer });
    manager.transferReady({ id: transfer.id, restored: true }, true);
    expect(popup.close).not.toHaveBeenCalled();
    manager.transferReady({ id: transfer.id, restored: true }, false);
    await Promise.resolve();
    expect(popup.close).toHaveBeenCalledOnce();
    expect(manager.isTrustedEvent(event)).toBe(true);
    expect(main.focus).not.toHaveBeenCalled();
    popup.destroy();
    expect(await result).toBe(true);
    expect(manager.isTrustedEvent(event)).toBe(false);
    expect(manager.getState()).toEqual({ open: false });
    expect(emitToMain).toHaveBeenLastCalledWith({ type: "code-popout-changed", open: false, reason: "return", ownerScopeKey: "session:a", ...dock });
    expect(main.focus).toHaveBeenCalledOnce();
  });

  it("reports Dock Back immediately when no popup exists", () => {
    const { emitToMain } = setup();
    manager.dock({ dockEdge: "bottom" });
    expect(emitToMain).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: "code-popout-changed", open: false, dockEdge: "bottom" }));
  });

  it.each([undefined, false])("never tracks movement with snapDockingEnabled=%s, and reports a plain close", async (snapDockingEnabled) => {
    vi.useFakeTimers();
    try {
      const { main, emitToMain, emitToAll } = setup();
      vi.mocked(screen.getCursorScreenPoint).mockClear().mockReturnValue({ x: main.getBounds().x, y: 300 });
      await manager.open({ ...payload, snapDockingEnabled });
      const popup = windows[0];
      popup.emit("move");
      await vi.advanceTimersByTimeAsync(100);
      popup.emit("move");
      expect(spawn).not.toHaveBeenCalled();
      expect(screen.getCursorScreenPoint).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      expect(emitToAll).not.toHaveBeenCalled();
      expect(windows).toHaveLength(1);
      await manager.open({ ...payload, ownerScopeKey: "session:b" });
      expect(popup.focus).toHaveBeenCalledOnce();
      popup.destroy();
      expect(emitToMain).toHaveBeenLastCalledWith({
        type: "code-popout-changed", open: false, reason: "closed", ownerScopeKey: "session:a",
      });
      expect(main.focus).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("returns without an edge only after the sidebar acknowledges the live transfer", async () => {
    const { main, emitToMain, emitToAll } = setup();
    await manager.open({ ...payload, dockEdge: undefined, snapDockingEnabled: false });
    const popup = windows[0];
    popup.close.mockImplementation(() => popup.destroy());
    await manager.dock({});
    expect(emitToAll).toHaveBeenCalledWith({ type: "code-popout-dock-request", dockEdge: undefined });
    const result = manager.dock({ transfer });
    expect(emitToMain).toHaveBeenLastCalledWith({ type: "code-popout-restore", ownerScopeKey: "session:a", transfer });
    expect(popup.close).not.toHaveBeenCalled();
    manager.transferReady({ id: transfer.id, restored: true }, false);
    expect(await result).toBe(true);
    expect(emitToMain).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "code-popout-changed", open: false, reason: "return", ownerScopeKey: "session:a", dockEdge: undefined,
    }));
    expect(main.focus).toHaveBeenCalledOnce();
  });

  it("has no idle observer, poll or preview before a move and after a pause", async () => {
    vi.useFakeTimers();
    try {
      const { main, observer } = setup();
      vi.mocked(screen.getCursorScreenPoint).mockReturnValue({ x: main.getBounds().x, y: 300 });
      await manager.open({ ...payload, snapDockingEnabled: true });
      expect(windows).toHaveLength(1);
      expect(spawn).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      windows[0].emit("move");
      observer.stdout.emit("data", Buffer.from("1\n"));
      expect(windows).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(2_100);
      expect(windows[1].destroy).toHaveBeenCalledOnce();
      if (process.platform === "darwin") expect(observer.kill).toHaveBeenCalledOnce();
      expect(windows[0].close).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
      windows[0].emit("move");
      windows[0].emit("blur");
      expect(windows[2].destroy).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.skipIf(process.platform !== "darwin").each(["error", "exit"])("clears the snap preview when the mouse observer emits %s", async (event) => {
    const { main, emitToAll, observer } = setup();
    vi.mocked(screen.getCursorScreenPoint).mockReturnValue({ x: main.getBounds().x + 1, y: 300 });
    await manager.open({ ...payload, snapDockingEnabled: true });
    windows[0].emit("move");
    expect(emitToAll).toHaveBeenLastCalledWith({ type: "code-popout-snap-preview", edge: "left" });
    observer.emit(event, new Error("Observer stopped"));
    expect(emitToAll).toHaveBeenLastCalledWith({ type: "code-popout-snap-preview", edge: null });
  });
});

function installTestWorkbench(options: Partial<Parameters<typeof installSurfaceWorkbench>[0]> = {}) {
  vi.mocked(ipcMain.handle).mockClear();
  const workbench = installSurfaceWorkbench({
    dataDirectory: tmpdir(),
    localUser: "dev",
    rendererEntryUrl: () => "http://localhost/",
    findHost: async (id) => id === mockHost.id ? mockHost : undefined,
    runner: { run: vi.fn() },
    spawner: { spawnStream: vi.fn() },
    secrets: { get: vi.fn(), set: vi.fn(), clear: vi.fn() },
    window: () => null,
    trustedSender: () => true,
    ...options,
  });
  const handlers = new Map(vi.mocked(ipcMain.handle).mock.calls);
  const invoke = (channel: string, payload?: unknown) => handlers.get(channel)!({} as Electron.IpcMainInvokeEvent, payload);
  return { workbench, handlers, invoke };
}

describe("installed surface workbench IPC", () => {
  it.each(["local", "remote"])("registers %s HTML previews through guarded IPC and closes the listener on disposal", async (locality) => {
    const scratch = makeScratch("moshi-html-ipc-");
    const host = { ...mockHost, ...(locality === "local" ? { address: "127.0.0.1" } : {}) };
    const runner = new LocalHostRunner(scratch.env);
    const { workbench, invoke } = installTestWorkbench({ findHost: async () => host, dataDirectory: scratch.root, runner });
    try {
      const filePath = join(scratch.root, "index.html");
      await writeFile(filePath, "<h1>IPC preview</h1>");
      const result = await invoke(ch.htmlPreview, { hostId: host.id, filePath }) as { url: string; title: string };
      expect(result.title).toBe("index.html");
      expect(await (await fetch(result.url)).text()).toContain("IPC preview");
      expect(runner.calls.length > 0).toBe(locality === "remote");
      await workbench.dispose();
      await expect(fetch(result.url)).rejects.toThrow();
    } finally { await workbench.dispose(); scratch.cleanup(); }
  });

  it("rejects preview registration from untrusted IPC senders", async () => {
    const { workbench, invoke } = installTestWorkbench({ trustedSender: () => false });
    try { await expect(invoke(ch.htmlPreview, { hostId: mockHost.id, filePath: "/private/index.html" })).rejects.toThrow("Untrusted IPC sender"); }
    finally { await workbench.dispose(); }
  });

  it("resolves floating paths against the daemon's current directory and reads local Markdown", async () => {
    const scratch = makeScratch("moshi-floating-links-");
    const current = vi.fn(async () => scratch.root);
    const { workbench, invoke } = installTestWorkbench({ runner: new LocalHostRunner(scratch.env), dataDirectory: scratch.root, floatingTerminalCwd: current });
    try {
      const path = join(scratch.root, "readme.md"); await writeFile(path, "# Local preview");
      expect(await invoke(ch.localFileResolveLinks, { sessionId: "floating-one", cwd: "/stale", paths: ["readme.md"] })).toEqual({ "readme.md": path });
      expect(current).toHaveBeenCalledWith("floating-one");
      expect(await invoke(ch.localFileRead, { path })).toMatchObject({ kind: "text", content: "# Local preview" });
    } finally { await workbench.dispose(); scratch.cleanup(); }
  });

  it("waits for the main terminal paste ACK and propagates rejection and detach to the popout", async () => {
    const send = vi.fn();
    const main = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as unknown as BrowserWindow;
    const { workbench, invoke } = installTestWorkbench({ window: () => main });
    try {
      const receiptId = "00000000-0000-4000-8000-000000000001";
      const request = invoke(ch.codeSendToAgent, { prompt: "Review", reviewReceiptId: receiptId });
      const result = vi.fn(); void Promise.resolve(request).then(result);
      await Promise.resolve();
      expect(result).not.toHaveBeenCalled();
      const event = send.mock.calls[0][1];
      expect(event).toMatchObject({ type: "send-to-agent", prompt: "Review", reviewReceiptId: receiptId });
      await invoke(ch.codeSendToAgentAck, { requestId: "unrelated", ok: true });
      expect(result).not.toHaveBeenCalled();
      await invoke(ch.codeSendToAgentAck, { requestId: event.requestId, ok: false, error: "Terminal disconnected" });
      expect(await request).toEqual({ ok: false, error: "Terminal disconnected" });
      const success = invoke(ch.codeSendToAgent, { prompt: "Retry" });
      await invoke(ch.codeSendToAgentAck, { requestId: send.mock.lastCall![1].requestId, ok: true });
      expect(await success).toEqual({ ok: true });
      const detached = invoke(ch.codeSendToAgent, { prompt: "Pending" });
      workbench.detach();
      expect(await detached).toMatchObject({ ok: false, error: expect.stringContaining("detached") });
    } finally { await workbench.dispose(); }
  });

  it("keeps the open editor's log source when another session requests focus", () => {
    const manager = new CodePopoutWindowManager({
      mainWindow: () => null, rendererEntryUrl: () => "file:///test.html", localUser: () => undefined,
      emitToMain: vi.fn(), emitToAll: vi.fn(),
    });
    const popup = { isDestroyed: () => false, isMinimized: () => false, focus: vi.fn() };
    const original = { hostId: "h", sessionId: "alpha", sessionName: "Alpha", directory: "/a" };
    const payload = { hostId: "h", ownerScopeKey: "session:a", dockEdge: "left", workspacePath: "/a",
      language: "en", colorScheme: "dark", gitLabLogSource: original, targetSessionName: "Alpha" } as const;
    Object.assign(manager, { popup, payload });
    expect(manager.open({ ...payload, ownerScopeKey: "session:b", dockEdge: "right", workspacePath: "/b", targetSessionName: "Beta",
      gitLabLogSource: { ...original, sessionId: "beta", sessionName: "Beta", directory: "/b" } })).toEqual({ open: true });
    expect(popup.focus).toHaveBeenCalledOnce();
    expect(manager.getState().payload).toEqual({ ...payload, targetSessionName: "Beta" });
  });

  it("forwards a GitLab log only for its source popout session, host and repository", async () => {
    const send = vi.fn();
    const main = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as unknown as BrowserWindow;
    const { workbench, invoke } = installTestWorkbench({ window: () => main });
    const source = { hostId: "host-a", sessionId: "session-a", sessionName: "A", directory: "/repo/a/src" };
    const target = { hostId: source.hostId, sessionId: source.sessionId, repositoryPath: "/repo/a", sourceDirectory: source.directory };
    const state = vi.spyOn(CodePopoutWindowManager.prototype, "getState").mockReturnValue({ open: true, payload: {
      hostId: "host-a", workspacePath: source.directory, gitLabLogSource: source, language: "en", colorScheme: "dark",
    } });
    try {
      for (const change of [{ sessionId: "session-b" }, { hostId: "host-b" }, { repositoryPath: "/repo/ab" }, { sourceDirectory: "/repo/a/other" }]) {
        expect(await invoke(ch.codeSendToAgent, { prompt: "log", gitLabLogTarget: { ...target, ...change } })).toMatchObject({ ok: false });
      }
      expect(await invoke(ch.codeSendToAgent, {
        prompt: "log", gitLabLogTarget: target, reviewReceiptId: "00000000-0000-4000-8000-000000000001",
      })).toMatchObject({ ok: false });
      expect(send).not.toHaveBeenCalled();
      const pending = invoke(ch.codeSendToAgent, { prompt: "log", gitLabLogTarget: target });
      const dispatched = send.mock.lastCall![1];
      expect(dispatched).toMatchObject({ type: "send-to-agent", prompt: "log", gitLabLogTarget: target });
      expect(dispatched).not.toHaveProperty("reviewReceiptId");
      await invoke(ch.codeSendToAgentAck, { requestId: dispatched.requestId, ok: true });
      expect(await pending).toEqual({ ok: true });
    } finally { state.mockRestore(); await workbench.dispose(); }
  });

  it("registers, guards and removes every declared channel", async () => {
    const { workbench, handlers, invoke } = installTestWorkbench({ trustedSender: () => false });
    const { event: _event, ...dedicated } = markdownPopoutChannels;
    const expected = [...Object.values(ch), ...Object.values(dedicated)].sort();
    try {
      expect([...handlers.keys()].sort()).toEqual(expected);
      for (const channel of Object.values(ch)) await expect(invoke(channel), channel).rejects.toThrow("Untrusted IPC sender");
      for (const channel of Object.values(dedicated)) await expect(invoke(channel), channel).rejects.toThrow("Untrusted Markdown window");
    } finally {
      vi.mocked(ipcMain.removeHandler).mockClear();
      await workbench.dispose();
    }
    expect(vi.mocked(ipcMain.removeHandler).mock.calls.map(([channel]) => channel).sort()).toEqual(expected);
  });

  it("finds commits reachable only from another branch when the log search has no branch", async () => {
    const scratch = makeScratch("moshi-git-log-");
    const { workbench, invoke } = installTestWorkbench({ dataDirectory: scratch.root, runner: new LocalHostRunner(scratch.env) });
    try {
      const repo = scratch.root;
      git(scratch, repo, "init", "-q", "-b", "main");
      git(scratch, repo, "config", "user.name", "Author");
      git(scratch, repo, "config", "user.email", "author@example.test");
      git(scratch, repo, "commit", "-qm", "Initial", "--allow-empty");
      git(scratch, repo, "checkout", "-qb", "topic");
      git(scratch, repo, "commit", "-qm", "Side branch change", "--allow-empty");
      const hash = git(scratch, repo, "rev-parse", "HEAD");
      git(scratch, repo, "checkout", "-q", "main");

      const request = { hostId: mockHost.id, repositoryPath: repo, query: "Side branch change" };
      for (const filter of [{}, { branch: "" }, { branch: "  " }, { branch: "topic" }]) {
        await expect(invoke(ch.gitLogSearch, { ...request, ...filter })).resolves.toEqual([expect.objectContaining({ hash })]);
      }
      await expect(invoke(ch.gitLogSearch, { ...request, branch: "main" })).resolves.toEqual([]);
    } finally {
      await workbench.dispose();
      scratch.cleanup();
    }
  });

  it("indexes watched edits on their host and closes the watcher on detach", async () => {
    const scratch = makeScratch("moshi-index-watch-");
    const watcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    const open = vi.spyOn(fs, "watch").mockReturnValue(watcher as unknown as fs.FSWatcher);
    const host = { ...mockHost, address: "localhost" };
    const runner = new LocalHostRunner(scratch.env);
    const { workbench, invoke } = installTestWorkbench({ findHost: async () => host, dataDirectory: scratch.root, runner });
    try {
      const request = { hostId: host.id, rootPath: scratch.home };
      const name = "changed file.ts";
      const path = join(scratch.home, name);
      await writeFile(path, "export function original() {}\n");
      const symbols = (query: string) => invoke(ch.codeWorkspaceSymbols, { ...request, query });
      await vi.waitFor(async () => expect(await symbols("original")).toHaveLength(1), { timeout: 10_000 });
      const scans = () => runner.calls.filter(({ argv }) => argv[3] === "moshi-index-files").length;
      expect(scans()).toBe(1);

      await invoke(ch.workspaceWatchStart, request);
      const [, , notify] = open.mock.calls[0] as unknown as [string, fs.WatchOptions, fs.WatchListener<string>];
      const content = "export function replacement() {}\n";
      await writeFile(path, content);
      notify("change", name);
      await vi.waitFor(async () => expect(await symbols("replacement")).toHaveLength(1), { timeout: 10_000 });
      expect(await symbols("original")).toEqual([]);
      expect(scans()).toBe(1);
      expect(fs.readdirSync(join(scratch.root, "code-index-cache"))).toHaveLength(1);

      await rm(path);
      notify("rename", name);
      await vi.waitFor(async () => expect(await symbols("replacement")).toEqual([]), { timeout: 10_000 });
      workbench.detach();
      expect(watcher.close).toHaveBeenCalledOnce();
    } finally {
      await workbench.dispose();
      open.mockRestore();
      scratch.cleanup();
    }
  });

  it("cancels a watch stopped while its host lookup is pending", async () => {
    let resolveHost!: (host: HostRecord) => void;
    const runner = { run: vi.fn() };
    const { workbench, invoke } = installTestWorkbench({
      findHost: () => new Promise((resolve) => { resolveHost = resolve; }),
      runner,
    });
    try {
      const request = { hostId: mockHost.id, rootPath: "/repo" };
      const starting = invoke(ch.workspaceWatchStart, request);
      await invoke(ch.workspaceWatchStop, { ...request, rootPath: "/repo/" });
      resolveHost(mockHost);
      await starting;
      expect(runner.run).not.toHaveBeenCalled();
    } finally {
      await workbench.dispose();
    }
  });
});

describe("surface-workbench helpers", () => {
  it("validates surface IDs and HTTP URLs safely", () => {
    expect(isValidSurfaceId("code-abc123")).toBe(true);
    expect(isValidSurfaceId("bad/id with spaces")).toBe(false);
    expect(normalizeSurfaceHttpUrl("http://127.0.0.1:5173/dashboard")).toBe("http://127.0.0.1:5173/dashboard");
    expect(normalizeSurfaceHttpUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeSurfaceHttpUrl("file:///etc/passwd")).toBeNull();
  });

  it("detects loopback URLs for SSH tunnel forwarding", () => {
    expect(parseLoopbackHttpUrl("http://127.0.0.1:5173/app?a=1#top")).toEqual({
      protocol: "http:",
      port: 5173,
      pathAndQuery: "/app?a=1#top",
      hostname: "127.0.0.1",
    });
    expect(parseLoopbackHttpUrl("http://localhost:3000")).toEqual({
      protocol: "http:",
      port: 3000,
      pathAndQuery: "/",
      hostname: "localhost",
    });
    expect(parseLoopbackHttpUrl("https://github.com/pingdotgg/t3code")).toBeNull();
  });

  it("builds embedded VS Code URLs with token and folder params", () => {
    expect(
      buildCodeSurfaceUrl("http://127.0.0.1:18080/", "code-serve-web", "tok123", "/srv/worktrees/app"),
    ).toBe("http://127.0.0.1:18080/?tkn=tok123&folder=%2Fsrv%2Fworktrees%2Fapp");
    expect(
      buildCodeSurfaceUrl("http://127.0.0.1:18080/", "code-server", "tok123", "/srv/worktrees/app"),
    ).toBe("http://127.0.0.1:18080/?folder=%2Fsrv%2Fworktrees%2Fapp");
  });

  it("parses ripgrep JSON search output into grouped file matches", async () => {
    const runner = {
      run: vi.fn().mockResolvedValue({
        exitCode: 0,
        stderr: "",
        stdout: [
          "ENGINE\trg",
          JSON.stringify({
            type: "match",
            data: {
              path: { text: "./src/main/tunnel.ts" },
              line_number: 42,
              lines: { text: "  return allocateLocalPort();\n" },
              submatches: [{ start: 9 }],
            },
          }),
        ].join("\n"),
      }),
    };
    const svc = new CodeSearchService(runner);
    const res = await svc.search(mockHost, {
      hostId: mockHost.id,
      rootPath: "/srv/project",
      query: "allocateLocalPort",
    });
    expect(res.engine).toBe("rg");
    expect(res.totalMatches).toBe(1);
    expect(res.groups).toEqual([
      {
        path: "/srv/project/src/main/tunnel.ts",
        relativePath: "src/main/tunnel.ts",
        matches: [{ line: 42, column: 10, text: "  return allocateLocalPort();" }],
      },
    ]);
  });

  it("reads git HEAD vs working-tree file pair and writes files via LiteCodeService", async () => {
    const runner = {
      run: vi.fn()
        .mockResolvedValueOnce({
          exitCode: 0,
          stderr: "",
          stdout: [
            "OK\t1\t1",
            `ORIG\t${Buffer.from("const a = 1;\n").toString("base64")}`,
            `MOD\t${Buffer.from("const a = 2;\n").toString("base64")}`,
          ].join("\n"),
        })
        .mockResolvedValueOnce({
          exitCode: 0,
          stderr: "",
          stdout: "OK\t13\t1700000000\n",
        }),
    };
    const lite = new LiteCodeService(runner);
    const pair = await lite.readGitFilePair(mockHost, {
      hostId: mockHost.id,
      repositoryPath: "/srv/project",
      relativePath: "src/app.ts",
    });
    expect(pair).toEqual({
      repositoryPath: "/srv/project",
      relativePath: "src/app.ts",
      absolutePath: "/srv/project/src/app.ts",
      original: "const a = 1;\n",
      modified: "const a = 2;\n",
      isNew: false,
      isDeleted: false,
      isBinary: false,
    });

    const written = await lite.writeFile(mockHost, {
      hostId: mockHost.id,
      path: "/srv/project/src/app.ts",
      content: "const a = 3;\n",
    });
    expect(written).toEqual({
      path: "/srv/project/src/app.ts",
      size: 13,
      modifiedAt: 1700000000,
    });
  });

  it("resolves L1 symbol definitions from ripgrep output", async () => {
    const runner = {
      run: vi.fn().mockImplementation(async (_host, args: string[]) => ({
        exitCode: 0,
        stderr: "",
        stdout: args[3] === "moshi-index-files" ? "src/core/engine.ts\n" : args[3] === "moshi-index-engine" ? "scanner" : JSON.stringify({
          type: "match",
          data: {
            path: { text: "./src/core/engine.ts" },
            line_number: 18,
            lines: { text: "export function runEngine(cfg: Config) {\n" },
          },
        }),
      })),
    };
    const lite = new LiteCodeService(runner);
    const defs = await lite.findSymbolDefinitions(mockHost, {
      hostId: mockHost.id,
      rootPath: "/srv/project",
      symbol: "runEngine",
    });
    expect(defs.locations).toHaveLength(1);
    expect(defs.locations[0]).toMatchObject({
      path: "/srv/project/src/core/engine.ts",
      relativePath: "src/core/engine.ts",
      line: 18,
      kind: "definition",
    });
  });

  it("parses unified-zero diff hunks into gutter line markers and git blame porcelain", () => {
    const gutter = parseUnifiedZeroGutter([
      "diff --git a/a.ts b/a.ts",
      "@@ -3,0 +4,2 @@",
      "+const x = 1;",
      "+const y = 2;",
      "@@ -10,2 +12,2 @@",
      "-old",
      "+new",
      "@@ -20,1 +22,0 @@",
      "-removed",
    ].join("\n"));
    expect(gutter).toEqual({
      added: [4, 5],
      modified: [12, 13],
      deleted: [22],
    });

    const blame = parseGitBlamePorcelain([
      "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0 12 12 1",
      "author Alex Rivera",
      "author-time 1764200000",
      "summary feat: add monaco inline ai",
      "\tconst x = 1;",
    ].join("\n"));
    expect(blame).toEqual({
      commit: "a1b2c3d4e5f6a7b8c9d0a1b2c3d4e5f6a7b8c9d0",
      shortHash: "a1b2c3d",
      author: "Alex Rivera",
      authorTime: 1764200000,
      summary: "feat: add monaco inline ai",
      uncommitted: false,
    });
  });

  it("extracts fenced edited code blocks and normalizes code editor settings", () => {
    expect(extractEditedCodeBlock("Here:\n```ts\nconst a = 42;\n```\n")).toBe("const a = 42;");
    expect(formatShortcutCombo("Meta+Shift+O")).toBe("⇧⌘O");
    expect(formatShortcutCombo("Control+G")).toBe("⌃G");
    const settings = normalizeCodeEditorSettings({
      fontSize: 99,
      inlineAiProvider: "gemini",
      keyPreset: "vscode",
    });
    expect(settings.fontSize).toBe(22);
    expect(settings.inlineAiProvider).toBe("gemini");
    expect(settings.shortcuts.goToLine).toBe("Control+G");
    expect(settings.shortcuts.findReferences).toBe("Shift+F12");
  });

  it("blocks git option injection after ref prefix stripping and uses literal-pathspecs for discard/stage", async () => {
    const calls: string[][] = [];
    const runner = {
      run: vi.fn().mockImplementation(async (_host, argv: string[]) => {
        calls.push(argv);
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    };
    const lite = new LiteCodeService(runner);
    await expect(
      lite.gitCheckout(mockHost, {
        hostId: mockHost.id,
        repositoryPath: "/srv/project",
        branch: "refs/remotes/origin/--force",
      }),
    ).rejects.toThrow(/Invalid git revision/u);

    await lite.gitStage(mockHost, {
      hostId: mockHost.id,
      repositoryPath: "/srv/project",
      relativePath: ":(glob)**",
    });
    expect(calls[0]).toEqual(["git", "--literal-pathspecs", "-C", "/srv/project", "add", "--", ":(glob)**"]);

    await lite.gitDiscard(mockHost, {
      hostId: mockHost.id,
      repositoryPath: "/srv/project",
      relativePath: "src/app.ts",
    });
    expect(calls[1][2]).toContain("--literal-pathspecs");
    expect(calls[1][2]).toContain("restore --worktree --");
    expect(calls[1][2]).not.toContain("checkout HEAD --");
  });
});


const fixtureDirectories: string[] = [];
afterEach(async () => { await Promise.all(fixtureDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

function shellRunner(noRg = false): RemoteCommandRunner {
  return { run: async (_host, argv, options) => {
    // Force the lexical fallback so tests don't depend on installed ctags.
    if (argv[3] === "moshi-index-engine") return { stdout: "scanner", stderr: "", exitCode: 0 };
    const args = [...argv];
    if (noRg && args[0] === "sh") args[2] = args[2].replace(/if command -v rg >\/dev\/null 2>&1; then/gu, "if false; then");
    return new Promise((resolve, reject) => {
      const child = execFile(args[0], args.slice(1), { timeout: options?.timeoutMs ?? 30000, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") { reject(error); return; }
        resolve({ stdout, stderr, exitCode: error ? Number(error.code) : 0 });
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(options?.stdin ?? "");
    });
  } };
}

async function workspaceFixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "moshi-symbols-"));
  fixtureDirectories.push(root);
  const files: Record<string, string> = {
    "c_glib/arrow-cuda-glib/cuda.cpp": [
      "#include <arrow-glib/buffer.hpp>", "#define GPU_LIMIT 16", "struct Device { int id; };", "GArrowCUDABuffer *",
      "garrow_cuda_buffer_new(int size)", "{", "  return nullptr;", "}", "void Device::reset() { }",
      "typedef unsigned long BufferSize;", "using Handle = Device*;", "namespace gpu { }", "union Value { int id; };", "enum Color { Red };",
    ].join("\n"),
    "c_glib/arrow-cuda-glib/cuda.h": "GArrowCUDABuffer *garrow_cuda_buffer_new(int size);\n",
    "c_glib/arrow-glib/buffer.hpp": "class Buffer {};\n",
    "src/use.cpp": 'void use() {\n  // 中文 garrow_cuda_buffer_new\n  garrow_cuda_buffer_new(1); garrow_cuda_buffer_new(2);\n  garrow_cuda_buffer_new_extra(3);\n}\n',
    "src/widget.cpp": "void widget() {}\n", "include/widget.hxx": "void widget();\n",
    "src/Kernel.cu": "void kernel() {}\n", "include/Kernel.cuh": "void kernel();\n",
    "java/com/acme/Engine.java": ["package com.acme;", "public final class Engine {", "  public Engine() {}", "  public static <T> T execute(", "      T value)", "  { return value; }", "  private static final int LIMIT = 2;", "}", "public interface Task {}", "record Point(int x) {}", "enum Mode { FAST }", "public @interface Marker {}"].join("\n"),
    "pkg/module.py": "VALUE = 1\nclass Worker:\n    async def work(self):\n        pass\ndef run():\n    pass\n",
    "src/index.ts": "export interface Config {}\nexport type Result = string;\nexport function runEngine() {}\nexport const load = async () => {};\nclass Client {\n  send(data: string) { return data; }\n}\n",
    "src/lib.js": "export function start() {}\nconst stop = () => {};\n",
    "src/main.go": "package main\ntype Engine struct {}\nfunc (e *Engine) Run() {}\n",
    "src/lib.rs": "pub struct Store {}\npub async fn fetch() {}\npub trait Read {}\nimpl Store {}\nmod nested;\n",
    "build/noise.cpp": "void garrow_cuda_buffer_new() {}\n",
    "nested/target/noise.ts": "export function runEngine() {}\n",
    "third_party/noise.h": "class Noise {};\n",
    "node_modules/pkg/noise.js": "function runEngine() {}\n",
  };
  for (const [path, content] of Object.entries(files)) { await mkdir(join(root, path, ".."), { recursive: true }); await writeFile(join(root, path), content); }
  return root;
}

describe("workspace symbol index and code navigation", () => {
  it("extracts multiline C/C++, macros, aliases and Java/Python/TS/JS/Go/Rust declarations with exact positions", async () => {
    const root = await workspaceFixture();
    const index = new WorkspaceSymbolIndexService(shellRunner());
    await index.ready(mockHost, root);
    expect(index.status(mockHost, { hostId: mockHost.id, rootPath: root })).toMatchObject({ state: "ready", engine: "scanner", fileCount: 14 });
    const symbols = index.symbols(mockHost, { hostId: mockHost.id, rootPath: root, query: "", limit: 500 });
    for (const name of ["garrow_cuda_buffer_new", "GPU_LIMIT", "Device", "reset", "BufferSize", "Handle", "gpu", "Value", "Color", "Engine", "execute", "LIMIT", "Task", "Point", "Mode", "Marker", "Worker", "work", "run", "VALUE", "Config", "Result", "runEngine", "load", "send", "start", "stop", "Run", "Store", "fetch", "Read", "nested"]) {
      expect(symbols.some((s) => s.name === name), name).toBe(true);
    }
    expect(index.definitions(mockHost, root, "garrow_cuda_buffer_new").find((s) => s.relativePath.endsWith("cuda.cpp"))).toMatchObject({ line: 5, column: 1 });
    expect(symbols.some((s) => /(?:build|target|node_modules|third_party)\//u.test(s.relativePath))).toBe(false);
    expect(index.symbols(mockHost, { hostId: mockHost.id, rootPath: root, query: "gcbn" })[0].name).toBe("garrow_cuda_buffer_new");
    index.dispose();
  });

  it("resolves Arrow sibling includes, Java/Python imports and header/source counterparts", async () => {
    const root = await workspaceFixture();
    const index = new WorkspaceSymbolIndexService(shellRunner());
    const lite = new LiteCodeService(shellRunner(), index);
    const req = { hostId: mockHost.id, rootPath: root, currentFilePath: join(root, "c_glib/arrow-cuda-glib/cuda.cpp"), symbol: "garrow_cuda_buffer_new" };
    const defs = await lite.findSymbolDefinitions(mockHost, req);
    expect(defs.locations.map((loc) => loc.relativePath)).toEqual(["c_glib/arrow-cuda-glib/cuda.cpp", "c_glib/arrow-cuda-glib/cuda.h"]);
    const include = await lite.findSymbolDefinitions(mockHost, { ...req, symbol: "", importSpecifier: "arrow-glib/buffer.hpp" });
    expect(include.locations[0]).toMatchObject({ relativePath: "c_glib/arrow-glib/buffer.hpp", kind: "import" });
    expect(await index.resolveImport(mockHost, root, req.currentFilePath, "com.acme.Engine")).toBe(join(root, "java/com/acme/Engine.java"));
    expect(await index.resolveImport(mockHost, root, req.currentFilePath, "pkg.module")).toBe(join(root, "pkg/module.py"));
    expect(await index.resolveImport(mockHost, root, join(root, "src/lib.js"), "./index")).toBe(join(root, "src/index.ts"));
    for (const [source, header] of [["src/widget.cpp", "include/widget.hxx"], ["src/Kernel.cu", "include/Kernel.cuh"], ["c_glib/arrow-cuda-glib/cuda.cpp", "c_glib/arrow-cuda-glib/cuda.h"]]) {
      expect(await index.switchHeaderSource(mockHost, { hostId: mockHost.id, rootPath: root, path: join(root, source) })).toBe(join(root, header));
      expect(await index.switchHeaderSource(mockHost, { hostId: mockHost.id, rootPath: root, path: join(root, header) })).toBe(join(root, source));
    }
    expect(await index.switchHeaderSource(mockHost, { hostId: mockHost.id, rootPath: root, path: "/etc/passwd" })).toBeNull();
    index.dispose();
  });

  it.each([false, true])("searches whole-word references, excludes artifacts and classifies definitions (git fallback=%s)", async (noRg) => {
    const root = await workspaceFixture();
    const runner = shellRunner(noRg);
    await runner.run(mockHost, ["git", "init", "-q", root]);
    await runner.run(mockHost, ["git", "-C", root, "add", "."]);
    const index = new WorkspaceSymbolIndexService(runner);
    const lite = new LiteCodeService(runner, index);
    const refs = await lite.findSymbolReferences(mockHost, { hostId: mockHost.id, rootPath: root, currentFilePath: join(root, "c_glib/arrow-cuda-glib/cuda.cpp"), symbol: "garrow_cuda_buffer_new" });
    expect(refs.locations).toHaveLength(5);
    expect(refs.locations[0]).toMatchObject({ relativePath: "c_glib/arrow-cuda-glib/cuda.cpp", kind: "definition", line: 5 });
    expect(refs.locations[1]).toMatchObject({ relativePath: "c_glib/arrow-cuda-glib/cuda.h", kind: "definition" });
    expect(refs.locations.filter((s) => s.relativePath === "src/use.cpp" && s.line === 3).map((s) => s.column)).toEqual([3, 30]);
    expect(refs.locations.find((s) => s.relativePath === "src/use.cpp" && s.line === 2)?.column).toBe(9);
    expect(refs.locations.some((s) => s.preview.includes("_extra") || s.relativePath.includes("build/"))).toBe(false);
    index.dispose();
  });

  it("never truncates JSON metadata instead of matches and returns 300 references", async () => {
    const root = await workspaceFixture();
    for (let i = 0; i < 100; i++) await writeFile(join(root, `src/many${i}.cpp`), "void use() {\n  runEngine(); runEngine(); runEngine(); runEngine();\n}\n");
    const index = new WorkspaceSymbolIndexService(shellRunner());
    const result = await new LiteCodeService(shellRunner(), index).findSymbolReferences(mockHost, { hostId: mockHost.id, rootPath: root, symbol: "runEngine" });
    expect(result.locations).toHaveLength(300);
    expect(new Set(result.locations.map((s) => s.path)).size).toBeGreaterThan(50);
    index.dispose();
  });

  it("deduplicates builds, updates only the saved host-bound file and retains edits racing a rebuild", async () => {
    const root = await workspaceFixture();
    const base = shellRunner();
    const runner = { run: vi.fn(base.run) };
    const index = new WorkspaceSymbolIndexService(runner);
    const req = { hostId: mockHost.id, rootPath: root };
    expect(index.status(mockHost, req).state).toBe("indexing");
    index.status(mockHost, { ...req, rebuild: true });
    await index.ready(mockHost, root);
    expect(runner.run.mock.calls.filter(([, args]) => args[3] === "moshi-index-files")).toHaveLength(1);
    const anotherHost = { ...mockHost, id: "other-host" };
    await index.ready(anotherHost, root);
    await new LiteCodeService(runner, index).writeFile(mockHost, { hostId: mockHost.id, path: join(root, "src/index.ts"), content: "export function afterSave() {}\n" });
    expect(index.definitions(mockHost, root, "afterSave")).toHaveLength(1);
    expect(index.definitions(mockHost, root, "runEngine")).toHaveLength(0);
    expect(index.definitions(anotherHost, root, "afterSave")).toHaveLength(0);
    expect(index.definitions(anotherHost, root, "runEngine")).toHaveLength(1);
    index.status(mockHost, { ...req, rebuild: true });
    index.updateFile(mockHost, join(root, "src/index.ts"), "export function racedSave() {}\n");
    await index.ready(mockHost, root);
    expect(index.definitions(mockHost, root, "racedSave")).toHaveLength(1);
    expect(index.definitions(mockHost, root, "afterSave")).toHaveLength(0);
    const largePayload = "x".repeat(1_200_000) + "\n";
    const savedLarge = await new LiteCodeService(runner, index).writeFile(mockHost, {
      hostId: mockHost.id,
      path: join(root, "src/large.txt"),
      content: largePayload,
    });
    expect(savedLarge.size).toBe(largePayload.length);
    index.dispose();
  });

  it("uses Universal Ctags JSON, reports scan errors and allows rebuild recovery", async () => {
    const runner = { run: vi.fn().mockImplementation(async (_host, args: string[]) => ({ exitCode: 0, stderr: "", stdout: args[3] === "moshi-index-files" ? "src/a.cpp\n" : args[3] === "moshi-index-engine" ? "ctags" : JSON.stringify({ _type: "tag", name: "Device", kind: "class", path: "src/a.cpp", line: 4, pattern: "/^class Device {$/" }) })) };
    const index = new WorkspaceSymbolIndexService(runner);
    await index.ready(mockHost, "/repo");
    expect(index.status(mockHost, { hostId: mockHost.id, rootPath: "/repo" })).toMatchObject({ state: "ready", engine: "ctags", symbolCount: 1 });
    expect(index.definitions(mockHost, "/repo", "Device")[0]).toMatchObject({ line: 4, column: 7 });
    runner.run.mockRejectedValueOnce(new Error("SSH disconnected"));
    index.status(mockHost, { hostId: mockHost.id, rootPath: "/repo", rebuild: true });
    await index.ready(mockHost, "/repo");
    expect(index.status(mockHost, { hostId: mockHost.id, rootPath: "/repo" })).toMatchObject({ state: "error", error: "SSH disconnected" });
    index.status(mockHost, { hostId: mockHost.id, rootPath: "/repo", rebuild: true });
    await index.ready(mockHost, "/repo");
    expect(index.status(mockHost, { hostId: mockHost.id, rootPath: "/repo" }).state).toBe("ready");
    index.dispose();
  });

  it("does not index calls, comments or control flow as declarations", () => {
    const symbols = scanWorkspaceFile("/repo", "test.cpp", "// void fake() {}\n/* struct Ghost {}; */\nint real() {\n  call();\n  if (ready()) { call(); }\n  return other();\n}\n");
    expect(symbols.map((s) => s.name)).toEqual(["real"]);
  });
});

describe("native Code snap preview and release gate", () => {
  const bounds = { x: 100, y: 100, width: 1000, height: 800 };
  it("accepts the titlebar offset and outer tolerance at every edge", () => {
    expect(detectSnapEdge({ x: 600, y: 80 }, bounds)).toBe("top");
    expect(detectSnapEdge({ x: 600, y: 168 }, bounds)).toBe("top");
    expect(detectSnapEdge({ x: 600, y: 81 }, bounds)).toBe("top");
    expect(detectSnapEdge({ x: 80, y: 500 }, bounds)).toBe("left");
    expect(detectSnapEdge({ x: 172, y: 500 }, bounds)).toBe("left");
    expect(detectSnapEdge({ x: 1120, y: 500 }, bounds)).toBe("right");
    expect(detectSnapEdge({ x: 600, y: 920 }, bounds)).toBe("bottom");
    expect(detectSnapEdge({ x: 600, y: 79 }, bounds)).toBeNull();
    expect(detectSnapEdge({ x: 600, y: 400 }, bounds)).toBeNull();
  });
  it("never docks while held, even after a long stationary pause or moved event", () => {
    const snap = new CodeSnapState();
    snap.move(1000); snap.preview("top", 1000);
    expect(snap.canDock(9000)).toBe(false);
    snap.release(9000);
    expect(snap.canDock(9000)).toBe(true);
  });
  it("requires 160ms arming and 100ms stopped after actual release", () => {
    const snap = new CodeSnapState();
    snap.move(1000); snap.preview("left", 1000); snap.release(1100);
    expect(snap.canDock(9000)).toBe(false);
    snap.move(1200); snap.release(1250);
    expect(snap.canDock(1250)).toBe(false);
    expect(snap.canDock(1300)).toBe(true);
  });
  it("retains physical release when a final native move notification arrives late", () => {
    const snap = new CodeSnapState();
    snap.move(1000); snap.preview("top", 1000); snap.release(1300); snap.move(1310, false);
    expect(snap.canDock(1350)).toBe(false);
    expect(snap.canDock(1410)).toBe(true);
  });
  it("cancels passing through, leaving a zone, changing edge and cleanup", () => {
    const snap = new CodeSnapState();
    snap.move(1000); snap.preview("right", 1000); snap.preview(null, 2000); snap.release(2100);
    expect(snap.canDock(3000)).toBe(false);
    snap.move(4000); snap.preview("right", 4000); snap.preview("bottom", 4200); snap.release(4250);
    expect(snap.canDock(9000)).toBe(false);
    snap.clear(); expect(snap.edge).toBeNull(); expect(snap.canDock(10000)).toBe(false);
  });
});

it("reads renamed base/target blobs and comparison numstat safely, including unusual filenames", async () => {
  const scratch = makeScratch("moshi-compare-rename-");
  try {
    const repo = scratch.root;
    git(scratch, repo, "init", "-q", "-b", "main");
    git(scratch, repo, "config", "user.name", "Test");
    git(scratch, repo, "config", "user.email", "test@example.test");
    const originalPath = "old\tfile\n.ts", path = "new\tfile\n.ts";
    await writeFile(join(repo, originalPath), "one\ntwo\nthree\nfour\n");
    git(scratch, repo, "add", "."); git(scratch, repo, "commit", "-qm", "Initial");
    const baseRevision = git(scratch, repo, "rev-parse", "HEAD");
    git(scratch, repo, "mv", originalPath, path);
    await writeFile(join(repo, path), "one\ntwo\nthree\nchanged\n");
    await writeFile(join(repo, "binary"), Buffer.from([0, 1]));
    git(scratch, repo, "add", "."); git(scratch, repo, "commit", "-qm", "Rename");
    const revision = git(scratch, repo, "rev-parse", "HEAD");
    const runner = new LocalHostRunner(scratch.env);
    const lite = new LiteCodeService(runner);
    expect(await lite.gitCompareCommits(mockHost, { hostId: mockHost.id, repositoryPath: repo, fromRevision: baseRevision, toRevision: revision })).toEqual(expect.arrayContaining([
      { path, originalPath, status: "R", additions: 1, deletions: 1, isBinary: false },
      { path: "binary", status: "A", isBinary: true },
    ]));
    const diffs = runner.calls.filter(call => call.argv.includes("diff"));
    expect(diffs).toHaveLength(2);
    for (const call of diffs) { expect(call.argv).toContain("-z"); expect(call.argv).toContain("-M"); }
    expect(await lite.readGitFilePair(mockHost, { hostId: mockHost.id, repositoryPath: repo, relativePath: path, originalRelativePath: originalPath, revision, baseRevision })).toMatchObject({
      original: "one\ntwo\nthree\nfour\n", modified: "one\ntwo\nthree\nchanged\n", isNew: false,
    });
    await lite.gitLogSearch(mockHost, { hostId: mockHost.id, repositoryPath: repo, query: "Rename" });
    expect(runner.calls.find(call => call.argv.includes("log"))?.argv).toContain("--topo-order");
    await expect(lite.readGitFilePair(mockHost, { hostId: mockHost.id, repositoryPath: repo, relativePath: path, originalRelativePath: "../escape", revision })).rejects.toThrow("relative path");
  } finally { scratch.cleanup(); }
});
