// @vitest-environment jsdom

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDaemonSocketPath } from "../../../src/daemon/endpoint/daemon-socket-endpoint-path";
import { AgentBackendRegistry } from "../../../src/main/agents/agent-backend";
import { SnapshotCoordinator } from "../../../src/main/application/snapshot-coordinator";
import { BotRepository } from "../../../src/main/bots/BotRepository";
import { CoreDatabase } from "../../../src/main/core/database";
import type { ManagedTerminal } from "../../../src/main/daemon/daemon-manager";
import { BotSupervisor } from "../../../src/main/executions/BotSupervisor";
import { ExecutionStore } from "../../../src/main/executions/ExecutionStore";
import { readOnlyCommandVerdict, readOnlyToolVerdict } from "../../../src/main/executions/read-only";
import { LocalCommandRunner } from "../../../src/main/remote/local-runner";
import { DaemonBackend, type DaemonBackendClient } from "../../../src/main/sessions/DaemonBackend";
import { ManualSessionStore } from "../../../src/main/sessions/ManualSessionStore";
import { SessionBackends } from "../../../src/main/sessions/SessionBackends";
import { startNewSession } from "../../../src/main/sessions/new-session";
import { createSplitSession } from "../../../src/main/sessions/terminal-split";
import { TerminalManager } from "../../../src/main/terminal/TerminalManager";
import { TerminalOpenCancelledError } from "../../../src/main/terminal/TerminalSessionEndedError";
import type { PtyExitEvent, PtyLike } from "../../../src/main/terminal/types";
import { App } from "../../../src/renderer/src/App";
import { deriveFolders } from "../../../src/renderer/src/session/folders";
import { SessionHub } from "../../../src/renderer/src/session/SessionHub";
import { useSessionDirectories } from "../../../src/renderer/src/session/use-session-directories";
import { useWorktreeOverviews } from "../../../src/renderer/src/session/useWorktreeOverviews";
import { groupWorktrees, toggleWorktreePinned } from "../../../src/renderer/src/session/worktree-groups";
import {
  defaultBoardStages, ipcChannels, type AppSnapshot, type HostRecord, type HostSnapshot, type SessionRecord,
  type SidebarProjectsState, type TerminalChunk, type TmuxSessionInfo,
} from "../../../src/shared/contracts";
import { coreHostId } from "../../../src/shared/execution-contracts";
import { hostConnectionKey, listedSessionTarget, matchesListedSession } from "../../../src/shared/session-keeper";
import type { WorktreeEntry, WorktreeOverview } from "../../../src/shared/worktrees";

// xterm probes canvas when its module loads. jsdom supports the DOM rendering path.
vi.hoisted(() => {
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
});

const host: HostRecord = {
  id: "local", displayName: "Local", address: "127.0.0.1", sshPort: 22, username: "tester",
  preferredTransport: "ssh", authKind: "ssh-agent", sessionKeeper: "daemon", createdAt: "", updatedAt: "",
};
const tempDirs: string[] = [];
const scratch = () => {
  const path = realpathSync(mkdtempSync(join(tmpdir(), "moshi-main-regressions-")));
  tempDirs.push(path);
  return path;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

it("preserves Windows pipe identity and fits a macOS Unix socket under a multibyte TMPDIR", () => {
  const longTemp = `/tmp/${"测试".repeat(16)}`;
  for (const variable of ["TMPDIR", "TEMP", "TMP"]) vi.stubEnv(variable, longTemp);
  const runtimeDir = `/profiles/${"isolated-".repeat(16)}`;
  const socketName = `moshi-v1-build.${"a".repeat(64)}.sock`;
  const mac = resolveDaemonSocketPath(runtimeDir, socketName, "darwin", 501);
  expect(mac).toMatch(/^\/tmp\/moshi-d-501\/[a-f0-9]{12}\/s-[a-f0-9]{16}\.sock$/u);
  expect(Buffer.byteLength(mac)).toBeLessThanOrEqual(103);
  const windows = resolveDaemonSocketPath("C:/Profiles/Isolated", socketName, "win32");
  expect(windows).toBe(resolveDaemonSocketPath("c:/profiles/isolated", socketName, "win32"));
  expect(windows).not.toBe(resolveDaemonSocketPath("C:/Profiles/Other", socketName, "win32"));
});

describe("d56506b terminal lifecycle", () => {
  it("turns a raced host disconnect into a retryable cancellation and accepts the next open", async () => {
    const session = { id: "session", provider: "moshi", remoteSessionId: "d0000000001" } as const;
    const attachStarted = deferred<void>();
    const attach = deferred<PtyLike>();
    let disconnect: ((event: PtyExitEvent) => void) | undefined;
    let disposed = 0;
    const pty: PtyLike = {
      onData: () => ({ dispose: () => { disposed++; } }),
      onExit: (listener) => {
        disconnect = listener;
        return { dispose: () => { disposed++; disconnect = undefined; } };
      },
      kill: () => { throw new Error("An already exited PTY should not be killed"); },
      write: () => undefined, resize: () => undefined,
    };
    let opens = 0;
    const manager = new TerminalManager({
      resolveTarget: () => ({ host, session }),
      openDaemon: () => {
        if (++opens === 1) {
          attachStarted.resolve();
          return attach.promise;
        }
        return Promise.resolve(pty);
      },
      createConnectionId: () => "reconnected",
    });
    const input = { hostId: host.id, sessionId: session.id, columns: 80, rows: 24 };
    const opening = manager.open(input);
    await attachStarted.promise;
    manager.closeHost(host.id);
    attach.reject(new Error("Transport closed during attach"));
    await expect(opening).rejects.toBeInstanceOf(TerminalOpenCancelledError);

    const exits: string[] = [];
    manager.onExit(() => { throw new Error("Failed listener"); });
    manager.onExit(({ connectionId }) => exits.push(connectionId));
    const { connectionId } = await manager.open(input);
    const exit = disconnect!;
    exit({ exitCode: 7 });
    exit({ exitCode: 7 });
    expect(exits).toEqual([connectionId]);
    expect(disposed).toBe(2);
    expect(manager.has(connectionId)).toBe(false);
    expect(manager.close(connectionId)).toBe(false);
  });
});

describe("9d2b930 daemon sessions", () => {
  it("publishes the saved session while the launch is pending and uses the same terminal id for attach and split", async () => {
    const dir = scratch();
    const sessions = new ManualSessionStore({ dataDirectory: dir });
    const listed: ManagedTerminal[] = [];
    const list = async () => listed.map((terminal) => ({ ...terminal }));
    const commandStarted = deferred<void>();
    const command = deferred<{ result: string }>();
    const sent: string[] = [];
    const request = async (method: string, params: { id: string }) => {
      switch (method) {
        case "processInfo": return { foreground: "zsh", foregroundPid: 43, pid: 42, cwd: dir, agentInTree: false };
        case "capture": return { text: "tester% " };
        case "guardedWrite":
          sent.push(params.id);
          commandStarted.resolve();
          return command.promise;
        default: throw new Error(`Unexpected daemon request ${method}`);
      }
    };
    const daemon = new DaemonBackend({
      listTerminals: list,
      async createTerminal({ name = "", cols, rows }) {
        const terminal: ManagedTerminal = {
          id: `d${String(listed.length + 1).padStart(10, "0")}`, name, pid: 42, cols, rows,
          createdAtMs: 1, lastActivityAtMs: 1, attachedClients: 0, oscCwd: dir, title: null,
          alternateScreen: false, mouseTracking: false, coldRestored: false, options: {}, daemonVersion: "test",
        };
        listed.push(terminal);
        return terminal;
      },
      request: request as DaemonBackendClient["request"],
      findByOption: async () => [],
    }, { localUser: host.username });
    const backends = new SessionBackends([daemon], { localUser: host.username });
    const coordinator = new SnapshotCoordinator(
      { list: async () => [] }, { list: async () => [host] }, { snapshot: async () => [] }, "zh-CN", sessions,
    );
    await coordinator.initialize();
    const publications: SessionRecord[][] = [];
    const unsubscribe = coordinator.subscribe((snapshot) => publications.push(snapshot.hosts[0].sessions));
    let finished = false;
    let now = 0;
    const launch = startNewSession({
      backends, sessions, commands: new LocalCommandRunner(), now: () => now, sleep: async (ms) => { now += ms; },
      onSessionCreated: async () => { await coordinator.reloadManualSessions(); },
    }, host, { hostId: host.id, agent: "shell", checkout: "current", directory: dir, name: "review", prompt: "pwd" });
    void launch.then(() => { finished = true; }, () => { finished = true; });
    try {
      await Promise.race([commandStarted.promise, launch.then((result) => { throw new Error(result.launchError ?? "Launch ended before typing"); })]);
      const [published] = publications.at(-1) ?? [];
      const [primary] = await backends.listAllSessions(host);
      expect(finished).toBe(false);
      expect(published).toMatchObject({ displayName: "review", remoteSessionId: listed[0].id, tmuxPane: listed[0].id });
      expect(sent).toEqual([listed[0].id]);
      expect(listedSessionTarget(primary)).toBe(published.remoteSessionId);
      expect(matchesListedSession(published, primary)).toBe(true);
      expect(matchesListedSession(published, { ...primary, terminalId: "d9999999999", nameCollision: "secondary" })).toBe(false);

      command.resolve({ result: "sent" });
      expect(await launch).toMatchObject({ session: { id: published.id }, launch: "sent" });
      const split = await createSplitSession({ backends, sessions }, host, published, dir);
      expect(split).toMatchObject({ remoteSessionId: listed[1].id, tmuxPane: listed[1].id });
      expect((await new ManualSessionStore({ dataDirectory: dir }).list()).map((item) => item.remoteSessionId))
        .toEqual([listed[0].id, listed[1].id]);
    } finally {
      command.resolve({ result: "sent" });
      await launch.catch(() => undefined);
      unsubscribe();
      coordinator.disposeStatusRefresh();
      daemon.dispose();
    }
  });
});

describe("ffeb727 live read-only settings", () => {
  it("allows a literal regex anchor and GET fields while rejecting shell expansion, writes and MCP mutations", () => {
    expect(readOnlyCommandVerdict('gh api --method=GET -F per_page=2 repos/example/demo/issues | grep -E "open$"').allowed).toBe(true);
    expect(readOnlyCommandVerdict('grep -E "$HOME" notes.txt').allowed).toBe(false);
    expect(readOnlyCommandVerdict("gh api -iXPOST repos/example/demo/issues").allowed).toBe(false);
    expect(readOnlyToolVerdict("mcp__moshi__item_list", {}).allowed).toBe(true);
    expect(readOnlyToolVerdict("mcp__moshi__item_set", { item: 1 }).allowed).toBe(false);
  });

  it("propagates a parent downgrade to a running thread and closes its outstanding approval", async () => {
    const dir = scratch();
    const core = new CoreDatabase(join(dir, "core.sqlite"));
    const bots = new BotRepository(core);
    const store = new ExecutionStore(core);
    bots.initialize(null);
    const parent = bots.snapshot().conversations[0];
    bots.setConversationOptions(parent.id, { approvalLevel: "auto" });
    const { thread } = bots.createThread(parent.id, { id: "review-task", title: "Review" });
    const unused = () => { throw new Error("Unexpected external call"); };
    let signal: AbortSignal | undefined;
    const reply = deferred<unknown>();
    const supervisor = new BotSupervisor({
      store, bots, hosts: { host: () => undefined, session: () => undefined },
      terminal: {
        panes: async () => [], resolveTarget: unused, isTerminalId: unused,
        capture: unused, sendText: unused, startAgent: unused, sendApprovalKey: unused,
        sendChoiceKeys: unused, readPayload: unused, stateKey: unused,
        markIdle: unused, markState: unused, setBorder: unused, restoreBorder: unused,
      },
      checks: { runCheck: unused },
      brain: {
        proposePlan: unused, decide: unused, chat: unused, leadReply: unused,
        directReply: unused, assignSessions: unused, judgeResult: unused, reviewAction: unused,
      },
      agentBackends: new AgentBackendRegistry([{
        id: "claude", label: "Claude",
        availability: async () => ({ ok: true }),
        capabilities: { enforcesReadOnly: true, resume: true, approvals: true, questions: true, locations: ["local"] },
        async run(input) {
          signal = input.signal;
          expect(input.readOnly).toBe(false);
          reply.resolve(await input.approve!({ title: "Bash", detail: "touch marker.txt", riskDetail: "touch marker.txt", autoReviewed: true }, input.signal!));
          return { sessionId: "thread-session", text: "The superseded turn must not finish." };
        },
      }]),
    });
    try {
      const [run] = supervisor.createExecutions({
        conversationId: thread.id, mode: "chat", clientMessageId: "thread-live-settings", goal: "Write marker",
        targets: [{ hostId: coreHostId, sessionId: "thread-session", transport: "native", provider: "claude", cwd: dir }],
      });
      await vi.waitFor(async () => {
        await supervisor.tick();
        expect(store.pendingApproval(run.id)).toBeDefined();
      });
      const pending = store.pendingApproval(run.id)!;
      bots.setConversationOptions(parent.id, { approvalLevel: "readonly" });
      expect(signal?.aborted).toBe(true);
      expect(store.approval(pending.id)).toMatchObject({ decision: "denied", decidedBy: "system-readonly" });
      await expect(reply.promise).resolves.toBe(false);
      expect(store.get(run.id)).toMatchObject({ state: "cancelled" });
    } finally {
      await supervisor.stop();
      core.close();
    }
  });
});

describe("renderer regressions", () => {
  const host: HostSnapshot["host"] = {
    id: "machine", displayName: "Regression host", address: "192.0.2.41", sshPort: 22, username: "tester",
    preferredTransport: "ssh", authKind: "ssh-agent", createdAt: "", updatedAt: "",
  };
  const session: SessionRecord = {
    id: "session-review", provider: "tmux", hostId: host.id, remoteSessionId: "review",
    displayName: "review", cwd: "/repo", runtimeState: "ready",
  };
  const snapshot = (sessions: SessionRecord[] = [session]): HostSnapshot => ({ host, sessions, runtimeState: "online" });
  const noop = () => undefined;
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  describe("fe6628f sidebar", () => {
    it("keeps the removal refresh across newer snapshots and discards an older periodic result", async () => {
      vi.useFakeTimers();
      const pending: Array<(sessions: TmuxSessionInfo[]) => void> = [];
      const listHostSessions = () => new Promise<TmuxSessionInfo[]>((resolve) => pending.push(resolve));
      const projects = { directories: [], expanded: [`host:${host.id}`] };
      const hub = (hosts: HostSnapshot[]) => createElement(SessionHub, {
        hosts, projects, language: "zh-CN", listHostSessions, onAttachSession: async () => undefined,
        onSelectSession: noop, onDeleteSession: noop, onMoveSession: noop, onMoveHost: noop,
        onSyncHost: noop, onConnectHost: noop, onNewSession: noop, onSearch: noop,
        onOpenAutomation: noop, onOpenPhone: noop, onOpenSettings: noop, onToggleBoard: noop,
      });
      const listed = (name: string): TmuxSessionInfo => ({ name, windows: 1, attachedClients: 0 });
      const view = render(hub([snapshot()]));
      fireEvent.contextMenu(view.container.querySelector(".flat-project-group__toggle")!);
      fireEvent.click(screen.getByRole("menuitem", { name: new RegExp(`文件夹操作 · ${host.displayName}`) }));
      await act(async () => pending[0]([listed(session.remoteSessionId)]));
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      view.rerender(hub([snapshot([])]));
      view.rerender(hub([{ ...snapshot([]), lastSyncedAt: "2026-12-03T01:02:03Z" }]));
      expect(pending).toHaveLength(3);
      await act(async () => pending[2]([listed("new")]));
      await act(async () => pending[1]([listed(session.remoteSessionId)]));
      expect(screen.getByRole("button", { name: "接入 new" })).toBeDefined();
      expect(screen.queryByRole("button", { name: "接入 review" })).toBeNull();
    });

    it("merges directory pins into a checkout and drops a prunable row after its last session leaves", () => {
      const repo = "/repo";
      const pinned = "/checkouts/pinned";
      const removed = "/checkouts/removed";
      const alias = "/links/pinned";
      const dirs = [alias, `${pinned}/src`, repo];
      const state: SidebarProjectsState = {
        directories: dirs.map((path) => ({ hostId: host.id, path })), expanded: [],
        pinnedWorktrees: [{ hostId: host.id, path: removed }],
      };
      const entry = (path: string, change: Partial<WorktreeEntry> = {}): WorktreeEntry => ({
        path, main: false, prunable: false, bare: false, locked: false, moshi: false, ...change,
      });
      const overview: WorktreeOverview = {
        hostId: host.id, checkedAt: 1,
        directories: {
          [repo]: { repo, worktree: repo }, [alias]: { repo, worktree: pinned },
          [`${pinned}/src`]: { repo, worktree: pinned }, [removed]: { repo, worktree: removed },
        },
        repos: [{ path: repo, worktrees: [entry(repo, { main: true }), entry(pinned), entry(removed, { moshi: true, prunable: true })] }],
      };
      const project = (sessions: SessionRecord[], projects = state) =>
        groupWorktrees(deriveFolders([snapshot(sessions)], projects), { [host.id]: overview }, projects)[0]
          .directories.find((directory) => directory.path === repo)?.worktrees;
      const live = project([session, { ...session, id: "last", cwd: removed }]);
      expect(live?.worktrees.map((row) => row.entry.path)).toEqual([repo, pinned, removed]);
      const idle = project([session]);
      expect(idle?.worktrees.map((row) => row.entry.path)).toEqual([repo, pinned]);
      expect(idle?.hidden.map((row) => row.path)).not.toContain(removed);
      const pin = idle!.worktrees[1];
      expect(pin).toMatchObject({ pinned: true, shownByUser: true, pinnedDirectories: expect.arrayContaining(dirs.slice(0, 2)) });
      const unpinned = toggleWorktreePinned(state, host.id, pinned, pin.pinnedDirectories);
      expect(unpinned.directories).toEqual([{ hostId: host.id, path: repo }]);
      expect(project([session], unpinned)?.hidden.map((row) => row.path)).toEqual([pinned]);
    });

    it("prunes deleted directory answers and evicts worktree caches across host reconfiguration", async () => {
      const noDirectory = { ...session, cwd: undefined };
      const sameIdNewHost = { ...host, sshPort: 2222 };
      const read = async () => ({ [session.id]: "/repo/original", stale: "/repo/gone" });
      const { result, rerender } = renderHook((hosts: HostSnapshot[]) => ({
        directories: useSessionDirectories(hosts, read), worktrees: useWorktreeOverviews(hosts),
      }), { initialProps: [snapshot([noDirectory, { ...noDirectory, id: "stale" }])] });
      await act(async () => undefined);
      expect(result.current.directories).toEqual({ [session.id]: "/repo/original", stale: "/repo/gone" });
      const overview: WorktreeOverview = { hostId: host.id, checkedAt: 1, directories: {}, repos: [] };
      const oldKey = hostConnectionKey(host);
      act(() => result.current.worktrees.receive(oldKey, overview));
      rerender([{ ...snapshot([noDirectory]), runtimeState: "offline" }]);
      expect(result.current.directories).toEqual({ [session.id]: "/repo/original" });
      expect(result.current.worktrees.overviews[host.id]).toBe(overview);

      rerender([{ ...snapshot([]), host: sameIdNewHost }]);
      act(() => result.current.worktrees.receive(oldKey, overview));
      rerender([{ ...snapshot([noDirectory]), runtimeState: "offline" }]);
      expect(result.current.directories).toEqual({});
      expect(result.current.worktrees.overviews).toEqual({});
    });
  });

  it("d56506b resumes inferred activity after an authoritative unknown state clears", async () => {
    // jsdom supplies no native canvas, layout or ResizeObserver. Keep xterm on its DOM renderer.
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    vi.stubGlobal("matchMedia", () => ({ matches: false, addListener: noop, removeListener: noop, addEventListener: noop, removeEventListener: noop }));
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(480);
    const appSnapshot = (record: SessionRecord): AppSnapshot => ({
      hosts: [snapshot([record])], tasks: [], stages: [...defaultBoardStages], language: "zh-CN",
    });
    const unknown = appSnapshot({ ...session, runtimeState: "unknown" });
    // Supply only the platform IPC boundary. The App, sidebar, xterm and activity tracker are real.
    let push!: (value: AppSnapshot) => void;
    const dataListeners = new Set<(chunk: TerminalChunk) => void>();
    const invoke = vi.fn(async (channel: string) => {
      if (channel === ipcChannels.snapshotGet) return unknown;
      if (channel === ipcChannels.sidebarProjectsGet) return { directories: [], expanded: [`host:${host.id}`] };
      if (channel === ipcChannels.terminalOpen) return { connectionId: "c1", transport: "ssh" };
      return undefined;
    });
    const subscribe = () => noop;
    vi.stubGlobal("moshi", {
      invoke, send: noop,
      onSnapshotChanged: (listener: typeof push) => { push = listener; return noop; },
      onTerminalData: (listener: (chunk: TerminalChunk) => void) => {
        dataListeners.add(listener);
        return () => dataListeners.delete(listener);
      },
      onTerminalExit: subscribe, onTerminalError: subscribe, onTerminalShellEvent: subscribe, onSessionFocus: subscribe,
    });
    const row = () => document.querySelector<HTMLElement>(`button.flat-project-row[data-session-id="${session.id}"]`);
    const output = () => { for (const listener of dataListeners) listener({ connectionId: "c1", data: "working\r\n" }); };
    render(createElement(App));
    await waitFor(() => expect(row()).not.toBeNull());
    fireEvent.click(row()!);
    await waitFor(() => expect(invoke.mock.calls.some(([channel]) => channel === ipcChannels.terminalReady)).toBe(true));

    vi.useFakeTimers();
    act(output);
    expect(row()?.querySelector(".elo-status-dot--working")).toBeNull();
    act(() => push(appSnapshot(session)));
    act(output);
    act(() => vi.advanceTimersByTime(700));
    act(output);
    expect(row()?.querySelector(".elo-status-dot--working")?.getAttribute("aria-label")).toBe("工作中");
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalOpen)).toHaveLength(1);
  });
});
