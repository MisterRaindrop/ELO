import { userInfo } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { HeadlessEmulator } from "../../daemon/emulation/headless-emulator";
import { capturePane } from "../../daemon/terminal/capture-pane";
import type { HostRecord, SessionRecord } from "../../shared/contracts";
import type { DaemonEvent, ProcessInfo, TerminalInfo } from "../../daemon/protocol/daemon-protocol";
import { DaemonConnectionError } from "../daemon/daemon-client";
import type { ManagedTerminal } from "../daemon/daemon-manager";
import type { SessionSubagent } from "../../shared/subagent-roster";
import type { RemoteCommandRunner } from "../remote";
import { daemonWanted } from "./daemon-presence";
import { TerminalSessionEndedError } from "../terminal/TerminalSessionEndedError";
import { DaemonBackend, paneState, type DaemonBackendClient } from "./DaemonBackend";
import { SnapshotCoordinator, startHostPolling } from "../application/snapshot-coordinator";
import { SessionBackends } from "./SessionBackends";
import { sessionBackendId, SessionNameTakenError } from "./session-backend";
import { TmuxBackend } from "./TmuxBackend";
import * as processInfo from "../../daemon/terminal/process-info";
import { createSplitSession } from "./terminal-split";

// The operations themselves are tested in daemon-agent-ops.test.ts and, against a real daemon,
// in DaemonBackend.integration.test.ts; here only the hand-over is checked.
vi.mock("../daemon/daemon-agent-ops", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../daemon/daemon-agent-ops")>()),
  guardedSendText: vi.fn(async () => "sent"),
  guardedPaste: vi.fn(async () => "not_agent"),
  guardedApprovalKey: vi.fn(async () => "stale"),
  guardedChoiceKeys: vi.fn(async () => "sent"),
  startAgent: vi.fn(async () => "started"),
  markState: vi.fn(async () => true),
  readPayload: vi.fn(async () => ({ last_assistant_message: "done" })),
  markIdle: vi.fn(async () => false),
}));
const agentOps = await import("../daemon/daemon-agent-ops");

const local = { id: "local", address: "127.0.0.1", sshPort: 22, username: userInfo().username, displayName: "Mac" } as HostRecord;
const remote = { id: "remote", address: "10.0.0.5", displayName: "devbox" } as HostRecord;
const scratch = mkdtempSync(join(tmpdir(), "zzdb-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function terminal(overrides: Partial<TerminalInfo> = {}): ManagedTerminal {
  return {
    id: "d0123456789", name: "work", pid: 4242, cols: 80, rows: 24, createdAtMs: 1_700_000_000_000,
    lastActivityAtMs: 1_700_000_100_000, attachedClients: 1, oscCwd: "/srv/osc", title: null,
    alternateScreen: false, mouseTracking: false, coldRestored: false, options: {}, daemonVersion: "0.9.0", ...overrides,
  };
}

const nestedSubagent: SessionSubagent = {
  id: "nested:codex:12", source: "hook-nested", agent: "codex", state: "waiting", attention: "permission",
  detail: "Approve Bash", pid: 12, startedAtMs: 100, updatedAtMs: 200,
};

class FakeDaemon implements DaemonBackendClient {
  readonly listeners = new Set<(event: DaemonEvent) => void>();
  notify = vi.fn(() => true);
  onEvent = (listener: (event: DaemonEvent) => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  emit(event: DaemonEvent): void { for (const listener of this.listeners) listener(event); }
  terminals: ManagedTerminal[] = [];
  processInfo: ProcessInfo = { foreground: "zsh", foregroundPid: 4243, pid: 4242, cwd: "/srv/app", agentInTree: false };
  readonly calls: Array<[string, unknown]> = [];
  listTerminals = vi.fn(async () => this.terminals.map((item) => ({ ...item })));
  createTerminal = vi.fn(async (request: { name?: string; cwd?: string; cols: number; rows: number; command?: string }) => {
    const created = terminal({ id: `d${String(this.terminals.length).padStart(10, "a")}`, name: request.name ?? "x", attachedClients: 0 });
    this.terminals.push(created);
    return created;
  });
  request = vi.fn(async (type: string, payload: { id: string } & Record<string, unknown>) => {
    this.calls.push([type, payload]);
    if (type === "processInfo") return { ...this.processInfo };
    if (type === "capture") return { text: `capture:${payload.id}:${payload.historyLines}:${payload.escapes === true}` };
    if (type === "kill") {
      this.terminals = this.terminals.filter((item) => item.id !== payload.id);
      return { killed: true };
    }
    throw new Error(`unexpected ${type}`);
  }) as unknown as DaemonBackendClient["request"];
  findByOption = vi.fn(async () => []);
}

let daemon: FakeDaemon;
let clock: number;
let backend: DaemonBackend;
beforeEach(() => {
  daemon = new FakeDaemon();
  clock = 0;
  backend = new DaemonBackend(daemon, { now: () => clock, gitRoot: async () => "/srv" });
});

it.each(["claude", "codex", "antigravity"] as const)("passes %s restore identity and resume progress to supervisor panes", (agent) => {
  const agentSession = { agent, sessionId: "same-conversation" };
  const daemon = { lineageId: "terminal-lineage", generation: 2, agentSession, resume: { state: "resumed" as const, ...agentSession } };
  expect(paneState(terminal({ daemon, options: { "@moshi_agent": agent } }), undefined)).toMatchObject({ agent, daemon });
});

describe("DaemonBackend sessions", () => {
  it("uses the owner for local terminal IDs and skips all process probes for guarded input", async () => {
    const target = terminal({ options: { "@moshi_state": "idle", "@moshi_seq": "17" } });
    const connectedTerminal = vi.fn().mockResolvedValue(target);
    Object.assign(daemon, { connectedTerminal });
    expect(await backend.inputPane(local, target.id)).toMatchObject({ paneId: target.id, state: "idle", seq: 17 });
    expect(connectedTerminal).toHaveBeenCalledWith(target.id);
    expect(daemon.listTerminals).not.toHaveBeenCalled();
    daemon.terminals = [target, ...Array.from({ length: 99 }, (_, i) => terminal({ id: "other" + i, name: "other" }))];
    expect((await backend.inputPane(local, "work")).paneId).toBe(target.id);
    expect(daemon.listTerminals).toHaveBeenCalledWith({ target: "work" });
    expect(daemon.calls).toEqual([]);
  });

  it("lists daemon terminals like tmux sessions, marked as moshi, with where the shell said it is", async () => {
    daemon.terminals = [terminal(), terminal({ id: "d1", name: "quiet", oscCwd: null })];
    expect(await backend.listSessions(local)).toEqual([{
      name: "work", backend: "moshi", terminalId: "d0123456789", windows: 1, attachedClients: 1,
      createdAt: new Date(1_700_000_000_000).toISOString(), lastActivityAt: new Date(1_700_000_100_000).toISOString(),
      cwd: "/srv/osc",
    }, {
      name: "quiet", backend: "moshi", terminalId: "d1", windows: 1, attachedClients: 1,
      createdAt: new Date(1_700_000_000_000).toISOString(), lastActivityAt: new Date(1_700_000_100_000).toISOString(),
    }]);
  });

  it("identifies both restored terminals with the same name and kills only the requested ID", async () => {
    daemon.terminals = [terminal(), terminal({ id: "d0000000001" })];
    const [first, second] = await backend.listSessions(local);
    expect(first).toMatchObject({ name: "work", terminalId: "d0123456789", nameCollision: "primary" });
    expect(second).toMatchObject({ name: "work", terminalId: "d0000000001", nameCollision: "secondary" });
    await backend.killSession(local, "d0000000001");
    expect(daemon.terminals.map(({ id }) => id)).toEqual(["d0123456789"]);
  });

  it("serializes competing exclusive and normal requests for the same terminal name", async () => {
    const input = { hostId: local.id, name: "same" };
    const [first, second, reopened] = await Promise.allSettled([
      backend.createSession(local, { ...input, exclusive: true }),
      backend.createSession(local, { ...input, exclusive: true }),
      backend.createSession(local, input),
    ]);
    expect(first.status).toBe("fulfilled");
    expect(second).toMatchObject({ status: "rejected", reason: expect.any(SessionNameTakenError) });
    expect(reopened).toEqual(first);
    expect(daemon.createTerminal).toHaveBeenCalledOnce();
  });

  it("asks nothing of the daemon for a remote host, and refuses to create there", async () => {
    daemon.terminals = [terminal()];
    expect(await backend.listSessions(remote)).toEqual([]);
    expect(await backend.panes(remote)).toEqual([]);
    expect(daemon.listTerminals).not.toHaveBeenCalled();
    await expect(backend.createSession(remote, { hostId: "remote", name: "x" })).rejects.toThrow("远程主机暂不支持");
    expect(backend.serves(remote)).toBe(false);
  });

  it("leaves the daemon alone on a Mac that does not want it", async () => {
    const quiet = new DaemonBackend(daemon, { wanted: () => false });
    expect(await quiet.panes(local)).toEqual([]);
    expect(await quiet.listSessions(local)).toEqual([]);
    expect(daemon.listTerminals).not.toHaveBeenCalled();
  });

  it("creates a terminal by name in its directory with the shell command, and returns one that exists", async () => {
    const withShell = new DaemonBackend(daemon, { shellCommand: async () => "exec moshi-shell" });
    const created = await withShell.createSession(local, { hostId: "local", name: "proj", cwd: scratch });
    expect(created).toMatchObject({ name: "proj", backend: "moshi", attachedClients: 0 });
    expect(daemon.createTerminal).toHaveBeenCalledWith({ name: "proj", cwd: scratch, cols: 80, rows: 24, command: "exec moshi-shell" });
    await withShell.createSession(local, { hostId: "local", name: "proj" });
    expect(daemon.createTerminal).toHaveBeenCalledTimes(1);
    // A caller that types into what it made refuses a name already taken.
    await expect(withShell.createSession(local, { hostId: "local", name: "proj", exclusive: true })).rejects.toBeInstanceOf(SessionNameTakenError);
    expect(daemon.createTerminal).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing directory with tmux's words, so a split retries without one", async () => {
    await expect(backend.createSession(local, { hostId: "local", name: "p", cwd: join(scratch, "gone") }))
      .rejects.toThrow(/initial directory/u);
    await expect(backend.createSession(local, { hostId: "local", name: "bad name" })).rejects.toThrow("会话名");
    expect(daemon.createTerminal).not.toHaveBeenCalled();
  });

  it("uses a live remote match first and requires a full census to confirm a missing target", async () => {
    const connectedTerminal = vi.fn<NonNullable<DaemonBackendClient["connectedTerminal"]>>()
      .mockResolvedValueOnce(terminal()).mockResolvedValue(undefined);
    const client = Object.assign(daemon, { connectedTerminal });
    const remoteBackend = new DaemonBackend(daemon, { remote: {
      wanted: () => true, client: () => client, list: vi.fn(), directoryExists: vi.fn(), gitRoot: vi.fn(),
    } });
    try {
      await expect(remoteBackend.terminalId(remote, "work")).resolves.toBe("d0123456789");
      expect(client.listTerminals).not.toHaveBeenCalled();
      daemon.terminals = [terminal({ id: "replacement" })];
      await expect(remoteBackend.terminalId(remote, "work")).resolves.toBe("replacement");
      expect(client.listTerminals).toHaveBeenCalledExactlyOnceWith({ target: "work" });
      client.listTerminals.mockRejectedValueOnce(new DaemonConnectionError("incomplete", true));
      await expect(remoteBackend.terminalId(remote, "missing")).rejects.toMatchObject({ retryable: true });
      await expect(remoteBackend.terminalId(remote, "missing")).rejects.toBeInstanceOf(TerminalSessionEndedError);
    } finally {
      remoteBackend.dispose();
    }
  });

  it("propagates retryable discovery failures until an authoritative listing succeeds", async () => {
    daemon.terminals = [terminal()];
    const unreachable = new DaemonConnectionError("VPN lost", true);
    daemon.listTerminals.mockRejectedValueOnce(unreachable);
    await expect(backend.terminalId(local, "work")).rejects.toBe(unreachable);
    await expect(backend.terminalId(local, "work")).resolves.toBe("d0123456789");
    await expect(backend.terminalId(local, "missing")).rejects.toBeInstanceOf(TerminalSessionEndedError);
  });

  it("kills a session by name and resolves names", async () => {
    daemon.terminals = [terminal()];
    expect(await backend.sessionName(local, "d0123456789")).toBe("work");
    expect(await backend.sessionName(local, "work")).toBe("work");
    await backend.killSession(local, "work");
    expect(daemon.calls).toContainEqual(["kill", { id: "d0123456789" }]);
    await expect(backend.sessionName(local, "work")).rejects.toThrow("已不存在");
    await expect(backend.terminalId(local, "work")).rejects.toBeInstanceOf(TerminalSessionEndedError);
  });

  it("splits a daemon session into a new daemon terminal where the source is", async () => {
    daemon.terminals = [terminal({ name: "work" })];
    const created: unknown[] = [];
    const sessions = {
      list: async () => [] as SessionRecord[],
      create: async (_host: HostRecord, input: unknown) => {
        created.push(input);
        return { id: "new" } as SessionRecord;
      },
    };
    daemon.processInfo = { ...daemon.processInfo, cwd: scratch };
    const backends = new SessionBackends([new TmuxBackend({ run: vi.fn() } as unknown as RemoteCommandRunner), backend]);
    const source = { id: "s", provider: "moshi", hostId: "local", remoteSessionId: "work", tmuxPane: "work", runtimeState: "ready" } as SessionRecord;
    await createSplitSession({ backends, sessions }, local, source, undefined);
    expect(daemon.createTerminal).toHaveBeenCalledWith(expect.objectContaining({ name: "work-1", cwd: scratch }));
    expect(created).toEqual([{ hostId: "local", kind: "moshi", name: "work-1", tmuxTarget: daemon.terminals[1].id, cwd: scratch }]);
  });
});

describe("DaemonBackend terminals", () => {
  it("merges hooked, OSC, and process-tree subagents, retaining hook state for a shared PID", () => {
    const value = terminal({ observedAtMs: 500, subagents: [nestedSubagent], programStatus: {
      state: "idle", active: true, seq: 1, observedAt: 400, stateSince: 400,
      children: [{ id: "research", state: "working", app: "claude" }],
    } });
    expect(paneState(value, { ...daemon.processInfo, nestedAgents: [{ pid: 12, agent: "codex" }, { pid: 13, agent: "gemini" }] }).subagents).toEqual([
      nestedSubagent,
      { id: "osc:research", source: "program-status", agent: "claude", state: "working", updatedAtMs: 500 },
      { id: "proc:gemini:13", source: "process-tree", agent: "gemini", state: "working", pid: 13, startedAtMs: 500, updatedAtMs: 500 },
    ]);
    expect(paneState(terminal(), daemon.processInfo)).not.toHaveProperty("subagents");
  });

  it("reads panes in one list, with tmux's fields and the hook options", async () => {
    daemon.terminals = [terminal({ options: {
      "@moshi_state": "waiting_permission", "@moshi_agent": "claude", "@moshi_event": "PermissionRequest",
      "@moshi_seq": "5", "@moshi_ts": "1700000000", "@moshi_permseq": "5", "@moshi_detail": "rm -rf\nbuild",
    } })];
    daemon.processInfo = { foreground: "2.1.3", foregroundPid: 1, pid: 4242, cwd: "/srv/app", agentInTree: true };
    const [pane] = await backend.panes(local);
    expect(pane).toEqual({
      paneId: "d0123456789", sessionName: "work", windowIndex: 0, paneIndex: 0, active: true, windowActive: true,
      currentCommand: "2.1.3", currentPath: "/srv/app", state: "waiting_permission", agent: "claude",
      event: "PermissionRequest", seq: 5, createdAtMs: 1_700_000_000_000, updatedAt: 1700000000, permissionSeq: 5, panePid: 4242, detail: "rm -rf build",
    });
    expect(backend.cachedPanes("local")).toEqual([pane]);
    backend.forgetPanes("local");
    expect(backend.cachedPanes("local")).toBeUndefined();
  });

  it("reads process facts at most every fifteen seconds, answering from the cache meanwhile", async () => {
    daemon.terminals = [terminal()];
    await backend.panes(local);
    await backend.panes(local);
    const processReads = (): number => daemon.calls.filter(([type]) => type === "processInfo").length;
    for (clock of [5_000, 10_000, 14_999]) await backend.panes(local);
    expect(processReads()).toBe(1);
    daemon.processInfo = { ...daemon.processInfo, foreground: "codex" };
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const request = daemon.request.bind(daemon);
    daemon.request = vi.fn(async (type, payload) => {
      const result = request(type, payload);
      if (type === "processInfo") await gate;
      return result;
    }) as typeof daemon.request;
    clock = 18_000;
    // Stale: answered from the cache while the refresh runs.
    expect((await backend.panes(local))[0].currentCommand).toBe("zsh");
    finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(processReads()).toBe(2);
    expect((await backend.panes(local))[0].currentCommand).toBe("codex");
  });

  it("spreads probes across the jitter window even with five-second polls and cancels on forget", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0.9).mockReturnValueOnce(0.2).mockReturnValueOnce(0.8);
    const live = new DaemonBackend(daemon);
    try {
      daemon.terminals = [terminal(), terminal({ id: "d0000000001" })];
      await live.panes(local);
      for (let i = 0; i < 3; i++) {
        await vi.advanceTimersByTimeAsync(5_000);
        await live.panes(local);
      }
      await vi.advanceTimersByTimeAsync(599);
      expect(daemon.calls).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(daemon.calls.slice(2)).toEqual([["processInfo", { id: terminal().id }]]);
      await vi.advanceTimersByTimeAsync(1_800);
      expect(daemon.calls.slice(3)).toEqual([["processInfo", { id: "d0000000001" }]]);
      await vi.advanceTimersByTimeAsync(15_000);
      await live.panes(local);
      live.forgetPanes(local.id);
      const count = daemon.calls.length;
      await vi.advanceTimersByTimeAsync(3_000);
      expect(daemon.calls).toHaveLength(count);
    } finally {
      live.dispose();
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shares one in-flight probe across panes, project and wheel reads without caching direct reads", async () => {
    daemon.terminals = [terminal({ alternateScreen: true })];
    daemon.processInfo = { ...daemon.processInfo, foreground: "codex" };
    const request = daemon.request.bind(daemon);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    daemon.request = vi.fn(async (type, payload) => {
      const result = request(type, payload);
      await gate;
      return result;
    }) as typeof daemon.request;
    const pending = Promise.all([backend.panes(local), backend.currentProjectPath(local, "work"), backend.needsPageWheel(local, "work")]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(daemon.calls).toEqual([["processInfo", { id: terminal().id }]]);
    finish();
    const [panes, project, wheel] = await pending;
    expect(panes[0].currentCommand).toBe("codex");
    expect(project.cwd).toBe("/srv/app");
    expect(wheel).toBe(true);
    daemon.processInfo = { ...daemon.processInfo, foreground: "vim" };
    expect(await backend.needsPageWheel(local, "work")).toBe(false);
    expect(daemon.calls).toHaveLength(2);
  });

  it("retries a first process read that fails, and never keeps a failure for two seconds", async () => {
    daemon.terminals = [terminal()];
    daemon.processInfo = { ...daemon.processInfo, foreground: "claude" };
    const answer = daemon.request;
    let failures = 1;
    daemon.request = vi.fn(async (type: string, payload: { id: string }) => {
      if (type === "processInfo" && failures-- > 0) throw new Error("ps timed out");
      return answer(type as never, payload as never);
    }) as unknown as DaemonBackendClient["request"];
    // The first read fails once: retried at once, so takeover sees the Agent, not "unknown".
    expect((await backend.panes(local))[0].currentCommand).toBe("claude");
    // Both reads fail: nothing is cached, and the next read, even within two seconds, asks again.
    daemon.terminals = [terminal({ id: "d0000000001" })];
    failures = 2;
    expect((await backend.panes(local))[0].currentCommand).toBe("");
    clock = 500;
    expect((await backend.panes(local))[0].currentCommand).toBe("claude");
  });

  it("falls back to the shell's reported directory when the process one is unknown", async () => {
    daemon.terminals = [terminal()];
    daemon.processInfo = { ...daemon.processInfo, cwd: null };
    expect((await backend.panes(local))[0].currentPath).toBe("/srv/osc");
  });

  it("resolves a target by id or name among its own terminals only", () => {
    const own = { paneId: "d0123456789", sessionName: "work" } as never;
    const tmux = { paneId: "%1", sessionName: "work" } as never;
    expect(backend.resolveTarget([tmux, own], "work")).toBe(own);
    expect(backend.resolveTarget([tmux, own], "d0123456789")).toBe(own);
    expect(backend.resolveTarget([tmux], "work")).toBeUndefined();
    expect(backend.isTerminalId("d0123456789")).toBe(true);
    expect(backend.isTerminalId("%1")).toBe(false);
    expect(backend.isTerminalId("work")).toBe(false);
    expect(backend.stateKey("d0123456789")).toBe("moshi-d0123456789");
    expect(() => backend.stateKey("%1")).toThrow();
  });

  it.each(["/opt/bin/codex", "codex-custom"])("guards EOF for %s and discards cached process facts and an in-flight pane read", async (expectedCommand) => {
    const target = terminal();
    daemon.terminals = [target];
    daemon.processInfo.foreground = expectedCommand;
    expect((await backend.panes(local))[0].currentCommand).toBe(expectedCommand);
    let finish!: (terminals: ManagedTerminal[]) => void;
    daemon.listTerminals.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const pending = backend.panes(local);
    daemon.request = vi.fn().mockResolvedValueOnce({ result: "sent", options: {} }).mockImplementation(daemon.request);

    await expect(backend.sendEof(local, target.id, expectedCommand)).resolves.toBe("sent");
    expect(daemon.request).toHaveBeenCalledExactlyOnceWith("guardedWrite", {
      id: target.id,
      expect: { foreground: "agent", foregroundCommand: expectedCommand },
      steps: [{ literal: "\x04" }],
    });
    daemon.processInfo.foreground = "zsh";
    const fresh = backend.panes(local);
    finish([target]);
    expect(fresh).not.toBe(pending);
    expect((await fresh)[0].currentCommand).toBe("zsh");
    await pending;
  });

  it("skips EOF when the owning daemon cannot check the exact foreground command", async () => {
    const supportsGuardedForegroundCommand = vi.fn(() => false);
    Object.assign(daemon, { supportsGuardedForegroundCommand });
    const id = terminal().id;
    await expect(backend.sendEof(local, id, "codex")).resolves.toBe("busy");
    expect(supportsGuardedForegroundCommand).toHaveBeenCalledExactlyOnceWith(id);
    expect(daemon.request).not.toHaveBeenCalled();
  });

  it.each(["shell", "not_agent", "busy", "gone"])("reports busy when the daemon refuses EOF with %s", async (result) => {
    daemon.request = vi.fn().mockResolvedValue({ result });
    await expect(backend.sendEof(local, terminal().id, "codex")).resolves.toBe("busy");
    expect(daemon.request).toHaveBeenCalledOnce();
  });

  it("validates the target and command before EOF and rejects an unexpected acknowledgement", async () => {
    daemon.request = vi.fn().mockResolvedValue({ result: "stale" });
    await expect(backend.sendEof(local, "%1", "codex")).rejects.toThrow("Invalid daemon terminal id");
    for (const command of ["", "  ", "codex\n", "co\x00dex"]) {
      await expect(backend.sendEof(local, terminal().id, command)).rejects.toThrow("Invalid expected command");
    }
    expect(daemon.request).not.toHaveBeenCalled();
    await expect(backend.sendEof(local, terminal().id, "codex")).rejects.toThrow("发送退出信号失败");
    expect(daemon.request).toHaveBeenCalledOnce();
  });

  it.each([
    { written: true },
    { written: true, accepted: true, flushed: true },
  ])("requires an acknowledged Ctrl+C for the specified daemon terminal (%j)", async (reply) => {
    daemon.request = vi.fn().mockResolvedValue(reply);
    await expect(backend.sendCancel(local, "d0123456789")).resolves.toBe("sent");
    expect(daemon.request).toHaveBeenCalledExactlyOnceWith("write", { id: "d0123456789", data: "\x03", waitForWrite: true });
  });

  it.each([
    { written: false },
    { written: true, accepted: false },
    { written: true, flushed: false },
    undefined,
  ])("rejects an unconfirmed daemon cancel (%j)", async (reply) => {
    daemon.request = vi.fn().mockResolvedValue(reply);
    await expect(backend.sendCancel(local, "d0123456789")).rejects.toThrow("Terminal cancel was not confirmed");
    expect(daemon.request).toHaveBeenCalledOnce();
  });

  it("validates the terminal ID before cancelling and propagates write failures without retrying", async () => {
    daemon.request = vi.fn().mockRejectedValue(new Error("daemon disconnected"));
    await expect(backend.sendCancel(local, "%1")).rejects.toThrow("Invalid daemon terminal id");
    expect(daemon.request).not.toHaveBeenCalled();
    await expect(backend.sendCancel(local, "d0123456789")).rejects.toThrow("daemon disconnected");
    expect(daemon.request).toHaveBeenCalledOnce();
  });

  it("captures like tmux capture-pane -J with the line counts each reader uses", async () => {
    daemon.terminals = [terminal()];
    expect(await backend.capture(local, "d0123456789", { escapes: true })).toBe("capture:d0123456789:60:true");
    expect(await backend.capture(local, "d0123456789", { lines: 5 })).toBe("capture:d0123456789:5:false");
    expect(await backend.captureHistory(local, "work")).toBe("capture:d0123456789:20000:false");
    expect(await backend.captureRecent(local, "work", 5_000)).toBe("capture:d0123456789:2000:false");
    expect(await backend.captureContext(local, "work")).toBe("capture:d0123456789:200:false");
  });

  it.each([
    ["first row\x1b[3;1Hthird row", "first row\n\nthird row\n"],
    ["overwrite this text\rreplacement\x1b[K", "replacement\n\n\n"],
    ["row1\x1b[2B\x1b[1Grow3", "row1\n\nrow3\n"],
    ["\x1b[32m$ codex --cloud\x1b[0m\r\n", "$ codex --cloud\n\n\n"],
    ["", ""],
  ])("renders the saved normal screen as captured rows for %j", async (scrollbackAnsi, expected) => {
    daemon.request = vi.fn().mockResolvedValue({
      modes: { alternateScreen: true }, cols: 80, rows: 3, scrollbackAnsi, snapshotAnsi: "active screen",
    });
    expect(await backend.captureNormalScreen(local, "d0123456789")).toBe(expected);
    expect(daemon.request).toHaveBeenCalledExactlyOnceWith("snapshot", { id: "d0123456789", scrollbackRows: 40 });
  });

  it("matches the live capture after restoring a serialized normal screen with limited history", async () => {
    const source = new HeadlessEmulator({ cols: 20, rows: 3 });
    try {
      await source.write("old\r\nretained\r\nfirst row\r\n\r\n$ codex --cloud");
      await source.write("\x1b[?1049h\x1b[Hactive screen");
      const snapshot = source.getSnapshot({ scrollbackRows: 1 });
      await source.write("\x1b[?1049l");
      daemon.request = vi.fn().mockResolvedValueOnce(snapshot)
        .mockResolvedValueOnce({ text: capturePane(source.xterm, { historyLines: 1 }) });
      const normal = await backend.captureNormalScreen(local, "d0123456789", { lines: 1 });
      expect(normal).toBe("retained\nfirst row\n\n$ codex --cloud\n");
      expect(normal).toBe(await backend.capture(local, "d0123456789", { lines: 1 }));
      expect(daemon.request).toHaveBeenNthCalledWith(1, "snapshot", { id: "d0123456789", scrollbackRows: 1 });
    } finally {
      source.dispose();
    }
  });

  it("returns no separate normal screen in inline mode", async () => {
    daemon.request = vi.fn().mockResolvedValue({ modes: { alternateScreen: false }, scrollbackAnsi: "inline history" });
    expect(await backend.captureNormalScreen(local, "d0123456789")).toBeUndefined();
  });

  it("knows Codex's full-screen transcript and the project directory", async () => {
    daemon.terminals = [terminal({ alternateScreen: true })];
    daemon.processInfo = { ...daemon.processInfo, foreground: "codex" };
    expect(await backend.needsPageWheel(local, "work")).toBe(true);
    daemon.terminals = [terminal({ alternateScreen: true, mouseTracking: true })];
    expect(await backend.needsPageWheel(local, "work")).toBe(false);
    expect(await backend.currentProjectPath(local, "work")).toEqual({ cwd: "/srv/app", projectPath: "/srv" });
  });

  it("uses the filesystem root as the project directory when Git reports it", async () => {
    daemon.terminals = [terminal()];
    const backend = new DaemonBackend(daemon, { gitRoot: async () => "/" });

    expect(await backend.currentProjectPath(local, "work")).toEqual({ cwd: "/srv/app", projectPath: "/" });
  });

  it("has no borders and no ssh attach, and sizes only the views it knows", async () => {
    expect(await backend.setBorder()).toEqual({ windowStatus: "", paneFormat: "" });
    await expect(backend.restoreBorder()).resolves.toBeUndefined();
    expect(await backend.setClientSize(local, "no-such-view", true)).toBe(false);
    expect(() => backend.attachCommand()).toThrow("不经 ssh");
  });

  it("checks pending input only for valid daemon pane IDs without a daemon round trip", () => {
    expect(backend.hasPendingInput(local, "d0123456789")).toBe(false);
    expect(() => backend.hasPendingInput(local, "%1")).toThrow("Invalid daemon terminal id");
    expect(daemon.request).not.toHaveBeenCalled();
    expect(daemon.notify).not.toHaveBeenCalled();
  });

  it("passes a supervisor's expected daemon generation through every checked input", async () => {
    const identity = { lineageId: "same-terminal", generation: 2 };
    await backend.sendApprovalKey(local, "d0123456789", "y", "5", undefined, identity);
    expect(agentOps.guardedApprovalKey).toHaveBeenCalledWith(daemon, "d0123456789", "y", "5", undefined, identity);
    await backend.sendChoiceKeys(local, "d0123456789", ["Enter"], "idle", 5, identity);
    expect(agentOps.guardedChoiceKeys).toHaveBeenCalledWith(daemon, "d0123456789", ["Enter"], "idle", 5, identity);
  });

  it("hands checked writes and hook payloads to the daemon-side Agent operations", async () => {
    expect(await backend.sendText(local, "d0123456789", "hi", 3, { mark: true })).toBe("sent");
    expect(agentOps.guardedSendText).toHaveBeenCalledWith(daemon, "d0123456789", "hi", 3, { mark: true });
    expect(await backend.pasteText(local, "d0123456789", "x")).toBe("not_agent");
    expect(agentOps.guardedPaste).toHaveBeenCalledWith(daemon, "d0123456789", "x");
    expect(await backend.sendApprovalKey(local, "d0123456789", "1", "7", 6)).toBe("stale");
    expect(agentOps.guardedApprovalKey).toHaveBeenCalledWith(daemon, "d0123456789", "1", "7", 6);
    expect(await backend.sendChoiceKeys(local, "d0123456789", ["Down", "Enter"], "idle", 4)).toBe("sent");
    expect(agentOps.guardedChoiceKeys).toHaveBeenCalledWith(daemon, "d0123456789", ["Down", "Enter"], "idle", 4);
    expect(await backend.startAgent(local, "d0123456789", "codex", "gpt")).toBe("started");
    expect(agentOps.startAgent).toHaveBeenCalledWith(daemon, "d0123456789", "codex", "gpt");
    expect(await backend.markState(local, "d0123456789", "working", "MoshiStalled", 2)).toBe(true);
    expect(agentOps.markState).toHaveBeenCalledWith(daemon, "d0123456789", "working", "MoshiStalled", 2);
    expect(await backend.markIdle(local, "d0123456789", "MoshiDenied", 2)).toBe(false);
    expect(agentOps.markIdle).toHaveBeenCalledWith(daemon, "d0123456789", "MoshiDenied", 2);
    expect(await backend.readPayload(local, "d0123456789", "stop")).toEqual({ last_assistant_message: "done" });
    expect(agentOps.readPayload).toHaveBeenCalledWith(daemon, "d0123456789", "stop");
    await expect(backend.sendText(local, "%1", "hi", 3)).rejects.toThrow("Invalid daemon terminal id");
    await expect(backend.sendText(remote, "d0123456789", "hi", 3)).rejects.toThrow("远程主机");
  });
});

describe("daemon and tmux side by side", () => {
  const tmuxRunner = (): { runner: RemoteCommandRunner; run: ReturnType<typeof vi.fn> } => {
    const run = vi.fn(async () => { throw new Error("ssh: connect to host 127.0.0.1 port 22: Connection refused"); });
    return { runner: { run } as unknown as RemoteCommandRunner, run };
  };

  it("maps the moshi provider to the daemon and picks the keeper by host", () => {
    expect(sessionBackendId({ provider: "moshi" })).toBe("moshi");
    expect(sessionBackendId({ provider: "moshi" }, { includeCcmux: true })).toBe("moshi");
    const tmux = new TmuxBackend(tmuxRunner().runner);
    const backends = new SessionBackends([tmux, backend]);
    expect(backends.forHost({ ...local, sessionKeeper: "daemon" })).toBe(backend);
    expect(backends.forHost({ ...local, sessionKeeper: "tmux" })).toBe(tmux);
    // A record saved before the setting existed (this Mac's 127.0.0.1 too) keeps tmux, as before.
    expect(backends.forHost(local)).toBe(tmux);
    expect(backends.forHost(remote)).toBe(tmux);
    // A remote host set to the daemon gets its own daemon deployed there.
    expect(backends.forHost({ ...remote, sessionKeeper: "daemon" })).toBe(backend);
    expect(backends.forSession({ provider: "moshi" })).toBe(backend);
    expect(backends.forTerminal("d0123456789")).toBe(backend);
    expect(backends.forTerminal("%3")).toBe(tmux);
    // Without a daemon backend every host keeps tmux.
    expect(new SessionBackends([tmux]).forHost(local)).toBe(tmux);
  });

  it("still lists daemon terminals on this Mac when tmux over ssh is unreachable", async () => {
    daemon.terminals = [terminal()];
    const backends = new SessionBackends([new TmuxBackend(tmuxRunner().runner), backend]);
    expect((await backends.panes(local)).map((pane) => pane.paneId)).toEqual(["d0123456789"]);
  });

  it("lists daemon and tmux sessions of this Mac together, keeper first, each marked", async () => {
    daemon.terminals = [terminal({ name: "kept" })];
    const tmux = new TmuxBackend(tmuxRunner().runner);
    vi.spyOn(tmux, "listSessions").mockResolvedValue([{ name: "old", windows: 2, attachedClients: 0 }]);
    const backends = new SessionBackends([tmux, backend]);
    const mac = { ...local, sessionKeeper: "daemon" as const };
    expect((await backends.listAllSessions(mac)).map((item) => [item.name, item.backend])).toEqual([["kept", "moshi"], ["old", "tmux"]]);
    // Remote login off: tmux cannot answer, the daemon sessions still show.
    vi.spyOn(tmux, "listSessions").mockRejectedValue(new Error("Connection refused"));
    expect((await backends.listAllSessions(mac)).map((item) => item.name)).toEqual(["kept"]);
    // A remote host asks tmux alone, and its failure is the host's.
    await expect(backends.listAllSessions(remote)).rejects.toThrow("Connection refused");
  });

  it("still lists a running daemon's terminals on a Mac switched back to tmux, and leaves an unused daemon alone", async () => {
    daemon.terminals = [terminal({ name: "left" })];
    const tmux = new TmuxBackend(tmuxRunner().runner);
    vi.spyOn(tmux, "listSessions").mockResolvedValue([{ name: "old", windows: 1, attachedClients: 0 }]);
    let running = true;
    const wanted = (host: HostRecord): boolean => daemonWanted(host, { localUser: local.username, hasDaemonSessions: false, daemonRunning: running });
    const backends = new SessionBackends([tmux, new DaemonBackend(daemon, { wanted })]);
    const mac = { ...local, sessionKeeper: "tmux" as const };
    expect((await backends.listAllSessions(mac)).map((item) => [item.name, item.backend])).toEqual([["old", "tmux"], ["left", "moshi"]]);
    // No daemon running and none in the list: the daemon is not asked (asking would start it).
    running = false;
    daemon.listTerminals.mockClear();
    expect((await backends.listAllSessions(mac)).map((item) => item.name)).toEqual(["old"]);
    expect(daemon.listTerminals).not.toHaveBeenCalled();
  });

  it("says where each kept session is from the terminals host sync listed, hook state or not, asking the host nothing more", async () => {
    const row = (fields: string[]): string => fields.join("\t");
    const listing = [
      "Last login: banner from .profile",
      "__MOSHI_PANES_BEGIN_V2__",
      // `11` has a second window that is not in front; the window in front is where it is.
      row(["%1", "11", "0", "0", "1", "1", "zsh", "/home/dev/src/app", "", "", "", "", "", "", "4001", ""]),
      row(["%2", "11", "1", "0", "1", "0", "vim", "/tmp", "", "", "", "", "", "", "4002", ""]),
      // Claude without Moshi's hooks: no hook state, so the snapshot never gave it a directory.
      row(["%3", "claude-seltest", "0", "0", "1", "1", "claude", "/home/dev/src/sel", "", "", "", "", "", "", "4003", ""]),
      row(["%4", "11-1", "0", "0", "1", "1", "codex", "/home/dev/src/app/lib", "idle", "codex", "Stop", "3", "1700000000", "", "4004", ""]),
      row(["%5", "odd", "0", "0", "1", "1", "zsh", "relative/dir", "", "", "", "", "", "", "4005", ""]),
      row(["%6", "blank", "0", "0", "1", "1", "zsh", "", "", "", "", "", "", "", "4006", ""]),
      "__MOSHI_PANES_END_V2__",
    ].join("\n");
    const run = vi.fn(async () => ({ stdout: listing, stderr: "", exitCode: 0 }));
    const tmux = new TmuxBackend({ run } as unknown as RemoteCommandRunner);
    daemon.terminals = [terminal({ name: "moshi-img" })];
    daemon.processInfo = { ...daemon.processInfo, cwd: "/Users/dev/img" };
    const backends = new SessionBackends([tmux, backend]);
    const kept = (id: string, provider: SessionRecord["provider"], name: string, extra: Partial<SessionRecord> = {}): SessionRecord =>
      ({ id, hostId: "local", provider, remoteSessionId: name, runtimeState: "idle", ...extra });
    const sessions = [
      kept("t-11", "tmux", "11"),
      kept("t-sel", "tmux", "claude-seltest"),
      kept("t-11-1", "tmux", "11-1", { tmuxPane: "%4" }),
      kept("t-gone", "tmux", "gone"),
      kept("t-odd", "tmux", "odd"),
      kept("t-blank", "tmux", "blank"),
      kept("m-img", "moshi", "moshi-img", { tmuxPane: "d0123456789" }),
      // Plain shells and ccmux sessions have no terminal a backend lists for them.
      kept("s-1", "shell", "moshi-1"),
      kept("c-1", "ccmux", "11", { tmuxPane: "%1" }),
      kept("other-host", "tmux", "11", { hostId: "elsewhere" }),
    ];
    // Before host sync listed the terminals there is nothing to say, and nothing is asked.
    expect(backends.sessionDirectories("local", sessions)).toEqual({});
    expect(run).not.toHaveBeenCalled();

    await backends.refreshPanes(local);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(local, ["sh", "-c", expect.stringContaining("tmux list-panes -a -F")],
      expect.objectContaining({ retryableRead: true }));
    const listings = daemon.listTerminals.mock.calls.length;
    expect(backends.sessionDirectories("local", sessions)).toEqual({
      "t-11": "/home/dev/src/app",
      "t-sel": "/home/dev/src/sel",
      "t-11-1": "/home/dev/src/app/lib",
      "m-img": "/Users/dev/img",
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(daemon.listTerminals).toHaveBeenCalledTimes(listings);
    // The records are left as they were.
    expect(sessions[0]).not.toHaveProperty("cwd");
  });

  it("fails a read when tmux had terminals there, and on a remote host as before", async () => {
    const tmux = new TmuxBackend(tmuxRunner().runner);
    const backends = new SessionBackends([tmux, backend]);
    await expect(backends.panes(remote)).rejects.toThrow("Connection refused");
    vi.spyOn(tmux, "cachedPanes").mockReturnValue([{ paneId: "%1" } as never]);
    await expect(backends.panes(local)).rejects.toThrow("Connection refused");
  });
});

it("gives launch environment privately to the daemon terminal creator", async () => {
  await backend.createSession(local, { hostId: local.id, name: "secret", launchEnv: { API_KEY: "private-api-key" } });
  expect(daemon.createTerminal).toHaveBeenCalledWith(expect.objectContaining({ env: { MOSHI_AGENT_ENV_API_KEY: "private-api-key" } }));
});

it("restarts only the selected host's daemon client", async () => {
  const localRestart = vi.fn().mockResolvedValue(undefined);
  const remoteRestart = vi.fn().mockResolvedValue(undefined);
  const remoteClient = { ...daemon, restart: remoteRestart } as unknown as DaemonBackendClient;
  const client = vi.fn(() => remoteClient);
  const own = new DaemonBackend(Object.assign(daemon, { restart: localRestart }), {
    remote: { wanted: () => true, client, list: vi.fn().mockResolvedValue([]), directoryExists: vi.fn(), gitRoot: vi.fn() },
  });
  await own.restartDaemon(remote);
  expect(client).toHaveBeenCalledExactlyOnceWith(remote);
  expect(remoteRestart).toHaveBeenCalledOnce();
  expect(localRestart).not.toHaveBeenCalled();
});

it("enriches both local tmux list paths and never probes a remote pane against local PIDs", async () => {
  const tmux = new TmuxBackend({} as RemoteCommandRunner);
  const pane = { paneId: "%5", panePid: 900, sessionName: "a", windowIndex: 0, paneIndex: 0, active: true, windowActive: true,
    currentCommand: "agy", currentPath: "/tmp", seq: 1, agent: "antigravity" as const, state: "idle" as const };
  vi.spyOn(tmux.service, "listWithPanes").mockResolvedValue({ sessions: [], panes: [{ ...pane }] });
  vi.spyOn(tmux.hookStates, "refresh").mockImplementation(async () => [{ ...pane }]);
  const probe = vi.spyOn(processInfo, "nestedAgentsInProcessTree").mockResolvedValueOnce([{ pid: 901, agent: "antigravity", command: "task-4" }])
    .mockResolvedValue([]);
  try {
    expect((await tmux.listSessionsAndPanes(local)).panes?.[0].subagents).toMatchObject([{ pid: 901, detail: "task-4" }]);
    expect(probe).toHaveBeenCalledWith(900, expect.objectContaining({ tmux: true, terminalId: "%5" }));
    expect((await tmux.panes(local))[0].subagents).toBeUndefined();
    expect(tmux.cachedPanes(local.id)?.[0].subagents).toBeUndefined();
    await tmux.panes(remote);
    expect(probe).toHaveBeenCalledTimes(2);
  } finally { vi.restoreAllMocks(); }
});

describe("daemon live snapshot delivery", () => {
  it.each(["options", "subagents", "list"])("retries a late task after %s and stops polling once it drains", async via => {
    vi.useFakeTimers();
    const live = new DaemonBackend(daemon);
    const options = { "@moshi_agent": "antigravity", "@moshi_state": "idle", "@moshi_event": "Stop", "@moshi_seq": "3" };
    const count = () => daemon.calls.filter(([type]) => type === "processInfo").length;
    try {
      daemon.terminals = [terminal({ options: { ...options, "@moshi_state": via === "subagents" ? "idle" : "working", "@moshi_event": "PreInvocation" } })];
      await live.panes(local);
      daemon.terminals = [terminal({ options })];
      if (via === "list") await live.panes(local);
      else if (via === "options") daemon.emit({ type: "event", event: "options", sessionId: terminal().id, options });
      else daemon.emit({ type: "event", event: "subagents", sessionId: terminal().id, subagents: [] });
      await vi.advanceTimersByTimeAsync(1499);
      expect(count()).toBe(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(count()).toBe(3);
      daemon.processInfo = { ...daemon.processInfo, nestedAgents: [{ pid: 5100, agent: "antigravity", command: "task-9" }] };
      await vi.advanceTimersByTimeAsync(2999);
      expect(count()).toBe(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(live.cachedPanes(local.id)?.[0].subagents).toMatchObject([{ state: "working", detail: "task-9" }]);
      daemon.processInfo = { ...daemon.processInfo, nestedAgents: undefined };
      await vi.advanceTimersByTimeAsync(1500);
      expect(live.cachedPanes(local.id)?.[0].subagents).toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(count()).toBe(5);
    } finally { live.dispose(); vi.useRealTimers(); }
  });

  it("limits empty Stop probes and cancels retries on a new working turn", async () => {
    vi.useFakeTimers();
    const live = new DaemonBackend(daemon);
    const options = { "@moshi_agent": "antigravity", "@moshi_state": "idle", "@moshi_event": "Stop" };
    try {
      daemon.terminals = [terminal({ options })];
      await live.panes(local);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(daemon.calls).toHaveLength(3);
      daemon.emit({ type: "event", event: "options", sessionId: terminal().id, options });
      await vi.advanceTimersByTimeAsync(25);
      daemon.emit({ type: "event", event: "options", sessionId: terminal().id, options: { ...options, "@moshi_state": "working" } });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(daemon.calls).toHaveLength(5);
    } finally { live.dispose(); vi.useRealTimers(); }
  });

  it.each(["claude", "codex"])("drains a process-only child under idle %s without a new hook", async agent => {
    vi.useFakeTimers();
    const live = new DaemonBackend(daemon);
    try {
      daemon.terminals = [terminal({ options: { "@moshi_agent": agent, "@moshi_state": "idle" } })];
      daemon.processInfo = { ...daemon.processInfo, nestedAgents: [{ pid: 12, agent: "codex" }] };
      expect((await live.panes(local))[0].subagents).toHaveLength(1);
      daemon.processInfo = { ...daemon.processInfo, nestedAgents: undefined };
      await vi.advanceTimersByTimeAsync(1500);
      expect(live.cachedPanes(local.id)?.[0].subagents).toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally { live.dispose(); vi.useRealTimers(); }
  });

  it.each(["finished", "unavailable", "forgotten"])("refreshes only a live idle Antigravity roster until %s", async outcome => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const live = new DaemonBackend(daemon, { onChanged: changed });
    try {
      daemon.terminals = [terminal({ options: { "@moshi_agent": "antigravity", "@moshi_state": "idle" } })];
      daemon.processInfo = { ...daemon.processInfo, foreground: "agy", nestedAgents: [
        { pid: 5100, agent: "antigravity", command: "task-9" },
      ] };
      const [pane] = await live.panes(local);
      expect(pane).toMatchObject({ state: "idle", subagents: [
        { pid: 5100, agent: "antigravity", state: "working", detail: "task-9", source: "process-tree" },
      ] });
      const readCount = () => vi.mocked(daemon.request).mock.calls.filter(([type]) => type === "processInfo").length;
      expect(readCount()).toBe(1);
      if (outcome === "forgotten") live.forgetPanes(local.id);
      if (outcome === "unavailable") vi.mocked(daemon.request).mockRejectedValueOnce(new Error("unreachable"));
      daemon.processInfo = { ...daemon.processInfo, nestedAgents: undefined };
      await vi.advanceTimersByTimeAsync(1499);
      expect(readCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      if (outcome !== "forgotten") {
        expect(live.cachedPanes(local.id)?.[0]).not.toHaveProperty("subagents");
        expect(changed).toHaveBeenCalledExactlyOnceWith(local.id);
      }
      await vi.advanceTimersByTimeAsync(20_000);
      expect(readCount()).toBe(outcome === "forgotten" ? 1 : 2);
    } finally {
      live.dispose();
      vi.useRealTimers();
    }
  });

  it("does not project a cached task into a new process or a different hook state", () => {
    const info = { ...daemon.processInfo, nestedAgents: [{ pid: 5100, agent: "antigravity", command: "task-9" }] };
    const options = { "@moshi_agent": "antigravity", "@moshi_state": "idle" };
    expect(paneState(terminal({ pid: 999, options }), info)).not.toHaveProperty("subagents");
    expect(paneState(terminal({ options: { ...options, "@moshi_agent": "codex" } }), info)).not.toHaveProperty("subagents");
    expect(paneState(terminal({ options: { ...options, "@moshi_state": "ended" } }), info)).not.toHaveProperty("subagents");
  });

  it("discards a process probe started before a child push and publishes only its fresh replacement", async () => {
    const observations: string[][] = [];
    const live = new DaemonBackend(daemon, { now: () => clock, onChanged: () => {
      observations.push(live.cachedPanes(local.id)?.[0]?.subagents?.map((child) => child.id) ?? []);
    } });
    daemon.terminals = [terminal()];
    await live.panes(local);
    const request = daemon.request.bind(daemon);
    let finish!: (info: ProcessInfo) => void;
    daemon.request = vi.fn((type, payload) => type === "processInfo"
      ? new Promise<ProcessInfo>((resolve) => { finish = resolve; }) : request(type, payload)) as typeof daemon.request;
    clock += 18_000;
    await live.panes(local);
    daemon.emit({ type: "event", event: "subagents", sessionId: terminal().id, subagents: [nestedSubagent] });
    finish({ ...daemon.processInfo, nestedAgents: [{ pid: 99, agent: "claude" }] });
    await new Promise((resolve) => setImmediate(resolve));
    expect(observations.flat()).not.toContain("proc:claude:99");
    expect(live.cachedPanes(local.id)?.[0].subagents).toEqual([nestedSubagent]);
    finish(daemon.processInfo);
    await new Promise((resolve) => setImmediate(resolve));
    expect(live.cachedPanes(local.id)?.[0].subagents).toEqual([nestedSubagent]);
    live.dispose();
  });

  it("publishes live subagent pushes and clears empty rosters without changing parent hook state", async () => {
    const changed = vi.fn();
    const live = new DaemonBackend(daemon, { onChanged: changed });
    daemon.terminals = [terminal({ options: { "@moshi_agent": "antigravity", "@moshi_state": "idle", "@moshi_seq": "3" } })];
    await live.panes(local);
    const observedAtMs = 500;
    daemon.emit({ type: "event", event: "subagents", sessionId: terminal().id, subagents: [nestedSubagent], observedAtMs });
    expect(live.cachedPanes(local.id)?.[0]).toMatchObject({ state: "idle", agent: "antigravity", seq: 3, subagents: [nestedSubagent] });
    // A remote daemon's clock can differ from this Mac's; child pushes keep that clock domain.
    expect(live.cachedPanes(local.id)?.[0].observedAtMs).toBe(observedAtMs);
    expect(changed).toHaveBeenCalledExactlyOnceWith(local.id);
    daemon.emit({ type: "event", event: "subagents", sessionId: terminal().id, subagents: [] });
    expect(live.cachedPanes(local.id)?.[0]).not.toHaveProperty("subagents");
    expect(changed).toHaveBeenCalledTimes(2);
    live.dispose();
  });

  it.each([false, true])("keeps the latest subagent push over a stale in-flight list (clear=%s)", async (clear) => {
    const live = new DaemonBackend(daemon);
    daemon.terminals = [terminal({ subagents: [nestedSubagent] })];
    await live.panes(local);
    let finish!: (value: ManagedTerminal[]) => void;
    daemon.listTerminals.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const listing = live.panes(local);
    daemon.emit({ type: "event", event: "subagents", sessionId: terminal().id, subagents: [{ ...nestedSubagent, detail: "Intermediate" }] });
    const subagents = clear ? [] : [{ ...nestedSubagent, detail: "Newest", updatedAtMs: 300 }];
    daemon.emit({ type: "event", event: "subagents", sessionId: terminal().id, subagents });
    // A different event channel cannot displace the subagent revision.
    daemon.emit({ type: "event", event: "options", sessionId: terminal().id, options: { "@moshi_state": "idle" } });
    finish([terminal({ subagents: [nestedSubagent] })]);
    const [pane] = await listing;
    if (clear) expect(pane).not.toHaveProperty("subagents");
    else expect(pane.subagents).toEqual(subagents);
    expect(live.cachedPanes(local.id)).toEqual([pane]);
    live.dispose();
  });

  it("publishes background nested-agent arrivals, detail changes, and exits while foreground and cwd stay the same", async () => {
    const changed = vi.fn();
    const live = new DaemonBackend(daemon, { now: () => clock, onChanged: changed });
    daemon.terminals = [terminal()];
    await live.panes(local);
    const request = daemon.request.bind(daemon);
    let gate: Promise<void>;
    daemon.request = vi.fn(async (type, payload) => {
      const info = request(type, payload);
      if (type === "processInfo") await gate;
      return info;
    }) as typeof daemon.request;
    let changes = 0;
    const observations: Array<{ nestedAgents: ProcessInfo["nestedAgents"]; expectedChanges: number }> = [
      { nestedAgents: [{ pid: 12, agent: "codex", command: "codex exec" }], expectedChanges: 1 },
      { nestedAgents: [{ pid: 12, agent: "codex", command: "codex exec" }], expectedChanges: 1 },
      { nestedAgents: [{ pid: 12, agent: "codex", command: "codex review" }], expectedChanges: 2 },
      { nestedAgents: undefined, expectedChanges: 3 },
    ];
    for (const { nestedAgents, expectedChanges } of observations) {
      daemon.processInfo = { ...daemon.processInfo, nestedAgents };
      let finish!: () => void;
      gate = new Promise<void>((resolve) => { finish = resolve; });
      clock += 18_000;
      await live.panes(local);
      expect(changed).toHaveBeenCalledTimes(changes);
      finish();
      await new Promise((resolve) => setImmediate(resolve));
      changes = expectedChanges;
      expect(changed).toHaveBeenCalledTimes(changes);
      if (nestedAgents) expect(live.cachedPanes(local.id)?.[0].subagents).toMatchObject([{ pid: 12, detail: nestedAgents[0].command }]);
      else expect(live.cachedPanes(local.id)?.[0]).not.toHaveProperty("subagents");
    }
    expect(changed).toHaveBeenLastCalledWith(local.id);
    live.dispose();
  });

  it.each(["list", "processInfo"])("keeps first-list pushes received while %s is pending, including newly discovered terminals", async (during) => {
    const live = new DaemonBackend(daemon);
    const old = terminal();
    const added = terminal({ id: "dnewterminal", name: "new" });
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    daemon.terminals = [old, added];
    if (during === "list") daemon.listTerminals.mockImplementationOnce(async () => { await gate; return [old, added]; });
    else {
      const request = daemon.request.bind(daemon);
      daemon.request = vi.fn(async (type, payload) => { if (type === "processInfo") await gate; return request(type, payload); }) as typeof daemon.request;
    }
    const listing = live.panes(local);
    const concurrent = live.panes(local);
    expect(daemon.listTerminals).toHaveBeenCalledOnce();
    await Promise.resolve();
    await Promise.resolve();
    daemon.emit({ type: "event", event: "options", sessionId: old.id, options: { "@moshi_agent": "codex", "@moshi_state": "idle", "@moshi_seq": "9" } });
    daemon.emit({ type: "event", event: "programStatus", sessionId: added.id, programStatus: { state: "done", active: true, seq: 3, observedAt: 1234, stateSince: 1234 } });
    daemon.emit({ type: "event", event: "subagents", sessionId: added.id, subagents: [nestedSubagent] });
    finish();
    const panes = await listing;
    expect(await concurrent).toEqual(panes);
    expect(panes).toHaveLength(2);
    expect(panes.find((pane) => pane.paneId === old.id)).toMatchObject({ seq: 9, state: "idle" });
    expect(panes.find((pane) => pane.paneId === added.id)).toMatchObject({ programStatus: { state: "done" }, subagents: [nestedSubagent] });
    expect(live.cachedPanes(local.id)).toEqual(panes);
    live.dispose();
  });

  it("isolates foreground facts for identical terminal IDs on different hosts", async () => {
    const other = new FakeDaemon();
    daemon.terminals = [terminal()]; other.terminals = [terminal()];
    other.processInfo = { ...other.processInfo, foreground: "codex", cwd: "/remote" };
    const live = new DaemonBackend(daemon, { remote: {
      wanted: () => true, client: () => other, list: () => other.listTerminals(), directoryExists: vi.fn(), gitRoot: vi.fn(),
    } });
    expect((await live.panes(local))[0]).toMatchObject({ currentCommand: "zsh" });
    expect((await live.panes(remote))[0]).toMatchObject({ currentCommand: "codex", currentPath: "/remote" });
    live.dispose();
  });

  it.each(["poll", "project"])("repeats a %s lookup invalidated by a hook while it was in flight", async (source) => {
    const changed = vi.fn();
    const live = new DaemonBackend(daemon, { now: () => clock, onChanged: changed, gitRoot: async () => undefined });
    daemon.terminals = [terminal()];
    await live.panes(local);
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const request = daemon.request.bind(daemon);
    let reads = 0;
    daemon.request = vi.fn(async (type, payload) => {
      const result = request(type, payload);
      if (type === "processInfo" && reads++ === 0) await gate;
      return result;
    }) as typeof daemon.request;
    clock = 18_000;
    const project = source === "project" ? live.currentProjectPath(local, "work") : undefined;
    if (!project) await live.panes(local);
    else await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(1);
    daemon.processInfo = { ...daemon.processInfo, foreground: "codex" };
    daemon.emit({ type: "event", event: "options", sessionId: terminal().id, options: { "@moshi_agent": "codex", "@moshi_state": "working", "@moshi_seq": "2" } });
    expect(reads).toBe(1);
    finish();
    await project;
    await new Promise((resolve) => setImmediate(resolve));
    expect(reads).toBe(2);
    expect(live.cachedPanes(local.id)?.[0]).toMatchObject({ currentCommand: "codex", state: "working", seq: 2 });
    live.dispose();
  });

  it("unsubscribes removed hosts and cannot repopulate a forgotten host from a late list", async () => {
    const live = new DaemonBackend(daemon);
    let finish!: (value: ManagedTerminal[]) => void;
    daemon.listTerminals.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = live.panes(local);
    expect(daemon.listeners.size).toBe(1);
    live.retainHosts(new Set());
    expect(daemon.listeners.size).toBe(0);
    finish([terminal()]);
    expect(await pending).toEqual([]);
    expect(live.cachedPanes(local.id)).toBeUndefined();
    live.dispose();
    expect(await live.panes(local)).toEqual([]);
    expect(daemon.listeners.size).toBe(0);
  });

  it.each(["options", "programStatus"] as const)("publishes %s in 75ms even while an SSH host is stalled", async (event) => {
    vi.useFakeTimers();
    const terminalInfo = terminal();
    daemon.terminals = [terminalInfo];
    daemon.processInfo = { ...daemon.processInfo, foreground: "agy" };
    const live = new DaemonBackend(daemon, { onChanged: (id) => coordinator.scheduleStatusRefresh(id) });
    const backends = new SessionBackends([live]);
    let stalled = false;
    const snapshot = vi.fn(async (host: HostRecord) => {
      if (host.id === remote.id && stalled) return new Promise<SessionRecord[]>(() => {});
      if (host.id === local.id) await live.panes(local);
      return [];
    });
    const coordinator = new SnapshotCoordinator({ list: async () => [] }, { list: async () => [local, remote] }, { snapshot }, "zh-CN",
      { list: async () => [{ id: "s", provider: "moshi", hostId: local.id, remoteSessionId: "work", agentType: "antigravity", runtimeState: "ready" }] }, undefined, undefined,
      { decorateSessions: (id, sessions) => backends.decorate(id, sessions) });
    const stop = startHostPolling(coordinator);
    try {
      await coordinator.initialize();
      stalled = true;
      await vi.advanceTimersByTimeAsync(5_000);
      const updates = vi.fn();
      coordinator.subscribe(updates);
      if (event === "options") daemon.emit({ type: "event", event, sessionId: terminalInfo.id,
        options: { "@moshi_agent": "antigravity", "@moshi_state": "waiting_permission", "@moshi_event": "PermissionRequest", "@moshi_seq": "2", "@moshi_ts": String(Date.now() / 1000) } });
      else daemon.emit({ type: "event", event, sessionId: terminalInfo.id,
        programStatus: { state: "blocked", kind: "permission", active: true, seq: 1, app: "antigravity", stateSince: Date.now(), observedAt: Date.now() } });
      expect(live.cachedPanes(local.id)?.[0]).toMatchObject(event === "options" ? { state: "waiting_permission" } : { programStatus: { state: "blocked" } });
      await vi.advanceTimersByTimeAsync(75);
      expect(coordinator.getSnapshot().hosts[0].sessions[0]).toMatchObject({ runtimeState: "waiting", attentionType: "permission" });
      expect(updates).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_925);
      expect(snapshot.mock.calls.filter(([host]) => host.id === local.id)).toHaveLength(3);
      expect(snapshot.mock.calls.filter(([host]) => host.id === remote.id)).toHaveLength(2);
      // A disabled host cannot be reconnected by a queued live update.
      coordinator.disconnectHost(local.id);
      coordinator.scheduleStatusRefresh(local.id);
      await vi.advanceTimersByTimeAsync(75);
      expect(coordinator.getSnapshot().hosts[0].runtimeState).toBe("disconnected");
    } finally { stop(); live.dispose(); coordinator.disposeStatusRefresh(); vi.clearAllTimers(); vi.useRealTimers(); }
    expect(daemon.listeners.size).toBe(0);
  });

  it("publishes changed process facts when a stale background refresh finishes", async () => {
    const changed = vi.fn();
    const live = new DaemonBackend(daemon, { now: () => clock, onChanged: changed });
    daemon.terminals = [terminal()];
    await live.panes(local);
    clock = 18_000;
    daemon.processInfo = { ...daemon.processInfo, foreground: "codex", cwd: "/new" };
    await live.panes(local);
    await new Promise((resolve) => setImmediate(resolve));
    expect(changed).toHaveBeenCalledWith(local.id);
    expect(live.cachedPanes(local.id)?.[0]).toMatchObject({ currentCommand: "codex", currentPath: "/new" });
    live.dispose();
  });
});
