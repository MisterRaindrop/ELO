import { describe, expect, it, vi } from "vitest";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import type { PaneHookState } from "../../shared/hook-contracts";
import { applyPaneState } from "../hooks/pane-state";
import type { RemoteCommandRunner } from "../remote";
import { sessionBackendId, sessionTarget, type SessionBackend, type SessionBackendId } from "./session-backend";
import { SessionBackends } from "./SessionBackends";
import { DaemonBackend, type DaemonBackendClient } from "./DaemonBackend";
import { TmuxBackend } from "./TmuxBackend";
import { TmuxService } from "./TmuxService";
import { deletingWorktree } from "../worktrees/worktree-guard-fixture";

const host = { id: "h1" } as HostRecord;
const session = (overrides: Partial<SessionRecord>): SessionRecord => ({
  id: "s", hostId: "h1", provider: "tmux", remoteSessionId: "work", runtimeState: "ready", ...overrides,
});
const pane = (overrides: Partial<PaneHookState>): PaneHookState => ({
  paneId: "%1", sessionName: "work", windowIndex: 0, paneIndex: 0, active: true, windowActive: true,
  currentCommand: "claude", currentPath: "/srv", seq: 3, state: "idle", agent: "claude", ...overrides,
});

/** A second backend standing in for task C's daemon: ids `d:<n>`, sessions with provider "moshi". */
function otherBackend(panes: PaneHookState[] = []): SessionBackend {
  const calls = vi.fn();
  const backend = new Proxy({} as SessionBackend, {
    get: (_target, key) => {
      if (key === "id") return "moshi";
      if (key === "isTerminalId") return (value: string) => value.startsWith("d:");
      if (key === "panes") return async () => panes;
      if (key === "resolveTarget") return (list: readonly PaneHookState[], target: string) => list.find((item) => item.paneId === target);
      if (key === "stateKey") return (id: string) => `moshi-${id.slice(2)}`;
      if (key === "calls") return calls;
      return (...args: unknown[]) => { calls(key, ...args); return Promise.resolve(`other:${String(key)}`); };
    },
  });
  return backend;
}

describe("which backend keeps a session", () => {
  it("maps a session's provider to its backend", () => {
    expect(sessionBackendId({ provider: "tmux" })).toBe("tmux");
    expect(sessionBackendId({ provider: "shell" })).toBeUndefined();
    // ccmux sessions live in tmux panes, but only pane-level callers treat them as tmux.
    expect(sessionBackendId({ provider: "ccmux" })).toBeUndefined();
    expect(sessionBackendId({ provider: "ccmux" }, { includeCcmux: true })).toBe("tmux");
    expect(sessionBackendId({ provider: "shell" }, { includeCcmux: true })).toBeUndefined();
  });

  it("names a session by its pane when it has one, else by its remote id", () => {
    expect(sessionTarget(session({ tmuxPane: "%4" }))).toBe("%4");
    expect(sessionTarget(session({}))).toBe("work");
  });

  it("resolves records, hosts and terminal ids to backends", () => {
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    const backends = new SessionBackends([tmux]);
    expect(backends.forSession(session({}))).toBe(tmux);
    expect(backends.forSession(session({ provider: "shell" }))).toBeUndefined();
    expect(backends.forSession(session({ provider: "ccmux" }))).toBeUndefined();
    expect(backends.forSession(session({ provider: "ccmux" }), { includeCcmux: true })).toBe(tmux);
    expect(backends.forHost(host)).toBe(tmux);
    expect(backends.forTerminal("%3")).toBe(tmux);
    expect(backends.isTerminalId("%3")).toBe(true);
    expect(backends.isTerminalId("work")).toBe(false);
    expect(() => backends.get("moshi" as SessionBackendId)).toThrow("not available");
    expect(() => new SessionBackends([])).toThrow();
    expect(() => new SessionBackends([tmux, tmux])).toThrow("Duplicate");
  });
});

describe("one Agent terminal over several backends", () => {
  it("sends each terminal's operations to the backend that owns its id", async () => {
    const run = vi.fn(async () => ({ stdout: "tmux-screen", stderr: "", exitCode: 0 }));
    const tmux = new TmuxBackend({ run } as unknown as RemoteCommandRunner);
    const other = otherBackend();
    const backends = new SessionBackends([tmux, other]);
    expect(await backends.capture(host, "%2", { lines: 5 })).toBe("tmux-screen");
    expect(run).toHaveBeenCalledWith(host, expect.arrayContaining(["capture-pane", "%2", "-5"]));
    expect(await backends.capture(host, "d:9")).toBe("other:capture");
    expect(await backends.markIdle(host, "d:9", "MoshiDenied", 4)).toBe("other:markIdle");
    expect((other as unknown as { calls: ReturnType<typeof vi.fn> }).calls).toHaveBeenCalledWith("markIdle", host, "d:9", "MoshiDenied", 4);
    expect(backends.stateKey("%7")).toBe("pane-7");
    expect(backends.stateKey("d:7")).toBe("moshi-7");
    // An id nobody owns is rejected by the first backend, with its own message.
    expect(() => backends.stateKey("7")).toThrow("Invalid tmux pane id");
  });

  it("lists every backend's terminals and resolves a target only among a backend's own", async () => {
    const tmuxPanes = [pane({ paneId: "%1", sessionName: "work" })];
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    vi.spyOn(tmux, "panes").mockResolvedValue(tmuxPanes);
    const daemonPane = pane({ paneId: "d:1", sessionName: "work" });
    const backends = new SessionBackends([tmux, otherBackend([daemonPane])]);
    const all = await backends.panes(host);
    expect(all.map((item) => item.paneId)).toEqual(["%1", "d:1"]);
    expect(backends.resolveTarget(all, "work")?.paneId).toBe("%1");
    expect(backends.resolveTarget(all, "d:1")?.paneId).toBe("d:1");
    expect(backends.resolveTarget(all, "gone")).toBeUndefined();
  });

  it("resolves a session with a name both backends use to its own backend's terminal only", () => {
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    const daemon = new DaemonBackend({} as DaemonBackendClient);
    const backends = new SessionBackends([tmux, daemon]);
    const panes = [pane({ paneId: "%3", sessionName: "work" }), pane({ paneId: "d0123456789", sessionName: "work" })];
    const daemonSession = session({ provider: "moshi", remoteSessionId: "work", tmuxPane: "work" });
    const tmuxSession = session({ provider: "tmux", remoteSessionId: "work", tmuxPane: "work" });
    expect(backends.resolveTarget(panes, sessionTarget(daemonSession), sessionBackendId(daemonSession))?.paneId).toBe("d0123456789");
    expect(backends.resolveTarget(panes, sessionTarget(tmuxSession), sessionBackendId(tmuxSession))?.paneId).toBe("%3");
    // A daemon session whose terminal is gone is not the tmux session of the same name.
    expect(backends.resolveTarget([panes[0]], "work", "moshi")).toBeUndefined();
    expect(tmux.resolveTarget(panes, "work", "moshi")).toBeUndefined();
    expect(daemon.resolveTarget(panes, "work", "tmux")).toBeUndefined();
  });
});

describe("creating a session", () => {
  it("refuses a name the other backend already keeps on the host, and creates any other with the keeper", async () => {
    const local = { id: "mac", address: "127.0.0.1", sshPort: 22, username: "me", sessionKeeper: "daemon" } as HostRecord;
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    vi.spyOn(tmux, "serves").mockReturnValue(true);
    vi.spyOn(tmux, "listSessions").mockResolvedValue([{ name: "work", windows: 1, attachedClients: 0 }]);
    const daemon = new DaemonBackend({} as DaemonBackendClient);
    vi.spyOn(daemon, "serves").mockReturnValue(true);
    const create = vi.spyOn(daemon, "createSession").mockImplementation(async (_host, input) => ({ name: input.name, windows: 1, attachedClients: 0 }));
    const backends = new SessionBackends([tmux, daemon]);
    vi.spyOn(backends, "forHost").mockReturnValue(daemon);
    await expect(backends.createSession(local, { hostId: "mac", name: "work" })).rejects.toThrow("已有名为“work”的 tmux 会话");
    expect(create).not.toHaveBeenCalled();
    await expect(backends.createSession(local, { hostId: "mac", name: "other" })).resolves.toEqual({ name: "other", windows: 1, attachedClients: 0, backend: "moshi" });
    // tmux unreachable (remote login off): nothing to clash with.
    vi.spyOn(tmux, "listSessions").mockRejectedValue(new Error("ssh: connect refused"));
    await expect(backends.createSession(local, { hostId: "mac", name: "work" })).resolves.toMatchObject({ name: "work", backend: "moshi" });
  });

  it("starts none in a worktree that is being deleted", async () => {
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    const create = vi.spyOn(tmux, "createSession").mockImplementation(async (_host, input) => ({ name: input.name, windows: 1, attachedClients: 0 }));
    const backends = new SessionBackends([tmux]);
    const asked = deletingWorktree("/w/gone");
    await expect(backends.createSession(host, { hostId: "h1", name: "a", cwd: "/w/gone" })).rejects.toThrow("正在删除");
    expect(create).not.toHaveBeenCalled();
    await expect(backends.createSession(host, { hostId: "h1", name: "a", cwd: "/w/kept" })).resolves.toMatchObject({ name: "a" });
    expect(asked).toEqual([[host, "/w/gone"], [host, "/w/kept"]]);
  });
});

describe("snapshot decoration through the backends", () => {
  it("indexes each backend once and resolves only the matching group, even for repeated targets", () => {
    const tmux = new TmuxBackend({ run: vi.fn() });
    const daemon = new DaemonBackend({} as DaemonBackendClient);
    const backends = new SessionBackends([tmux, daemon]);
    const panes = Array.from({ length: 500 }, (_, i) => pane({
      paneId: `%${i}`, sessionName: "work", windowIndex: i, currentPath: `/window/${i}`,
    }));
    const daemonPanes = [
      pane({ paneId: "d0123456789", sessionName: "work", currentPath: "/first" }),
      pane({ paneId: "d012345678a", sessionName: "work", currentPath: "/second" }),
      pane({ paneId: "d012345678b", sessionName: "d0123456789", currentPath: "/shadow" }),
    ];
    const tmuxCache = vi.spyOn(tmux, "cachedPanes").mockReturnValue([...daemonPanes, ...panes]);
    const daemonCache = vi.spyOn(daemon, "cachedPanes").mockReturnValue([...panes, ...daemonPanes]);
    const resolve = vi.spyOn(tmux, "resolveTarget");
    const daemonResolve = vi.spyOn(daemon, "resolveTarget");
    const sessions = panes.flatMap(({ paneId, windowIndex }) => [
      session({ tmuxPane: paneId }),
      session({ tmuxPane: `work:${windowIndex}.0` }),
      session({ tmuxPane: `work:0${windowIndex}.00` }),
    ]);
    const result = backends.decorate(host.id, [
      ...sessions, session({ provider: "moshi" }), session({ provider: "moshi" }),
      session({ provider: "moshi", tmuxPane: "d0123456789" }), session({ provider: "moshi", tmuxPane: "d012345678a" }),
    ]);
    expect(result.map((row) => row.cwd)).toEqual([
      ...panes.flatMap(({ currentPath }) => [currentPath, currentPath, currentPath]), "/first", "/first", "/first", "/second",
    ]);
    expect(tmuxCache).toHaveBeenCalledOnce();
    expect(daemonCache).toHaveBeenCalledOnce();
    expect(daemonResolve).toHaveBeenCalledOnce();
    expect(resolve).toHaveBeenCalledTimes(panes.length);
    expect(resolve.mock.calls.every(([list]) => list.length === 1)).toBe(true);
  });

  it("keeps tmux focus and hook selection for names, windows and explicit targets as panes change", () => {
    const tmux = new TmuxBackend({ run: vi.fn() });
    const backends = new SessionBackends([tmux]);
    const panes = [
      pane({ active: false, state: "working", currentPath: "/agent" }),
      pane({ paneId: "%2", paneIndex: 1, currentCommand: "zsh", state: undefined, currentPath: "/front" }),
      pane({ paneId: "%3", windowIndex: 1, windowActive: false, currentPath: "/back" }),
    ];
    vi.spyOn(tmux, "cachedPanes").mockReturnValue(panes);
    const sessions = ["work", "work:0", "work:01", "work:0.1", "%1", "%2", "%9", "gone"].map((tmuxPane) => session({ tmuxPane }));
    expect(backends.decorate("h1", sessions)).toEqual(sessions.map((row) => applyPaneState(row, panes)));
    panes[1].currentCommand = "codex";
    expect(backends.decorate("h1", sessions)).toEqual(sessions.map((row) => applyPaneState(row, panes)));
    expect(backends.decorate("h1", sessions)[0].cwd).toBe("/front");
  });

  it("overlays hook state exactly as the tmux pane listing did", async () => {
    const run = vi.fn(async () => ({ stdout: [
      "__MOSHI_PANES_BEGIN_V2__",
      ["%1", "work", "0", "0", "1", "1", "claude", "/srv/app", "waiting_permission", "claude", "PermissionRequest", "5", "1700000000", "5", "4242", "rm -rf build"].join("\t"),
      ["%2", "idle", "0", "0", "1", "1", "zsh", "/srv", "", "", "", "", "", "", "4343", ""].join("\t"),
      "__MOSHI_PANES_END_V2__",
    ].join("\n"), stderr: "", exitCode: 0 }));
    const tmux = new TmuxBackend({ run } as unknown as RemoteCommandRunner);
    const backends = new SessionBackends([tmux]);
    const sessions = [
      session({ id: "a", remoteSessionId: "work", hookState: { paneId: "%9", state: "idle", seq: 1 } }),
      session({ id: "b", remoteSessionId: "idle", hookState: { paneId: "%2", state: "idle", seq: 1 } }),
      session({ id: "c", provider: "shell", remoteSessionId: "shell:x" }),
      session({ id: "d", provider: "ccmux", remoteSessionId: "work", tmuxPane: "%1" }),
    ];
    // Nothing read yet: records stay as they are.
    expect(backends.decorate("h1", sessions)).toEqual(sessions);
    await backends.refreshPanes(host);
    const panes = tmux.cachedPanes("h1")!;
    expect(backends.decorate("h1", sessions)).toEqual(sessions.map((item) => applyPaneState(item, panes)));
    expect(backends.decorate("h1", sessions)[0]).toMatchObject({ runtimeState: "waiting", attentionType: "permission", pendingTool: "rm -rf build", hookState: { paneId: "%1", seq: 5 } });
  });

  it("bounds optional tmux reads without losing available daemon sessions or publishing late panes", async () => {
    vi.useFakeTimers();
    try {
      const run = vi.fn<RemoteCommandRunner["run"]>().mockImplementation(() => new Promise(() => undefined));
      const tmux = new TmuxBackend({ run });
      const daemon = new DaemonBackend({ listTerminals: vi.fn().mockResolvedValue([]) } as unknown as DaemonBackendClient);
      vi.spyOn(daemon, "serves").mockReturnValue(true);
      vi.spyOn(daemon, "panes").mockResolvedValue([]);
      vi.spyOn(daemon, "listSessions").mockResolvedValue([{ name: "alive", windows: 1, attachedClients: 1 }]);
      const backends = new SessionBackends([tmux, daemon]);
      const remote = { ...host, sessionKeeper: "daemon" as const };
      const controller = new AbortController();
      const sync = backends.syncHost(remote, controller.signal);
      const list = backends.listAllSessions(remote, controller.signal);
      await vi.advanceTimersByTimeAsync(1_500);
      await sync;
      expect(await list).toMatchObject([{ name: "alive", backend: "moshi" }]);
      expect(controller.signal.aborted).toBe(false);
      expect(run).toHaveBeenCalledTimes(2);
      for (const [, , options] of run.mock.calls) {
        expect(options?.retryableRead).toBe(true);
        expect(options?.signal?.aborted).toBe(true);
      }
      expect(tmux.cachedPanes(host.id)).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("forgets a host's terminals when reading them fails", async () => {
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    const forget = vi.spyOn(tmux, "forgetPanes");
    vi.spyOn(tmux, "panes").mockRejectedValue(new Error("no tmux"));
    await new SessionBackends([tmux]).refreshPanes(host);
    expect(forget).toHaveBeenCalledWith("h1");
  });

  it("finds a session's directory in the terminal decorate takes for it: the Agent's, else the one in front", () => {
    const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
    const backends = new SessionBackends([tmux]);
    const front = pane({ paneId: "%1", windowIndex: 1, currentCommand: "zsh", currentPath: "/tmp/front", state: undefined, agent: undefined });
    const agent = pane({ paneId: "%2", windowIndex: 0, windowActive: false, currentPath: "/srv/agent", state: "working" });
    const work = session({ id: "a", remoteSessionId: "work" });
    // With a running Agent in a window behind, the snapshot already says the Agent's directory, and
    // that wins over a found one; finding the same keeps the two from disagreeing.
    vi.spyOn(tmux, "cachedPanes").mockReturnValue([front, agent]);
    expect(backends.decorate("h1", [work])[0].cwd).toBe("/srv/agent");
    expect(backends.sessionDirectories("h1", [work])).toEqual({ a: "/srv/agent" });
    // Once the Agent ended, both go by the window in front, as `tmux display-message -t =work:` does.
    vi.spyOn(tmux, "cachedPanes").mockReturnValue([front, { ...agent, state: "ended" }]);
    expect(backends.decorate("h1", [work])[0].cwd).toBe("/tmp/front");
    expect(backends.sessionDirectories("h1", [work])).toEqual({ a: "/tmp/front" });
  });
});

describe("the tmux backend", () => {
  it("combines the tmux session and pane probes into one round trip", async () => {
    const row = (fields: string[]): string => fields.join("\t");
    const stdout = [
      "__MOSHI_HUB_TMUX_LIST_BEGIN_V1__",
      row(["work", "2", "1", "1700000000", "1700000100", "/srv/work"]),
      "__MOSHI_HUB_TMUX_LIST_END_V1__",
      "__MOSHI_PANES_BEGIN_V2__",
      row(["%7", "work", "0", "0", "1", "1", "codex", "/srv/work", "idle", "codex", "Stop", "4", "1700000100", "", "7007", "title from hook"]),
      "__MOSHI_PANES_END_V2__",
    ].join("\n");
    const run = vi.fn(async () => ({ stdout, stderr: "", exitCode: 0 }));
    const backend = new TmuxBackend({ run } as unknown as RemoteCommandRunner);
    await new SessionBackends([backend]).syncHost(host, new AbortController().signal);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith(host, ["sh", "-lc", expect.stringContaining("tmux list-sessions")], expect.objectContaining({ retryableRead: true }));
    expect(run).toHaveBeenCalledWith(host, ["sh", "-lc", expect.stringContaining("tmux list-panes")], expect.objectContaining({ retryableRead: true }));
    expect(backend.cachedPanes(host.id)).toEqual([expect.objectContaining({
      paneId: "%7", sessionName: "work", currentPath: "/srv/work", state: "idle", agent: "codex", detail: "title from hook",
    })]);
  });

  it("runs the same tmux commands as the services it wraps", async () => {
    const calls: Array<readonly string[]> = [];
    const runner = { run: vi.fn(async (_host: HostRecord, argv: readonly string[]) => {
      calls.push(argv);
      return { stdout: argv.includes("#{session_name}") ? "work\n" : "/srv/app\n", stderr: "", exitCode: 0 };
    }) } as unknown as RemoteCommandRunner;
    const backend = new TmuxBackend(runner);
    const service = new TmuxService(runner);
    await backend.captureRecent(host, "work", 25);
    await service.captureRecent(host, "work", 25);
    await backend.captureContext(host, "%3");
    await service.captureContext(host, "%3");
    await backend.captureHistory(host, "work");
    await service.captureHistory(host, "work");
    expect(await backend.sessionName(host, "%3")).toBe(await service.sessionName(host, "%3"));
    await backend.killSession(host, "work");
    await service.kill(host, "work");
    for (let index = 0; index < calls.length; index += 2) expect(calls[index]).toEqual(calls[index + 1]);
    expect(backend.attachCommand("work", "c1")).toContain("attach-session -f active-pane -t '=work'");
    expect(backend.isTerminalId("%3")).toBe(true);
    expect(backend.stateKey("%3")).toBe("pane-3");
  });
});


it("publishes unknown turn state for a hookless Agent before any backend pane snapshot exists", () => {
  const backends = new SessionBackends([new TmuxBackend({ run: vi.fn() })]);
  expect(backends.decorate("h1", [session({ agentType: "kiro", runtimeState: "working" })])[0].runtimeState).toBe("unknown");
});

it("lets OSC fill retained state when the host reports disabled/untrusted hooks, then lets a new hook reclaim it",()=>{
  const backend=new TmuxBackend({run:vi.fn()}); const backends=new SessionBackends([backend]);
  const current=pane({paneId:"%1",agent:"codex",currentCommand:"codex",state:"working",seq:7,updatedAt:1,programStatus:{state:"done",app:"codex",active:true,seq:2,stateSince:2000,observedAt:2000}});
  vi.spyOn(backend,"cachedPanes").mockReturnValue([current]);
  const status={hostId:"h1",scriptCurrent:true,tmuxSupported:true,installed:true,claude:{available:false,installedEvents:[],complete:false,untrustedEvents:[]},codex:{available:true,installedEvents:["PreToolUse"],complete:true,untrustedEvents:["PreToolUse"]}};
  backends.noteHookStatus(status,2000);
  expect(backends.decorate("h1",[session({agentType:"codex"})])[0]).toMatchObject({runtimeState:"completed",turnStateSource:"program-status"});
  current.updatedAt=Date.now()/1000;current.seq=8;
  expect(backends.decorate("h1",[session({agentType:"codex"})])[0]).toMatchObject({runtimeState:"working",turnStateSource:"hook"});
});


it("includes discovered process identity when listing sessions for attachment", async () => {
  const tmux = new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner);
  vi.spyOn(tmux, "listSessions").mockResolvedValue([{ name: "work", windows: 1, attachedClients: 0 }]);
  vi.spyOn(tmux, "cachedPanes").mockReturnValue([pane({ currentCommand: "codex-aarch64-apple-darwin", state: undefined, agent: undefined })]);
  const backends = new SessionBackends([tmux]);
  await expect(backends.listAllSessions(host)).resolves.toEqual([{
    name: "work", windows: 1, attachedClients: 0, backend: "tmux", cwd: "/srv", currentCommand: "codex-aarch64-apple-darwin", agentType: "codex",
  }]);
});

it("fills missing daemon cwd from its own cached pane, preserving reported cwd and rejecting invalid paths", async () => {
  const daemon = new DaemonBackend({} as DaemonBackendClient);
  const terminals = ["d0123456789", "d012345678a", "d012345678b", "d012345678c"].map((terminalId, index) => ({
    name: "work", terminalId, windows: 1, attachedClients: 0, ...(index === 1 ? { cwd: "/reported" } : {}),
  }));
  vi.spyOn(daemon, "listSessions").mockResolvedValue(terminals);
  vi.spyOn(daemon, "cachedPanes").mockReturnValue([
    pane({ paneId: terminals[0].terminalId, currentPath: "/srv/linked/src" }),
    pane({ paneId: terminals[1].terminalId, currentPath: "/different" }),
    pane({ paneId: terminals[2].terminalId, currentPath: "relative" }),
  ]);
  const listed = await new SessionBackends([daemon]).listAllSessions({ ...host, sessionKeeper: "daemon" });
  expect(listed.map((item) => [item.terminalId, item.cwd])).toEqual([
    ["d0123456789", "/srv/linked/src"], ["d012345678a", "/reported"],
    ["d012345678b", undefined], ["d012345678c", undefined],
  ]);
});
