import { TerminalSessionEndedError } from "./TerminalSessionEndedError";
import { describe, expect, it, vi } from "vitest";
import { TerminalManager } from "./TerminalManager";
import { deletingWorktree } from "../worktrees/worktree-guard-fixture";
import type { DisposableLike, PtyExitEvent, PtyLike, PtySpawn } from "./types";

class FakePty implements PtyLike {
  readonly writes: Array<string | Buffer> = [];
  readonly resizes: Array<[number, number]> = [];
  readonly kill = vi.fn();
  readonly pause = vi.fn();
  readonly resume = vi.fn();
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: PtyExitEvent) => void>();

  write(data: string | Buffer): void {
    this.writes.push(data);
  }

  resize(columns: number, rows: number): void {
    this.resizes.push([columns, rows]);
  }

  onData(listener: (data: string) => void): DisposableLike {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener: (event: PtyExitEvent) => void): DisposableLike {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  emitData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  emitExit(event: PtyExitEvent): void {
    for (const listener of this.exitListeners) listener(event);
  }
}

function createManager(spawn: PtySpawn, noteTmuxClients = true, createConnectionId = () => "connection-1"): TerminalManager {
  return new TerminalManager({
    spawn,
    noteTmuxClients,
    createConnectionId,
    resolveTarget: () => ({
      host: {
        id: "host-1",
        address: "server.test",
        sshPort: 22,
        username: "dev",
        authKind: "ssh-agent",
        preferredTransport: "mosh",
      },
      session: {
        id: "session-1",
        provider: "ccmux",
        remoteSessionId: "work",
        tmuxPane: "%1",
      },
    }),
  });
}

describe("TerminalManager", () => {
  it("opens no plain shell in a worktree that is being deleted, but still attaches to a session there", async () => {
    const spawn = vi.fn(() => new FakePty());
    let provider: "shell" | "tmux" = "shell";
    const manager = new TerminalManager({
      spawn,
      resolveTarget: () => ({
        host: { id: "host-1", address: "server.test", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh" },
        session: { id: "session-1", provider, remoteSessionId: "work", cwd: "/w/gone" },
      }),
    });
    deletingWorktree("/w/gone");
    const view = { hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 };
    await expect(manager.open(view)).rejects.toThrow("正在删除");
    expect(spawn).not.toHaveBeenCalled();
    provider = "tmux";
    await manager.open(view);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("has a tmux client note its name only where window sizing takes part", async () => {
    for (const note of [true, false]) {
      const commands: string[] = [];
      const manager = createManager((file, args) => {
        commands.push([file, ...args].join(" "));
        return new FakePty();
      }, note);
      const opened = await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
      expect(opened.tmuxClient).toBe(note ? true : undefined);
      expect(commands.join("\n").includes("@moshi_client_connection_1")).toBe(note);
    }
  });

  it("preserves an adopted PTY's unknown exit status", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const exit = vi.fn();
    manager.onExit(exit);
    const { connectionId } = await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
    pty.emitExit({ exitCode: 0, reason: "process-exit", exitStatusUnknown: true });
    expect(exit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ connectionId, exitCode: 0, exitStatusUnknown: true }));
  });

  it("owns write, resize, data, exit, and cleanup for a connection", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const chunks: string[] = [];
    const exit = vi.fn();
    manager.onData((chunk) => chunks.push(`${chunk.connectionId}:${chunk.data}`));
    manager.onExit(exit);

    const opened = await manager.open({
      hostId: "host-1",
      sessionId: "session-1",
      columns: 120,
      rows: 40,
    });
    expect(opened).toEqual({ connectionId: "connection-1", transport: "mosh", tmuxClient: true });

    manager.write(opened.connectionId, "ls\r");
    manager.resize(opened.connectionId, 100, 30);
    pty.emitData("output");
    expect(chunks).toEqual([]);
    manager.ready(opened.connectionId);
    manager.ready(opened.connectionId);
    pty.emitExit({ exitCode: 7, signal: 15 });

    expect(pty.writes).toEqual(["ls\r"]);
    expect(pty.resizes).toContainEqual([100, 30]);
    expect(chunks).toEqual(["connection-1:output"]);
    expect(exit).toHaveBeenCalledExactlyOnceWith({ connectionId: opened.connectionId, exitCode: 7, signal: 15, transport: "mosh" });
    expect(manager.close(opened.connectionId)).toBe(false);
    expect(pty.kill).not.toHaveBeenCalled();
    expect(manager.has(opened.connectionId)).toBe(false);
    expect(() => manager.write(opened.connectionId, "ignored")).toThrow("Unknown terminal");
  });

  it("writes xterm's binary input byte for byte, and text UTF-8 encoded", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const opened = await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 130, rows: 40 });
    // An X10 wheel report at column 121: its column byte is 0x99, which UTF-8 would make two bytes.
    manager.write(opened.connectionId, "\x1b[M`\x99#", { binary: true });
    manager.write(opened.connectionId, "é");
    expect(pty.writes).toEqual([Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x99, 0x23]), "é"]);
  });

  it("pauses and resumes reading a PTY for the renderer's flow control, once per change", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const { connectionId } = await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });

    manager.setPaused(connectionId, true);
    manager.setPaused(connectionId, true);
    expect(pty.pause).toHaveBeenCalledTimes(1);
    manager.setPaused(connectionId, true, "restore");
    manager.setPaused(connectionId, false);
    expect(pty.resume).not.toHaveBeenCalled();
    manager.setPaused(connectionId, false, "restore");
    manager.setPaused(connectionId, false);
    expect(pty.resume).toHaveBeenCalledTimes(1);

    // A report that arrives after the connection ended is ignored.
    manager.close(connectionId);
    expect(() => manager.setPaused(connectionId, true)).not.toThrow();
    expect(pty.pause).toHaveBeenCalledTimes(1);
  });

  it("buffers the first screen until the renderer is ready, then streams live data", async () => {
    vi.useFakeTimers();
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const chunks: string[] = [];
    manager.onData((chunk) => chunks.push(chunk.data));

    const opened = await manager.open({
      hostId: "host-1",
      sessionId: "session-1",
      columns: 80,
      rows: 24,
    });
    pty.emitData("first ");
    pty.emitData("screen");
    expect(chunks).toEqual([]);

    manager.ready(opened.connectionId);
    pty.emitData(" live");

    expect(chunks).toEqual(["first screen", " live"]);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(pty.writes).toEqual([]);
    manager.close(opened.connectionId);
    vi.useRealTimers();
  });

  it("bounds and pauses an unready terminal's startup output", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const chunks: string[] = [];
    manager.onData((chunk) => chunks.push(chunk.data));
    const { connectionId } = await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
    for (let index = 0; index < 10; index += 1) pty.emitData("x".repeat(100_000));
    expect(pty.pause).toHaveBeenCalledOnce();
    manager.ready(connectionId);
    expect(chunks).toHaveLength(1);
    expect(chunks[0].length).toBeLessThan(300_000);
    expect(chunks[0]).toContain("启动输出过多");
    expect(pty.resume).toHaveBeenCalledOnce();
    manager.close(connectionId);
  });

  it("falls back to SSH when the local Mosh process cannot be spawned", async () => {
    const sshPty = new FakePty();
    const spawn = vi.fn<PtySpawn>((executable) => {
      if (executable === "mosh") throw new Error("ENOENT");
      return sshPty;
    });
    const manager = createManager(spawn);

    const opened = await manager.open({
      hostId: "host-1",
      sessionId: "session-1",
      columns: 80,
      rows: 24,
    });

    expect(opened.transport).toBe("ssh");
    expect(spawn.mock.calls.map(([executable]) => executable)).toEqual(["mosh", "ssh"]);
  });

  it("does not retry SSH when the local PTY allocator fails", async () => {
    const spawn = vi.fn<PtySpawn>(() => { throw new Error("posix_spawnp failed."); });
    const manager = createManager(spawn);

    await expect(manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 }))
      .rejects.toThrow("posix_spawnp failed");
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("requests a delayed redraw even when the remote emitted no first screen", async () => {
    vi.useFakeTimers();
    const pty = new FakePty();
    const manager = createManager(() => pty);
    const opened = await manager.open({
      hostId: "host-1",
      sessionId: "session-1",
      columns: 90,
      rows: 32,
    });

    manager.ready(opened.connectionId);
    await vi.advanceTimersByTimeAsync(2_500);

    expect(pty.writes).toEqual(["\f"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(pty.writes).toEqual(["\f", "\f", "\f"]);
    pty.emitData("painted");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pty.writes).toEqual(["\f", "\f", "\f"]);
    manager.close(opened.connectionId);
    vi.useRealTimers();
  });

  it.each([
    ["close", (manager: TerminalManager) => manager.close("connection-1")],
    ["closeHost", (manager: TerminalManager) => manager.closeHost("host-1")],
    ["closeSession", (manager: TerminalManager) => manager.closeSession("session-1")],
  ] as const)("%s kills the PTY and notifies once even if its exit callback runs again", async (_name, close) => {
    const pty = new FakePty();
    const onExit = vi.spyOn(pty, "onExit");
    const manager = createManager(() => pty);
    const exit = vi.fn();
    manager.onExit(exit);
    await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 0, rows: 0 });

    const ptyExit = onExit.mock.calls[0][0];
    pty.kill.mockImplementation(() => ptyExit({ exitCode: 0 }));
    close(manager);
    ptyExit({ exitCode: 1 });
    close(manager);

    expect(pty.kill).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith({ connectionId: "connection-1", exitCode: 0, signal: undefined, transport: "mosh" });
    expect(manager.close("connection-1")).toBe(false);
  });

  it.each(["closeHost", "closeAll"] as const)("%s closes both PTYs and notifies other listeners when an exit listener throws", async (method) => {
    const firstPty = new FakePty();
    const secondPty = new FakePty();
    const spawn = vi.fn().mockReturnValueOnce(firstPty).mockReturnValueOnce(secondPty);
    let connectionCount = 0;
    const manager = createManager(spawn, true, () => `connection-${++connectionCount}`);
    manager.onExit(() => { throw new Error("exit listener failed"); });
    const exit = vi.fn();
    manager.onExit(exit);
    const input = { hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 };
    const first = await manager.open(input);
    const second = await manager.open(input);

    manager[method](input.hostId);

    expect(firstPty.kill).toHaveBeenCalledOnce();
    expect(secondPty.kill).toHaveBeenCalledOnce();
    expect(manager.has(first.connectionId)).toBe(false);
    expect(manager.has(second.connectionId)).toBe(false);
    expect(exit.mock.calls.map(([event]) => event.connectionId)).toEqual([first.connectionId, second.connectionId]);
  });

  it("does not spawn a PTY for a session removed while its connection was opening", async () => {
    const spawn = vi.fn(() => new FakePty());
    let release!: () => void;
    const credentials = new Promise<void>((resolve) => { release = resolve; });
    const manager = new TerminalManager({
      spawn,
      createConnectionId: () => "connection-1",
      resolveTarget: () => ({
        host: { id: "host-1", address: "server.test", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh" },
        session: { id: "session-1", provider: "ccmux", remoteSessionId: "work", tmuxPane: "%1" },
      }),
      resolveEnvironment: async () => { await credentials; return {}; },
    });
    const opening = manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
    manager.closeSession("session-1");
    release();

    await expect(opening).rejects.toThrow(/removed while it was opening/);
    await expect(opening).rejects.toBeInstanceOf(TerminalSessionEndedError);
    expect(spawn).not.toHaveBeenCalled();
    expect(manager.has("connection-1")).toBe(false);
  });

  it("closes the open terminal of a removed session and leaves other sessions alone", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });

    manager.closeSession("session-2");
    expect(pty.kill).not.toHaveBeenCalled();
    manager.closeSession("session-1");
    expect(pty.kill).toHaveBeenCalledOnce();
    expect(manager.has("connection-1")).toBe(false);
  });

  it("closes every local PTY that belongs to a disconnected host", async () => {
    const pty = new FakePty();
    const manager = createManager(() => pty);
    await manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });

    manager.closeHost("host-1");

    expect(pty.kill).toHaveBeenCalledOnce();
    expect(manager.has("connection-1")).toBe(false);
  });

  it("cancels a connection still resolving credentials when all terminals close", async () => {
    const spawn = vi.fn(() => new FakePty());
    let release!: () => void;
    const credentials = new Promise<void>((resolve) => { release = resolve; });
    const manager = new TerminalManager({
      spawn,
      resolveTarget: () => ({
        host: { id: "host-1", address: "server.test", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh" },
        session: { id: "session-1", provider: "ccmux", remoteSessionId: "work", tmuxPane: "%1" },
      }),
      resolveEnvironment: async () => { await credentials; return {}; },
    });
    const opening = manager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
    manager.closeAll();
    release();
    await expect(opening).rejects.toThrow(/removed while it was opening/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("drops inherited NO_COLOR and CLICOLOR from the launching process while keeping explicit overrides", async () => {
    const savedNoColor = process.env.NO_COLOR;
    const savedCliColor = process.env.CLICOLOR;
    process.env.NO_COLOR = "1";
    process.env.CLICOLOR = "0";
    try {
      const seenEnvs: Array<Record<string, string>> = [];
      const defaultManager = createManager((_file, _args, options) => {
        seenEnvs.push(options.env);
        return new FakePty();
      });
      await defaultManager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
      expect(seenEnvs[0].NO_COLOR).toBeUndefined();
      expect(seenEnvs[0].CLICOLOR).toBeUndefined();
      expect(seenEnvs[0].TERM).toBe("xterm-256color");
      expect(seenEnvs[0].COLORTERM).toBe("truecolor");

      const overrideManager = new TerminalManager({
        spawn: (_file, _args, options) => {
          seenEnvs.push(options.env);
          return new FakePty();
        },
        env: { NO_COLOR: "1" },
        resolveTarget: () => ({
          host: { id: "host-1", address: "server.test", sshPort: 22, username: "dev", authKind: "ssh-agent", preferredTransport: "ssh" },
          session: { id: "session-1", provider: "ccmux", remoteSessionId: "work", tmuxPane: "%1" },
        }),
      });
      await overrideManager.open({ hostId: "host-1", sessionId: "session-1", columns: 80, rows: 24 });
      expect(seenEnvs[1].NO_COLOR).toBe("1");
    } finally {
      if (savedNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = savedNoColor;
      if (savedCliColor === undefined) delete process.env.CLICOLOR;
      else process.env.CLICOLOR = savedCliColor;
    }
  });
});

describe("writeChunks", () => {
  it("splits a large write without cutting a surrogate pair", async () => {
    const { writeChunks } = await import("./TerminalManager");
    expect(writeChunks("abc", 4)).toEqual(["abc"]);
    const text = "ab😀cd";
    const chunks = writeChunks(text, 3);
    expect(chunks.join("")).toBe(text);
    expect(chunks.every((chunk) => !/[\ud800-\udbff]$/u.test(chunk))).toBe(true);
    expect(chunks).toEqual(["ab", "😀c", "d"]);
  });
});

describe("TerminalManager route resolution", () => {
  const input = { hostId: "host-u", sessionId: "s", columns: 91, rows: 27 };
  const host = {
    id: input.hostId, displayName: "remote", address: "box.test", sshPort: 22, username: "dev",
    authKind: "ssh-agent" as const, preferredTransport: "mosh" as const, createdAt: "", updatedAt: "",
  };
  const target = { host, session: { id: "s", provider: "tmux" as const, remoteSessionId: "work", tmuxPane: "%5" } };
  const lease = {
    localHostId: host.id, profile: "dev", leaseId: "leased", bindingId: "binding", bindingRevision: 3,
    route: "uplink" as const, generation: 1, disableMosh: true, controlPath: "none",
    sshPrefixArgs: [
      "-o", "ProxyCommand=elo-uplink proxy --deadline-ms 30000", "-o", "StrictHostKeyChecking=yes",
      "-o", "ControlPath=none", "-o", "ConnectTimeout=30",
    ],
    sshEnvOverrides: { SHELL: "/bin/sh" },
  };

  it("awaits resolution, preserves the tmux target, and merges lease env last", async () => {
    const spawn = vi.fn<PtySpawn>(() => new FakePty());
    let resolve!: (value: typeof lease) => void;
    const route = new Promise<typeof lease>((done) => { resolve = done; });
    const resolver = vi.fn(() => route);
    const manager = new TerminalManager({
      resolveTarget: () => target, spawn, uplinkRouteResolver: resolver, noteTmuxClients: true,
      env: { SHELL: "/bin/zsh" }, resolveEnvironment: () => ({ SHELL: "/bin/fish", SSH_ASKPASS: "ask" }),
    });
    const opened = manager.open(input);
    await Promise.resolve();
    expect(resolver).toHaveBeenCalledWith(host);
    expect(spawn).not.toHaveBeenCalled();
    resolve(lease);
    expect(await opened).toMatchObject({ transport: "ssh", moshDowngraded: true, tmuxClient: true });
    const [file, args, { env }] = spawn.mock.calls[0];
    expect(file).toBe("ssh");
    expect(args.slice(0, 8)).toEqual(lease.sshPrefixArgs);
    expect(args.at(-1)).toContain("'%5'");
    expect(env).toMatchObject({ SHELL: "/bin/sh", SSH_ASKPASS: "ask", TERM: "xterm-256color" });
    manager.closeAll();
  });

  it("never retries a failed Uplink SSH spawn or falls back after a resolver error", async () => {
    const spawn = vi.fn<PtySpawn>(() => { throw new Error("ENOENT"); });
    const resolver = vi.fn(async () => lease).mockRejectedValueOnce(new Error("blocked"));
    const manager = new TerminalManager({ resolveTarget: () => target, spawn, uplinkRouteResolver: resolver });
    await expect(manager.open(input)).rejects.toThrow("blocked");
    await expect(manager.open(input)).rejects.toThrow("ENOENT");
    expect(spawn.mock.calls.map(([file]) => file)).toEqual(["ssh"]);
  });

  it("uses the same Mosh command and environment with undefined or direct leases", async () => {
    const spawn = vi.fn<PtySpawn>(() => new FakePty());
    for (const route of [undefined, async () => undefined, async () => ({ ...lease, route: "direct" as const })]) {
      const manager = new TerminalManager({ resolveTarget: () => target, spawn, uplinkRouteResolver: route });
      expect((await manager.open(input)).transport).toBe("mosh");
      manager.closeAll();
    }
    expect(spawn.mock.calls[1]).toEqual(spawn.mock.calls[0]);
    expect(spawn.mock.calls[2]).toEqual(spawn.mock.calls[0]);
  });

  it("bounds cold PTYs across two managers and releases slots on first data, exit and cancellation", async () => {
    const ptys: FakePty[] = [];
    const make = () => new TerminalManager({
      resolveTarget: () => target, uplinkRouteResolver: async () => lease,
      spawn: () => { const pty = new FakePty(); ptys.push(pty); return pty; },
    });
    const first = make(), second = make();
    await Promise.all([first.open(input), second.open(input), first.open(input), second.open(input)]);
    const fifth = first.open(input), sixth = second.open(input);
    await new Promise((resolve) => setImmediate(resolve));
    expect(ptys).toHaveLength(4);
    ptys[0].emitData("ready");
    await fifth;
    expect(ptys).toHaveLength(5);
    ptys[1].emitExit({ exitCode: 255 });
    await sixth;
    const cancelled = first.open(input);
    await new Promise((resolve) => setImmediate(resolve));
    first.closeSession("s");
    await expect(cancelled).rejects.toThrow(/removed/);
    expect(ptys).toHaveLength(6);
    second.closeAll();
  });

  it("invalidates a pending and an active PTY only on binding changes, never on a route switch", async () => {
    const { HostBindingRegistry } = await import("../hosts/host-binding");
    const bindingRegistry = new HostBindingRegistry();
    const spawn = vi.fn<PtySpawn>(() => new FakePty());
    let resolve!: (env: Record<string, string>) => void;
    const wait = new Promise<Record<string, string>>((done) => { resolve = done; });
    const manager = new TerminalManager({
      bindingRegistry, resolveTarget: () => target, spawn,
      uplinkRouteResolver: vi.fn(async () => undefined as typeof lease | undefined).mockResolvedValueOnce(lease),
      resolveEnvironment: vi.fn(() => wait).mockResolvedValueOnce({}),
    });
    const opened = await manager.open(input);
    const opening = manager.open(input);
    await new Promise((resolve) => setImmediate(resolve));
    expect(manager.has(opened.connectionId)).toBe(true);
    bindingRegistry.observeTarget({ ...host, username: "changed" });
    resolve({});
    await expect(opening).rejects.toThrow(/removed/);
    expect(manager.has(opened.connectionId)).toBe(false);
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("bypasses route and credential resolution for a daemon terminal", async () => {
    const resolver = vi.fn(async () => lease);
    const credentials = vi.fn(() => ({}));
    const manager = new TerminalManager({
      resolveTarget: () => ({ host, session: { ...target.session, provider: "moshi" } }),
      uplinkRouteResolver: resolver, resolveEnvironment: credentials, openDaemon: async () => new FakePty(),
    });
    expect((await manager.open(input)).transport).toBe("daemon");
    expect(resolver).not.toHaveBeenCalled();
    expect(credentials).not.toHaveBeenCalled();
    manager.closeAll();
  });
});
