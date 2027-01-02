import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultBoardStages, ipcChannels, unclassifiedTaskStage, type AppSnapshot, type HostRecord, type SessionRecord, type TerminalChunk, type TerminalSubscription, type TmuxSessionInfo } from "../../shared/contracts";
import { attachmentInvokeChannels } from "../../shared/attachments";
import { handoffChannels } from "../../shared/handoff";
import { dailyChatChannels, dailyChatInvokeChannels } from "../../shared/daily-chat";
import { sshConfigChannels } from "../../shared/ssh-config";
import { sessionSearchChannels, sessionSearchInvokeChannels } from "../../shared/session-search";
import { worktreeCleanupChannels } from "../../shared/worktree-cleanup";
import { initialWindowMaterial } from "../bootstrap/performance-window";
import { appearanceChannels } from "../../shared/settings/appearance-channels";
import { findDefaultConfigPath, readWarpThemesFromDefaultDir } from "../terminal/config-import";
import { resolveRuntimeProfile } from "../runtime-profile";
import { isTrustedMainWindowEvent } from "../trusted-renderer";
import { TerminalManager } from "../terminal/TerminalManager";
import { openDaemonPty, snapshotText, type DaemonPtyClient } from "../terminal/daemon-pty";
import { TerminalMirrors } from "../terminal/terminal-mirror";
import { HeadlessEmulator } from "../../daemon/emulation/headless-emulator";
import type { AuthorityScreen } from "../terminal/terminal-screen-source";

const electron = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const listeners = new Map<string, (...args: unknown[]) => unknown>();
  const windows: Array<{ setBackgroundColor: ReturnType<typeof vi.fn> }> = [];
  const themeUpdates = new Set<() => void>();
  return {
    handlers,
    getPath: vi.fn(),
    listeners,
    windows,
    themeUpdates,
    nativeTheme: {
      themeSource: "system",
      prefersReducedTransparency: false,
      shouldUseDarkColors: false,
      on: (event: string, callback: () => void) => { if (event === "updated") themeUpdates.add(callback); },
      removeListener: (event: string, callback: () => void) => { if (event === "updated") themeUpdates.delete(callback); },
    },
    clipboard: { writeText: vi.fn(), read: vi.fn() },
    dialog: { showSaveDialog: vi.fn(), showOpenDialog: vi.fn() },
    nativeImage: { createFromDataURL: vi.fn(() => ({ empty: false })) },
    shell: { openExternal: vi.fn().mockResolvedValue(undefined) },
    ipcMain: {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        handlers.set(channel, listener);
      }),
      removeHandler: vi.fn((channel: string) => handlers.delete(channel)),
      on: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        listeners.set(channel, listener);
      }),
      removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        if (listeners.get(channel) === listener) listeners.delete(channel);
      }),
    },
  };
});

vi.mock("../terminal/config-import", async (importOriginal) => ({
  ...await importOriginal<typeof import("../terminal/config-import")>(),
  findDefaultConfigPath: vi.fn(),
  readWarpThemesFromDefaultDir: vi.fn(),
}));

vi.mock("electron", () => ({
  app: { getPath: electron.getPath },
  BrowserWindow: {
    getAllWindows: () => electron.windows,
    fromWebContents: vi.fn(() => undefined),
  },
  dialog: electron.dialog,
  Notification: { isSupported: () => false },
  nativeTheme: electron.nativeTheme,
  clipboard: electron.clipboard,
  nativeImage: electron.nativeImage,
  shell: electron.shell,
  ipcMain: electron.ipcMain,
}));

import { ackSilenceMs, connectionInFlightChars, pendingHardLimitChars } from "./terminal-output-scheduler";
import { registerIpcHandlers, sessionKeeperField, type IpcDependencies } from "./register-ipc";
import { DaemonBackend, ManualSessionStore, SessionBackends, TmuxBackend } from "../sessions";
import { heldWorktrees } from "../worktrees/worktree-guard-fixture";

beforeEach(() => {
  electron.handlers.clear();
  electron.listeners.clear();
  electron.windows.length = 0;
  electron.nativeTheme.themeSource = "system";
  electron.nativeTheme.prefersReducedTransparency = false;
  electron.nativeTheme.shouldUseDarkColors = false;
  electron.themeUpdates.clear();
  electron.dialog.showSaveDialog.mockReset();
  electron.dialog.showOpenDialog.mockReset();
  vi.clearAllMocks();
});

function dependencies(
  terminalOverrides: Partial<IpcDependencies["terminal"]> = {},
): IpcDependencies {
  return {
    trustedSender: (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => !(event as { senderFrame?: { url: string } })?.senderFrame,
    coordinator: {
      subscribe: () => () => undefined,
    },
    terminal: {
      onData: () => () => undefined,
      onExit: () => () => undefined,
      has: () => true,
      closeHost: vi.fn(),
      ...terminalOverrides,
    },
    sshRunner: { closeHost: vi.fn() },
  } as unknown as IpcDependencies;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function renderer(id = 1) {
  let destroyed = false;
  const sender = Object.assign(new EventEmitter(), { id, send: vi.fn(), isDestroyed: () => destroyed });
  return {
    sender,
    destroy() {
      destroyed = true;
      sender.emit("destroyed");
    },
  };
}

describe("IPC handlers", () => {
  it.each([undefined, "2", "focus"])("returns only the selected profile name to the trusted renderer (slot %s)", (slot) => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    const profile = resolveRuntimeProfile("http://127.0.0.1:5173/", slot);
    values.runtimeProfile = profile.userDataDirectoryName;
    values.commandRegistry = commands;
    const dispose = registerIpcHandlers(values);
    const read = electron.handlers.get("runtime-profile:get");
    expect(read).toBeTypeOf("function");
    expect(read?.({})).toBe(profile.userDataDirectoryName);
    expect(() => read?.({ senderFrame: { url: "https://example.com" } })).toThrow("Untrusted IPC request");
    expect(commands.has("runtime-profile:get")).toBe(false);
    dispose();
    expect(electron.handlers.has("runtime-profile:get")).toBe(false);
  });

  it("identifies the formal runtime profile when no development profile is supplied", () => {
    registerIpcHandlers(dependencies());
    expect(electron.handlers.get("runtime-profile:get")?.({})).toBe("moshi-hub");
  });

  it("round trips sidebar view settings through the metadata merge without losing project or board state", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { SidebarProjectStore } = await import("../sessions/SidebarProjectStore");
    const directory = await mkdtemp(join(tmpdir(), "moshi-sidebar-view-ipc-"));
    const values = dependencies();
    values.sidebarProjects = new SidebarProjectStore({ dataDirectory: directory });
    const dispose = registerIpcHandlers(values);
    try {
      const saved = {
        directories: [{ hostId: "host-1", path: "/srv/app" }], expanded: ["host:host-1"],
        sidebarViewSettings: { groupBy: "status", directoryPathDepth: 2, hideMainCheckout: true },
        workspaceBoardFilters: { hideSleeping: true },
      };
      expect(await electron.handlers.get(ipcChannels.sidebarProjectsSave)?.({}, saved)).toMatchObject(saved);
      expect(await electron.handlers.get(ipcChannels.sidebarProjectsGet)?.({})).toMatchObject(saved);
      // The base store intentionally owns only folders; view metadata takes the board's merge path.
      expect(await values.sidebarProjects.get()).not.toHaveProperty("sidebarViewSettings");
      await electron.handlers.get(ipcChannels.sidebarProjectsSave)?.({}, { ...saved, sidebarViewSettings: {} });
      expect(await electron.handlers.get(ipcChannels.sidebarProjectsGet)?.({})).not.toHaveProperty("sidebarViewSettings");
    } finally {
      dispose();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("reads and saves the sidebar's project list through its store, and lists nothing without one", async () => {
    const saved = { directories: [{ hostId: "host-1", path: "/srv/app" }], expanded: [] };
    const store = { get: vi.fn().mockResolvedValue(saved), save: vi.fn(async (value: unknown) => value), removeHost: vi.fn() };
    const values = dependencies();
    values.sidebarProjects = store as unknown as IpcDependencies["sidebarProjects"];
    registerIpcHandlers(values);
    await expect(electron.handlers.get(ipcChannels.sidebarProjectsGet)?.({})).resolves.toEqual(saved);
    await electron.handlers.get(ipcChannels.sidebarProjectsSave)?.({}, saved);
    expect(store.save).toHaveBeenCalledWith(saved);
    expect(() => electron.handlers.get(ipcChannels.sidebarProjectsGet)?.({ senderFrame: { url: "https://example.com" } })).toThrow("Untrusted IPC request");

    registerIpcHandlers(dependencies());
    await expect(electron.handlers.get(ipcChannels.sidebarProjectsGet)?.({})).resolves.toEqual({ directories: [], expanded: [] });
  });

  it("tells the window, never a paired phone, where a host's kept sessions are, from the last listing", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    const sessions = [
      { id: "session-1", hostId: "host-1", provider: "tmux", remoteSessionId: "work", runtimeState: "idle" },
      { id: "session-2", hostId: "host-1", provider: "shell", remoteSessionId: "shell:1", runtimeState: "idle" },
    ];
    values.coordinator = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ hosts: [{ host: { id: "host-1" }, runtimeState: "online", sessions }] }),
    } as unknown as IpcDependencies["coordinator"];
    const run = vi.fn();
    const tmux = new TmuxBackend({ run } as never);
    vi.spyOn(tmux, "cachedPanes").mockImplementation((hostId) => hostId === "host-1" ? [{
      paneId: "%3", sessionName: "work", windowIndex: 0, paneIndex: 0, active: true, windowActive: true,
      currentCommand: "zsh", currentPath: "/srv/app", seq: 0,
    }] : undefined);
    values.sessionBackends = new SessionBackends([tmux]);
    registerIpcHandlers(values);
    const read = (value: unknown, event: object = {}): unknown => electron.handlers.get(ipcChannels.sessionDirectories)?.(event, value);
    await expect(read({ hostId: "host-1" })).resolves.toEqual({ "session-1": "/srv/app" });
    await expect(read({ hostId: "host-2" })).resolves.toEqual({});
    await expect(read({})).rejects.toThrow();
    expect(() => read({ hostId: "host-1" }, { senderFrame: { url: "https://example.com" } })).toThrow("Untrusted IPC request");
    expect(run).not.toHaveBeenCalled();
    expect(commands.has(ipcChannels.sessionDirectories)).toBe(false);
    expect(commands.has(ipcChannels.sessionMove)).toBe(true);
  });

  it("reads history only from the requested host's known tmux session", async () => {
    const host = { id: "host-1" };
    const captureHistory = vi.fn().mockResolvedValue("retained text");
    const needsPageWheel = vi.fn().mockResolvedValue(true);
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.coordinator = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ hosts: [{ host, sessions: [
        { id: "session-1", provider: "tmux", tmuxPane: "%12", remoteSessionId: "work" },
      ] }] }),
    } as unknown as IpcDependencies["coordinator"];
    const tmux = Object.assign(new TmuxBackend({ run: vi.fn() } as never), { captureHistory, needsPageWheel });
    values.sessionBackends = new SessionBackends([tmux]);
    registerIpcHandlers(values);
    await expect(electron.handlers.get(ipcChannels.tmuxPageWheel)?.({}, {
      hostId: "host-1", sessionId: "session-1",
    })).resolves.toBe(true);
    expect(needsPageWheel).toHaveBeenCalledWith(host, "%12");
    await expect(electron.handlers.get(ipcChannels.tmuxCaptureHistory)?.({}, {
      hostId: "host-1", sessionId: "session-1",
    })).resolves.toBe("retained text");
    expect(captureHistory).toHaveBeenCalledWith(host, "%12");
    await expect(electron.handlers.get(ipcChannels.tmuxCaptureHistory)?.({}, {
      hostId: "host-1", sessionId: "unknown",
    })).rejects.toThrow("Tmux session not found");
    expect(captureHistory).toHaveBeenCalledTimes(1);
    await expect(electron.handlers.get(ipcChannels.tmuxPageWheel)?.({}, {
      hostId: "host-1", sessionId: "unknown", target: "%99",
    })).rejects.toThrow("Tmux session not found");
    expect(needsPageWheel).toHaveBeenCalledTimes(1);
  });
  it("lists, creates and ends kept sessions through the session backends", async () => {
    const host = { id: "host-1" };
    const listed = [{ name: "work", windows: 1, attachedClients: 0 }];
    const tmux = new TmuxBackend({ run: vi.fn() } as never);
    const listSessions = vi.spyOn(tmux, "listSessions").mockResolvedValue(listed);
    const createSession = vi.spyOn(tmux, "createSession").mockResolvedValue(listed[0]);
    const sessionName = vi.spyOn(tmux, "sessionName").mockResolvedValue("work");
    const killSession = vi.spyOn(tmux, "killSession").mockResolvedValue(undefined);
    const currentProjectPath = vi.spyOn(tmux, "currentProjectPath").mockResolvedValue({ cwd: "/srv/app", projectPath: "/srv" });
    const backends = new SessionBackends([tmux]);
    const forHost = vi.spyOn(backends, "forHost");
    const forSession = vi.spyOn(backends, "forSession");
    const closeSession = vi.fn();
    const values = dependencies({ closeSession });
    values.sessionBackends = backends;
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const snapshot = {
      hosts: [{ host, sessions: [
        { id: "kept", hostId: "host-1", provider: "tmux", tmuxPane: "%12", remoteSessionId: "work" },
        { id: "plain", hostId: "host-1", provider: "shell", remoteSessionId: "shell:x" },
      ] }],
      tasks: [{ id: "task-1", sessionId: "kept" }],
    };
    const reloadTasks = vi.fn().mockResolvedValue(snapshot);
    const unlinkSession = vi.fn().mockResolvedValue(undefined);
    values.coordinator = { subscribe: () => () => undefined, getSnapshot: () => snapshot, syncHost: vi.fn().mockResolvedValue(undefined), reloadTasks } as unknown as IpcDependencies["coordinator"];
    values.taskStore = { unlinkSession } as unknown as IpcDependencies["taskStore"];
    values.manualSessionStore = { list: vi.fn().mockResolvedValue([]), remove: vi.fn().mockResolvedValue(true) } as unknown as IpcDependencies["manualSessionStore"];
    values.remoteFiles = { resolveFiles: vi.fn(async (_host, cwd) => cwd) } as unknown as IpcDependencies["remoteFiles"];
    registerIpcHandlers(values);

    await expect(electron.handlers.get(ipcChannels.tmuxList)?.({}, { hostId: "host-1" })).resolves.toEqual(listed.map((item) => ({ ...item, backend: "tmux" })));
    await electron.handlers.get(ipcChannels.tmuxCreate)?.({}, { hostId: "host-1", name: "work" });
    expect(forHost).toHaveBeenCalledWith(host);
    expect(listSessions).toHaveBeenCalledWith(host);
    expect(createSession).toHaveBeenCalledWith(host, { hostId: "host-1", name: "work" });

    // A link in a kept session resolves against the terminal's own directory; a shell's against what it reported.
    await expect(electron.handlers.get(ipcChannels.remoteFileResolveLinks)?.({}, { hostId: "host-1", sessionId: "kept", cwd: "/stale", paths: [] })).resolves.toBe("/srv/app");
    await expect(electron.handlers.get(ipcChannels.remoteFileResolveLinks)?.({}, { hostId: "host-1", sessionId: "plain", cwd: "/reported", paths: [] })).resolves.toBe("/reported");
    expect(currentProjectPath).toHaveBeenCalledTimes(1);

    await electron.handlers.get(ipcChannels.terminalEndSession)?.({}, { sessionId: "kept" });
    expect(forSession).toHaveBeenCalledWith(expect.objectContaining({ id: "kept" }));
    expect(sessionName).toHaveBeenCalledWith(host, "%12");
    expect(killSession).toHaveBeenCalledWith(host, "work");
    expect(closeSession).toHaveBeenCalledWith("kept");
    expect(unlinkSession).toHaveBeenCalledWith("task-1");
    expect(reloadTasks).toHaveBeenCalledOnce();
  });

  it("starts a new-session page session: the host's keeper, the Hub list, the task link and the Agent", async () => {
    const host = { id: "host-1" };
    const tmux = new TmuxBackend({ run: vi.fn() } as never);
    const listing = [{ name: "app-claude", windows: 1, attachedClients: 0 }];
    const createdByKeeper = deferred();
    const keeperReply = deferred();
    const publishing = deferred();
    const publishGate = deferred();
    const waitingForPrompt = deferred();
    const prompt = deferred<string>();
    vi.spyOn(tmux, "listSessions").mockImplementation(async () => [...listing]);
    const createSession = vi.spyOn(tmux, "createSession").mockImplementation(async (_host, input) => {
      const created = { name: input.name, windows: 1, attachedClients: 0 };
      listing.push(created);
      createdByKeeper.resolve();
      await keeperReply.promise;
      return created;
    });
    vi.spyOn(tmux, "capture").mockImplementationOnce(() => {
      waitingForPrompt.resolve();
      return prompt.promise;
    }).mockResolvedValue("$ ");
    // Once the line is typed, Claude is in front of the shell.
    vi.spyOn(tmux, "panes").mockImplementation(async () => [{ paneId: "%3", sessionName: "app-claude-3", windowIndex: 0, paneIndex: 0, active: true, windowActive: true, currentCommand: typeCommand.mock.calls.length ? "claude" : "zsh", currentPath: "/srv/app", seq: 0 } as never]);
    const typeCommand = vi.spyOn(tmux, "typeCommand").mockResolvedValue("sent");
    const values = dependencies();
    values.sessionBackends = new SessionBackends([tmux]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const record: SessionRecord = {
      id: "manual:new", hostId: host.id, provider: "tmux", remoteSessionId: "app-claude-3", runtimeState: "ready",
    };
    const sessions: SessionRecord[] = [{
      id: "old", hostId: host.id, provider: "moshi", remoteSessionId: "d0123456789", displayName: "app-claude-2", runtimeState: "ready",
    }];
    const snapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, sessions }] };
    values.coordinator = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      reloadTasks: vi.fn(),
      reloadManualSessions: vi.fn().mockImplementationOnce(async () => {
        publishing.resolve();
        await publishGate.promise;
        snapshot.hosts[0].sessions.push(record);
        return snapshot;
      }),
    } as unknown as IpcDependencies["coordinator"];
    values.manualSessionStore = { create: vi.fn().mockResolvedValue(record) } as unknown as IpcDependencies["manualSessionStore"];
    values.taskStore = { linkSession: vi.fn() } as unknown as IpcDependencies["taskStore"];
    values.hostCommands = { run: vi.fn() };
    const sessionStarted = vi.fn();
    values.usageStats = { sessionStarted } as unknown as IpcDependencies["usageStats"];
    registerIpcHandlers(values);
    const held = heldWorktrees();

    const list = (includePending = false) => electron.handlers.get(ipcChannels.tmuxList)!({}, { hostId: "host-1", includePending });
    const starting = electron.handlers.get(ipcChannels.sessionStart)!({}, {
      hostId: "host-1", agent: "claude", directory: "/srv/app", permission: "read-only", prompt: "review it", taskId: "task-1",
    });
    await createdByKeeper.promise;
    await expect(list()).resolves.toMatchObject([{ name: "app-claude" }]);
    await expect(list(true)).resolves.toMatchObject([{ name: "app-claude" }, { name: "app-claude-3" }]);
    await expect(electron.handlers.get(ipcChannels.sessionStart)!({}, {
      hostId: "host-1", name: "app-claude-3", agent: "shell",
    })).rejects.toThrow("已有名为“app-claude-3”的会话");
    keeperReply.resolve();
    await publishing.promise;
    await expect(list()).resolves.toMatchObject([{ name: "app-claude" }]);
    expect(tmux.panes).not.toHaveBeenCalled();
    expect(held).toEqual(["/srv/app"]);
    publishGate.resolve();
    await waitingForPrompt.promise;
    expect(held).toEqual([]);
    expect(values.coordinator.getSnapshot().hosts[0].sessions).toContain(record);
    expect(typeCommand).not.toHaveBeenCalled();
    await expect(list()).resolves.toMatchObject([{ name: "app-claude" }, { name: "app-claude-3" }]);
    prompt.resolve("$ ");
    const result = await starting;
    // 统计和使用情况 › 已启动 Agent counts it; a refused request and a plain shell below do not.
    expect(sessionStarted).toHaveBeenCalledOnce();
    // A name neither the host nor the Hub uses.
    expect(createSession).toHaveBeenCalledWith(host, { hostId: "host-1", name: "app-claude-3", cwd: "/srv/app", exclusive: true });
    expect(values.manualSessionStore.create).toHaveBeenCalledWith(host, expect.objectContaining({ kind: "tmux", tmuxTarget: "app-claude-3" }));
    expect(values.taskStore.linkSession).toHaveBeenCalledWith("task-1", "manual:new");
    expect(typeCommand).toHaveBeenCalledWith(host, "%3", expect.stringMatching(/^env MOSHI_LAUNCH_ID=[0-9a-f]{16} DISABLE_AUTOUPDATER=1 claude --permission-mode plan 'review it'$/u),
      { agent: "claude", args: ["--permission-mode", "plan"], env: { DISABLE_AUTOUPDATER: "1" }, launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) });
    expect(result).toMatchObject({ startedSessionId: "manual:new", launch: "sent", hosts: snapshot.hosts });
    await expect(electron.handlers.get(ipcChannels.sessionStart)?.({}, { hostId: "host-1", agent: "vim" })).rejects.toThrow("请选择有效的 Agent 或终端");
    await expect(electron.handlers.get(ipcChannels.sessionStart)?.({}, { hostId: "host-1", agent: "shell", directory: "/srv/app" })).resolves.toMatchObject({ launch: "none" });
    expect(sessionStarted).toHaveBeenCalledOnce();
  });

  it("invalidates a new worktree before publishing and returns the session if its task disappeared", async () => {
    const host = { id: "host-1" };
    const tmux = new TmuxBackend({ run: vi.fn() });
    vi.spyOn(tmux, "listSessions").mockResolvedValue([]);
    vi.spyOn(tmux, "createSession").mockResolvedValue({ name: "work", windows: 1, attachedClients: 0 });
    const values = dependencies();
    values.sessionBackends = new SessionBackends([tmux]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.hostCommands = { run: vi.fn().mockResolvedValue({
      stdout: "MOSHI_WORKTREE\n/srv/app\n/home/dev/.moshi/worktrees/app-test\nmoshi/test\nabcdef1234567\n\n0\n",
      stderr: "", exitCode: 0,
    }) };
    const record = { id: "manual:new", hostId: "host-1", provider: "tmux", remoteSessionId: "work" };
    const snapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, sessions: [record] }] };
    const reloadManualSessions = vi.fn().mockResolvedValue(snapshot);
    const reloadTasks = vi.fn();
    const linkSession = vi.fn().mockRejectedValue(new Error("Task not found"));
    const forget = vi.fn();
    values.worktreeOverview = { forget, overview: vi.fn() };
    values.coordinator = {
      subscribe: () => () => undefined, getSnapshot: () => snapshot, reloadManualSessions, reloadTasks,
    } as unknown as IpcDependencies["coordinator"];
    values.manualSessionStore = { create: vi.fn().mockResolvedValue(record) } as unknown as IpcDependencies["manualSessionStore"];
    values.taskStore = { linkSession } as unknown as IpcDependencies["taskStore"];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const dispose = registerIpcHandlers(values);
    try {
      const result = await electron.handlers.get(ipcChannels.sessionStart)!({}, {
        hostId: host.id, name: "work", agent: "shell", directory: "/srv/app", checkout: "worktree", taskId: "gone",
      });
      expect(forget).toHaveBeenCalledWith(host.id);
      expect(forget).toHaveBeenCalledBefore(reloadManualSessions);
      expect(reloadManualSessions).toHaveBeenCalledBefore(linkSession);
      expect(linkSession).toHaveBeenCalledWith("gone", record.id);
      expect(reloadTasks).not.toHaveBeenCalled();
      expect(result).toMatchObject({ startedSessionId: record.id, hosts: snapshot.hosts, launch: "none" });
    } finally {
      dispose();
      warn.mockRestore();
    }
  });

  it("hides the daemon terminal handed off by tmux:create until session:create publishes, then expires abandoned handoffs", async () => {
    vi.useFakeTimers();
    const host = { id: "host-1", sessionKeeper: "daemon" };
    const daemon = new DaemonBackend({} as never);
    const terminal: TmuxSessionInfo = { name: "moshi-1", terminalId: "d0123456789", windows: 1, attachedClients: 0, nameCollision: "primary" };
    const other: TmuxSessionInfo = { ...terminal, terminalId: "d012345678a", nameCollision: "secondary" };
    const abandoned: TmuxSessionInfo = { ...terminal, name: "moshi-2", terminalId: "d012345678b", nameCollision: undefined };
    vi.spyOn(daemon, "listSessions").mockResolvedValue([terminal, other, abandoned]);
    vi.spyOn(daemon, "createSession").mockResolvedValueOnce(terminal).mockResolvedValueOnce(abandoned);
    const values = dependencies();
    values.sessionBackends = new SessionBackends([daemon]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const publishing = deferred();
    const publishGate = deferred();
    const record = { id: "manual:new", hostId: host.id, provider: "moshi", remoteSessionId: terminal.terminalId };
    const snapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, sessions: [record] }] };
    values.coordinator = {
      subscribe: () => () => undefined, getSnapshot: () => snapshot,
      reloadManualSessions: vi.fn(async () => {
        publishing.resolve();
        await publishGate.promise;
        return snapshot;
      }),
    } as unknown as IpcDependencies["coordinator"];
    values.manualSessionStore = { create: vi.fn().mockResolvedValue(record) } as unknown as IpcDependencies["manualSessionStore"];
    const dispose = registerIpcHandlers(values);
    try {
      const list = () => electron.handlers.get(ipcChannels.tmuxList)!({}, { hostId: host.id });
      const held = heldWorktrees();
      const create = (name: string) => electron.handlers.get(ipcChannels.tmuxCreate)!({}, { hostId: host.id, name, cwd: `/w/${name}` });
      await expect(create(terminal.name)).resolves.toMatchObject({ terminalId: terminal.terminalId, backend: "moshi" });
      await expect(list()).resolves.toMatchObject([other, abandoned]);
      const attaching = electron.handlers.get(ipcChannels.sessionCreate)!({}, {
        hostId: host.id, kind: "moshi", name: terminal.name, tmuxTarget: terminal.terminalId,
      });
      await publishing.promise;
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(list()).resolves.toMatchObject([other, abandoned]);
      expect(held).toEqual(["/w/moshi-1"]);
      publishGate.resolve();
      await expect(attaching).resolves.toMatchObject({ createdSessionId: record.id });
      expect(held).toEqual([]);
      await expect(list()).resolves.toMatchObject([terminal, other, abandoned]);

      await create(abandoned.name);
      await expect(list()).resolves.toMatchObject([terminal, other]);
      expect(held).toEqual(["/w/moshi-2"]);
      await vi.advanceTimersByTimeAsync(10_001);
      await expect(list()).resolves.toMatchObject([terminal, other, abandoned]);
      expect(held).toEqual([]);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it.each(["name", "terminalId"] as const)("upgrades a legacy tmux handoff by %s and releases the daemon terminal", async (target) => {
    const dataDirectory = await mkdtemp(join(tmpdir(), "moshi-legacy-handoff-"));
    const host = { id: "host-1", sessionKeeper: "daemon" };
    const terminal = { name: "work", terminalId: "d0123456789", windows: 1, attachedClients: 0 };
    const daemon = new DaemonBackend({} as never);
    vi.spyOn(daemon, "createSession").mockResolvedValue(terminal);
    vi.spyOn(daemon, "listSessions").mockResolvedValue([terminal]);
    const values = dependencies();
    values.sessionBackends = new SessionBackends([daemon]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.manualSessionStore = new ManualSessionStore({ dataDirectory });
    values.coordinator.reloadManualSessions = vi.fn();
    values.coordinator.getSnapshot = vi.fn();
    vi.useFakeTimers();
    const dispose = registerIpcHandlers(values);
    try {
      const list = () => electron.handlers.get(ipcChannels.tmuxList)!({}, { hostId: host.id });
      const timers = vi.getTimerCount();
      await electron.handlers.get(ipcChannels.tmuxCreate)!({}, { hostId: host.id, name: terminal.name });
      await expect(list()).resolves.toEqual([]);
      const result = await electron.handlers.get(ipcChannels.sessionCreate)!({}, {
        hostId: host.id, kind: "tmux", name: terminal.name, tmuxTarget: terminal[target], cwd: "/project",
      });
      const saved = await new ManualSessionStore({ dataDirectory }).list();
      expect(saved).toMatchObject([{
        provider: "moshi", tmuxPane: terminal.terminalId, remoteSessionId: terminal.terminalId,
        displayName: terminal.name, cwd: "/project",
      }]);
      expect(result).toMatchObject({ createdSessionId: saved[0].id });
      await expect(list()).resolves.toMatchObject([terminal]);
      expect(vi.getTimerCount()).toBe(timers);
    } finally {
      dispose();
      vi.useRealTimers();
      await rm(dataDirectory, { recursive: true, force: true });
    }
  });

  it("leaves tmux requests unchanged for unrelated, ambiguous or expired daemon handoffs", async () => {
    const host = { id: "host-1", address: "first", sessionKeeper: "daemon" };
    const terminal = { name: "work", terminalId: "d0123456789", windows: 1, attachedClients: 0 };
    const daemon = new DaemonBackend({} as never);
    vi.spyOn(daemon, "createSession").mockResolvedValueOnce(terminal).mockResolvedValueOnce({ ...terminal, terminalId: "d012345678a" });
    const values = dependencies();
    values.sessionBackends = new SessionBackends([daemon]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const save = vi.fn().mockResolvedValue({ id: "manual:new" });
    values.manualSessionStore = { create: save } as unknown as IpcDependencies["manualSessionStore"];
    values.coordinator.reloadManualSessions = vi.fn();
    values.coordinator.getSnapshot = vi.fn();
    vi.useFakeTimers();
    const dispose = registerIpcHandlers(values);
    try {
      const create = () => electron.handlers.get(ipcChannels.tmuxCreate)!({}, { hostId: host.id, name: terminal.name });
      const attach = async (tmuxTarget: string) => {
        const input = { hostId: host.id, kind: "tmux", name: terminal.name, tmuxTarget };
        await electron.handlers.get(ipcChannels.sessionCreate)!({}, { ...input });
        expect(save).toHaveBeenLastCalledWith(host, input);
      };
      await create();
      await attach("unrelated");
      host.address = "second";
      await attach(terminal.name);
      host.address = "first";
      await create();
      await attach(terminal.name);
      await vi.advanceTimersByTimeAsync(10_001);
      await attach(terminal.terminalId);
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it("hides a split before its keeper replies and releases it if saving the connection fails", async () => {
    const host = { id: "host-1" };
    const tmux = new TmuxBackend({ run: vi.fn() });
    const original = { name: "work", windows: 1, attachedClients: 1 };
    const split = { name: "work-1", windows: 1, attachedClients: 0 };
    const listing = [original];
    const creating = deferred();
    const createGate = deferred();
    vi.spyOn(tmux, "listSessions").mockImplementation(async () => [...listing]);
    vi.spyOn(tmux, "sessionName").mockResolvedValue(original.name);
    vi.spyOn(tmux, "currentProjectPath").mockResolvedValue({ cwd: "/srv/app", projectPath: "/srv/app" });
    vi.spyOn(tmux, "createSession").mockImplementation(async () => {
      listing.push(split);
      creating.resolve();
      await createGate.promise;
      return split;
    });
    const values = dependencies();
    values.sessionBackends = new SessionBackends([tmux]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const source = { id: "manual:source", hostId: host.id, provider: "tmux", remoteSessionId: original.name };
    values.coordinator = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ hosts: [{ host, sessions: [source] }] }),
      reloadManualSessions: vi.fn(),
    } as unknown as IpcDependencies["coordinator"];
    values.manualSessionStore = {
      list: vi.fn().mockResolvedValue([source]),
      create: vi.fn().mockRejectedValue(new Error("Connection could not be saved")),
    } as unknown as IpcDependencies["manualSessionStore"];
    const dispose = registerIpcHandlers(values);
    try {
      const list = () => electron.handlers.get(ipcChannels.tmuxList)!({}, { hostId: host.id });
      const splitting = electron.handlers.get(ipcChannels.terminalSplit)!({}, { sessionId: source.id });
      await creating.promise;
      await expect(list()).resolves.toMatchObject([original]);
      createGate.resolve();
      await expect(splitting).rejects.toThrow("Connection could not be saved");
      expect(values.coordinator.reloadManualSessions).not.toHaveBeenCalled();
      await expect(list()).resolves.toMatchObject([original, split]);
    } finally {
      dispose();
    }
  });

  it("ends daemon sessions by id and keeps a replacement terminal when removing a legacy name connection", async () => {
    const host = { id: "host-1", sessionKeeper: "daemon" };
    const daemon = new DaemonBackend({} as never);
    const terminalId = "d0123456789";
    const kill = vi.spyOn(daemon, "killSession").mockResolvedValue(undefined);
    vi.spyOn(daemon, "listSessions").mockResolvedValue([{ name: "work", terminalId, windows: 1, attachedClients: 0 }]);
    const values = dependencies({ closeSession: vi.fn() });
    values.sessionBackends = new SessionBackends([daemon]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const old = { id: "manual:old", hostId: host.id, provider: "moshi", remoteSessionId: "work" };
    const replacement = { ...old, id: "manual:new", remoteSessionId: terminalId };
    const snapshot = { tasks: [], stages: [], language: "zh-CN", hosts: [{ host, sessions: [old, replacement] }] };
    const remove = vi.fn().mockResolvedValue(true);
    values.manualSessionStore = {
      list: vi.fn().mockResolvedValue([old, replacement]), remove,
    } as unknown as IpcDependencies["manualSessionStore"];
    values.coordinator = {
      subscribe: () => () => undefined, getSnapshot: () => snapshot,
      reloadManualSessions: vi.fn(), reloadTasks: vi.fn(),
    } as unknown as IpcDependencies["coordinator"];
    const dispose = registerIpcHandlers(values);
    try {
      const end = electron.handlers.get(ipcChannels.terminalEndSession)!;
      await end({}, { sessionId: old.id });
      expect(kill).not.toHaveBeenCalled();
      expect(remove).toHaveBeenCalledWith(old.id);
      await end({}, { sessionId: replacement.id });
      expect(kill).toHaveBeenCalledExactlyOnceWith(host, terminalId);
      expect(remove).toHaveBeenCalledWith(replacement.id);
    } finally {
      dispose();
    }
  });

  it("reads an Agent's record page for a session, and reports a failure as unavailable for the tmux fallback", async () => {
    const agentHistory = vi.fn()
      .mockResolvedValueOnce({ available: true, agent: "claude", identity: "r1", start: 40, events: [] })
      .mockRejectedValueOnce(new Error("此会话暂未识别到运行中的 Agent。"));
    const values = dependencies();
    values.agentHistory = agentHistory;
    registerIpcHandlers(values);
    const read = electron.handlers.get(ipcChannels.agentHistory)!;
    await expect(read({}, { hostId: "host-1", sessionId: "session-1", end: 40, identity: "r1" }))
      .resolves.toMatchObject({ available: true, start: 40 });
    expect(agentHistory).toHaveBeenLastCalledWith({ hostId: "host-1", sessionId: "session-1", end: 40, identity: "r1" });
    await expect(read({}, { hostId: "host-1", sessionId: "session-1", end: -1, identity: "r1" }))
      .resolves.toEqual({ available: false, reason: "此会话暂未识别到运行中的 Agent。" });
    // A bad page position reads the newest page instead.
    expect(agentHistory).toHaveBeenLastCalledWith({ hostId: "host-1", sessionId: "session-1" });
  });

  it("closes the removed session's terminal in the main process, even one still opening", async () => {
    const closeSession = vi.fn();
    const values = dependencies({ closeSession });
    const snapshot = { hosts: [{ host: { id: "host-1" }, sessions: [{ id: "session-1" }] }], tasks: [] };
    values.coordinator = {
      subscribe: () => () => undefined,
      getSnapshot: () => snapshot,
      reloadTasks: vi.fn(),
      reloadManualSessions: vi.fn(),
    } as unknown as IpcDependencies["coordinator"];
    values.manualSessionStore = { remove: vi.fn().mockResolvedValue(true) } as unknown as IpcDependencies["manualSessionStore"];
    registerIpcHandlers(values);

    await electron.handlers.get(ipcChannels.sessionDelete)?.({}, { sessionId: "session-1" });
    expect(closeSession).toHaveBeenCalledWith("session-1");
  });

  it("opens approved web links in the macOS default browser", async () => {
    registerIpcHandlers(dependencies());

    await electron.handlers.get(ipcChannels.externalOpen)?.({}, {
      url: "https://github.com/ClashX-Pro/ClashX/releases/tag/1.140.0",
    });

    expect(electron.shell.openExternal).toHaveBeenCalledWith(
      "https://github.com/ClashX-Pro/ClashX/releases/tag/1.140.0",
    );
  });

  it("rejects IPC from a different frame or a navigated window before side effects", () => {
    registerIpcHandlers(dependencies());
    expect(() => electron.handlers.get(ipcChannels.clipboardWriteText)?.({ senderFrame: { url: "https://example.com" } }, { text: "private" }))
      .toThrow("Untrusted IPC request");
    expect(electron.clipboard.writeText).not.toHaveBeenCalled();
  });
  it("writes non-empty selected terminal text to the local clipboard", async () => {
    registerIpcHandlers(dependencies());
    await electron.handlers.get(ipcChannels.clipboardWriteText)?.({}, { text: "Claude" });
    expect(electron.clipboard.writeText).toHaveBeenCalledWith("Claude");
    electron.clipboard.writeText.mockRejectedValueOnce(new Error("clipboard unavailable"));
    await expect(electron.handlers.get(ipcChannels.clipboardWriteText)?.({}, { text: "retry" })).rejects.toThrow("clipboard unavailable");
    expect(() => electron.handlers.get(ipcChannels.clipboardWriteText)?.({}, { text: "" })).toThrow("Invalid clipboard text");
  });

  it("rejects unsafe external link protocols", async () => {
    registerIpcHandlers(dependencies());

    await expect(
      electron.handlers.get(ipcChannels.externalOpen)?.({}, {
        url: "file:///Users/example/.ssh/id_rsa",
      }),
    ).rejects.toThrow("Unsupported external URL");
    expect(electron.shell.openExternal).not.toHaveBeenCalled();
  });

  it("opens a remote project in VS Code through the dedicated SSH URI", async () => {
    const values = dependencies();
    values.hostStore = {
      get: vi.fn().mockResolvedValue({
        id: "host-1",
        displayName: "host-b",
        address: "192.0.2.20",
        sshPort: 2222,
        username: "root",
        authKind: "ssh-agent",
        preferredTransport: "mosh",
        createdAt: "2026-09-08T00:00:00.000Z",
        updatedAt: "2026-09-08T00:00:00.000Z",
      }),
    } as unknown as IpcDependencies["hostStore"];
    registerIpcHandlers(values);

    await electron.handlers.get(ipcChannels.remoteVsCodeOpen)?.({}, {
      hostId: "host-1",
      remotePath: "/opt/project with spaces",
    });

    expect(electron.shell.openExternal).toHaveBeenCalledWith(
      "vscode://vscode-remote/ssh-remote+root@192.0.2.20:2222/opt/project%20with%20spaces",
    );
  });

  it("rejects relative VS Code project paths", async () => {
    const values = dependencies();
    values.hostStore = {
      get: vi.fn().mockResolvedValue({
        id: "host-1",
        address: "server.test",
        sshPort: 22,
        username: "dev",
      }),
    } as unknown as IpcDependencies["hostStore"];
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.remoteVsCodeOpen)?.({}, {
        hostId: "host-1",
        remotePath: "relative/project",
      }),
    ).rejects.toThrow("Invalid VS Code remote path");
    expect(electron.shell.openExternal).not.toHaveBeenCalled();
  });

  it("persists host reordering and returns the refreshed snapshot", async () => {
    const move = vi.fn().mockResolvedValue(undefined);
    const refreshed = { hosts: [], tasks: [], stages: [], language: "zh-CN" };
    const reloadHosts = vi.fn().mockResolvedValue(refreshed);
    const values = dependencies();
    values.hostStore = { move } as unknown as IpcDependencies["hostStore"];
    values.coordinator = {
      subscribe: () => () => undefined,
      reloadHosts,
    } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.hostMove)?.({}, {
        hostId: "host-2",
        beforeHostId: "host-1",
      }),
    ).resolves.toBe(refreshed);
    expect(move).toHaveBeenCalledWith("host-2", "host-1");
    expect(reloadHosts).toHaveBeenCalledOnce();
  });

  it("persists manual disconnect and closes only Hub-side host connections", async () => {
    const storedHost = {
      id: "host-1",
      displayName: "host-c",
      address: "192.0.2.30",
      sshPort: 22,
      username: "root",
      authKind: "ssh-agent" as const,
      preferredTransport: "mosh" as const,
      createdAt: "2026-09-08T00:00:00.000Z",
      updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const snapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" as const };
    const setAutoConnect = vi.fn().mockResolvedValue({ ...storedHost, autoConnect: false });
    const reloadHosts = vi.fn().mockResolvedValue(snapshot);
    const disconnectHost = vi.fn();
    const closeHost = vi.fn();
    const closeSshHost = vi.fn();
    const values = dependencies({ closeHost });
    values.hostStore = {
      get: vi.fn().mockResolvedValue(storedHost),
      setAutoConnect,
    } as unknown as IpcDependencies["hostStore"];
    values.coordinator = {
      subscribe: () => () => undefined,
      reloadHosts,
      disconnectHost,
      getSnapshot: () => snapshot,
    } as unknown as IpcDependencies["coordinator"];
    values.sshRunner = { closeHost: closeSshHost };
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.hostDisconnect)?.({}, { hostId: storedHost.id }),
    ).resolves.toBe(snapshot);

    expect(closeHost).toHaveBeenCalledWith(storedHost.id);
    expect(closeSshHost).toHaveBeenCalledWith(storedHost);
    expect(setAutoConnect).toHaveBeenCalledWith(storedHost.id, false);
    expect(disconnectHost).toHaveBeenCalledWith(storedHost.id);
  });

  it.each([ipcChannels.hostDisconnect, ipcChannels.hostSave, ipcChannels.hostRemove])("%s closes terminals and blocks opens until the host change completes", async (channel) => {
    const host = {
      id: "host-1", displayName: "Host", address: "192.0.2.30", sshPort: 22, username: "dev",
      authKind: "ssh-agent" as const, preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const kill = vi.fn();
    const credentials = deferred();
    const sshClosing = deferred();
    const hostReloading = deferred();
    let hostAvailable = true;
    const resolveEnvironment = vi.fn().mockResolvedValue({}).mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      await credentials.promise;
      return {};
    });
    const spawn = vi.fn(() => ({ kill, write: vi.fn(), resize: vi.fn(), onData: () => ({ dispose() {} }), onExit: () => ({ dispose() {} }) }));
    const terminal = new TerminalManager({
      resolveTarget: ({ sessionId }) => {
        if (!hostAvailable) throw new Error("Host not found");
        return { host, session: { id: sessionId, provider: "shell", remoteSessionId: sessionId } };
      },
      spawn,
      resolveEnvironment,
    });
    const snapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" as const };
    const values = dependencies();
    values.terminal = terminal;
    values.sshRunner = { closeHost: vi.fn(() => sshClosing.promise) };
    values.hostStore = {
      get: vi.fn().mockResolvedValue(host),
      list: vi.fn().mockResolvedValue([host]),
      save: vi.fn(async (value: unknown) => value),
      setAutoConnect: vi.fn(),
      remove: vi.fn(),
    } as unknown as IpcDependencies["hostStore"];
    values.manualSessionStore = { removeHost: vi.fn() } as unknown as IpcDependencies["manualSessionStore"];
    values.workbenchStore = { removeHost: vi.fn() } as unknown as IpcDependencies["workbenchStore"];
    values.coordinator = {
      ...values.coordinator, getSnapshot: () => snapshot, syncHost: vi.fn(), disconnectHost: vi.fn(),
      reloadTasks: vi.fn(), reloadManualSessions: vi.fn(),
      reloadHosts: vi.fn(async () => {
        if (channel === ipcChannels.hostRemove) {
          await hostReloading.promise;
          hostAvailable = false;
        }
        return snapshot;
      }),
    } as unknown as IpcDependencies["coordinator"];
    const event = renderer();
    const { send } = event.sender;
    const dispose = registerIpcHandlers(values);
    try {
      const open = (sessionId: string) => electron.handlers.get(ipcChannels.terminalOpen)!(event, {
        hostId: host.id, sessionId, columns: 80, rows: 24,
      });
      const opened = await open("session-1") as { connectionId: string };
      // Legacy renderers already mount their listeners before invoking ready by id alone.
      await electron.handlers.get(ipcChannels.terminalReady)!(event, { connectionId: opened.connectionId });
      const readMirror = () => electron.handlers.get(ipcChannels.terminalMirrorRead)!({}, opened);
      await expect(readMirror()).resolves.toEqual(expect.objectContaining({ screen: expect.any(String) }));

      const pending = open("session-2");
      await vi.waitFor(() => expect(resolveEnvironment).toHaveBeenCalledTimes(2));
      const changing = electron.handlers.get(channel)!({}, { ...host, hostId: host.id, address: "192.0.2.31" });
      await vi.waitFor(() => expect(values.sshRunner.closeHost).toHaveBeenCalledOnce());
      await expect(open("session-3")).resolves.toEqual({ status: "retry" });
      sshClosing.resolve();
      if (channel === ipcChannels.hostRemove) {
        await vi.waitFor(() => expect(values.coordinator.reloadHosts).toHaveBeenCalledOnce());
        await expect(open("session-3")).resolves.toEqual({ status: "retry" });
        hostReloading.resolve();
      }
      await changing;
      credentials.resolve();
      await expect(pending).resolves.toEqual({ status: "retry" });
      expect(terminal.has(opened.connectionId)).toBe(false);
      expect(spawn).toHaveBeenCalledOnce();
      expect(kill).toHaveBeenCalledOnce();
      expect(send.mock.calls.filter(([name]) => name === ipcChannels.terminalExit)).toEqual([[ipcChannels.terminalExit, opened.connectionId]]);
      await expect(readMirror()).resolves.toBeNull();
      expect(electron.handlers.get(ipcChannels.terminalClose)!(event, opened)).toBe(false);
      if (channel === ipcChannels.hostRemove) {
        await expect(open("session-3")).rejects.toThrow("Host not found");
        expect(spawn).toHaveBeenCalledOnce();
      } else {
        const reopened = await open("session-1") as { connectionId: string };
        expect(reopened.connectionId).not.toBe(opened.connectionId);
        expect(terminal.has(reopened.connectionId)).toBe(true);
      }
    } finally {
      terminal.closeAll();
      dispose();
    }
  });

  it("waits for the old SSH master to close before saving and probing an edited host", async () => {
    const existing = { id: "host-1", displayName: "Original", address: "100.64.0.10", sshPort: 22, username: "dev", authKind: "ssh-agent" as const, preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z" };
    let release!: () => void;
    const closing = new Promise<void>((resolve) => { release = resolve; });
    const save = vi.fn(async (host: unknown) => host), syncHost = vi.fn().mockResolvedValue(undefined);
    const values = dependencies();
    values.sshRunner = { closeHost: vi.fn(() => closing) };
    values.hostStore = { list: vi.fn().mockResolvedValue([existing]), save } as unknown as IpcDependencies["hostStore"];
    values.coordinator = { subscribe: () => () => undefined, reloadHosts: vi.fn(), syncHost, getSnapshot: () => ({ hosts: [] }) } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);
    const editing = electron.handlers.get(ipcChannels.hostSave)?.({}, { ...existing, displayName: "Renamed" });
    await vi.waitFor(() => expect(values.sshRunner.closeHost).toHaveBeenCalledWith(existing));
    expect(save).not.toHaveBeenCalled();
    expect(syncHost).not.toHaveBeenCalled();
    release();
    await editing;
    expect(save).toHaveBeenCalledOnce();
    expect(syncHost).toHaveBeenCalledOnce();
  });

  it("limits file and clipboard access to the main frame and never registers attachment commands on mobile", () => {
    const values = dependencies();
    values.commandRegistry = new Map();
    values.attachments = { readClipboard: vi.fn() } as unknown as IpcDependencies["attachments"];
    values.trustedMainWindowSender = () => false;
    const dispose = registerIpcHandlers(values);
    for (const channel of attachmentInvokeChannels) {
      expect(values.commandRegistry.has(channel)).toBe(false);
      expect(() => electron.handlers.get(channel)?.({})).toThrow("Untrusted IPC request");
    }
    dispose();
    for (const channel of attachmentInvokeChannels) expect(electron.handlers.has(channel)).toBe(false);
  });

  it("reads ~/.ssh/config for the window only, never for a paired phone", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    const read = { path: "~/.ssh/config", found: true, entries: [{ alias: "bench", user: "dev" }], notes: [] };
    values.readSshConfig = vi.fn().mockResolvedValue(read);
    registerIpcHandlers(values);
    await expect(electron.handlers.get(sshConfigChannels.read)?.({}, undefined)).resolves.toEqual(read);
    expect(commands.has(sshConfigChannels.read)).toBe(false);
    expect(commands.has(ipcChannels.hostSave)).toBe(true);
  });

  it("keeps the window-only channels (start a session, the sidebar's projects) away from a paired phone", () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    registerIpcHandlers(values);
    expect(electron.handlers.has(ipcChannels.sessionStart)).toBe(true);
    expect(electron.handlers.has(ipcChannels.sidebarProjectsGet)).toBe(true);
    for (const channel of [
      ipcChannels.sessionStart,
      ipcChannels.sessionStageImage,
      ipcChannels.localDirectoryPick,
      ipcChannels.clipboardReadImage,
      ipcChannels.sidebarProjectsGet,
      ipcChannels.sidebarProjectsSave,
      ipcChannels.sessionDirectories,
      sshConfigChannels.read,
    ]) {
      expect(electron.handlers.has(channel)).toBe(true);
      expect(commands.has(channel)).toBe(false);
    }
    expect(commands.has(ipcChannels.sessionCreate)).toBe(true);
  });

  it("keeps the chat view's channels (they type into terminals) to the window, and names the session they act on", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    const chatRead = vi.fn(async () => { throw new Error("tmux: no server running"); });
    const chatSend = vi.fn(async () => ({ sent: true }));
    values.terminalChat = { chatRead, chatSend, chatPrompt: vi.fn(), chatAnswer: vi.fn(), chatInterrupt: vi.fn() } as unknown as IpcDependencies["terminalChat"];
    registerIpcHandlers(values);
    const chatChannels = [ipcChannels.terminalChatRead, ipcChannels.terminalChatSend, ipcChannels.terminalChatPrompt, ipcChannels.terminalChatAnswer,
      ipcChannels.terminalChatInterrupt, ipcChannels.terminalChatImage];
    for (const channel of chatChannels) {
      expect(electron.handlers.has(channel)).toBe(true);
      expect(commands.has(channel)).toBe(false);
    }
    // A read that fails says why instead of failing the poll.
    await expect(electron.handlers.get(ipcChannels.terminalChatRead)?.({}, { hostId: "host-1", sessionId: "s" })).resolves.toEqual({ pane: false, reason: "tmux: no server running" });
    await electron.handlers.get(ipcChannels.terminalChatSend)?.({}, { hostId: "host-1", sessionId: "s", text: "hi", identity: "i", sequence: 2 });
    expect(chatSend).toHaveBeenCalledWith({ hostId: "host-1", sessionId: "s", text: "hi", identity: "i", sequence: 2 });
    await expect(electron.handlers.get(ipcChannels.terminalChatSend)?.({}, { sessionId: "s", text: "hi" })).rejects.toThrow();
    expect(() => electron.handlers.get(ipcChannels.terminalChatSend)?.({ senderFrame: { url: "https://example.com" } }, { hostId: "host-1", sessionId: "s" })).toThrow("Untrusted IPC request");
  });

  it("uploads terminal pasted images to remote hosts even over a remote daemon, keeping only local daemon images on this Mac", async () => {
    const { mkdtemp, readdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "moshi-terminal-paste-image-"));
    try {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
      electron.clipboard.read.mockImplementation(async () => [{
        types: ["image/png"],
        getType: async () => new Blob([png], { type: "image/png" }),
      }]);
      const remote = { id: "remote", address: "10.0.0.2", sshPort: 22, username: "dev" };
      const forwarded = { id: "vm", address: "127.0.0.1", sshPort: 2222, username: "me" };
      const local = { id: "mac", address: "127.0.0.1", sshPort: 22, username: "me" };
      const transports = new Map<string, "daemon" | "ssh">([
        ["c-remote-daemon", "daemon"],
        ["c-vm-daemon", "daemon"],
        ["c-local-daemon", "daemon"],
        ["c-local-ssh", "ssh"],
      ]);
      const values = dependencies({ transportOf: (id) => transports.get(id) });
      values.localUser = "me";
      values.localImageDirectory = join(directory, "images");
      values.hostStore = {
        get: vi.fn(async (id: string) => id === "mac" ? local : id === "vm" ? forwarded : remote),
      } as unknown as IpcDependencies["hostStore"];
      const upload = vi.fn(async (host: HostRecord) => ({ remotePath: `/tmp/${host.id}-image.png` }));
      values.fileTransfers = { upload } as unknown as IpcDependencies["fileTransfers"];
      registerIpcHandlers(values);
      const paste = (hostId: string, connectionId: string) =>
        electron.handlers.get(ipcChannels.terminalPasteImage)?.({}, { hostId, connectionId });

      // Remote daemon terminal must upload to the remote host, never return a local Mac path.
      await expect(paste("remote", "c-remote-daemon")).resolves.toBe("/tmp/remote-image.png");
      expect(upload).toHaveBeenLastCalledWith(remote, expect.stringMatching(/\.png$/u), "/tmp");

      // Loopback port-forward to another machine/VM over remote daemon must also upload.
      await expect(paste("vm", "c-vm-daemon")).resolves.toBe("/tmp/vm-image.png");
      expect(upload).toHaveBeenLastCalledWith(forwarded, expect.stringMatching(/\.png$/u), "/tmp");

      // Local Mac daemon terminal keeps the image in localImageDirectory without uploading.
      const kept = await paste("mac", "c-local-daemon") as string;
      expect(kept.startsWith(join(directory, "images"))).toBe(true);
      expect(await readdir(join(directory, "images"))).toHaveLength(1);
      expect(upload).toHaveBeenCalledTimes(2);

      // Local Mac ssh/tmux terminal still uploads via fileTransfers as before.
      await expect(paste("mac", "c-local-ssh")).resolves.toBe("/tmp/mac-image.png");
      expect(upload).toHaveBeenCalledTimes(3);
    } finally {
      electron.clipboard.read.mockReset();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("snapshots the clipboard before host lookup completes so a later clipboard change is not uploaded", async () => {
    const { readFile } = await import("node:fs/promises");
    try {
      const firstPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("paste-time")]);
      const laterPng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("later-clipboard")]);
      let currentClipboard = firstPng;
      electron.clipboard.read.mockImplementation(async () => {
        const snapshot = currentClipboard;
        return [{ types: ["image/png"], getType: async () => new Blob([snapshot], { type: "image/png" }) }];
      });
      const remote = { id: "remote", address: "10.0.0.2", sshPort: 22, username: "dev" };
      const hostLookup = deferred<HostRecord>();
      let uploaded: Buffer | undefined;
      const upload = vi.fn(async (_host: HostRecord, localPath: string) => {
        uploaded = await readFile(localPath);
        return { remotePath: "/tmp/snapshot.png" };
      });
      const values = dependencies({ transportOf: () => "daemon" });
      values.localUser = "me";
      values.hostStore = { get: vi.fn(() => hostLookup.promise) } as unknown as IpcDependencies["hostStore"];
      values.fileTransfers = { upload } as unknown as IpcDependencies["fileTransfers"];
      registerIpcHandlers(values);

      const pending = electron.handlers.get(ipcChannels.terminalPasteImage)?.({}, { hostId: "remote", connectionId: "c1" });
      expect(electron.clipboard.read).toHaveBeenCalledTimes(1);
      // Clipboard mutates while host lookup is still pending.
      currentClipboard = laterPng;
      hostLookup.resolve(remote as HostRecord);

      await expect(pending).resolves.toBe("/tmp/snapshot.png");
      expect(uploaded).toEqual(firstPng);
    } finally {
      electron.clipboard.read.mockReset();
    }
  });

  it("stages a chat view's pasted image on the session's host, or keeps it on this Mac for a daemon session here", async () => {
    const { mkdtemp, readdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "moshi-chat-image-"));
    try {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
      const remote = { id: "remote", address: "10.0.0.2", sshPort: 22, username: "dev" };
      const local = { id: "mac", address: "127.0.0.1", sshPort: 22, username: "me" };
      const values = dependencies();
      values.localUser = "me";
      values.localImageDirectory = join(directory, "images");
      values.hostStore = { get: vi.fn(async (id: string) => id === "mac" ? local : remote) } as unknown as IpcDependencies["hostStore"];
      const upload = vi.fn(async () => ({ remotePath: "/tmp/image-1.png" }));
      values.fileTransfers = { upload } as unknown as IpcDependencies["fileTransfers"];
      values.coordinator = { subscribe: () => () => undefined, getSnapshot: () => ({ hosts: [
        { host: remote, sessions: [{ id: "t", provider: "tmux" }] },
        { host: local, sessions: [{ id: "d", provider: "moshi" }] },
      ] }) } as unknown as IpcDependencies["coordinator"];
      registerIpcHandlers(values);
      const stage = (hostId: string, sessionId: string, data: string) => electron.handlers.get(ipcChannels.terminalChatImage)?.({}, { hostId, sessionId, data });
      await expect(stage("remote", "t", png.toString("base64"))).resolves.toBe("/tmp/image-1.png");
      expect(upload).toHaveBeenCalledWith(remote, expect.stringMatching(/\.png$/u), "/tmp");
      const kept = await stage("mac", "d", png.toString("base64")) as string;
      expect(kept.startsWith(join(directory, "images"))).toBe(true);
      expect(await readdir(join(directory, "images"))).toHaveLength(1);
      expect(upload).toHaveBeenCalledTimes(1);
      await expect(stage("remote", "t", Buffer.from("not an image").toString("base64"))).rejects.toThrow("不是图片");
      await expect(stage("remote", "gone", png.toString("base64"))).rejects.toThrow("会话已不存在");
      await expect(stage("remote", "t", "%%%")).rejects.toThrow("图片无效");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("opens the native folder picker for localDirectoryPick and falls back to homedir for missing paths", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { homedir, tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const existing = await mkdtemp(join(tmpdir(), "moshi-local-pick-"));
    try {
      const values = dependencies();
      registerIpcHandlers(values);
      const pick = (payload?: unknown) => electron.handlers.get(ipcChannels.localDirectoryPick)?.({}, payload);

      electron.dialog.showOpenDialog
        .mockResolvedValueOnce({ canceled: false, filePaths: ["/Users/me/projects/app"] })
        .mockResolvedValueOnce({ canceled: true, filePaths: [] });

      await expect(pick({ defaultPath: existing })).resolves.toBe("/Users/me/projects/app");
      expect(electron.dialog.showOpenDialog).toHaveBeenNthCalledWith(1, expect.objectContaining({
        defaultPath: existing,
        properties: ["openDirectory", "createDirectory"],
      }));

      await expect(pick({ defaultPath: join(existing, "does-not-exist") })).resolves.toBeNull();
      expect(electron.dialog.showOpenDialog).toHaveBeenNthCalledWith(2, expect.objectContaining({
        defaultPath: homedir(),
        properties: ["openDirectory", "createDirectory"],
      }));
    } finally {
      await rm(existing, { recursive: true, force: true });
    }
  });

  it("stages a new-session pasted image locally for this Mac and over SFTP for remote hosts", async () => {
    const { mkdtemp, readdir, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const directory = await mkdtemp(join(tmpdir(), "moshi-session-image-"));
    try {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);
      const remote = { id: "remote", address: "10.0.0.2", sshPort: 22, username: "dev" };
      const local = { id: "mac", address: "127.0.0.1", sshPort: 22, username: "me" };
      const values = dependencies();
      values.localUser = "me";
      values.localImageDirectory = join(directory, "images");
      values.hostStore = { get: vi.fn(async (id: string) => id === "mac" ? local : remote) } as unknown as IpcDependencies["hostStore"];
      const upload = vi.fn(async () => ({ remotePath: "/tmp/image-new.png" }));
      values.fileTransfers = { upload } as unknown as IpcDependencies["fileTransfers"];
      registerIpcHandlers(values);
      const stage = (hostId: string, data: string) => electron.handlers.get(ipcChannels.sessionStageImage)?.({}, { hostId, data });

      await expect(stage("remote", png.toString("base64"))).resolves.toBe("/tmp/image-new.png");
      expect(upload).toHaveBeenCalledWith(remote, expect.stringMatching(/\.png$/u), "/tmp");

      const kept = await stage("mac", png.toString("base64")) as string;
      expect(kept.startsWith(join(directory, "images"))).toBe(true);
      expect(await readdir(join(directory, "images"))).toHaveLength(1);
      expect(upload).toHaveBeenCalledTimes(1);

      await expect(stage("remote", "%%%")).rejects.toThrow("图片无效");
      await expect(stage("remote", Buffer.from("plain text").toString("base64"))).rejects.toThrow("不是图片");
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("answers 统计和使用情况 for the window only, never for a paired phone", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    const report = { scanning: false } as never;
    const usageStats = { report: vi.fn().mockResolvedValue(report), scan: vi.fn().mockResolvedValue(report), setProvider: vi.fn().mockResolvedValue(report), sessionStarted: vi.fn() };
    values.usageStats = usageStats;
    registerIpcHandlers(values);
    for (const channel of [ipcChannels.statsGet, ipcChannels.statsScan, ipcChannels.statsProviderSet]) {
      expect(electron.handlers.has(channel)).toBe(true);
      expect(commands.has(channel)).toBe(false);
    }
    await expect(electron.handlers.get(ipcChannels.statsGet)?.({})).resolves.toBe(report);
    await electron.handlers.get(ipcChannels.statsScan)?.({}, { force: true, extra: "ignored" });
    expect(usageStats.scan).toHaveBeenCalledWith({ force: true });
    await electron.handlers.get(ipcChannels.statsScan)?.({}, null);
    expect(usageStats.scan).toHaveBeenLastCalledWith({ force: false });
    await electron.handlers.get(ipcChannels.statsProviderSet)?.({}, { provider: "codex", enabled: false });
    expect(usageStats.setProvider).toHaveBeenCalledWith({ provider: "codex", enabled: false });
    await expect(electron.handlers.get(ipcChannels.statsProviderSet)?.({}, { provider: "opencode", enabled: true })).rejects.toThrow("无效的统计设置");
    expect(() => electron.handlers.get(ipcChannels.statsGet)?.({ senderFrame: { url: "https://example.com" } })).toThrow("Untrusted IPC request");
    registerIpcHandlers(dependencies());
    await expect(electron.handlers.get(ipcChannels.statsGet)?.({})).rejects.toThrow("这个版本没有使用统计");
  });

  it("answers 对话搜索 for the window only, never for a paired phone, and checks each input first", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    const sessionSearch = {
      list: vi.fn(async () => []), setEnabled: vi.fn(async () => []), clear: vi.fn(async () => []),
      query: vi.fn(async () => ({ outcome: "searched" })), transcript: vi.fn(async () => ({ events: [] })), locate: vi.fn(async () => ({})), context: vi.fn(async () => null),
    };
    values.sessionSearch = sessionSearch as never;
    registerIpcHandlers(values);
    for (const channel of sessionSearchInvokeChannels) {
      expect(electron.handlers.has(channel)).toBe(true);
      expect(commands.has(channel)).toBe(false);
    }
    const call = (channel: string, value: unknown) => electron.handlers.get(channel)?.({}, value) as Promise<unknown>;
    await call(sessionSearchChannels.sources, { refresh: true });
    expect(sessionSearch.list).toHaveBeenCalledWith({ refresh: true });
    await call(sessionSearchChannels.query, { source: "host:h1", query: "登录", agents: ["claude", "gemini"], sort: "newest", extra: 1 });
    expect(sessionSearch.query).toHaveBeenCalledWith({ source: "host:h1", query: "登录", agents: ["claude"], sort: "newest" });
    await call(sessionSearchChannels.setEnabled, { all: true });
    expect(sessionSearch.setEnabled).toHaveBeenCalledWith({ all: true });
    const match = { source: "local", agent: "codex", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", path: "/archived/old.jsonl", anchor: "4:0123456789abcdef", query: "超时" };
    await call(sessionSearchChannels.context, match);
    expect(sessionSearch.context).toHaveBeenCalledWith(match);
    await expect(call(sessionSearchChannels.context, { ...match, anchor: "-3:broken" })).rejects.toThrow("无效的搜索位置");
    await call(sessionSearchChannels.locate, { source: "local", agent: "codex", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", cwd: "/srv" });
    expect(sessionSearch.locate).toHaveBeenCalledWith({ source: "local", agent: "codex", sessionId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", cwd: "/srv" });
    await expect(call(sessionSearchChannels.query, { source: "elsewhere", query: "x" })).rejects.toThrow("无效的电脑");
    await expect(call(sessionSearchChannels.setEnabled, { source: "local" })).rejects.toThrow("无效的搜索设置");
    await expect(call(sessionSearchChannels.transcript, { source: "local", agent: "claude", sessionId: "x; rm -rf ~" })).rejects.toThrow("无效的对话标识");
    await expect(call(sessionSearchChannels.transcript, { source: "local", agent: "claude", sessionId: "aaaaaaaa-aaaa", cwd: "relative" })).rejects.toThrow("无效的目录");
    await expect(call(sessionSearchChannels.transcript, { source: "local", agent: "claude", sessionId: "aaaaaaaa-aaaa", path: "x\u0000y" })).rejects.toThrow("无效的记录路径");
    await expect(call(sessionSearchChannels.locate, { source: "local", agent: "claude", sessionId: "-aaaaaaaa" })).rejects.toThrow("无效的对话标识");
    await expect(call(sessionSearchChannels.locate, { source: "local", agent: "gemini", sessionId: "aaaaaaaa-aaaa" })).rejects.toThrow("无效的 Agent");
    expect(sessionSearch.transcript).not.toHaveBeenCalled();
    registerIpcHandlers(dependencies());
    await expect(call(sessionSearchChannels.sources, {})).rejects.toThrow("这个版本没有对话搜索");
  });

  it("handles worktree cleanup for the window only, and ends sessions the way 关闭并结束会话 does", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    const host = { id: "host-1" };
    const tmux = new TmuxBackend({ run: vi.fn() } as never);
    vi.spyOn(tmux, "sessionName").mockResolvedValue("work");
    const killSession = vi.spyOn(tmux, "killSession").mockResolvedValue(undefined);
    values.sessionBackends = new SessionBackends([tmux]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    const snapshot = { hosts: [{ host, sessions: [{ id: "kept", hostId: "host-1", provider: "tmux", tmuxPane: "%12", remoteSessionId: "work" }] }] };
    values.coordinator = { subscribe: () => () => undefined, getSnapshot: () => snapshot, syncHost: vi.fn().mockResolvedValue(undefined) } as unknown as IpcDependencies["coordinator"];
    values.manualSessionStore = { list: vi.fn().mockResolvedValue([]) } as unknown as IpcDependencies["manualSessionStore"];
    const close = vi.fn(async () => undefined);
    values.structuredChats = { close, subscribe: () => () => undefined } as unknown as IpcDependencies["structuredChats"];
    let tell: ((job: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    const cleanup = {
      hosts: vi.fn(() => []), scan: vi.fn(async () => ({})), sizes: vi.fn(async () => ({})), ignore: vi.fn(async () => ({})),
      restore: vi.fn(async () => []), ignored: vi.fn(async () => []),
    };
    const jobs = {
      list: vi.fn(() => []), seen: vi.fn(),
      subscribe: vi.fn((listener: (job: unknown) => void) => { tell = listener; return unsubscribe; }),
      remove: vi.fn(async (_value: unknown, actions: { endSession(id: string): Promise<void>; closeChat(id: string): Promise<void>; forgetChat?(id: string): Promise<void> }) => {
        await actions.endSession("kept");
        await actions.closeChat("chat-1");
        await actions.forgetChat?.("chat-1");
        return { ok: true };
      }),
    };
    values.worktreeCleanup = cleanup as unknown as IpcDependencies["worktreeCleanup"];
    values.worktreeCleanupJobs = jobs as unknown as IpcDependencies["worktreeCleanupJobs"];
    values.worktreeDeletion = { get: vi.fn(() => "background" as const), set: vi.fn(() => "fast" as const) };
    const dispose = registerIpcHandlers(values);
    for (const channel of Object.values(worktreeCleanupChannels)) {
      expect(electron.handlers.has(channel)).toBe(true);
      expect(commands.has(channel)).toBe(false);
    }
    expect(() => electron.handlers.get(worktreeCleanupChannels.remove)?.({ senderFrame: { url: "https://example.com" } }, { id: "x" })).toThrow("Untrusted IPC request");
    await electron.handlers.get(worktreeCleanupChannels.scan)?.({}, { hostId: "host-1" });
    expect(cleanup.scan).toHaveBeenCalledWith({ hostId: "host-1" });
    await expect(electron.handlers.get(worktreeCleanupChannels.remove)?.({}, { id: "x" })).resolves.toEqual({ ok: true });
    expect(electron.handlers.get(worktreeCleanupChannels.deletionMode)?.({})).toBe("background");
    expect(electron.handlers.get(worktreeCleanupChannels.setDeletionMode)?.({}, { mode: "fast" })).toBe("fast");
    expect(values.worktreeDeletion.set).toHaveBeenCalledWith({ mode: "fast" });
    expect(killSession).toHaveBeenCalledWith(host, "work");
    expect(close).toHaveBeenNthCalledWith(1, { chatId: "chat-1", waitExit: true });
    expect(close).toHaveBeenNthCalledWith(2, { chatId: "chat-1", forget: true });
    const windows = [1, 2].map(() => ({ isDestroyed: () => false, webContents: { send: vi.fn() }, setBackgroundColor: vi.fn() }));
    electron.windows.push(...windows);
    const job = { operationId: "op-1", state: "removing" };
    tell?.(job);
    for (const window of windows) expect(window.webContents.send).toHaveBeenCalledWith("worktree-cleanup:job-changed", job);
    electron.windows.length = 0;
    dispose();
    expect(unsubscribe).toHaveBeenCalledOnce();
    // Without the service its channels are not handled at all.
    electron.handlers.clear();
    registerIpcHandlers(dependencies());
    expect(electron.handlers.has(worktreeCleanupChannels.remove)).toBe(false);
  });

  it("validates daily chat requests from the workbench and rejects the phone, plugin frames and code windows", async () => {
    const values = dependencies();
    const entry = "http://127.0.0.1:5173/";
    const mainFrame = { url: entry };
    const codeFrame = { url: `${entry}#surface-popout=code` };
    const webContents = { mainFrame, getURL: () => mainFrame.url };
    const codeContents = { mainFrame: codeFrame, getURL: () => codeFrame.url };
    const mainWindow = { webContents };
    const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => isTrustedMainWindowEvent(event, mainWindow, entry);
    values.trustedMainWindowSender = trusted;
    values.trustedSender = (event) => trusted(event) || isTrustedMainWindowEvent(event, { webContents: codeContents }, entry);
    values.commandRegistry = new Map();
    const chats = {
      list: vi.fn(), models: vi.fn(), snapshot: vi.fn(), createAndSend: vi.fn(), send: vi.fn(),
      stop: vi.fn(), recover: vi.fn(), answer: vi.fn(), rename: vi.fn(), pin: vi.fn(), markRead: vi.fn(),
      delete: vi.fn(), promotePreview: vi.fn(), promoteExecute: vi.fn(),
    } satisfies NonNullable<IpcDependencies["dailyChats"]>;
    values.dailyChats = chats;
    const chatId = "11111111-1111-4111-8111-111111111111";
    const message = { clientMessageId: "message-1", text: "hello", images: [] };
    const binding = { kind: "api", provider: "openai", model: "example", endpointFingerprint: "fingerprint", endpointHost: "api.example.com" };
    const target = { chatId, hostId: "host", directory: "/repo", createWorktree: true, targetMode: "workspace-chat", targetAgent: "codex" };
    const handoff = { ...target, handoffText: "previewed history", targetPermission: "read-only", copyScratchFiles: ["notes.txt"] };
    const cases = {
      list: [undefined, {}],
      models: [{ refresh: true }, { refresh: "yes" }],
      snapshot: [{ chatId, beforeCursor: "t:v1.2", limit: 80 }, { chatId, limit: -1 }],
      createAndSend: [{ draftId: "draft-1", binding, ...message }, { draftId: "draft-1", binding: { ...binding, endpointHost: 7 }, ...message }],
      send: [{ chatId, ...message }, { chatId, ...message, images: [{}] }],
      stop: [{ chatId, turnId: "turn-1" }, { chatId, turnId: 3 }],
      recover: [{ chatId, turnId: "turn-1", action: "retry" }, { chatId, turnId: "turn-1", action: "resume" }],
      answer: [{ chatId, promptId: "prompt-1", answer: { optionIds: ["allow"] } }, { chatId, promptId: "prompt-1", answer: null }],
      rename: [{ chatId, title: "new title" }, { chatId, title: " " }],
      pin: [{ chatId, pinned: true }, { chatId, pinned: "true" }],
      markRead: [{ chatId, readReplySeq: 0 }, { chatId, readReplySeq: -1 }],
      delete: [{ chatId }, { chatId: "../other" }],
      promotePreview: [target, { ...target, directory: "relative" }],
      promoteExecute: [handoff, { ...handoff, copyScratchFiles: ["../private.txt"] }],
    } as const;
    const dispose = registerIpcHandlers(values);
    const fromMain = { sender: webContents, senderFrame: mainFrame };
    const fromCode = { sender: codeContents, senderFrame: codeFrame };
    // Even a same-URL iframe has a different frame identity.
    const fromPlugin = { sender: webContents, senderFrame: { url: entry } };
    expect(values.trustedSender(fromCode as unknown as Electron.IpcMainInvokeEvent)).toBe(true);
    expect([...values.commandRegistry.keys()].filter((key) => key.startsWith("daily-chat:")).sort())
      .toEqual([...dailyChatInvokeChannels].sort());
    for (const key of Object.keys(cases) as Array<keyof typeof cases>) {
      const channel = dailyChatChannels[key];
      const handle = electron.handlers.get(channel)!;
      const [valid, invalid] = cases[key];
      chats[key].mockResolvedValue(key);
      expect(() => handle(fromPlugin, valid), channel).toThrow("Untrusted IPC request");
      expect(() => handle(fromCode, valid), channel).toThrow("Untrusted IPC request");
      expect(() => handle(fromMain, invalid), channel).toThrow();
      expect(chats[key], channel).not.toHaveBeenCalled();
      await expect(handle(fromMain, valid), channel).resolves.toBe(key);
      expect(chats[key], channel).toHaveBeenCalledExactlyOnceWith(valid);
    }
    const file = { id: "doc", kind: "document", category: "pdf", hostPath: "/tmp/test.pdf", name: "test.pdf", sizeBytes: 32 };
    for (const key of ["createAndSend", "send"] as const) {
      const handle = electron.handlers.get(dailyChatChannels[key])!;
      const request = { ...cases[key][0], text: "" };
      for (const invalid of [[], [{ ...file, hostPath: "relative" }], [{ ...file, name: "bad\nname" }], Array(31).fill(file)]) {
        expect(() => handle(fromMain, { ...request, attachments: invalid })).toThrow();
      }
      expect(chats[key]).toHaveBeenCalledOnce();
      await expect(handle(fromMain, { ...request, attachments: [{ ...file, data: "discarded" }] })).resolves.toBe(key);
      expect(chats[key]).toHaveBeenLastCalledWith({ ...request, attachments: [file] });
    }
    dispose();
    expect(dailyChatInvokeChannels.some((channel) => electron.handlers.has(channel))).toBe(false);
    values.trustedMainWindowSender = undefined;
    const disposeFallback = registerIpcHandlers(values);
    await expect(electron.handlers.get(dailyChatChannels.list)!(fromMain)).resolves.toBe("list");
    disposeFallback();
  });

  it("keeps running item inspection main-window-only, even without a trust predicate", () => {
    const values = dependencies();
    const commands = new Map<string, (value: unknown) => unknown>();
    values.commandRegistry = commands;
    const listRunningItems = vi.fn();
    const inspectRunningItem = vi.fn();
    values.structuredChats = { listRunningItems, inspectRunningItem, subscribe: () => () => undefined } as unknown as IpcDependencies["structuredChats"];
    const main = { sender: { id: 1 } };
    const popout = { sender: { id: 2 } };
    const payload = { chatId: "chat", inspectId: "opaque", tailLines: 900, path: "/ignored" };
    for (const trusted of [undefined, (event: typeof main) => event === main]) {
      values.trustedSender = () => true;
      values.trustedMainWindowSender = trusted;
      const dispose = registerIpcHandlers(values);
      for (const channel of [ipcChannels.structuredChatRunningItems, ipcChannels.structuredChatInspectRunningItem]) {
        const invoke = electron.handlers.get(channel)!;
        expect(commands.has(channel)).toBe(false);
        expect(() => invoke(popout, payload)).toThrow("Untrusted IPC request");
        if (!trusted) expect(() => invoke(main, payload)).toThrow("Untrusted IPC request");
        else {
          expect(() => invoke(main, {})).toThrow();
          invoke(main, payload);
        }
      }
      dispose();
    }
    expect(listRunningItems).toHaveBeenCalledExactlyOnceWith("chat");
    expect(inspectRunningItem).toHaveBeenCalledExactlyOnceWith("chat", "opaque", 200);
  });

  it("handles the structured chat's channels for the window only, and pushes its patches to the windows", async () => {
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    let push: ((patch: unknown) => void) | undefined;
    const unsubscribe = vi.fn();
    const chats = {
      list: vi.fn(async () => []), create: vi.fn(async (value: unknown) => ({ created: value })), snapshot: vi.fn(async () => ({ version: 1 })),
      send: vi.fn(async () => undefined), answer: vi.fn(async () => undefined), interrupt: vi.fn(async () => undefined),
      loadEarlier: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      recover: vi.fn().mockResolvedValue({ resumed: true }),
      compactContext: vi.fn(async () => undefined),
      configureRuntime: vi.fn().mockResolvedValue({ autoRecover: false }),
      subscribe: vi.fn((listener: (patch: unknown) => void) => { push = listener; return unsubscribe; }),
    };
    values.structuredChats = chats as unknown as IpcDependencies["structuredChats"];
    const sessionStarted = vi.fn();
    values.usageStats = { sessionStarted } as unknown as IpcDependencies["usageStats"];
    const send = vi.fn();
    electron.windows.push({ setBackgroundColor: vi.fn(), isDestroyed: () => false, webContents: { send } } as never);
    const dispose = registerIpcHandlers(values);
    const channels = [
      ipcChannels.structuredChatRecover, ipcChannels.structuredChatRuntimeSettings, ipcChannels.structuredChatCompact,
      ipcChannels.structuredChatList, ipcChannels.structuredChatCreate, ipcChannels.structuredChatSnapshot, ipcChannels.structuredChatSend,
      ipcChannels.structuredChatAnswer, ipcChannels.structuredChatInterrupt, ipcChannels.structuredChatLoadEarlier, ipcChannels.structuredChatClose,
    ];
    for (const channel of channels) {
      expect(electron.handlers.has(channel)).toBe(true);
      // Never in the phone's command registry, whatever its allowlist says.
      expect(commands.has(channel)).toBe(false);
    }
    await expect(electron.handlers.get(ipcChannels.structuredChatCreate)?.({}, { hostId: "h" })).resolves.toEqual({ created: { hostId: "h" } });
    const recovery = { chatId: "c", action: "resume" };
    await expect(electron.handlers.get(ipcChannels.structuredChatRecover)!({}, recovery)).resolves.toEqual({ resumed: true });
    expect(chats.recover).toHaveBeenCalledWith(recovery);
    const compact = { chatId: "c", instructions: "keep tests" };
    await electron.handlers.get(ipcChannels.structuredChatCompact)!({}, compact);
    expect(chats.compactContext).toHaveBeenCalledWith(compact);
    await electron.handlers.get(ipcChannels.structuredChatRuntimeSettings)!({}, { autoRecover: false });
    expect(chats.configureRuntime).toHaveBeenCalledWith({ autoRecover: false });
    // 已启动 Agent counts a chat when its Agent answers (the service), never from the create reply.
    expect(sessionStarted).not.toHaveBeenCalled();
    await electron.handlers.get(ipcChannels.structuredChatAnswer)?.({}, { chatId: "c", promptId: "p", optionIds: ["allow"] });
    expect(chats.answer).toHaveBeenCalledWith({ chatId: "c", promptId: "p", optionIds: ["allow"] });
    expect(() => electron.handlers.get(ipcChannels.structuredChatSend)?.({ senderFrame: { url: "https://example.com" } }, { chatId: "c", text: "x" })).toThrow("Untrusted IPC request");
    expect(chats.send).not.toHaveBeenCalled();
    push?.({ chatId: "c", version: 1, head: { agent: "claude", status: "idle", hasEarlier: false } });
    expect(send).toHaveBeenCalledWith(ipcChannels.structuredChatChanged, { chatId: "c", version: 1, head: { agent: "claude", status: "idle", hasEarlier: false } });
    dispose();
    expect(unsubscribe).toHaveBeenCalled();
    expect(electron.handlers.has(ipcChannels.structuredChatSend)).toBe(false);
  });

  it("does not send an existing host password to a new SSH identity from a paired phone", async () => {
    const existing = {
      id: "host-1", address: "100.64.0.10", sshPort: 22, username: "dev", displayName: "Original",
      authKind: "password" as const, authRef: "keychain://original-secret", preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const commands = new Map<string, (value: unknown) => unknown>();
    const values = dependencies();
    values.commandRegistry = commands;
    values.hostStore = { list: vi.fn().mockResolvedValue([existing]), save: vi.fn().mockResolvedValue({ ...existing, address: "100.64.0.99" }), get: vi.fn().mockResolvedValue(existing) } as unknown as IpcDependencies["hostStore"];
    values.keychain = { setHostSecret: vi.fn() } as unknown as IpcDependencies["keychain"];
    values.coordinator = { subscribe: () => () => undefined, reloadHosts: vi.fn().mockResolvedValue(undefined), syncHost: vi.fn().mockResolvedValue(undefined), getSnapshot: vi.fn().mockReturnValue({ hosts: [], tasks: [] }) } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);
    await expect(commands.get(ipcChannels.hostSave)?.({
      hostId: existing.id, address: "100.64.0.99", sshPort: 22, username: "dev", displayName: "Changed",
      authKind: "password", preferredTransport: "ssh",
    })).rejects.toThrow(/Password is required/);
    expect(values.hostStore.save).not.toHaveBeenCalled();
    expect(values.coordinator.syncHost).not.toHaveBeenCalled();
    expect(values.keychain.setHostSecret).not.toHaveBeenCalled();
  });

  it("does not silently copy a private key path to a different SSH identity", async () => {
    const existing = {
      id: "host-1", displayName: "Old", address: "100.64.0.10", sshPort: 22, username: "dev",
      authKind: "private-key" as const, authRef: "keychain://old-passphrase", privateKeyPath: "/Users/dev/.ssh/id_ed25519", preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const values = dependencies();
    values.hostStore = { list: vi.fn().mockResolvedValue([existing]), save: vi.fn() } as unknown as IpcDependencies["hostStore"];
    registerIpcHandlers(values);
    await expect(electron.handlers.get(ipcChannels.hostSave)?.({}, { ...existing, hostId: existing.id, address: "100.64.0.99", privateKeyPath: undefined }))
      .rejects.toThrow("Private key path is required");
    expect(values.hostStore.save).not.toHaveBeenCalled();
  });

  it("keeps an existing password when only the host display name changes", async () => {
    const existing = {
      id: "host-1", displayName: "Old", address: "100.64.0.10", sshPort: 22, username: "dev",
      authKind: "password" as const, authRef: "keychain://original-secret", preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const save = vi.fn(async (host: unknown) => host);
    const values = dependencies();
    values.hostStore = { list: vi.fn().mockResolvedValue([existing]), save } as unknown as IpcDependencies["hostStore"];
    values.keychain = { setHostSecret: vi.fn(), deleteSecret: vi.fn() } as unknown as IpcDependencies["keychain"];
    values.coordinator = { subscribe: () => () => undefined, reloadHosts: vi.fn(), syncHost: vi.fn(), getSnapshot: () => ({ hosts: [] }) } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);
    await electron.handlers.get(ipcChannels.hostSave)?.({}, { ...existing, displayName: "Renamed", authRef: undefined });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ authRef: existing.authRef, displayName: "Renamed" }));
    expect(values.keychain.setHostSecret).not.toHaveBeenCalled();
  });

  it("refuses silent SSH host overwrite when createOnly is requested", async () => {
    const existing = {
      id: "host-1", displayName: "Existing", address: "100.64.0.10", sshPort: 22, username: "dev",
      authKind: "password" as const, authRef: "keychain://original-secret", preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const values = dependencies();
    values.hostStore = { list: vi.fn().mockResolvedValue([existing]), save: vi.fn() } as unknown as IpcDependencies["hostStore"];
    registerIpcHandlers(values);
    await expect(electron.handlers.get(ipcChannels.hostSave)?.({}, {
      displayName: "Duplicate", address: "100.64.0.10", sshPort: 22, username: "dev",
      authKind: "password", password: "secret", preferredTransport: "ssh", createOnly: true,
    })).rejects.toThrow(/already exists/i);
    expect(values.hostStore.save).not.toHaveBeenCalled();
  });

  it("writes an explicit replacement password to a new keychain account before changing hosts", async () => {
    const existing = {
      id: "host-1", displayName: "Old", address: "100.64.0.10", sshPort: 22, username: "dev",
      authKind: "password" as const, authRef: "keychain://original-secret", preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z", updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const setHostSecret = vi.fn(async (id: string) => `keychain://new-${id}`);
    const save = vi.fn(async (host: unknown) => host);
    const values = dependencies();
    values.hostStore = { list: vi.fn().mockResolvedValue([existing]), save, get: vi.fn().mockResolvedValue(existing) } as unknown as IpcDependencies["hostStore"];
    values.keychain = { setHostSecret, deleteSecret: vi.fn().mockResolvedValue(true) } as unknown as IpcDependencies["keychain"];
    values.coordinator = { subscribe: () => () => undefined, reloadHosts: vi.fn(), syncHost: vi.fn(), getSnapshot: () => ({ hosts: [] }) } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);
    await electron.handlers.get(ipcChannels.hostSave)?.({}, {
      hostId: existing.id, displayName: "New", address: "100.64.0.99", sshPort: 22, username: "dev",
      authKind: "password", password: "fresh-secret", preferredTransport: "ssh",
    });
    expect(setHostSecret).toHaveBeenCalledOnce();
    expect(setHostSecret.mock.calls[0]?.[0]).not.toBe(existing.id);
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ authRef: expect.stringMatching(/^keychain:\/\/new-/u) }));
  });

  it("keeps the new credential of an edited host whose first sync fails", async () => {
    const existing = {
      id: "host-1",
      displayName: "host-c",
      address: "192.0.2.30",
      sshPort: 22,
      username: "root",
      authKind: "private-key" as const,
      privateKeyPath: "/Users/dev/.ssh/id_ed25519",
      preferredTransport: "ssh" as const,
      createdAt: "2026-09-08T00:00:00.000Z",
      updatedAt: "2026-09-08T00:00:00.000Z",
    };
    const snapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" as const };
    let persisted: unknown = existing;
    const save = vi.fn(async (host: unknown) => { persisted = host; return host; });
    const deleteSecret = vi.fn().mockResolvedValue(true);
    const values = dependencies();
    values.hostStore = {
      list: vi.fn().mockResolvedValue([existing]),
      get: vi.fn(async () => persisted),
      save,
      remove: vi.fn(),
    } as unknown as IpcDependencies["hostStore"];
    values.keychain = {
      setHostSecret: vi.fn().mockResolvedValue("keychain://svc/host-1%3Apassword"),
      deleteSecret,
    } as unknown as IpcDependencies["keychain"];
    values.coordinator = {
      subscribe: () => () => undefined,
      reloadHosts: vi.fn().mockResolvedValue(snapshot),
      syncHost: vi.fn().mockRejectedValue(new Error("Connection timed out")),
      getSnapshot: () => snapshot,
    } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);

    await expect(electron.handlers.get(ipcChannels.hostSave)?.({}, {
      hostId: "host-1",
      displayName: "host-c",
      address: "192.0.2.30",
      sshPort: 22,
      username: "root",
      authKind: "password",
      password: "new-secret",
      preferredTransport: "ssh",
    })).rejects.toThrow("Connection timed out");

    // The edited record is persisted with the new password reference, so that
    // Keychain item must survive a temporary connection failure.
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      authKind: "password",
      authRef: "keychain://svc/host-1%3Apassword",
    }));
    expect(deleteSecret).not.toHaveBeenCalledWith("keychain://svc/host-1%3Apassword");
  });

  it("reenables automatic connection before explicitly connecting a host", async () => {
    const snapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" as const };
    const setAutoConnect = vi.fn().mockResolvedValue(undefined);
    const reloadHosts = vi.fn().mockResolvedValue(snapshot);
    const syncHost = vi.fn().mockResolvedValue(undefined);
    const values = dependencies();
    values.hostStore = { setAutoConnect } as unknown as IpcDependencies["hostStore"];
    values.coordinator = {
      subscribe: () => () => undefined,
      reloadHosts,
      syncHost,
      getSnapshot: () => snapshot,
    } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.hostConnect)?.({}, { hostId: "host-1" }),
    ).resolves.toBe(snapshot);

    expect(setAutoConnect).toHaveBeenCalledWith("host-1", true);
    expect(reloadHosts).toHaveBeenCalledOnce();
    expect(syncHost).toHaveBeenCalledWith("host-1", { throwOnError: true });
  });

  it("persists a task's stage and relative position", async () => {
    const move = vi.fn().mockResolvedValue(undefined);
    const refreshed = { hosts: [], tasks: [], stages: [], language: "zh-CN" };
    const reloadTasks = vi.fn().mockResolvedValue(refreshed);
    const values = dependencies();
    values.taskStore = { move } as unknown as IpcDependencies["taskStore"];
    values.boardStageStore = {
      list: vi.fn().mockResolvedValue(defaultBoardStages),
    } as unknown as IpcDependencies["boardStageStore"];
    values.coordinator = {
      subscribe: () => () => undefined,
      reloadTasks,
    } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.taskMove)?.({}, {
        taskId: "task-coding",
        stage: "develop",
        beforeTaskId: "task-lxd",
      }),
    ).resolves.toBe(refreshed);
    expect(move).toHaveBeenCalledWith("task-coding", "develop", "task-lxd");
    expect(reloadTasks).toHaveBeenCalledOnce();
  });

  it("renames a board stage in the selected UI language", async () => {
    const rename = vi.fn().mockResolvedValue(undefined);
    const refreshed = { hosts: [], tasks: [], stages: [], language: "zh-CN" };
    const reloadStages = vi.fn().mockResolvedValue(refreshed);
    const values = dependencies();
    values.boardStageStore = { rename } as unknown as IpcDependencies["boardStageStore"];
    values.coordinator = {
      subscribe: () => () => undefined,
      reloadStages,
    } as unknown as IpcDependencies["coordinator"];
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.stageRename)?.({}, {
        stageId: "develop",
        title: "编码",
        language: "zh-CN",
      }),
    ).resolves.toBe(refreshed);
    expect(rename).toHaveBeenCalledWith("develop", "编码", "zh-CN");
  });

  it("applies appearance to Electron and all open windows", async () => {
    const window = { setBackgroundColor: vi.fn() };
    electron.windows.push(window);
    registerIpcHandlers(dependencies());

    await electron.handlers.get(ipcChannels.windowAppearanceSet)?.({}, {
      preference: "light",
      colorScheme: "light",
    });

    expect(electron.nativeTheme.themeSource).toBe("light");
    expect(window.setBackgroundColor).toHaveBeenCalledWith("#00000000");
  });

  it("persists the main window material for the next launch without touching popouts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "elo-window-"));
    electron.getPath.mockReturnValue(dir);
    const main = { isDestroyed: () => false, setBackgroundColor: vi.fn(), setVibrancy: vi.fn() };
    const popup = { setBackgroundColor: vi.fn(), setVibrancy: vi.fn() };
    electron.windows.push(main, popup);
    const dispose = registerIpcHandlers({ ...dependencies(), getMainWindow: () => main as unknown as Electron.BrowserWindow });
    const apply = (opaqueWindow: boolean, colorScheme: string) =>
      electron.handlers.get(ipcChannels.windowAppearanceSet)?.({}, { preference: colorScheme, colorScheme, opaqueWindow });
    try {
      expect(initialWindowMaterial(dir, false, "darwin").vibrancy).toBe("sidebar");
      await apply(true, "dark");
      expect(main.setBackgroundColor).toHaveBeenLastCalledWith("#111114");
      if (process.platform === "darwin") expect(main.setVibrancy).toHaveBeenLastCalledWith(null);
      expect(initialWindowMaterial(dir, false, "darwin")).toEqual({ backgroundColor: "#111114" });
      await apply(true, "light");
      expect(initialWindowMaterial(dir, true, "darwin")).toEqual({ backgroundColor: "#f5f5f7" });
      await electron.handlers.get(ipcChannels.windowAppearanceSet)?.({}, { preference: "system", colorScheme: "light", opaqueWindow: true });
      expect(initialWindowMaterial(dir, true, "darwin")).toEqual({ backgroundColor: "#111114" });
      expect(initialWindowMaterial(dir, false, "win32")).toEqual({ backgroundColor: "#f5f5f7" });
      await apply(false, "light");
      expect(initialWindowMaterial(dir, true, "win32")).toEqual({});
      expect(main.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
      if (process.platform === "darwin") expect(main.setVibrancy).toHaveBeenLastCalledWith("sidebar");
      expect(initialWindowMaterial(dir, true, "darwin").vibrancy).toBe("sidebar");
      expect(popup.setVibrancy).not.toHaveBeenCalled();
      expect(popup.setBackgroundColor).not.toHaveBeenCalled();
    } finally {
      dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deduplicates native appearance and writes while applying genuine changes to each new window", async () => {
    const dir = await mkdtemp(join(tmpdir(), "elo-window-"));
    const path = join(dir, "performance-window.json");
    electron.getPath.mockReturnValue(dir);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    const makeWindow = () => ({ isDestroyed: () => false, setBackgroundColor: vi.fn(), setVibrancy: vi.fn() });
    let main = makeWindow();
    const dispose = registerIpcHandlers({ ...dependencies(), getMainWindow: () => main as unknown as Electron.BrowserWindow });
    const apply = (extra: object = {}) => electron.handlers.get(ipcChannels.windowAppearanceSet)!({}, {
      preference: "dark", colorScheme: "dark", opaqueWindow: true, ...extra,
    });
    try {
      await Promise.all([apply(), apply()]);
      await utimes(path, 1, 1);
      await apply({ editorTheme: "different" });
      expect((await stat(path)).mtimeMs).toBe(1000);
      expect(main.setVibrancy).toHaveBeenCalledExactlyOnceWith(null);
      expect(main.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#111114");
      main = makeWindow();
      await apply();
      expect(main.setVibrancy).toHaveBeenCalledExactlyOnceWith(null);
      expect(main.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#111114");
      expect((await stat(path)).mtimeMs).toBe(1000);
      await apply({ preference: "light", colorScheme: "light" });
      expect(main.setBackgroundColor).toHaveBeenLastCalledWith("#f5f5f7");
      expect(main.setVibrancy).toHaveBeenCalledTimes(1);
      await apply({ preference: "system", colorScheme: "light" });
      expect(electron.nativeTheme.themeSource).toBe("system");
      expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ preference: "system", colorScheme: "light", opaqueWindow: true });
      await apply({ opaqueWindow: false });
      expect(main.setVibrancy).toHaveBeenLastCalledWith("sidebar");
      expect(main.setBackgroundColor).toHaveBeenLastCalledWith("#00000000");
    } finally {
      dispose();
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves live macOS transparency and system color changes and removes the listener on disposal", async () => {
    const dir = await mkdtemp(join(tmpdir(), "elo-window-"));
    electron.getPath.mockReturnValue(dir);
    vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
    const main = { isDestroyed: () => false, setBackgroundColor: vi.fn(), setVibrancy: vi.fn() };
    const dispose = registerIpcHandlers({ ...dependencies(), getMainWindow: () => main as unknown as Electron.BrowserWindow });
    const update = () => Promise.all([...electron.themeUpdates].map(listener => listener()));
    const apply = (opaqueWindow: boolean) => electron.handlers.get(ipcChannels.windowAppearanceSet)!({}, {
      preference: "system", colorScheme: "light", opaqueWindow,
    });
    try {
      electron.nativeTheme.prefersReducedTransparency = true;
      expect(initialWindowMaterial(dir, true, "darwin")).toEqual({ backgroundColor: "#111114" });
      await apply(false);
      expect(electron.themeUpdates.size).toBe(1);
      expect(main.setVibrancy).toHaveBeenCalledExactlyOnceWith(null);
      expect(main.setBackgroundColor).toHaveBeenCalledExactlyOnceWith("#f5f5f7");
      electron.nativeTheme.shouldUseDarkColors = true;
      await update();
      await update();
      await apply(false);
      expect(main.setVibrancy).toHaveBeenCalledTimes(1);
      expect(main.setBackgroundColor).toHaveBeenCalledTimes(2);
      expect(main.setBackgroundColor).toHaveBeenLastCalledWith("#111114");
      electron.nativeTheme.prefersReducedTransparency = false;
      await update();
      expect(main.setVibrancy).toHaveBeenLastCalledWith("sidebar");
      expect(initialWindowMaterial(dir, true, "darwin").vibrancy).toBe("sidebar");
      await apply(true);
      electron.nativeTheme.prefersReducedTransparency = true;
      await update();
      electron.nativeTheme.prefersReducedTransparency = false;
      await update();
      expect(main.setVibrancy).toHaveBeenCalledTimes(3);
      expect(main.setVibrancy).toHaveBeenLastCalledWith(null);
    } finally {
      dispose();
      vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    }
    expect(electron.themeUpdates.size).toBe(0);
  });

  it("loads and saves workbench state only for an existing matching Host", async () => {
    const state = {
      version: 1,
      hostId: "host-1",
      layout: { kind: "single", ratio: 0.5 },
      toolSidebar: { mode: "hidden", side: "right", width: 300 },
      panes: [{ id: "primary", entries: [] }],
      items: [],
      tabStacks: [],
    } as const;
    const get = vi.fn().mockResolvedValue(state);
    const save = vi.fn().mockResolvedValue(state);
    const values = dependencies();
    values.hostStore = {
      get: vi.fn(async (hostId: string) => hostId === "host-1" ? { id: hostId } : undefined),
    } as unknown as IpcDependencies["hostStore"];
    values.workbenchStore = { get, save } as unknown as IpcDependencies["workbenchStore"];
    registerIpcHandlers(values);

    await expect(
      electron.handlers.get(ipcChannels.workbenchGet)?.({}, { hostId: "host-1" }),
    ).resolves.toEqual(state);
    await expect(
      electron.handlers.get(ipcChannels.workbenchSave)?.({}, { hostId: "host-1", state }),
    ).resolves.toEqual(state);
    await expect(
      electron.handlers.get(ipcChannels.workbenchSave)?.({}, {
        hostId: "host-1",
        state: { ...state, hostId: "host-2" },
      }),
    ).rejects.toThrow("Workbench host does not match");
    await expect(
      electron.handlers.get(ipcChannels.workbenchGet)?.({}, { hostId: "missing" }),
    ).rejects.toThrow("Host not found");
    expect(get).toHaveBeenCalledWith("host-1");
    expect(save).toHaveBeenCalledWith(state);
  });

  it("routes read-only remote file and Git requests through the saved Host", async () => {
    const host = { id: "host-1", displayName: "server" };
    const list = vi.fn().mockResolvedValue({ path: "/srv/project", entries: [] });
    const read = vi.fn().mockResolvedValue({
      path: "/srv/project/README.md",
      size: 5,
      kind: "text",
      content: "hello",
      limitBytes: 1024,
    });
    const inspect = vi.fn().mockResolvedValue({
      directory: "/srv/project",
      repositoryPath: "/srv/project",
      branch: "main",
      detached: false,
      changes: [],
      commits: [],
    });
    const diff = vi.fn().mockResolvedValue({
      repositoryPath: "/srv/project",
      path: "README.md",
      content: "+hello",
      truncated: false,
      limitBytes: 1024,
    });
    const commit = vi.fn().mockResolvedValue({
      repositoryPath: "/srv/project",
      revision: "1234567890abcdef1234567890abcdef12345678",
      content: "commit details",
      truncated: false,
      limitBytes: 1024,
    });
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.remoteFiles = { list, read } as unknown as IpcDependencies["remoteFiles"];
    values.gitRead = { inspect, diff, commit } as unknown as IpcDependencies["gitRead"];
    registerIpcHandlers(values);

    await electron.handlers.get(ipcChannels.remoteDirectoryList)?.({}, {
      hostId: "host-1",
      path: "/srv/project",
    });
    await electron.handlers.get(ipcChannels.remoteFileRead)?.({}, {
      hostId: "host-1",
      path: "/srv/project/README.md",
    });
    await electron.handlers.get(ipcChannels.remoteGitInspect)?.({}, {
      hostId: "host-1",
      directory: "/srv/project",
    });
    await electron.handlers.get(ipcChannels.remoteGitDiffRead)?.({}, {
      hostId: "host-1",
      repositoryPath: "/srv/project",
      path: "README.md",
      revision: "1234567890abcdef1234567890abcdef12345678",
    });
    await electron.handlers.get(ipcChannels.remoteGitCommitRead)?.({}, {
      hostId: "host-1",
      repositoryPath: "/srv/project",
      revision: "1234567890abcdef1234567890abcdef12345678",
    });

    expect(list).toHaveBeenCalledWith(host, "/srv/project");
    expect(read).toHaveBeenCalledWith(host, "/srv/project/README.md");
    expect(inspect).toHaveBeenCalledWith(host, "/srv/project", 0, undefined);
    expect(diff).toHaveBeenCalledWith(
      host,
      "/srv/project",
      "README.md",
      "1234567890abcdef1234567890abcdef12345678",
    );
    expect(commit).toHaveBeenCalledWith(
      host,
      "/srv/project",
      "1234567890abcdef1234567890abcdef12345678",
    );
  });

  it("scopes cancellable directory pages to the window that started the read", async () => {
    const host = { id: "host-1" };
    const values = dependencies();
    const list = vi.fn((_host, _path, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    }));
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.remoteFiles = { list } as unknown as IpcDependencies["remoteFiles"];
    registerIpcHandlers(values);
    const sender = Object.assign(new EventEmitter(), { id: 1 });
    const invoke = electron.handlers.get(ipcChannels.remoteDirectoryList)!;
    const input = { hostId: host.id, requestId: "explorer", path: "/dir", pageSize: 100, cursor: "100:abcd" };
    const read = invoke({ sender }, input);
    await vi.waitFor(() => expect(list).toHaveBeenCalledOnce());
    expect(list.mock.calls[0][2]).toMatchObject({ pageSize: 100, cursor: "100:abcd" });
    await invoke({ sender: { id: 2 } }, { ...input, cancel: true });
    expect(list.mock.calls[0][2].signal.aborted).toBe(false);
    await invoke({ sender }, { ...input, cancel: true });
    await expect(read).rejects.toThrow("aborted");
    expect(sender.listenerCount("destroyed")).toBe(0);
  });

  it("forwards comparison revisions and exact rename paths to Git diff", async () => {
    const host = { id: "host-1", displayName: "server" };
    const diff = vi.fn().mockResolvedValue({});
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.gitRead = { diff } as unknown as IpcDependencies["gitRead"];
    registerIpcHandlers(values);
    const input = { hostId: "host-1", repositoryPath: "/srv/project", path: " new.ts ",
      revision: "a".repeat(40), baseRevision: "b".repeat(40), originalPath: " old.ts " };
    await electron.handlers.get(ipcChannels.remoteGitDiffRead)?.({}, input);
    expect(diff).toHaveBeenCalledWith(host, "/srv/project", " new.ts ", input.revision,
      { baseRevision: input.baseRevision, originalPath: " old.ts " });
    await electron.handlers.get(ipcChannels.remoteGitDiffRead)?.({}, { ...input, path: " " });
    expect(diff.mock.calls[1][2]).toBe(" ");
    await expect(electron.handlers.get(ipcChannels.remoteGitDiffRead)?.({}, { ...input, originalPath: "../old.ts" })).rejects.toThrow("Invalid Git file path");
  });

  it("routes streaming file transfers and starts prepared Finder drags", async () => {
    const host = { id: "host-1", displayName: "server" };
    const upload = vi.fn().mockResolvedValue({
      remotePath: "/srv/project/hello.txt",
      name: "hello.txt",
      size: 5,
    });
    const download = vi.fn().mockResolvedValue({
      remotePath: "/srv/project/README.md",
      name: "README.md",
      size: 90,
    });
    const prepareDrag = vi.fn().mockResolvedValue({
      token: "11111111-1111-4111-8111-111111111111",
      remotePath: "/srv/project/README.md",
      name: "README.md",
      size: 90,
    });
    const preparedLocalPath = vi.fn(() => "/tmp/moshi-cache/README.md");
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.fileTransfers = {
      upload,
      download,
      prepareDrag,
      preparedLocalPath,
    } as unknown as IpcDependencies["fileTransfers"];
    electron.dialog.showSaveDialog.mockResolvedValue({
      canceled: false,
      filePath: "/Users/test/Downloads/README.md",
    });
    registerIpcHandlers(values);

    await electron.handlers.get(ipcChannels.remoteFileUpload)?.({}, {
      hostId: "host-1",
      localPath: "/Users/test/hello.txt",
      remoteDirectory: "/srv/project",
    });
    await electron.handlers.get(ipcChannels.remoteFileDownload)?.({ sender: {} }, {
      hostId: "host-1",
      remotePath: "/srv/project/README.md",
      kind: "file",
    });
    await electron.handlers.get(ipcChannels.remoteFileDragPrepare)?.({}, {
      hostId: "host-1",
      remotePath: "/srv/project/README.md",
    });
    const startDrag = vi.fn();
    electron.listeners.get(ipcChannels.remoteFileDragStart)?.({ sender: { startDrag } }, {
      token: "11111111-1111-4111-8111-111111111111",
    });

    expect(upload).toHaveBeenCalledWith(host, "/Users/test/hello.txt", "/srv/project");
    expect(download).toHaveBeenCalledWith(
      host,
      "/srv/project/README.md",
      "/Users/test/Downloads/README.md",
    );
    expect(prepareDrag).toHaveBeenCalledWith(host, "/srv/project/README.md");
    expect(startDrag).toHaveBeenCalledWith(expect.objectContaining({
      file: "/tmp/moshi-cache/README.md",
    }));
  });

  it("selects local files and folders for upload and routes folder downloads and deletion", async () => {
    const host = { id: "host-1", displayName: "server" };
    const upload = vi.fn().mockResolvedValue({
      remotePath: "/srv/project/local-folder",
      name: "local-folder",
      size: 12,
      kind: "directory",
    });
    const download = vi.fn().mockResolvedValue({
      remotePath: "/srv/project/remote-folder",
      name: "remote-folder",
      size: 12,
      kind: "directory",
    });
    const remove = vi.fn().mockResolvedValue({
      remotePath: "/srv/project/old-folder",
      kind: "directory",
    });
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.fileTransfers = { upload, download } as unknown as IpcDependencies["fileTransfers"];
    values.remoteFiles = { remove } as unknown as IpcDependencies["remoteFiles"];
    electron.dialog.showOpenDialog
      .mockResolvedValueOnce({
        canceled: false,
        filePaths: ["/Users/test/hello.txt", "/Users/test/local-folder"],
      })
      .mockResolvedValueOnce({ canceled: false, filePaths: ["/Users/test/Downloads"] });
    registerIpcHandlers(values);

    await electron.handlers.get(ipcChannels.remoteEntriesUpload)?.({ sender: {} }, {
      hostId: "host-1",
      remoteDirectory: "/srv/project",
    });
    await electron.handlers.get(ipcChannels.remoteFileDownload)?.({ sender: {} }, {
      hostId: "host-1",
      remotePath: "/srv/project/remote-folder",
      kind: "directory",
    });
    await electron.handlers.get(ipcChannels.remoteEntryDelete)?.({}, {
      hostId: "host-1",
      remotePath: "/srv/project/old-folder",
    });

    expect(electron.dialog.showOpenDialog).toHaveBeenNthCalledWith(1, expect.objectContaining({
      properties: ["openFile", "openDirectory", "multiSelections"],
    }));
    expect(upload).toHaveBeenNthCalledWith(1, host, "/Users/test/hello.txt", "/srv/project");
    expect(upload).toHaveBeenNthCalledWith(2, host, "/Users/test/local-folder", "/srv/project");
    expect(download).toHaveBeenCalledWith(
      host,
      "/srv/project/remote-folder",
      join("/Users/test/Downloads", "remote-folder"),
    );
    expect(remove).toHaveBeenCalledWith(host, "/srv/project/old-folder");
  });

  it("rejects malformed appearance requests", () => {
    registerIpcHandlers(dependencies());
    const handler = electron.handlers.get(ipcChannels.windowAppearanceSet);

    expect(() => handler?.({}, null)).toThrow("Unsupported appearance preference");
    expect(() => handler?.({}, { preference: "system", colorScheme: "sepia" }))
      .toThrow("Unsupported color scheme");
  });

  it("returns an ended result only for an explicitly ended terminal target", async () => {
    const error = new Error("Session not found");
    const values = dependencies({ open: vi.fn().mockRejectedValue(error) } as never);
    registerIpcHandlers(values);
    const open = electron.handlers.get(ipcChannels.terminalOpen)!;
    const event = renderer();
    await expect(open(event, { hostId: "h", sessionId: "missing" })).rejects.toBe(error);
    // The typed failure is created by the resolver or the daemon's live lookup, never by matching text.
    const { DaemonConnectionError, DaemonRequestError } = await import("../daemon/daemon-client");
    for (const failure of [new DaemonConnectionError("discovery failed", true), new DaemonRequestError("stall", "ETIMEDOUT")]) {
      vi.mocked(values.terminal.open).mockRejectedValueOnce(failure);
      await expect(open(event, { hostId: "h", sessionId: "alive" })).resolves.toEqual({ status: "retry" });
    }
    const auth = new DaemonConnectionError("authentication failed");
    vi.mocked(values.terminal.open).mockRejectedValueOnce(auth);
    await expect(open(event, { hostId: "h", sessionId: "alive" })).rejects.toBe(auth);
    const { TerminalSessionEndedError } = await import("../terminal/TerminalSessionEndedError");
    vi.mocked(values.terminal.open).mockRejectedValue(new TerminalSessionEndedError("Session not found"));
    await expect(open(event, { hostId: "h", sessionId: "ended" })).resolves.toEqual({ status: "ended" });
  });

  it("does not create a mirror for a PTY that exits before terminalOpen replies", async () => {
    const connectionId = "already-closed";
    const dispose = registerIpcHandlers(dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }),
      has: () => false,
    }));
    try {
      await expect(electron.handlers.get(ipcChannels.terminalOpen)!(renderer(), { columns: 80, rows: 24 }))
        .resolves.toEqual({ status: "retry" });
      await expect(electron.handlers.get(ipcChannels.terminalMirrorRead)!({}, { connectionId })).resolves.toBeNull();
    } finally {
      dispose();
    }
  });

  it("restores a parked daemon viewport at its barrier and seeds the mirror on fallback", async () => {
    const owner = renderer();
    const connectionId = "authority";
    let gate = deferred();
    let screenAvailable = true;
    let markCut!: () => void;
    let data!: (chunk: TerminalChunk) => void;
    const snapshot = {
      snapshotAnsi: "authority snapshot", scrollbackAnsi: "", rehydrateSequences: "",
      cwd: null, cols: 80, rows: 24, scrollbackLines: 800,
      modes: { bracketedPaste: true, applicationCursor: false, mouseTracking: false, alternateScreen: false },
    };
    let authority: AuthorityScreen | undefined = {
      captureViewport: async (_layered, atCut) => {
        markCut = atCut;
        await gate.promise;
        if (!screenAvailable) return;
        return { snapshot, screen: { snapshotId: "cut-1", snapshotTailLines: 350 } };
      },
      readScreenText: async () => "read directly",
      getModes: async () => screenAvailable ? snapshot.modes : undefined,
      onShellEvent: () => () => undefined,
      readHistoryPage: async ({ snapshotId }) => ({
        snapshotId, lines: screenAvailable ? ["older row"] : [], startLine: 0, done: true, nextCursor: null,
        ...(screenAvailable ? {} : { staleSnapshot: true }),
      }),
    };
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "daemon" }),
      ready: vi.fn(),
      authorityScreen: () => authority,
      onData: (listener) => { data = listener; return () => undefined; },
    });
    values.sessionBackends = new SessionBackends([new TmuxBackend({ run: vi.fn() } as never)]);
    const dispose = registerIpcHandlers(values);
    const invoke = (channel: string, payload: unknown) => electron.handlers.get(channel)!(owner, payload);
    const chunks = () => owner.sender.send.mock.calls.filter(([channel]) => channel === ipcChannels.terminalData)
      .map(([, value]) => value as TerminalChunk);
    try {
      const opened = await invoke(ipcChannels.terminalOpen, { viewNonce: "daemon", columns: 80, rows: 24 }) as TerminalSubscription;
      await expect(invoke(ipcChannels.terminalMirrorRead, opened)).resolves.toEqual({ screen: "read directly", bracketedPaste: true });
      await invoke(ipcChannels.terminalReady, opened);
      invoke(ipcChannels.terminalPark, opened);
      const restoring = invoke(ipcChannels.terminalRestore, { ...opened, redraw: true });
      data({ connectionId, data: "covered by authority" });
      markCut();
      data({ connectionId, data: "after barrier" });
      gate.resolve();
      await expect(restoring).resolves.toBe(true);
      await vi.waitFor(() => expect(chunks()).toMatchObject([
        { reset: true, restoreLayer: "viewport", snapshotId: "cut-1", outputSeq: 20 },
        { data: "after barrier", outputSeq: 33 },
      ]));
      await expect(invoke(ipcChannels.terminalHistoryPage, { connectionId, snapshotId: "cut-1", lines: 20 }))
        .resolves.toMatchObject({ lines: ["older row"] });

      invoke(ipcChannels.terminalPark, opened);
      gate = deferred();
      const interrupted = invoke(ipcChannels.terminalRestore, { ...opened, redraw: true });
      screenAvailable = false;
      gate.resolve();
      await expect(interrupted).resolves.toBe(true);
      await expect(invoke(ipcChannels.terminalMirrorRead, opened)).resolves.toBeNull();
      await expect(invoke(ipcChannels.terminalHistoryPage, { connectionId, snapshotId: "cut-1", lines: 20 }))
        .resolves.toMatchObject({ lines: [], staleSnapshot: true });

      screenAvailable = true;
      gate = deferred();
      invoke(ipcChannels.terminalPark, opened);
      const recovering = invoke(ipcChannels.terminalRestore, { ...opened, redraw: true });
      markCut();
      authority = undefined;
      data({ connectionId, reset: true, data: "replacement snapshot\x1b[?2004h" });
      data({ connectionId, data: " with live tail" });
      gate.resolve();
      await expect(recovering).resolves.toBe(true);
      expect(chunks().at(-1)).toMatchObject({ reset: true, restoreLayer: "full" });
      await expect(invoke(ipcChannels.terminalMirrorRead, opened)).resolves.toEqual({
        screen: "replacement snapshot with live tail", bracketedPaste: true,
      });
    } finally {
      dispose();
    }
  });

  it.each(["old ACKs", "drain timeout"])("redraws only the subscriber that overflowed after %s", async (release) => {
    vi.useFakeTimers();
    const slow = renderer();
    const healthy = renderer(2);
    const connectionId = "slow-subscriber";
    let data!: (chunk: TerminalChunk) => void;
    const captureViewport: AuthorityScreen["captureViewport"] = vi.fn(async (_layered, cut) => {
      cut();
      return { snapshot: {
        snapshotAnsi: "fresh viewport", scrollbackAnsi: "", rehydrateSequences: "",
        cwd: null, cols: 80, rows: 24, scrollbackLines: 0,
        modes: { bracketedPaste: false, applicationCursor: false, mouseTracking: false, alternateScreen: false },
      } };
    });
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "daemon" }),
      ready: vi.fn(),
      setPaused: vi.fn(),
      onData: (listener) => { data = listener; return () => undefined; },
      authorityScreen: () => ({
        captureViewport, readScreenText: async () => undefined, getModes: async () => undefined,
        onShellEvent: () => () => undefined, readHistoryPage: vi.fn(),
      }),
    });
    values.sessionBackends = new SessionBackends([new TmuxBackend({ run: vi.fn() } as never)]);
    const dispose = registerIpcHandlers(values);
    const invoke = (channel: string, event: unknown, payload: unknown) => electron.handlers.get(channel)!(event, payload);
    const chunks = (viewer: ReturnType<typeof renderer>) => viewer.sender.send.mock.calls
      .filter(([channel]) => channel === ipcChannels.terminalData).map(([, payload]) => payload as TerminalChunk);
    const acknowledge = (viewer: ReturnType<typeof renderer>, batch: TerminalChunk[]) => {
      for (const chunk of batch) {
        if (chunk.ack) electron.listeners.get(ipcChannels.terminalAck)!(viewer, { connectionId, ...chunk.ack });
      }
    };
    try {
      const first = await invoke(ipcChannels.terminalOpen, slow, { viewNonce: "one", columns: 80, rows: 24 });
      await invoke(ipcChannels.terminalReady, slow, first);
      const second = invoke(ipcChannels.terminalSubscribe, healthy, { connectionId });
      await invoke(ipcChannels.terminalReady, healthy, second);
      healthy.sender.send.mockClear();

      data({ connectionId, data: "x".repeat(connectionInFlightChars) });
      await vi.waitFor(() => expect(chunks(slow).reduce((sum, chunk) => sum + chunk.data.length, 0)).toBe(connectionInFlightChars));
      acknowledge(healthy, chunks(healthy));
      healthy.sender.send.mockClear();
      const stale = chunks(slow);
      data({ connectionId, data: "y".repeat(pendingHardLimitChars) });
      data({ connectionId, data: "queued tail" });
      expect(chunks(slow)).toHaveLength(stale.length);
      expect(captureViewport).toHaveBeenCalledOnce();

      if (release === "old ACKs") acknowledge(slow, stale);
      else {
        let acknowledged = 0;
        for (let elapsed = 0; elapsed < ackSilenceMs; elapsed += 200) {
          await vi.advanceTimersByTimeAsync(200);
          const batch = chunks(healthy);
          acknowledge(healthy, batch.slice(acknowledged));
          acknowledged = batch.length;
        }
      }
      await vi.waitFor(() => expect(chunks(slow).at(-1)).toMatchObject({
        reset: true, data: "fresh viewport", ack: { epoch: expect.any(Number) },
      }));
      expect(chunks(slow).at(-1)?.ack?.epoch).not.toBe(stale[0]!.ack!.epoch);
      expect(captureViewport).toHaveBeenCalledTimes(2);
      expect(chunks(healthy).map(({ data }) => data).join("").endsWith("queued tail")).toBe(true);
      expect(chunks(healthy).some(({ reset }) => reset)).toBe(false);
      acknowledge(slow, chunks(slow).slice(stale.length));
      acknowledge(healthy, chunks(healthy));
      data({ connectionId, data: "live again" });
      await vi.waitFor(() => {
        for (const viewer of [healthy, slow]) expect(chunks(viewer).at(-1)?.data).toBe("live again");
      });
    } finally {
      dispose();
      vi.useRealTimers();
    }
  });

  it("lets daemon terminal views take part in window sizing through the daemon backend, tmux clients through tmux", async () => {
    const host = { id: "local" };
    const tmux = new TmuxBackend({ run: vi.fn() } as never);
    const tmuxSize = vi.spyOn(tmux, "setClientSize").mockResolvedValue(true);
    const tmuxForget = vi.spyOn(tmux, "forgetClient").mockResolvedValue(undefined);
    const moshi = { id: "moshi", setClientSize: vi.fn().mockResolvedValue(true), forgetClient: vi.fn().mockResolvedValue(undefined) };
    const opened = [
      { connectionId: "daemon-1", transport: "daemon" },
      { connectionId: "tmux-1", transport: "ssh", tmuxClient: true },
      { connectionId: "ssh-1", transport: "ssh" },
    ];
    let onExit: Parameters<TerminalManager["onExit"]>[0] | undefined;
    const values = dependencies({
      open: vi.fn(async () => opened.shift()) as TerminalManager["open"],
      onExit: (listener) => { onExit = listener; return () => { onExit = undefined; }; },
      close: (connectionId) => {
        onExit?.({ connectionId, exitCode: 0, transport: "daemon" });
        return true;
      },
    });
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.sessionBackends = new SessionBackends([tmux, moshi as never]);
    const cleanup = registerIpcHandlers(values);
    const event = renderer();
    for (let i = 0; i < 3; i += 1) await electron.handlers.get(ipcChannels.terminalOpen)?.(event, { hostId: "local", sessionId: "s", columns: 80, rows: 24 });
    electron.listeners.get(ipcChannels.terminalFront)?.({}, { connectionIds: ["daemon-1", "tmux-1"], focused: true });
    await vi.waitFor(() => expect(moshi.setClientSize).toHaveBeenLastCalledWith(host, "daemon-1", true));
    await vi.waitFor(() => expect(tmuxSize).toHaveBeenLastCalledWith(host, "tmux-1", true));
    expect(tmuxSize.mock.calls.map(([, key]) => key)).not.toContain("daemon-1");
    expect(moshi.setClientSize.mock.calls.map(([, key]) => key)).not.toContain("tmux-1");
    expect([...tmuxSize.mock.calls, ...moshi.setClientSize.mock.calls].map(([, key]) => key)).not.toContain("ssh-1");
    await electron.handlers.get(ipcChannels.terminalClose)?.(event, { connectionId: "daemon-1" });
    await vi.waitFor(() => expect(moshi.forgetClient).toHaveBeenCalledWith(host, "daemon-1"));
    expect(tmuxForget).not.toHaveBeenCalled();
    cleanup();
  });

  it.each([
    ["daemon-disconnected", 255, false, {}],
    ["route-changed", 255, false, {}],
    ["rpc-timeout", 255, false, {}],
    ["process-exit", 255, false, { exitCode: 255 }],
    ["process-exit", 0, false, { exitCode: 0 }],
    ["process-exit", 0, true, { exitStatusUnknown: true }],
  ] as const)(
    "delivers %s (code %i, unknown %s) to both live and pending terminal views", async (reason, exitCode, exitStatusUnknown, status) => {
      const owner = renderer(), pending = renderer(2);
      const connectionId = "daemon-session";
      let exit!: Parameters<TerminalManager["onExit"]>[0];
      const values = dependencies({
        open: vi.fn().mockResolvedValue({ connectionId, transport: "daemon" }),
        ready: vi.fn(),
        onExit: (listener) => { exit = listener; return () => undefined; },
      });
      values.sessionBackends = new SessionBackends([new TmuxBackend({ run: vi.fn() } as never)]);
      const dispose = registerIpcHandlers(values);
      const invoke = (channel: string, event: unknown, payload: unknown) => electron.handlers.get(channel)!(event, payload);
      try {
        const first = await invoke(ipcChannels.terminalOpen, owner, { viewNonce: "view", columns: 80, rows: 24 });
        const second = await invoke(ipcChannels.terminalSubscribe, pending, { connectionId });
        await invoke(ipcChannels.terminalReady, owner, first);
        exit({ connectionId, exitCode, exitStatusUnknown, transport: "daemon", reason });
        expect(owner.sender.send).toHaveBeenCalledWith(ipcChannels.terminalExit, { connectionId, reason, ...status });
        expect(pending.sender.send).not.toHaveBeenCalled();
        await invoke(ipcChannels.terminalReady, pending, second);
        expect(pending.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalExit, { connectionId, reason, ...status });
      } finally {
        dispose();
      }
    },
  );

  it("holds the first output for the owner's ready and sends mirror, shell, reset and exit only to ready subscribers", async () => {
    const owner = renderer();
    const other = renderer(2);
    const viewer = renderer(3);
    electron.windows.push({ setBackgroundColor: vi.fn(), isDestroyed: () => false, webContents: other.sender } as never);
    const connectionId = "attached";
    let data!: (chunk: TerminalChunk) => void;
    let exit!: Parameters<TerminalManager["onExit"]>[0];
    const ready = vi.fn(() => data({ connectionId, data: "first\x1b]7;file://host/first\x07" }));
    const dispose = registerIpcHandlers(dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }),
      ready,
      onData: (listener) => { data = listener; return () => undefined; },
      onExit: (listener) => { exit = listener; return () => undefined; },
    }));
    const invoke = (channel: string, event: unknown, payload: unknown) => electron.handlers.get(channel)!(event, payload);
    try {
      const subscription = await invoke(ipcChannels.terminalOpen, owner, { viewNonce: "view", columns: 80, rows: 24 }) as TerminalSubscription;
      expect(subscription).toMatchObject({ connectionId, generation: expect.any(Number), transport: "ssh" });
      const second = invoke(ipcChannels.terminalSubscribe, viewer, { connectionId }) as TerminalSubscription;
      await expect(invoke(ipcChannels.terminalReady, other, subscription)).rejects.toThrow("Unknown terminal connection");
      await expect(invoke(ipcChannels.terminalReady, owner, { connectionId })).rejects.toThrow("Stale terminal subscription");
      await expect(invoke(ipcChannels.terminalReady, owner, second)).rejects.toThrow("Stale terminal subscription");
      expect(ready).not.toHaveBeenCalled();
      expect(owner.sender.send).not.toHaveBeenCalled();
      await invoke(ipcChannels.terminalReady, owner, subscription);
      await vi.waitFor(() => {
        expect(owner.sender.send).toHaveBeenCalledWith(ipcChannels.terminalData, expect.objectContaining({ data: expect.stringContaining("first") }));
        expect(owner.sender.send).toHaveBeenCalledWith(ipcChannels.terminalShellEvent, { connectionId, kind: "cwd", path: "/first" });
      });
      expect(viewer.sender.send).not.toHaveBeenCalled();
      const restore = invoke(ipcChannels.terminalReady, viewer, second);
      data({ connectionId, data: "after cut" });
      await restore;
      await vi.waitFor(() => expect(viewer.sender.send.mock.calls.filter(([channel]) => channel === ipcChannels.terminalData)).toEqual([
        [ipcChannels.terminalData, expect.objectContaining({ reset: true, data: expect.stringContaining("first") })],
        [ipcChannels.terminalData, expect.objectContaining({ data: "after cut" })],
      ]));
      expect(owner.sender.send).not.toHaveBeenCalledWith(ipcChannels.terminalData, expect.objectContaining({ reset: true }));
      expect(ready).toHaveBeenCalledOnce();

      data({ connectionId, data: "reset", reset: true });
      const reset = expect.objectContaining({ connectionId, data: "reset", reset: true, restoreLayer: "full", outputSeq: expect.any(Number) });
      expect(owner.sender.send).toHaveBeenCalledWith(ipcChannels.terminalData, reset);
      expect(viewer.sender.send).toHaveBeenCalledWith(ipcChannels.terminalData, reset);
      viewer.destroy();
      data({ connectionId, data: "before exit" });
      exit({ connectionId, exitCode: 0, transport: "ssh" });
      expect(owner.sender.send.mock.calls.slice(-2)).toEqual([
        [ipcChannels.terminalData, expect.objectContaining({ data: "before exit" })],
        [ipcChannels.terminalExit, connectionId],
      ]);
      expect(viewer.sender.send).not.toHaveBeenCalledWith(ipcChannels.terminalExit, connectionId);
      expect(other.sender.send).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("batches IPC output, fast-dispatches a synchronous echo and restores a silent parked daemon", async () => {
    vi.useFakeTimers();
    vi.stubEnv("MOSHI_DISABLE_FASTPATH", "0");
    const owner = renderer();
    const connectionId = "paused-authority";
    const setOutputPaused = vi.fn();
    let data!: (chunk: TerminalChunk) => void;
    const authority: AuthorityScreen = {
      setOutputPaused,
      captureViewport: async (_layered, cut) => {
        cut();
        return { snapshot: {
          snapshotAnsi: "updated while parked", scrollbackAnsi: "", rehydrateSequences: "",
          cwd: null, cols: 80, rows: 24, scrollbackLines: 0,
          modes: { bracketedPaste: false, applicationCursor: false, mouseTracking: false, alternateScreen: false },
        } };
      },
      onShellEvent: () => () => undefined, getModes: vi.fn(), readScreenText: vi.fn(), readHistoryPage: vi.fn(),
    };
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "daemon" }),
      ready: vi.fn(), setPaused: vi.fn(), authorityScreen: () => authority,
      write: (_id, text) => data({ connectionId, data: text }),
      onData: (listener) => { data = listener; return () => undefined; },
    });
    values.sessionBackends = new SessionBackends([new TmuxBackend({ run: vi.fn() } as never)]);
    const dispose = registerIpcHandlers(values);
    const invoke = (channel: string, payload: unknown) => electron.handlers.get(channel)!(owner, payload);
    try {
      const subscription = await invoke(ipcChannels.terminalOpen, { columns: 80, rows: 24 }) as TerminalSubscription;
      await invoke(ipcChannels.terminalReady, subscription);
      for (let i = 0; i < 6; i++) {
        data({ connectionId, data: String(i) });
        vi.advanceTimersByTime(1);
      }
      expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalData,
        expect.objectContaining({ data: "012345", outputSeq: 6, ack: { chars: 6, epoch: 0 } }));
      electron.listeners.get(ipcChannels.terminalWrite)!(owner, { connectionId, data: "x" });
      vi.advanceTimersByTime(0);
      expect(owner.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalData,
        expect.objectContaining({ data: "x", outputSeq: 7 }));
      invoke(ipcChannels.terminalPark, subscription);
      expect(setOutputPaused).toHaveBeenLastCalledWith(true);
      expect(await invoke(ipcChannels.terminalRestore, subscription)).toBe(true);
      expect(setOutputPaused).toHaveBeenLastCalledWith(false);
      expect(owner.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalData,
        expect.objectContaining({ reset: true, outputSeq: 7, data: expect.stringContaining("updated while parked") }));
    } finally {
      dispose();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });

  it("stops hidden-window output and only restores automatically parked subscriptions", async () => {
    const owner = renderer();
    let data!: (chunk: TerminalChunk) => void;
    const connectionId = "window-visibility";
    const dispose = registerIpcHandlers(dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }), ready: vi.fn(),
      onData: (listener) => { data = listener; return () => undefined; },
    }));
    const invoke = (channel: string, payload: unknown) => electron.handlers.get(channel)!(owner, payload);
    const visibility = (visible: boolean) => electron.listeners.get(ipcChannels.terminalFront)!(owner, {
      connectionIds: [connectionId], focused: visible, visible,
    });
    try {
      const subscription = await invoke(ipcChannels.terminalOpen, { columns: 80, rows: 24 }) as TerminalSubscription;
      await invoke(ipcChannels.terminalReady, subscription);
      visibility(false);
      data({ connectionId, data: "hidden" });
      expect(owner.sender.send).not.toHaveBeenCalled();
      visibility(true);
      await vi.waitFor(() => expect(owner.sender.send).toHaveBeenCalledWith(ipcChannels.terminalData,
        expect.objectContaining({ reset: true, outputSeq: 6, data: expect.stringContaining("hidden") })));
      visibility(false);
      invoke(ipcChannels.terminalPark, subscription);
      data({ connectionId, data: "parked" });
      visibility(true);
      expect(await invoke(ipcChannels.terminalRestore, subscription)).toBe(true);
      expect(owner.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalData, expect.objectContaining({ outputSeq: 12 }));
      visibility(false);
      data({ connectionId, data: "again" });
      expect(await invoke(ipcChannels.terminalRestore, { ...subscription, redraw: true })).toBe(true);
      expect(owner.sender.send).toHaveBeenLastCalledWith(ipcChannels.terminalData, expect.objectContaining({ reset: true, outputSeq: 17 }));
      owner.sender.send.mockClear();
      data({ connectionId, data: "tail" });
      expect(owner.sender.send).not.toHaveBeenCalled();
      invoke(ipcChannels.terminalPark, { ...subscription, generation: -1 });
      visibility(true);
      await vi.waitFor(() => expect(owner.sender.send).toHaveBeenCalledWith(ipcChannels.terminalData,
        expect.objectContaining({ reset: true, outputSeq: 21, data: expect.stringContaining("tail") })));
    } finally { dispose(); }
  });

  it("pages a parked terminal's immutable history only for subscribers and resumes at the exact output offset", async () => {
    const owner = renderer();
    const outsider = renderer(2);
    const pending = renderer(3);
    const connectionId = "layered";
    const commands = new Map<string, (value: unknown) => unknown>();
    let data!: (chunk: TerminalChunk) => void;
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }), ready: vi.fn(),
      onData: (listener) => { data = listener; return () => undefined; },
    });
    values.commandRegistry = commands;
    const dispose = registerIpcHandlers(values);
    const invoke = (channel: string, payload: unknown, event = owner) => electron.handlers.get(channel)!(event, payload);
    const delivered = () => owner.sender.send.mock.calls.filter(([channel]) => channel === ipcChannels.terminalData)
      .map(([, chunk]) => chunk as TerminalChunk);
    try {
      const subscription = await invoke(ipcChannels.terminalOpen, { viewNonce: "view", columns: 80, rows: 24 });
      await invoke(ipcChannels.terminalReady, subscription);
      expect(await invoke(ipcChannels.terminalRestore, subscription)).toBe(false);
      invoke(ipcChannels.terminalPark, subscription);
      expect(await invoke(ipcChannels.terminalRestore, subscription)).toBe(true);
      expect(delivered()).toEqual([]);
      const first = "live\r\n";
      data({ connectionId, data: first });
      invoke(ipcChannels.terminalPark, subscription);
      const hidden = Array.from({ length: 400 }, (_, line) => `history ${line}\r\n`).join("");
      data({ connectionId, data: hidden });
      invoke(ipcChannels.terminalPark, subscription);
      expect(delivered().map((chunk) => chunk.data)).toEqual([first]);
      const restore = invoke(ipcChannels.terminalRestore, subscription);
      const after = "新🙂".repeat(12_000);
      data({ connectionId, data: after });
      data({ connectionId, data: " final" });
      expect(await restore).toBe(true);
      await vi.waitFor(() => expect(delivered().slice(2).map((chunk) => chunk.data).join("")).toBe(after + " final"));
      const [, snapshot, ...live] = delivered();
      expect(snapshot).toMatchObject({ restoreLayer: "viewport", hasOlderHistory: true, outputSeq: first.length + hidden.length });
      expect(live.length).toBeGreaterThan(1);
      let seq = snapshot.outputSeq!;
      for (const { data, outputSeq } of live) {
        seq += data.length;
        expect(outputSeq).toBe(seq);
      }

      const request = { connectionId, snapshotId: snapshot.snapshotId, lines: 2 };
      const page = invoke(ipcChannels.terminalHistoryPage, request) as { nextCursor: string };
      expect(page).toMatchObject({ lines: ["history 49", "history 50"], startLine: 50, done: false });
      expect(invoke(ipcChannels.terminalHistoryPage, { ...request, cursor: page.nextCursor, lines: 1000 }))
        .toMatchObject({ lines: ["live", ...Array.from({ length: 49 }, (_, i) => `history ${i}`)], startLine: 0, done: true });
      expect(() => invoke(ipcChannels.terminalHistoryPage, request, outsider)).toThrow("Unknown terminal connection");
      invoke(ipcChannels.terminalSubscribe, { connectionId }, pending);
      expect(() => invoke(ipcChannels.terminalHistoryPage, request, pending)).toThrow("Unknown terminal connection");
      expect(commands.has(ipcChannels.terminalHistoryPage)).toBe(false);

      data({ connectionId, data: "fresh", reset: true });
      expect(invoke(ipcChannels.terminalHistoryPage, request)).toMatchObject({ staleSnapshot: true });
      invoke(ipcChannels.terminalUnsubscribe, subscription);
      expect(() => invoke(ipcChannels.terminalHistoryPage, request)).toThrow("Unknown terminal connection");
    } finally {
      dispose();
    }
  });

  it("drops subscriptions on document reset and keeps the generation on same-document navigation", async () => {
    const owner = renderer();
    const connectionId = "attached";
    let data!: (chunk: TerminalChunk) => void;
    const dispose = registerIpcHandlers(dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }),
      ready: vi.fn(),
      onData: (listener) => { data = listener; return () => undefined; },
    }));
    const invoke = (channel: string, payload: unknown) => electron.handlers.get(channel)!(owner, payload);
    try {
      const first = await invoke(ipcChannels.terminalOpen, { columns: 80, rows: 24 }) as TerminalSubscription;
      await invoke(ipcChannels.terminalReady, { connectionId });
      owner.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
      data({ connectionId, data: "kept" });
      await vi.waitFor(() => expect(owner.sender.send).toHaveBeenCalledOnce());
      owner.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      const next = invoke(ipcChannels.terminalSubscribe, { connectionId }) as TerminalSubscription;
      expect(next.generation).not.toBe(first.generation);
      invoke(ipcChannels.terminalUnsubscribe, first);
      await invoke(ipcChannels.terminalReady, next);
      expect(owner.sender.send).toHaveBeenCalledTimes(2);
      owner.sender.emit("render-process-gone");
      data({ connectionId, data: "dropped" });
      await expect(invoke(ipcChannels.terminalReady, next)).rejects.toThrow("Unknown terminal connection");
      expect(owner.sender.send).toHaveBeenCalledTimes(2);
    } finally {
      dispose();
    }
  });

  it("uses a single ordered terminal transport per subscriber and falls back after a port closes", async () => {
    const owner = renderer();
    let emit!: Parameters<TerminalManager["onData"]>[0];
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId: "live", transport: "ssh" }),
      ready: vi.fn(), setPaused: vi.fn(),
      onData: listener => { emit = listener; return () => undefined; },
    });
    const send = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    values.trySendPort = send;
    const dispose = registerIpcHandlers(values);
    try {
      const subscription = await electron.handlers.get(ipcChannels.terminalOpen)!(owner, { columns: 80, rows: 24 });
      await electron.handlers.get(ipcChannels.terminalReady)!(owner, subscription);
      emit({ connectionId: "live", data: "a" });
      await vi.waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(owner.sender, ipcChannels.terminalData,
        expect.objectContaining({ data: "a", outputSeq: 1, ack: { epoch: 0, chars: 1 } })));
      expect(owner.sender.send).not.toHaveBeenCalled();
      emit({ connectionId: "live", data: "bb" });
      await vi.waitFor(() => expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalData,
        expect.objectContaining({ data: "bb", outputSeq: 3, ack: { epoch: 0, chars: 2 } })));
    } finally { dispose(); }
  });

  it.each(["reset", "empty reset", "remount"])("holds IPC exit for the last port snapshot (%s) and stops accepting input", async mode => {
    const owner = renderer();
    const connectionId = "last-snapshot";
    let data!: Parameters<TerminalManager["onData"]>[0];
    let exit!: Parameters<TerminalManager["onExit"]>[0];
    const write = vi.fn();
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }), ready: vi.fn(), write,
      onData: listener => { data = listener; return () => undefined; },
      onExit: listener => { exit = listener; return () => undefined; },
    });
    const port = vi.fn().mockReturnValue(true);
    values.trySendPort = port;
    const dispose = registerIpcHandlers(values);
    try {
      const subscription = await electron.handlers.get(ipcChannels.terminalOpen)!(owner, { columns: 80, rows: 24 }) as TerminalSubscription;
      await electron.handlers.get(ipcChannels.terminalReady)!(owner, subscription);
      data({ connectionId, data: "before" });
      if (mode === "remount") {
        await electron.handlers.get(ipcChannels.terminalPark)!(owner, subscription);
        await electron.handlers.get(ipcChannels.terminalRestore)!(owner, { ...subscription, redraw: true });
      } else data({ connectionId, data: mode === "reset" ? "final" : "", reset: true });
      exit({ connectionId, exitCode: 0, transport: "ssh" });
      expect(port).toHaveBeenCalledTimes(2);
      const first = port.mock.calls[0][2] as TerminalChunk;
      const last = port.mock.calls[1][2] as TerminalChunk;
      expect(last.reset).toBe(true);
      expect(last.ack!.epoch).toBeGreaterThan(first.ack!.epoch);
      expect(last.ack!.chars).toBeGreaterThan(0);
      electron.listeners.get(ipcChannels.terminalWrite)!(owner, { connectionId, data: "late" });
      expect(write).not.toHaveBeenCalled();
      const ack = electron.listeners.get(ipcChannels.terminalAck)!;
      ack(owner, { connectionId, ...first.ack });
      expect(owner.sender.send).not.toHaveBeenCalled();
      ack(owner, { connectionId, ...last.ack });
      expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalExit, connectionId);
    } finally { dispose(); }
  });

  it.each(["ack", "port lost", "navigation"])("keeps exit on IPC after the last port frame (%s)", async mode => {
    vi.useFakeTimers();
    const owner = renderer();
    const connectionId = "last-frame";
    let data!: Parameters<TerminalManager["onData"]>[0];
    let exit!: Parameters<TerminalManager["onExit"]>[0];
    const values = dependencies({
      open: vi.fn().mockResolvedValue({ connectionId, transport: "ssh" }), ready: vi.fn(),
      onData: listener => { data = listener; return () => undefined; },
      onExit: listener => { exit = listener; return () => undefined; },
    });
    // A closing port may accept a post without ever delivering the frame.
    const port = vi.fn().mockReturnValue(true);
    values.trySendPort = port;
    const dispose = registerIpcHandlers(values);
    try {
      const subscription = await electron.handlers.get(ipcChannels.terminalOpen)!(owner, { columns: 80, rows: 24 });
      await electron.handlers.get(ipcChannels.terminalReady)!(owner, subscription);
      data({ connectionId, data: "done" });
      exit({ connectionId, exitCode: 0, transport: "ssh" });
      expect(port).toHaveBeenCalledExactlyOnceWith(owner.sender, ipcChannels.terminalData,
        expect.objectContaining({ data: "done", ack: { chars: 4, epoch: 0 } }));
      const ack = electron.listeners.get(ipcChannels.terminalAck)!;
      ack(owner, { connectionId, chars: 4, epoch: 1 });
      ack(owner, { connectionId, chars: 3, epoch: 0 });
      expect(owner.sender.send).not.toHaveBeenCalled();
      if (mode === "ack") {
        ack(owner, { connectionId, chars: 1, epoch: 0 });
        expect(owner.sender.send).toHaveBeenCalledOnce();
      } else if (mode === "navigation") {
        owner.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      }
      vi.advanceTimersByTime(1_000);
      if (mode === "navigation") expect(owner.sender.send).not.toHaveBeenCalled();
      else if (mode === "port lost") expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalExit,
        { connectionId, reason: "process-exit", outputGap: "ack-timeout" });
      else expect(owner.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalExit, connectionId);
    } finally { dispose(); vi.useRealTimers(); }
  });

  it("keeps delivering full snapshots when the current preload cannot ACK a requested delta", async () => {
    const app = renderer();
    const values = dependencies();
    let revision = 0;
    let emit!: (snapshot: AppSnapshot) => void;
    const snapshot: AppSnapshot = { hosts: [], tasks: [], stages: [], language: "en" };
    values.coordinator = { get businessRevision() { return revision; }, getSnapshot: () => snapshot,
      subscribe(listener: typeof emit) { emit = listener; return () => undefined; } } as unknown as IpcDependencies["coordinator"];
    const dispose = registerIpcHandlers(values);
    try {
      const get = electron.handlers.get(ipcChannels.snapshotGet)!;
      get(app, { subscribe: true });
      expect(get(app, { subscribe: true, delta: true })).toBe(snapshot);
      for (const language of ["zh-CN", "en"] as const) {
        revision++;
        emit({ ...snapshot, language });
        await Promise.resolve();
        expect(app.sender.send).toHaveBeenNthCalledWith(revision, ipcChannels.snapshotChanged, { ...snapshot, language });
      }
    } finally { dispose(); }
  });

  it("negotiates domain deltas, collapses bursts, and only advances a slow window after its ACK", async () => {
    const app = renderer();
    const legacy = renderer(2);
    const values = dependencies();
    values.supportsSnapshotDeltas = contents => contents.id === app.sender.id;
    const host = { host: { id: "h" }, sessions: [], runtimeState: "online" } as unknown as AppSnapshot["hosts"][number];
    let snapshot: AppSnapshot = { hosts: [host], tasks: [], stages: [], language: "en" };
    let emit!: (snapshot: AppSnapshot) => void;
    let revision = 0;
    values.coordinator = { get businessRevision() { return revision; }, getSnapshot: () => snapshot,
      subscribe(listener: typeof emit) { emit = listener; return () => undefined; } } as unknown as IpcDependencies["coordinator"];
    const dispose = registerIpcHandlers(values);
    try {
      const get = electron.handlers.get(ipcChannels.snapshotGet)!;
      const delta = { subscribe: true, delta: true };
      expect(get(app, delta)).toEqual({ snapshot, revision: 0 });
      expect(get(legacy, { subscribe: true })).toBe(snapshot);
      const changed = { ...host, notice: "connecting" };
      revision++;
      emit(snapshot = { ...snapshot, hosts: [changed] });
      revision++;
      emit(snapshot = { ...snapshot, language: "zh-CN" });
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenCalledExactlyOnceWith("snapshot:delta",
        { baseRevision: 0, revision: 2, hosts: { changed: [changed] }, language: "zh-CN" });
      expect(legacy.sender.send).toHaveBeenCalledExactlyOnceWith(ipcChannels.snapshotChanged, snapshot);
      revision++;
      emit({ ...snapshot, language: "en" });
      await Promise.resolve();
      revision++;
      emit(snapshot = { ...snapshot, hosts: [] });
      const ack = electron.listeners.get("snapshot:ack")!;
      ack(legacy, 2);
      ack(app, 1);
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenCalledOnce();
      ack(app, 2);
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenLastCalledWith("snapshot:delta",
        { baseRevision: 2, revision: 4, hosts: { changed: [], ids: [] } });
      expect(get(app, delta)).toEqual({ snapshot, revision: 4 });
      emit(snapshot);
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenCalledTimes(2);
      revision++;
      emit({ ...snapshot, language: "en" });
      app.destroy();
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenCalledTimes(2);
    } finally { dispose(); }
  });

  it("only pushes root snapshots to the current App document that opted in", async () => {
    const app = renderer();
    const other = renderer(2);
    const values = dependencies();
    const snapshot: AppSnapshot = { hosts: [], tasks: [], stages: [], language: "zh-CN" };
    let emit!: (snapshot: AppSnapshot) => void;
    const subscribe = vi.fn((listener: typeof emit) => { emit = listener; return () => undefined; });
    let revision = 0;
    values.coordinator = { get businessRevision() { return revision; }, getSnapshot: () => snapshot, subscribe } as unknown as IpcDependencies["coordinator"];
    const dispose = registerIpcHandlers(values);
    try {
      const getSnapshot = electron.handlers.get(ipcChannels.snapshotGet)!;
      expect(getSnapshot(app, { subscribe: true })).toBe(snapshot);
      expect(getSnapshot(other)).toBe(snapshot);
      expect(subscribe).toHaveBeenCalledWith(expect.any(Function), { businessOnly: true });
      emit(snapshot);
      await Promise.resolve();
      expect(app.sender.send).not.toHaveBeenCalled();
      revision++;
      emit(snapshot);
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenCalledWith(ipcChannels.snapshotChanged, snapshot);
      expect(other.sender.send).not.toHaveBeenCalled();
      app.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      revision++;
      emit(snapshot);
      await Promise.resolve();
      expect(app.sender.send).toHaveBeenCalledOnce();
    } finally {
      dispose();
    }
  });

  it("closes an open that completed after the requesting document was replaced", async () => {
    const owner = renderer();
    const result = deferred<{ connectionId: string; transport: "ssh" }>();
    const close = vi.fn().mockReturnValue(true);
    const dispose = registerIpcHandlers(dependencies({ open: () => result.promise, close }));
    try {
      const pending = electron.handlers.get(ipcChannels.terminalOpen)!(owner, { viewNonce: "old", columns: 80, rows: 24 });
      owner.sender.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false });
      result.resolve({ connectionId: "late", transport: "ssh" });
      await expect(pending).resolves.toEqual({ status: "retry" });
      expect(close).toHaveBeenCalledWith("late");
      expect(() => electron.handlers.get(ipcChannels.terminalSubscribe)!(owner, { connectionId: "late" })).toThrow("Unknown terminal connection");
    } finally {
      dispose();
    }
  });

  it("uses one-way listeners for terminal writes and resizes", () => {
    const write = vi.fn();
    const resize = vi.fn();
    const cleanup = registerIpcHandlers(dependencies({ write, resize }));
    const event = { sender: { send: vi.fn() } };

    electron.listeners.get(ipcChannels.terminalWrite)?.(event, {
      connectionId: "connection-1",
      data: "hello",
    });
    electron.listeners.get(ipcChannels.terminalResize)?.(event, {
      connectionId: "connection-1",
      columns: 120,
      rows: 40,
    });

    expect(write).toHaveBeenCalledWith("connection-1", "hello");
    expect(resize).toHaveBeenCalledWith("connection-1", 120, 40);
    expect(electron.handlers.has(ipcChannels.terminalWrite)).toBe(false);
    expect(electron.handlers.has(ipcChannels.terminalResize)).toBe(false);

    cleanup();
    expect(electron.listeners.has(ipcChannels.terminalWrite)).toBe(false);
    expect(electron.listeners.has(ipcChannels.terminalResize)).toBe(false);
  });

  it("passes a terminal's binary input on as binary, and nothing else as binary", () => {
    const write = vi.fn();
    registerIpcHandlers(dependencies({ write }));
    const event = { sender: { send: vi.fn() } };

    electron.listeners.get(ipcChannels.terminalWrite)?.(event, { connectionId: "connection-1", data: "\x1b[M`\x99#", binary: true });
    electron.listeners.get(ipcChannels.terminalWrite)?.(event, { connectionId: "connection-1", data: "x", binary: "yes" });

    expect(write.mock.calls).toEqual([
      ["connection-1", "\x1b[M`\x99#", { binary: true }],
      ["connection-1", "x"],
    ]);
  });

  it("reports a failed one-way terminal command back to its renderer", () => {
    const failure = new Error("Unknown terminal connection: connection-1");
    const send = vi.fn();
    registerIpcHandlers(
      dependencies({
        write: () => {
          throw failure;
        },
      }),
    );

    electron.listeners.get(ipcChannels.terminalWrite)?.(
      { sender: { send } },
      { connectionId: "connection-1", data: "hello" },
    );

    expect(send).toHaveBeenCalledWith(ipcChannels.terminalError, {
      connectionId: "connection-1",
      message: failure.message,
    });
  });
});

describe("saving a host's session keeper", () => {
  it("stores the daemon or tmux for any host, and nothing invalid", () => {
    const mac = { address: "127.0.0.1", sshPort: 22, username: "me" };
    expect(sessionKeeperField("daemon", mac, "me")).toEqual({ sessionKeeper: "daemon" });
    // A remote host gets the daemon deployed over ssh.
    expect(sessionKeeperField("daemon", { ...mac, address: "10.0.0.5" }, "me")).toEqual({ sessionKeeper: "daemon" });
    expect(sessionKeeperField("daemon", { ...mac, sshPort: 2222 }, "me")).toEqual({ sessionKeeper: "daemon" });
    expect(sessionKeeperField("tmux", { ...mac, address: "10.0.0.5" }, "me")).toEqual({ sessionKeeper: "tmux" });
    expect(sessionKeeperField("screen", mac, "me")).toEqual({});
    expect(sessionKeeperField(undefined, mac, "me")).toEqual({});
  });
});

it("keeps terminal management and keyboard probes desktop-only", () => {
  const commands = new Map<string, (value: unknown) => unknown>();
  const values = dependencies(); values.commandRegistry = commands;
  const dispose = registerIpcHandlers(values);
  for (const channel of ["terminal-settings:sessions-list", "terminal-settings:sessions-action", "terminal-settings:option-auto"]) {
    expect(electron.handlers.has(channel)).toBe(true);
    expect(commands.has(channel)).toBe(false);
  }
  dispose();
});

describe("additional IPC flows", () => {
  let dispose: (() => void) | undefined;
  const register = (values = dependencies()) => { dispose = registerIpcHandlers(values); };
  const invoke = (channel: string, value?: unknown, event: object = {}) => electron.handlers.get(channel)!(event, value);

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
  });

  it("validates locale and clamps zoom to Electron's supported UI settings", () => {
    const values = dependencies();
    const setLanguage = vi.fn().mockReturnValue({ language: "en" });
    values.coordinator.setLanguage = setLanguage;
    register(values);
    expect(() => invoke(ipcChannels.languageSet, "fr")).toThrow("Unsupported language");
    expect(setLanguage).not.toHaveBeenCalled();
    expect(invoke(ipcChannels.languageSet, "en")).toEqual({ language: "en" });

    const sender = { getZoomFactor: () => 1.126, setZoomFactor: vi.fn() };
    expect(invoke(appearanceChannels.uiZoomGet, undefined, { sender })).toEqual({ zoomPercent: 113 });
    expect(invoke(appearanceChannels.uiZoomGet)).toEqual({ zoomPercent: 100 });
    for (const [input, expected] of [[74, 75], [150.9, 150], [112.6, 113], [Infinity, 100]]) {
      expect(invoke(appearanceChannels.uiZoomSet, { zoomPercent: input }, { sender })).toEqual({ zoomPercent: expected });
      expect(sender.setZoomFactor).toHaveBeenLastCalledWith(expected! / 100);
    }
  });

  it.each(["darwin", "linux"])("aligns only the macOS main window buttons on zoom restore and changes (%s)", (platform) => {
    const sender = { setZoomFactor: vi.fn() };
    const main = { webContents: sender, isDestroyed: () => false, setWindowButtonPosition: vi.fn() };
    register({ ...dependencies(), getMainWindow: () => main as unknown as Electron.BrowserWindow });
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    try {
      for (const [zoomPercent, factor, y] of [[125, 1.25, 23], [100, 1, 17], [60, 0.75, 11], [170, 1.5, 24]]) {
        invoke(appearanceChannels.uiZoomSet, { zoomPercent }, { sender });
        expect(sender.setZoomFactor).toHaveBeenLastCalledWith(factor);
        if (platform === "darwin") expect(main.setWindowButtonPosition).toHaveBeenLastCalledWith({ x: 14, y });
        else expect(main.setWindowButtonPosition).not.toHaveBeenCalled();
      }
      main.setWindowButtonPosition.mockClear();
      invoke(appearanceChannels.uiZoomSet, { zoomPercent: 110 }, { sender: { setZoomFactor: vi.fn() } });
      expect(main.setWindowButtonPosition).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("notifies the language callback after applying a supported language", () => {
    const values = dependencies();
    const snapshot = { tasks: [], stages: [], hosts: [] };
    const setLanguage = vi.fn<IpcDependencies["coordinator"]["setLanguage"]>((language) => ({ ...snapshot, language }));
    const onLanguageChanged = vi.fn();
    values.coordinator.setLanguage = setLanguage;
    register({ ...values, onLanguageChanged });

    for (const invalid of [undefined, null, "fr", { language: "en" }]) {
      expect(() => invoke(ipcChannels.languageSet, invalid)).toThrow("Unsupported language");
    }
    expect(setLanguage).not.toHaveBeenCalled();
    expect(onLanguageChanged).not.toHaveBeenCalled();
    expect(invoke(ipcChannels.languageSet, "zh-CN")).toEqual({ ...snapshot, language: "zh-CN" });
    expect(onLanguageChanged).toHaveBeenCalledExactlyOnceWith("zh-CN");
    expect(setLanguage).toHaveBeenCalledBefore(onLanguageChanged);
    expect(invoke(ipcChannels.languageSet, "en")).toEqual({ ...snapshot, language: "en" });
    expect(onLanguageChanged).toHaveBeenLastCalledWith("en");
  });

  it("imports the discovered terminal config or uses the file picker without reading a cancelled selection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-terminal-config-ipc-"));
    try {
      const ghostty = join(dir, "config");
      const kitty = join(dir, "kitty.conf");
      await writeFile(ghostty, "font-size = 18\n");
      await writeFile(kitty, "cursor_shape beam\n");
      vi.mocked(findDefaultConfigPath).mockResolvedValueOnce(ghostty).mockResolvedValue(undefined);
      const values = dependencies();
      register(values);
      await expect(invoke(appearanceChannels.terminalConfigImport, { format: "unknown" })).rejects.toThrow("Unsupported terminal config format");
      expect(findDefaultConfigPath).not.toHaveBeenCalled();
      await expect(invoke(appearanceChannels.terminalConfigImport, { format: "ghostty" }))
        .resolves.toMatchObject({ ok: true, sourcePath: ghostty, fontSize: 18 });
      expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: true, filePaths: [join(dir, "ignored")] })
        .mockResolvedValueOnce({ canceled: false, filePaths: [kitty] });
      await expect(invoke(appearanceChannels.terminalConfigImport, { format: "kitty" })).resolves.toEqual({ ok: false, cancelled: true });
      await expect(invoke(appearanceChannels.terminalConfigImport, { format: "kitty" }))
        .resolves.toMatchObject({ ok: true, sourcePath: kitty, cursorStyle: "bar" });
      expect(electron.dialog.showOpenDialog).toHaveBeenLastCalledWith(expect.objectContaining({ properties: ["openFile", "showHiddenFiles"] }));
    } finally {
      vi.mocked(findDefaultConfigPath).mockReset();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("prefers discovered Warp themes, filters invalid selected YAML, and distinguishes an empty result from cancellation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "moshi-terminal-theme-ipc-"));
    try {
      const valid = join(dir, "Night.yml");
      const invalid = join(dir, "empty.yaml");
      await writeFile(valid, "background: '#123'\n");
      await writeFile(invalid, "name: Empty\n");
      const theme = { id: "custom-night", name: "Night", mode: "dark" as const, colors: { background: "#112233" } };
      vi.mocked(readWarpThemesFromDefaultDir).mockResolvedValueOnce([theme]).mockResolvedValue([]);
      register();
      const importTheme = (source: string) => invoke(appearanceChannels.terminalThemeImport, { source });
      await expect(importTheme("toml")).rejects.toThrow("Unsupported terminal theme source");
      await expect(importTheme("warp")).resolves.toEqual({ ok: true, themes: [theme] });
      expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
      electron.dialog.showOpenDialog.mockResolvedValueOnce({ canceled: false, filePaths: [] })
        .mockResolvedValueOnce({ canceled: false, filePaths: [invalid] })
        .mockResolvedValueOnce({ canceled: false, filePaths: [invalid, valid] });
      await expect(importTheme("warp")).resolves.toEqual({ ok: false, cancelled: true });
      await expect(importTheme("yaml")).resolves.toMatchObject({ ok: false, error: expect.stringContaining("不包含有效") });
      await expect(importTheme("yaml")).resolves.toEqual({ ok: true, themes: [theme] });
    } finally {
      vi.mocked(readWarpThemesFromDefaultDir).mockReset();
      await rm(dir, { recursive: true, force: true });
    }
  });

  function taskDependencies() {
    const values = dependencies();
    const snapshot = { hosts: [{ sessions: [{ id: "session" }] }] } as AppSnapshot;
    const stages = [{ id: "plan" }, { id: "custom" }, { id: unclassifiedTaskStage }];
    const board = { list: vi.fn().mockResolvedValue(stages), create: vi.fn(), move: vi.fn(), remove: vi.fn() };
    const tasks = {
      create: vi.fn(), move: vi.fn(), update: vi.fn(), remove: vi.fn(), linkSession: vi.fn(), unlinkSession: vi.fn(), moveStageTasks: vi.fn(),
      createOnce: vi.fn(async (_task: unknown, _operationKey: string, validate: () => Promise<void>) => {
        await validate();
        return "task";
      }),
      edit: vi.fn(async (_id: string, _revision: string, _task: unknown, validate: () => Promise<void>) => {
        await validate();
        return { id: "task" };
      }),
    };
    const reloadTasks = vi.fn().mockResolvedValue(snapshot);
    Object.assign(values.coordinator, { getSnapshot: () => snapshot, reloadTasks, reloadStages: vi.fn().mockResolvedValue(stages) });
    values.taskStore = tasks as unknown as IpcDependencies["taskStore"];
    values.boardStageStore = board as unknown as IpcDependencies["boardStageStore"];
    values.commandRegistry = new Map();
    register(values);
    return { board, tasks, snapshot, stages, reloadTasks, commands: values.commandRegistry };
  }

  it("validates task stages and applies desktop task mutations to the requested task", async () => {
    const { tasks, snapshot } = taskDependencies();
    const input = { title: "Review", stage: "plan" };
    await expect(invoke(ipcChannels.taskCreate, { ...input, stage: "removed" })).rejects.toThrow("Task stage not found");
    await expect(invoke(ipcChannels.taskMove, { taskId: "task", stage: "removed" })).rejects.toThrow("Task stage not found");
    expect(tasks.create).not.toHaveBeenCalled();
    expect(tasks.move).not.toHaveBeenCalled();
    await expect(invoke(ipcChannels.taskCreate, input)).resolves.toBe(snapshot);
    expect(tasks.create).toHaveBeenCalledWith(input);
    await invoke(ipcChannels.taskUpdate, { taskId: " task ", update: { title: "Updated" } });
    expect(tasks.update).toHaveBeenCalledWith("task", { title: "Updated" });
    await invoke(ipcChannels.taskLinkSession, { taskId: "task", sessionId: "session" });
    await invoke(ipcChannels.taskLinkSession, { taskId: "task" });
    expect(tasks.linkSession).toHaveBeenCalledWith("task", "session");
    expect(tasks.unlinkSession).toHaveBeenCalledWith("task");
    await expect(invoke(ipcChannels.taskDelete, { taskId: "task" })).resolves.toBe(snapshot);
    expect(tasks.remove).toHaveBeenCalledWith("task");
  });

  it("revalidates mobile task saves against current stages and sessions inside the store mutation", async () => {
    const { commands, tasks, reloadTasks } = taskDependencies();
    const create = commands.get("mobile:task-create")!;
    const edit = commands.get("mobile:task-edit")!;
    expect(electron.handlers.has("mobile:task-create")).toBe(false);
    expect(electron.handlers.has("mobile:task-edit")).toBe(false);
    await expect(create({ operationKey: "device:1", task: { stage: "removed" } })).rejects.toThrow("Task stage not found");
    await expect(create({ operationKey: "device:1", task: { sessionId: "removed" } })).rejects.toThrow("关联会话已移除");
    await expect(edit({ taskId: "task", revision: "rev", task: { stage: "removed" } })).rejects.toThrow("任务列表已移除");
    await expect(edit({ taskId: "task", revision: "rev", task: { stage: "plan", sessionId: "removed" } })).rejects.toThrow("关联会话已移除");
    expect(reloadTasks).not.toHaveBeenCalled();
    const task = { title: "Review", sessionId: "session" };
    await expect(create({ operationKey: "device:1", task })).resolves.toEqual({ taskId: "task" });
    expect(tasks.createOnce).toHaveBeenLastCalledWith(task, "device:1", expect.any(Function));
    const update = { stage: "plan", sessionId: " session " };
    await expect(edit({ taskId: "task", revision: "rev", task: update })).resolves.toEqual({ taskId: "task" });
    expect(tasks.edit).toHaveBeenLastCalledWith("task", "rev", update, expect.any(Function));
    await expect(commands.get("mobile:task-read")!({ taskId: "deleted" })).resolves.toEqual({ taskId: "deleted" });
    expect(reloadTasks).toHaveBeenCalledTimes(3);
  });

  it("moves tasks to Uncategorized before deleting a board stage and protects the fallback stage", async () => {
    const { board, tasks, stages } = taskDependencies();
    await expect(invoke(ipcChannels.stageRename, { stageId: "custom", language: "fr" })).rejects.toThrow("Unsupported language");
    await expect(invoke(ipcChannels.stageDelete, { stageId: unclassifiedTaskStage })).rejects.toThrow("cannot be deleted");
    await expect(invoke(ipcChannels.stageDelete, { stageId: "removed" })).rejects.toThrow("Board stage not found");
    expect(board.remove).not.toHaveBeenCalled();
    await invoke(ipcChannels.stageCreate, { title: " Review " });
    expect(board.create).toHaveBeenCalledWith("Review");
    await invoke(ipcChannels.stageMove, { stageId: "custom", beforeStageId: "plan" });
    expect(board.move).toHaveBeenCalledWith("custom", "plan");
    await expect(invoke(ipcChannels.stageDelete, { stageId: "custom" })).resolves.toBe(stages);
    expect(tasks.moveStageTasks).toHaveBeenCalledWith("custom", unclassifiedTaskStage);
    expect(board.remove).toHaveBeenCalledExactlyOnceWith("custom");
    expect(tasks.moveStageTasks).toHaveBeenCalledBefore(board.remove);
  });

  it("clears a failed keeper creation from pending listings immediately", async () => {
    const failure = new Error("keeper unavailable");
    const host = { id: "host" };
    const keeper = new TmuxBackend({ run: vi.fn() });
    vi.spyOn(keeper, "listSessions").mockResolvedValue([{ name: "work", windows: 1, attachedClients: 0 }]);
    vi.spyOn(keeper, "createSession").mockRejectedValue(failure);
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.sessionBackends = new SessionBackends([keeper]);
    register(values);
    await expect(invoke(ipcChannels.tmuxCreate, { hostId: "host", name: "work" })).rejects.toBe(failure);
    await expect(invoke(ipcChannels.tmuxList, { hostId: "host" })).resolves.toMatchObject([{ name: "work" }]);
  });

  it("launches agy from a structured chat through the registered handoff and session handlers", async () => {
    const host = { id: "host" };
    const tmux = new TmuxBackend({ run: vi.fn() });
    vi.spyOn(tmux, "listSessions").mockResolvedValue([]);
    const create = vi.spyOn(tmux, "createSession").mockResolvedValue({ name: "app-antigravity", windows: 1, attachedClients: 0 });
    vi.spyOn(tmux, "capture").mockResolvedValue("$ ");
    const typeCommand = vi.spyOn(tmux, "typeCommand").mockResolvedValue("sent");
    vi.spyOn(tmux, "panes").mockImplementation(async () => [{
      paneId: "%3", sessionName: "app-antigravity", windowIndex: 0, paneIndex: 0, active: true, windowActive: true,
      currentCommand: typeCommand.mock.calls.length ? "agy" : "zsh", currentPath: "/srv/app", seq: 0,
    }]);
    const values = dependencies();
    values.sessionBackends = new SessionBackends([tmux]);
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.manualSessionStore = { create: vi.fn().mockResolvedValue({ id: "created" }) } as unknown as IpcDependencies["manualSessionStore"];
    Object.assign(values.coordinator, { getSnapshot: vi.fn().mockReturnValue({ hosts: [] }), reloadManualSessions: vi.fn() });
    values.structuredChats = {
      getRecord: vi.fn().mockResolvedValue({
        id: "chat", hostId: host.id, agent: "antigravity", cwd: "/srv/app", title: "A (test)", accountId: "pinned", permission: "auto",
      }),
      snapshot: vi.fn().mockResolvedValue({ snapshot: { events: [{ id: "a", text: "original request", kind: "user" }] } }),
      subscribe: () => () => undefined,
    } as unknown as IpcDependencies["structuredChats"];
    values.accountEnv = vi.fn().mockResolvedValue(undefined);
    register(values);

    const result = await invoke(handoffChannels.handoff, { source: { kind: "chat", id: "chat" }, targetMode: "terminal" });
    expect(result).toMatchObject({ sessionId: "created", targetMode: "terminal" });
    expect(result).not.toHaveProperty("launchError");
    expect(values.accountEnv).toHaveBeenCalledWith("antigravity", host, "pinned");
    expect(create.mock.calls[0]![1]).toMatchObject({ name: "app-antigravity" });
    expect(typeCommand).toHaveBeenCalledWith(host, "%3", expect.stringContaining("agy --mode auto --prompt-interactive"),
      expect.objectContaining({ agent: "antigravity", args: ["--mode", "auto"], launchId: expect.stringMatching(/^[0-9a-f]{16}$/u) }));
    expect(typeCommand.mock.calls[0]![2]).toContain("original request");
  });

  it("scopes a continued chat's pinned account credentials to its own host and applies explicit launch defaults", async () => {
    const host = { id: "host" };
    const tmux = new TmuxBackend({ run: vi.fn() });
    vi.spyOn(tmux, "listSessions").mockResolvedValue([]);
    const create = vi.spyOn(tmux, "createSession").mockResolvedValue({ name: "work", windows: 1, attachedClients: 0 });
    const values = dependencies();
    values.hostStore = { get: vi.fn().mockResolvedValue(host) } as unknown as IpcDependencies["hostStore"];
    values.sessionBackends = new SessionBackends([tmux]);
    values.manualSessionStore = { create: vi.fn().mockResolvedValue({ id: "manual:work" }) } as unknown as IpcDependencies["manualSessionStore"];
    Object.assign(values.coordinator, { getSnapshot: vi.fn().mockReturnValue({ hosts: [] }), reloadManualSessions: vi.fn() });
    const getRecord = vi.fn().mockResolvedValueOnce({ hostId: "other", agent: "claude", accountId: "secret-account" })
      .mockResolvedValueOnce({ hostId: host.id, agent: "claude", accountId: "pinned-account" })
      .mockResolvedValue({ hostId: host.id, agent: "codex" });
    values.structuredChats = { getRecord, subscribe: () => () => undefined } as unknown as IpcDependencies["structuredChats"];
    values.accountEnv = vi.fn().mockResolvedValueOnce({
      env: { CLAUDE_CONFIG_DIR: "/fixture/account", REPLACE: "account-value", UNSET: "account-value" },
      unset: ["REPLACE", "UNSET"],
    }).mockRejectedValueOnce(new Error("account missing"));
    values.agentLaunchDefaults = vi.fn().mockResolvedValue({ agents: { claude: { env: { REPLACE: "saved-value" } } } });
    register(values);
    const input = { hostId: host.id, name: "work", agent: "shell", continueChatId: "chat" };
    await expect(invoke(ipcChannels.sessionStart, input)).resolves.toMatchObject({ startedSessionId: "manual:work" });
    expect(getRecord).toHaveBeenCalledWith("chat");
    expect(values.accountEnv).not.toHaveBeenCalled();
    expect(create.mock.calls[0]![1]).not.toHaveProperty("launchEnv");

    await invoke(ipcChannels.sessionStart, input);
    expect(values.accountEnv).toHaveBeenCalledWith("claude", host, "pinned-account");
    expect(create.mock.calls[1]![1]).toMatchObject({
      launchEnv: { CLAUDE_CONFIG_DIR: "/fixture/account", REPLACE: "saved-value" },
    });
    expect(create.mock.calls[1]![1].launchEnv).not.toHaveProperty("UNSET");

    await invoke(ipcChannels.sessionStart, input);
    expect(create.mock.calls[2]![1]).not.toHaveProperty("launchEnv");
  });

  it("writes layouts, moves manual sessions, and routes agent paste only after input validation", async () => {
    const values = dependencies();
    const layoutStore = { list: vi.fn().mockResolvedValue({}), set: vi.fn() };
    const move = vi.fn();
    const snapshot = { hosts: [] };
    values.coordinator.reloadManualSessions = vi.fn().mockResolvedValue(snapshot);
    values.manualSessionStore = { move } as unknown as IpcDependencies["manualSessionStore"];
    values.terminalLayouts = layoutStore as unknown as IpcDependencies["terminalLayouts"];
    register(values);
    const layout = { direction: "horizontal" };
    await invoke(ipcChannels.terminalLayoutSet, { sessionId: " live ", layout });
    await invoke(ipcChannels.terminalLayoutSet, { sessionId: "live" });
    expect(layoutStore.set.mock.calls).toEqual([["live", layout], ["live", null]]);
    await expect(invoke(ipcChannels.sessionMove, { sessionId: "live", beforeSessionId: "other" })).resolves.toBe(snapshot);
    expect(move).toHaveBeenCalledWith("live", "other");
    const target = { hostId: "host", sessionId: "live" };
    await expect(invoke(ipcChannels.agentPaste, { ...target, text: 3 })).rejects.toThrow("没有要填入的内容");
    await expect(invoke(ipcChannels.agentPaste, { ...target, text: "hello" })).rejects.toThrow("填入会话不可用");
    values.agentPaste = vi.fn().mockResolvedValue({ pasted: true });
    await expect(invoke(ipcChannels.agentPaste, { ...target, text: "hello" })).resolves.toEqual({ pasted: true });
    expect(values.agentPaste).toHaveBeenCalledWith({ ...target, text: "hello" });
  });

  it("restores parked terminal output from its mirror and resumes streaming to active windows", async () => {
    let output: Parameters<TerminalManager["onData"]>[0] = () => undefined;
    let publishSnapshot: Parameters<IpcDependencies["coordinator"]["subscribe"]>[0] = () => undefined;
    const ready = vi.fn();
    const values = dependencies({
      onData: (listen) => { output = listen; return () => { output = () => undefined; }; },
      open: vi.fn().mockResolvedValue({ connectionId: "terminal", transport: "ssh" }),
      resize: vi.fn().mockImplementationOnce(() => { throw new Error("PTY closed"); }),
      ready,
    });
    values.coordinator.subscribe = (listen) => { publishSnapshot = listen; return () => undefined; };
    const owner = renderer();
    const send = owner.sender.send;
    const call = (channel: string, input: unknown) => invoke(channel, input, owner);
    const destroyedWindow = { send: vi.fn() };
    const active = { setBackgroundColor: vi.fn(), isDestroyed: () => false, webContents: owner.sender };
    const destroyed = { setBackgroundColor: vi.fn(), isDestroyed: () => true, webContents: destroyedWindow };
    electron.windows.push(active);
    register(values);
    const snapshot = { hosts: [], tasks: [], stages: [], language: "en" } satisfies AppSnapshot;
    values.coordinator.getSnapshot = vi.fn(() => snapshot);
    let revision = 0;
    Object.defineProperty(values.coordinator, "businessRevision", { get: () => revision });
    call(ipcChannels.snapshotGet, { subscribe: true });
    revision++;
    publishSnapshot(snapshot);
    await Promise.resolve();
    expect(send).toHaveBeenCalledWith(ipcChannels.snapshotChanged, snapshot);
    send.mockClear();
    const connection = { connectionId: "terminal" };
    await call(ipcChannels.terminalOpen, { hostId: "host", sessionId: "session", columns: 80, rows: 24 });
    await call(ipcChannels.terminalReady, connection);
    expect(ready).toHaveBeenCalledWith("terminal");

    electron.windows.push(destroyed);
    output({ ...connection, data: "live output" });
    await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(ipcChannels.terminalData, {
      ...connection, data: "live output", outputSeq: 11, ack: { chars: 11, epoch: 0 },
    }));
    expect(destroyedWindow.send).not.toHaveBeenCalled();
    const ack = electron.listeners.get(ipcChannels.terminalAck)!;
    expect(() => ack(owner, { ...connection, chars: "invalid", epoch: 0 })).not.toThrow();
    ack(owner, { ...connection, chars: 11, epoch: 0 });
    electron.windows.pop();

    send.mockClear();
    call(ipcChannels.terminalPark, connection);
    output({ ...connection, data: "\r\nwhile parked" });
    await expect(call(ipcChannels.terminalMirrorRead, connection))
      .resolves.toMatchObject({ screen: expect.stringContaining("while parked") });
    expect(send).not.toHaveBeenCalled();
    await expect(call(ipcChannels.terminalRestore, connection)).resolves.toBe(true);
    expect(send).toHaveBeenCalledWith(ipcChannels.terminalData, expect.objectContaining({
      ...connection, reset: true, data: expect.stringContaining("while parked"),
    }));
    expect(await call(ipcChannels.terminalRestore, connection)).toBe(false);

    output({ ...connection, data: "\x07after restore" });
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ipcChannels.terminalShellEvent, {
      ...connection, kind: "bell",
    }));
    await vi.waitFor(() => expect(send).toHaveBeenCalledWith(ipcChannels.terminalData, expect.objectContaining({
      ...connection, data: "\x07after restore", ack: { chars: 14, epoch: expect.any(Number) },
    })));
    const resize = electron.listeners.get(ipcChannels.terminalResize)!;
    resize(owner, { ...connection, columns: 90, rows: 30 });
    expect(send).toHaveBeenCalledWith(ipcChannels.terminalError, { ...connection, message: "PTY closed" });
  });

  it("delivers an intact daemon snapshot after a resize between terminalOpen and terminalReady", async () => {
    const source = new HeadlessEmulator({ cols: 120, rows: 40 });
    const wide = "宽".repeat(50) + "0123456789".repeat(2);
    const nextRow = "第二行 past column 80";
    source.writeSync("\x1b[?1049h\x1b[?2026h" + wide + nextRow);
    const snapshot = source.getSnapshot();
    source.dispose();
    const attach = vi.fn<DaemonPtyClient["attach"]>().mockResolvedValue({
      info: {} as never, snapshot, detach: async () => undefined,
    });
    const client: DaemonPtyClient = {
      attach, request: vi.fn().mockResolvedValue({ resized: true }), notify: vi.fn(), supportsBinaryWrite: () => true,
    };
    const terminal = new TerminalManager({
      createConnectionId: () => "terminal",
      resolveTarget: () => ({
        host: { id: "local", address: "127.0.0.1", sshPort: 22, username: "me", authKind: "ssh-agent", preferredTransport: "ssh" },
        session: { id: "s", provider: "moshi", remoteSessionId: "d0000000001" },
      }),
      openDaemon: (target, columns, rows) => openDaemonPty(client, target.session.remoteSessionId!, columns, rows),
    });
    const owner = renderer();
    const send = owner.sender.send;
    const call = (channel: string, input: unknown) => invoke(channel, input, owner);
    register({ ...dependencies(), terminal, sessionBackends: new SessionBackends([{ id: "tmux" } as TmuxBackend]) });
    const connection = { connectionId: "terminal" };
    try {
      await expect(call(ipcChannels.terminalOpen, { hostId: "local", sessionId: "s", columns: 80, rows: 24 }))
        .resolves.toMatchObject({ ...connection, transport: "daemon", generation: expect.any(Number) });
      electron.listeners.get(ipcChannels.terminalResize)!(owner, { ...connection, columns: 132, rows: 43 });
      attach.mock.calls[0][1].onData("\x1b[3;131HX\x1b[?2026l");
      expect(send).not.toHaveBeenCalled();
      await call(ipcChannels.terminalReady, connection);
      expect(send).toHaveBeenNthCalledWith(1, ipcChannels.terminalData, expect.objectContaining({
        ...connection, reset: true, snapshotSize: { columns: 120, rows: 40 },
        synchronizedOutputMode: true, data: snapshotText(snapshot),
      }));
      await expect(call(ipcChannels.terminalMirrorRead, connection))
        .resolves.toEqual({ screen: [wide, nextRow, " ".repeat(130) + "X"].join("\n"), bracketedPaste: false });
      await vi.waitFor(() => expect(send).toHaveBeenLastCalledWith(ipcChannels.terminalData, expect.objectContaining({
        ...connection, data: "\x1b[3;131HX\x1b[?2026l",
      })));
    } finally {
      terminal.closeAll();
    }
  });

  it("flushes queued old-width output before resizing the PTY and its mirror", async () => {
    let output!: Parameters<TerminalManager["onData"]>[0];
    const resize = vi.fn();
    const mirrorResize = vi.spyOn(TerminalMirrors.prototype, "resize");
    const owner = renderer();
    const send = owner.sender.send;
    const call = (channel: string, input: unknown) => invoke(channel, input, owner);
    register(dependencies({
      onData: (listener) => { output = listener; return () => undefined; },
      open: vi.fn().mockResolvedValue({ connectionId: "terminal", transport: "ssh" }),
      resize,
      ready: vi.fn(),
    }));
    const connection = { connectionId: "terminal" };
    try {
      await call(ipcChannels.terminalOpen, { hostId: "host", sessionId: "session", columns: 120, rows: 40 });
      await call(ipcChannels.terminalReady, connection);
      const oldFrame = "\x1b[?1049h\x1b[1;100Hold";
      output({ ...connection, data: oldFrame });
      expect(send).not.toHaveBeenCalled();
      electron.listeners.get(ipcChannels.terminalResize)!(owner, { ...connection, columns: 80, rows: 24 });
      expect(send).toHaveBeenCalledExactlyOnceWith(ipcChannels.terminalData, {
        ...connection, data: oldFrame, outputSeq: oldFrame.length, ack: { chars: oldFrame.length, epoch: 0 },
      });
      expect(resize).toHaveBeenCalledExactlyOnceWith("terminal", 80, 24);
      expect(mirrorResize).toHaveBeenCalledExactlyOnceWith("terminal", 80, 24);
      expect(send).toHaveBeenCalledBefore(resize);
      expect(send).toHaveBeenCalledBefore(mirrorResize);
      output({ ...connection, data: "\x1b[2;1Hnew grid" });
      await expect(call(ipcChannels.terminalMirrorRead, connection))
        .resolves.toEqual({ screen: " ".repeat(80) + "\nnew grid", bracketedPaste: false });
    } finally {
      mirrorResize.mockRestore();
    }
  });

  it("rolls back a newly saved SSH host and its passphrase when the first connection fails", async () => {
    let persisted: HostRecord | undefined;
    const authRef = "keychain://fixture/passphrase";
    const save = vi.fn(async (host: HostRecord) => { persisted = host; return host; });
    const remove = vi.fn(async () => { persisted = undefined; });
    const setHostSecret = vi.fn().mockResolvedValue(authRef);
    const deleteSecret = vi.fn().mockResolvedValue(true);
    const values = dependencies();
    values.hostStore = {
      list: vi.fn().mockResolvedValue([]), save, remove, get: vi.fn(async () => persisted),
    } as unknown as IpcDependencies["hostStore"];
    values.keychain = { setHostSecret, deleteSecret } as unknown as IpcDependencies["keychain"];
    const reloadHosts = vi.fn().mockResolvedValue(undefined);
    Object.assign(values.coordinator, { reloadHosts, syncHost: vi.fn().mockRejectedValue(new Error("Connection refused")) });
    register(values);

    await expect(invoke(ipcChannels.hostSave, {
      displayName: "Fixture SSH", address: "192.0.2.55", sshPort: 22, username: "dev", authKind: "private-key",
      privateKeyPath: "/fixture/id_ed25519", privateKeyPassphrase: "fixture-passphrase", preferredTransport: "ssh",
    })).rejects.toThrow("Connection refused");
    const saved = save.mock.calls[0]![0];
    expect(setHostSecret).toHaveBeenCalledWith(saved.id, "private-key-passphrase", "fixture-passphrase");
    expect(saved).toMatchObject({ authRef, privateKeyPath: "/fixture/id_ed25519" });
    expect(saved).not.toHaveProperty("privateKeyPassphrase");
    expect(remove).toHaveBeenCalledExactlyOnceWith(saved.id);
    expect(deleteSecret).toHaveBeenCalledExactlyOnceWith(authRef);
    expect(remove).toHaveBeenCalledBefore(deleteSecret);
    expect(reloadHosts).toHaveBeenCalledTimes(2);
    expect(persisted).toBeUndefined();
  });

});
