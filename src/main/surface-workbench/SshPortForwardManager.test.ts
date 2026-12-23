import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { HostBindingRegistry } from "../hosts/host-binding";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { EmbeddedCodeServerManager } from "./EmbeddedCodeServerManager";
import { allocateLocalLoopbackPort, SshPortForwardManager } from "./SshPortForwardManager";

const net = vi.hoisted(() => ({ createServer: vi.fn(), createConnection: vi.fn() }));
vi.mock("node:net", () => ({ default: net }));
vi.mock("node:http", () => ({
  default: {
    get(_options: unknown, reply: (res: { resume(): void }) => void) {
      queueMicrotask(() => reply({ resume: vi.fn() }));
      return socket();
    },
  },
}));

const host: HostRecord = {
  id: "dev-box", displayName: "Dev Box", address: "dev.example.test", username: "dev",
  sshPort: 22, authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};

function localServer(port: number | string = 17300) {
  return Object.assign(new EventEmitter(), {
    unref: vi.fn(),
    listen: vi.fn((_port: number, _host: string, listening: () => void) => queueMicrotask(listening)),
    address: vi.fn(() => typeof port === "number" ? { port } : port),
    close: vi.fn((closed: (error?: Error) => void) => queueMicrotask(closed)),
  });
}

function childProcess() {
  return Object.assign(new EventEmitter(), {
    exitCode: null as number | null,
    kill: vi.fn(),
    stdout: { resume: vi.fn() },
    stderr: { resume: vi.fn() },
  });
}

function socket() {
  return Object.assign(new EventEmitter(), { destroy: vi.fn() });
}

function setup() {
  const child = childProcess();
  const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>()
    .mockResolvedValue(child as unknown as ChildProcessWithoutNullStreams);
  return { child, manager: new SshPortForwardManager({ spawnStream }), spawnStream };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  net.createServer.mockImplementation(() => localServer());
  net.createConnection.mockImplementation(() => {
    const connection = socket();
    queueMicrotask(() => connection.emit("connect"));
    return connection;
  });
});
afterEach(() => vi.useRealTimers());

describe("allocateLocalLoopbackPort", () => {
  it("unbinds the unreferenced loopback reservation before returning the allocated port", async () => {
    const server = localServer();
    net.createServer.mockReturnValue(server);
    await expect(allocateLocalLoopbackPort()).resolves.toBe(17300);
    expect(server.unref).toHaveBeenCalledOnce();
    expect(server.listen).toHaveBeenCalledExactlyOnceWith(0, "127.0.0.1", expect.any(Function));
    expect(server.close).toHaveBeenCalledOnce();
  });

  it("propagates listen and close errors and rejects a non-TCP address", async () => {
    const server = localServer();
    net.createServer.mockReturnValueOnce(server);
    server.listen.mockImplementationOnce(() => queueMicrotask(() => server.emit("error", new Error("EPERM"))));
    await expect(allocateLocalLoopbackPort()).rejects.toThrow("EPERM");
    expect(server.close).not.toHaveBeenCalled();

    net.createServer.mockReturnValueOnce(server);
    server.close.mockImplementationOnce((closed) => closed(new Error("close failed")));
    await expect(allocateLocalLoopbackPort()).rejects.toThrow("close failed");

    const pipe = localServer("/tmp/ssh-forward.sock");
    net.createServer.mockReturnValueOnce(pipe);
    await expect(allocateLocalLoopbackPort()).rejects.toThrow("Failed to allocate local port");
    expect(pipe.close).toHaveBeenCalledOnce();
  });
});

describe("SshPortForwardManager", () => {
  it("reserves an existing tunnel synchronously when one page hands off to another", async () => {
    const { manager, child } = setup();
    const first = await manager.acquireForward(host, 8080);
    const opening = manager.acquireForward(host, 8080);
    manager.release(host.id, 8080, first.handle);
    const second = await opening;
    expect(child.kill).not.toHaveBeenCalled();
    expect(second.handle.resourceId).toBe(first.handle.resourceId);
    expect(second.handle.leaseId).not.toBe(first.handle.leaseId);
    manager.release(host.id, 8080, second.handle);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    manager.dispose();
  });

  it.each(["target edit", "registry bump", "explicit invalidation"])(
    "isolates a delayed release from port 32123 after %s, even with a legacy page",
    async (change) => {
      const registry = new HostBindingRegistry();
      const a = childProcess();
      const b = childProcess();
      const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>()
        .mockResolvedValueOnce(a as unknown as ChildProcessWithoutNullStreams)
        .mockResolvedValueOnce(b as unknown as ChildProcessWithoutNullStreams);
      const manager = new SshPortForwardManager({ spawnStream }, registry);
      net.createServer.mockReturnValueOnce(localServer(32123)).mockReturnValueOnce(localServer(32124));
      const page = await manager.resolveUrl(host, false, "http://localhost:8080/");
      const old = await manager.acquireForward(host, 8080);
      expect(page.localPort).toBe(32123);
      expect(old.localPort).toBe(32123);
      if (change === "registry bump") registry.bumpRevision(host.id);
      if (change === "explicit invalidation") manager.invalidateHost(host.id);
      const next = change === "target edit" ? { ...host, address: "b.example" } : host;
      const current = await manager.acquireForward(next, 8080);
      expect(current.localPort).toBe(32124);
      expect(current.handle.resourceId).not.toBe(old.handle.resourceId);
      expect(a.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
      a.emit("close", 0);
      manager.release(host.id, 8080, old.handle);
      manager.release(host.id, 8080);
      expect(b.kill).not.toHaveBeenCalled();
      const second = await manager.acquireForward(next, 8080);
      expect(second.localPort).toBe(current.localPort);
      manager.release(host.id, 8080, current.handle);
      manager.release(host.id, 8080, current.handle);
      expect(b.kill).not.toHaveBeenCalled();
      manager.release(host.id, 8080, second.handle);
      expect(b.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
      manager.dispose();
    },
  );

  it("does not let a delayed untagged page release kill B's untagged forward", async () => {
    const { manager, spawnStream, child: a } = setup();
    const b = childProcess();
    net.createServer.mockReturnValueOnce(localServer(32123))
      .mockReturnValueOnce(localServer(32123)).mockReturnValueOnce(localServer(32124));
    expect(await manager.ensureForward(host, 8080)).toBe(32123);
    spawnStream.mockResolvedValueOnce(b as unknown as ChildProcessWithoutNullStreams);
    expect(await manager.ensureForward({ ...host, sshPort: 2222 }, 8080)).toBe(32124);
    expect(net.createServer).toHaveBeenCalledTimes(3);
    manager.release(host.id, 8080);
    expect(a.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(b.kill).not.toHaveBeenCalled();
    manager.dispose();
    expect(b.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("cancels an in-flight spawn and never publishes A over B", async () => {
    const { manager, spawnStream, child: a } = setup();
    const b = childProcess();
    let finishSpawn!: (child: ChildProcessWithoutNullStreams) => void;
    spawnStream.mockReturnValueOnce(new Promise((resolve) => { finishSpawn = resolve; }))
      .mockResolvedValueOnce(b as unknown as ChildProcessWithoutNullStreams);
    net.createServer.mockReturnValueOnce(localServer(32123)).mockReturnValueOnce(localServer(32124));
    const rejected = expect(manager.ensureForward(host, 8080)).rejects.toThrow("invalidated");
    await vi.advanceTimersByTimeAsync(0);
    const next = { ...host, username: "other" };
    expect(await manager.ensureForward(next, 8080)).toBe(32124);
    await rejected;
    finishSpawn(a as unknown as ChildProcessWithoutNullStreams);
    await vi.advanceTimersByTimeAsync(0);
    expect(a.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(b.kill).not.toHaveBeenCalled();
    expect(await manager.ensureForward(next, 8080)).toBe(32124);
    expect(spawnStream).toHaveBeenCalledTimes(2);
    manager.dispose();
  });

  it("invalidates the editor and its real forward together, with no cross-generation cleanup", async () => {
    const [editorA, forwardA, editorB, forwardB] = Array.from({ length: 4 }, childProcess);
    const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>();
    for (const child of [editorA, forwardA, editorB, forwardB]) {
      spawnStream.mockResolvedValueOnce(child as unknown as ChildProcessWithoutNullStreams);
    }
    net.createServer.mockReturnValueOnce(localServer(32123)).mockReturnValueOnce(localServer(32124));
    const tunnels = new SshPortForwardManager({ spawnStream }, new HostBindingRegistry());
    const manager = new EmbeddedCodeServerManager({
      dataDirectory: "/unused", tunnels, spawner: { spawnStream },
      runner: { run: async (_host, argv) => ({
        stdout: argv[2].includes("command -v") ? "openvscode-server\t/bin/openvscode-server" : "18421",
        stderr: "", exitCode: 0,
      }) },
    });
    const request = { host, hostId: host.id, isLocal: false };
    const a = await manager.ensure(request);
    const next = { ...request, host: { ...host, address: "b.example" } };
    const b = await manager.ensure(next);
    expect(a.localPort).toBe(32123);
    expect(b.localPort).toBe(32124);
    expect(a.handle).toBeDefined();
    expect(b.handle?.bindingRevision).toBeGreaterThan(a.handle!.bindingRevision);
    expect(editorA.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(forwardA.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    editorA.emit("exit", 0);
    forwardA.emit("close", 0);
    manager.stop(host.id, a.handle);
    expect(editorB.kill).not.toHaveBeenCalled();
    expect(forwardB.kill).not.toHaveBeenCalled();
    expect(await manager.ensure(next)).toEqual(b);
    expect(spawnStream).toHaveBeenCalledTimes(4);
    manager.stop(host.id, b.handle);
    expect(editorB.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(forwardB.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    manager.dispose();
    tunnels.dispose();
  });

  it("coalesces simultaneous opens, counts every lease and closes on the last release", async () => {
    const { manager, spawnStream, child } = setup();
    const ports = await Promise.all([manager.ensureForward(host, 8080), manager.ensureForward(host, 8080)]);
    expect(ports).toEqual([17300, 17300]);
    await expect(manager.ensureForward(host, 8080)).resolves.toBe(17300);
    expect(spawnStream).toHaveBeenCalledExactlyOnceWith(host, ["sh", "-c", "while :; do sleep 3600; done"], {
      signal: expect.any(AbortSignal), onRoute: expect.any(Function),
      extraSshArgs: ["-o", "ExitOnForwardFailure=yes", "-L", "127.0.0.1:17300:127.0.0.1:8080"],
    });
    expect(net.createConnection).toHaveBeenCalledExactlyOnceWith({ host: "127.0.0.1", port: 17300 });
    expect(child.stdout.resume).toHaveBeenCalledOnce();
    expect(child.stderr.resume).toHaveBeenCalledOnce();

    manager.release("other-host", 8080);
    manager.release(host.id, 80);
    manager.release(host.id, 8080);
    manager.release(host.id, 8080);
    expect(child.kill).not.toHaveBeenCalled();
    manager.release(host.id, 8080);
    manager.release(host.id, 8080);
    manager.dispose();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it("validates ports and rewrites only remote loopback HTTP(S) URLs", async () => {
    const { manager, spawnStream } = setup();
    for (const port of [0, -1, 65536, 8080.5, NaN]) {
      await expect(manager.ensureForward(host, port)).rejects.toThrow("Invalid remote port");
    }
    await expect(manager.resolveUrl(host, false, "file:///tmp/index.html")).rejects.toThrow("Only http:// and https://");
    await expect(manager.resolveUrl(host, false, "https://public.example.test/path")).resolves.toMatchObject({
      tunneled: false, hostId: host.id, targetUrl: "https://public.example.test/path",
    });
    await expect(manager.resolveUrl(undefined, false, "http://localhost:3000/path")).resolves.toMatchObject({
      tunneled: false, hostId: "local", targetUrl: "http://localhost:3000/path",
    });
    await expect(manager.resolveUrl(host, true, "http://localhost:3000/path")).resolves.toMatchObject({
      tunneled: false, hostId: host.id, targetUrl: "http://localhost:3000/path",
    });
    expect(spawnStream).not.toHaveBeenCalled();

    await expect(manager.resolveUrl(host, false, "https://[::1]/path?q=one#ref")).resolves.toEqual({
      originalUrl: "https://[::1]/path?q=one#ref",
      targetUrl: "https://127.0.0.1:17300/path?q=one#ref",
      tunneled: true, hostId: host.id, hostName: host.displayName, remotePort: 443, localPort: 17300,
    });
    manager.dispose();
  });

  it("retries refused probes and drops the probe socket and startup listeners when ready", async () => {
    const { manager, child } = setup();
    const refused = socket();
    const connected = socket();
    net.createConnection.mockReturnValueOnce(refused).mockImplementationOnce(() => {
      queueMicrotask(() => connected.emit("connect"));
      return connected;
    });
    const opening = manager.ensureForward(host, 65535);
    await vi.advanceTimersByTimeAsync(0);
    refused.emit("error", new Error("ECONNREFUSED"));
    expect(refused.destroy).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(139);
    expect(net.createConnection).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(opening).resolves.toBe(17300);
    expect(connected.destroy).toHaveBeenCalledOnce();
    // Only the live tunnel eviction handlers remain.
    expect(child.listenerCount("error")).toBe(1);
    expect(child.listenerCount("exit")).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    manager.dispose();
  });

  it("retires a still-running tunnel on route invalidation and ignores a late exit", async () => {
    const { manager, spawnStream, child } = setup();
    const route = new AbortController();
    spawnStream.mockImplementationOnce(async (_host, _argv, options) => {
      options?.onRoute?.({ signal: route.signal, route: "direct", generation: 0, reportStall: vi.fn() });
      return child as unknown as ChildProcessWithoutNullStreams;
    });
    const next = childProcess();
    spawnStream.mockResolvedValueOnce(next as unknown as ChildProcessWithoutNullStreams);
    net.createServer.mockReturnValueOnce(localServer(17300)).mockReturnValueOnce(localServer(17301));
    const old = await manager.acquireForward(host, 8080);
    route.abort();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(await manager.ensureForward(host, 8080)).toBe(17301);
    child.emit("exit", 255);
    manager.release(host.id, 8080, old.handle);
    expect(await manager.ensureForward(host, 8080)).toBe(17301);
    expect(next.kill).not.toHaveBeenCalled();
    manager.dispose();
  });

  it("rechecks a stale cached listener even when the SSH child never exits", async () => {
    const { manager, child, spawnStream } = setup();
    net.createServer.mockReturnValueOnce(localServer(17300)).mockReturnValueOnce(localServer(17301));
    const first = await manager.acquireForward(host, 8080);
    await vi.advanceTimersByTimeAsync(10_000);
    const blackhole = socket();
    net.createConnection.mockReturnValueOnce(blackhole);
    spawnStream.mockResolvedValueOnce(childProcess() as unknown as ChildProcessWithoutNullStreams);
    const pending = manager.acquireForward(host, 8080);
    await vi.advanceTimersByTimeAsync(500);
    const next = await pending;
    expect(blackhole.destroy).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(next.localPort).not.toBe(first.localPort);
    expect(next.handle.resourceId).not.toBe(first.handle.resourceId);
    manager.dispose();
  });

  it("evicts a closed tunnel and ignores a late close from a replaced tunnel", async () => {
    const { manager, spawnStream, child } = setup();
    const second = childProcess();
    const third = childProcess();
    spawnStream.mockResolvedValueOnce(child as unknown as ChildProcessWithoutNullStreams)
      .mockResolvedValueOnce(second as unknown as ChildProcessWithoutNullStreams)
      .mockResolvedValueOnce(third as unknown as ChildProcessWithoutNullStreams);
    net.createServer.mockReturnValueOnce(localServer(17300))
      .mockReturnValueOnce(localServer(17301)).mockReturnValueOnce(localServer(17302));

    await expect(manager.ensureForward(host, 8080)).resolves.toBe(17300);
    child.exitCode = 1;
    await expect(manager.ensureForward(host, 8080)).resolves.toBe(17301);
    child.emit("close", 1);
    await expect(manager.ensureForward(host, 8080)).resolves.toBe(17301);
    second.exitCode = 2;
    second.emit("close", 2);
    await expect(manager.ensureForward(host, 8080)).resolves.toBe(17302);
    manager.dispose();
    manager.dispose();
    expect(child.kill).not.toHaveBeenCalled();
    expect(second.kill).not.toHaveBeenCalled();
    expect(third.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(spawnStream).toHaveBeenCalledTimes(3);
  });

  it("rejects pending callers during port allocation and prevents a late spawn", async () => {
    const { manager, spawnStream } = setup();
    const server = localServer();
    let finishAllocation!: () => void;
    server.close.mockImplementationOnce((closed) => { finishAllocation = closed; });
    net.createServer.mockReturnValueOnce(server);

    const rejected = expect(manager.ensureForward(host, 8080)).rejects.toThrow("manager is disposed");
    const joined = expect(manager.ensureForward(host, 8080)).rejects.toThrow("manager is disposed");
    await vi.advanceTimersByTimeAsync(0);
    expect(server.close).toHaveBeenCalledOnce();
    manager.dispose();
    await Promise.all([rejected, joined]);
    await expect(manager.ensureForward(host, 8080)).rejects.toThrow("manager is disposed");

    finishAllocation();
    await vi.advanceTimersByTimeAsync(0);
    expect(spawnStream).not.toHaveBeenCalled();
    expect(manager["tunnels"].size).toBe(0);
    expect(manager["pending"].size).toBe(0);
  });

  it("terminates a child returned after disposal without probing", async () => {
    const { manager, spawnStream, child } = setup();
    let finishSpawn!: (child: ChildProcessWithoutNullStreams) => void;
    spawnStream.mockReturnValueOnce(new Promise((resolve) => { finishSpawn = resolve; }));
    const rejected = expect(manager.ensureForward(host, 8080)).rejects.toThrow("manager is disposed");
    await vi.advanceTimersByTimeAsync(0);
    expect(spawnStream).toHaveBeenCalledOnce();

    manager.dispose();
    await rejected;
    finishSpawn(child as unknown as ChildProcessWithoutNullStreams);
    await vi.advanceTimersByTimeAsync(0);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    child.emit("error", new Error("late spawn error"));
    expect(net.createConnection).not.toHaveBeenCalled();
    expect(manager["tunnels"].size).toBe(0);
  });

  it.each(["socket", "retry timer"])("disposes active and pending tunnels with a pending %s", async (stage) => {
    const { manager, spawnStream, child: active } = setup();
    await manager.ensureForward(host, 8080);
    const pending = childProcess();
    const connection = socket();
    spawnStream.mockResolvedValueOnce(pending as unknown as ChildProcessWithoutNullStreams);
    net.createConnection.mockReturnValueOnce(connection);

    const rejected = expect(manager.ensureForward(host, 8081)).rejects.toThrow("manager is disposed");
    const joined = expect(manager.ensureForward(host, 8081)).rejects.toThrow("manager is disposed");
    await vi.advanceTimersByTimeAsync(0);
    expect(net.createConnection).toHaveBeenCalledTimes(2);
    if (stage === "retry timer") connection.emit("error", new Error("ECONNREFUSED"));
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    manager.dispose();
    manager.dispose();
    expect(active.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(pending.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    if (stage === "socket") connection.emit("error", new Error("ECONNRESET"));
    expect(vi.getTimerCount()).toBe(0);
    await Promise.all([rejected, joined]);
    expect(manager["tunnels"].size).toBe(0);
    expect(manager["pending"].size).toBe(0);
    await expect(manager.ensureForward(host, 8081)).rejects.toThrow("manager is disposed");
  });

  it("does not publish a tunnel disposed just after its probe connects", async () => {
    const { manager, child } = setup();
    const connection = socket();
    net.createConnection.mockReturnValueOnce(connection);
    const rejected = expect(manager.ensureForward(host, 8080)).rejects.toThrow("manager is disposed");
    await vi.advanceTimersByTimeAsync(0);
    expect(net.createConnection).toHaveBeenCalledOnce();

    connection.emit("connect");
    manager.dispose();
    await rejected;
    await vi.advanceTimersByTimeAsync(0);
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(manager["tunnels"].size).toBe(0);
  });

  it("cancels a single caller without dropping the shared tunnel or keeping its reference", async () => {
    const { manager, child } = setup();
    const connection = socket();
    net.createConnection.mockReturnValueOnce(connection);
    const controller = new AbortController();
    const cancelled = expect(manager.ensureForward(host, 8080, controller.signal)).rejects.toThrow("caller stopped");
    const remaining = manager.ensureForward(host, 8080);
    await vi.advanceTimersByTimeAsync(0);

    controller.abort(new Error("caller stopped"));
    await cancelled;
    expect(connection.destroy).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    connection.emit("connect");
    await expect(remaining).resolves.toBe(17300);
    manager.release(host.id, 8080);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(manager["tunnels"].size).toBe(0);
  });

  it("cancels the startup when its last caller stops and lets the same port restart", async () => {
    const { manager, spawnStream, child } = setup();
    const connection = socket();
    net.createConnection.mockReturnValueOnce(connection);
    const controller = new AbortController();
    const cancelled = expect(manager.ensureForward(host, 8080, controller.signal)).rejects.toThrow("caller stopped");
    await vi.advanceTimersByTimeAsync(0);
    expect(net.createConnection).toHaveBeenCalledOnce();

    controller.abort(new Error("caller stopped"));
    expect(connection.destroy).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(vi.getTimerCount()).toBe(0);

    const replacement = childProcess();
    spawnStream.mockResolvedValueOnce(replacement as unknown as ChildProcessWithoutNullStreams);
    const restarted = manager.ensureForward(host, 8080);
    await cancelled;
    await expect(restarted).resolves.toBe(17300);
    manager.release(host.id, 8080);
    expect(replacement.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });

  it.each(["exit", "error", "timeout"] as const)("cleans up failed startup on %s and retries", async (failure) => {
    const { manager, spawnStream, child } = setup();
    const defaultConnect = net.createConnection.getMockImplementation()!;
    const connection = socket();
    if (failure === "timeout") {
      net.createConnection.mockImplementation(() => {
        const refused = socket();
        queueMicrotask(() => refused.emit("error", new Error("ECONNREFUSED")));
        return refused;
      });
    } else {
      net.createConnection.mockReturnValueOnce(connection);
    }
    const message = {
      exit: "exited early (code 2)", error: "spawn failed", timeout: "Timed out waiting for SSH local forward on 127.0.0.1:17300",
    }[failure];
    const rejected = expect(manager.ensureForward(host, 8080)).rejects.toThrow(message);
    const joined = expect(manager.ensureForward(host, 8080)).rejects.toThrow(message);
    await vi.advanceTimersByTimeAsync(0);
    if (failure === "exit") {
      child.exitCode = 2;
      child.emit("exit", 2);
    } else if (failure === "error") {
      connection.emit("error", new Error("ECONNREFUSED"));
      child.emit("error", new Error("spawn failed"));
    } else {
      await vi.advanceTimersByTimeAsync(8_200);
    }
    await Promise.all([rejected, joined]);
    if (failure === "exit") expect(child.kill).not.toHaveBeenCalled();
    else expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(child.listenerCount("error")).toBe(0);
    expect(child.listenerCount("exit")).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(manager["tunnels"].size).toBe(0);
    expect(manager["pending"].size).toBe(0);

    net.createConnection.mockImplementation(defaultConnect);
    net.createServer.mockReturnValueOnce(localServer(17301));
    const replacement = childProcess();
    spawnStream.mockResolvedValueOnce(replacement as unknown as ChildProcessWithoutNullStreams);
    await expect(manager.ensureForward(host, 8080)).resolves.toBe(17301);
    manager.release(host.id, 8080);
    expect(replacement.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
  });
});
