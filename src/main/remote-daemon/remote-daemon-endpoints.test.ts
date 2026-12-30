import { EventEmitter, once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { HostRecord } from "../../shared/contracts";
import { DaemonManager } from "../daemon/daemon-manager";
import { BRIDGE_READY_LINE, BRIDGE_SCRIPT, pipeBridge, RemoteDaemonEndpoints, RemoteEndpointsClosedError, type RemoteDaemonEndpointsOptions, type RemoteSocketTransport } from "./remote-daemon-endpoints";

const host = { id: "h1", address: "10.0.0.7", sshPort: 22, username: "dev" } as HostRecord;
const runtimeDir = "/home/dev/.moshi/daemon/run/p";
const nodeBridge = { kind: "node" as const, nodePath: "/home/dev/.moshi/daemon/runtimes/old-node/bin/node" };
const ready = {
  type: "ready" as const,
  pid: 42,
  startedAtMs: 1,
  launchNonce: "n",
  daemonVersion: "1.0.0",
  protocolVersion: 1,
  socketPath: "/home/dev/.moshi/daemon/run/p/moshi-v1-1.0.0.sock",
  tokenPath: "/home/dev/.moshi/daemon/run/p/moshi-v1-1.0.0.token",
};

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

/** A "master" that forwards by listening on the local path itself; every call is logged. */
function fakeTransport(log: string[], options: { cancelDelayMs?: number; failForward?: boolean } = {}): RemoteSocketTransport & { spawn?: Promise<ChildProcessWithoutNullStreams> } {
  const servers = new Map<string, Server>();
  const transport: RemoteSocketTransport & { spawn?: Promise<ChildProcessWithoutNullStreams> } = {
    forwardUnixSocket: async (_host, local) => {
      log.push(`forward ${local.slice(-8)}`);
      if (options.failForward) throw new Error("forwarding refused");
      const server = createServer((socket) => socket.end());
      const listening = once(server, "listening");
      server.listen(local);
      await listening;
      servers.set(local, server);
    },
    cancelUnixForward: async (_host, local) => {
      await new Promise((done) => setTimeout(done, options.cancelDelayMs ?? 0));
      log.push(`cancel ${local.slice(-8)}`);
      const server = servers.get(local);
      servers.delete(local);
      await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
      rmSync(local, { force: true });
    },
    spawnStream: () => transport.spawn ?? Promise.reject(new Error("no bridge")),
  };
  return transport;
}

const older = {
  endpointName: "moshi-v1-0.9.0", installId: "0.9.0", engine: "node" as const, runtimeDir,
  state: "live" as const, pid: ready.pid, nonce: ready.launchNonce, bridge: nodeBridge,
  ready: { ...ready, daemonVersion: "0.9.0", socketPath: "/r/old.sock" },
};

function endpoints(transport: RemoteSocketTransport, overrides: Partial<RemoteDaemonEndpointsOptions> = {}): RemoteDaemonEndpoints {
  dir ??= mkdtempSync("/tmp/zz-rde-");
  return new RemoteDaemonEndpoints({
    host: () => host,
    installer: {
      ensure: async () =>
        ({
          probe: {},
          installation: { endpointName: "moshi-v1-1.0.0", engine: "node", bridge: nodeBridge },
          start: { ready, runtimeDir: "/home/dev/.moshi/daemon/run/p" },
        }) as never,
      endpoints: async () => [older],
      readToken: async () => "secret-token",
      cleanup: async () => [],
    },
    transport,
    profile: "p",
    localDir: dir,
    forwarding: "master",
    prepareBeforeDiscovery: true,
    ...overrides,
  });
}

describe("RemoteDaemonEndpoints", () => {
  it.each(["Darwin", "Linux"])("only accepts a launcher engine override after confirming Darwin (%s)", async (os) => {
    const ensure = vi.fn(async () => ({
      probe: { os },
      installation: { endpointName: "moshi-v1-1.0.0", engine: "rust", bridge: { kind: "rust", executable: "/moshi-daemon" } },
      start: { ready, runtimeDir },
    }) as never);
    const source = endpoints({ ...fakeTransport([]), forwardUnixSocket: async () => {}, cancelUnixForward: async () => {} }, {
      installer: { ensure, endpoints: async () => [], cleanup: async () => [], readToken: async () => "token" },
    });
    const manager = new DaemonManager({ endpoints: source, runtimeDir, daemonVersion: "1.0.0", entryPath: "" });
    try {
      expect(source.forcedEngine()).toBeUndefined();
      if (os === "Linux") {
        await expect(manager.start()).rejects.toThrow("Daemon launcher returned the wrong engine");
        expect(source.forcedEngine()).toBeUndefined();
      } else {
        await source.own();
        expect(source.forcedEngine()).toBe("rust");
        source.close();
        await source.launchEngine("node");
        expect(ensure).toHaveBeenLastCalledWith(host, "p", "rust");
      }
      expect(ensure).toHaveBeenNthCalledWith(1, host, "p", "node");
    } finally {
      manager.stop();
    }
  });

  it("does not reuse a retired generation or let an old disconnect cancel its replacement", async () => {
    const direct = new AbortController();
    const cancel = vi.fn(async () => {});
    const acquired: string[] = [];
    const source = endpoints({
      ...fakeTransport([]),
      cancelUnixForward: cancel,
      acquireUnixForward: async (_host, _local, _remote, options) => {
        const route = direct.signal.aborted ? "uplink" : "direct";
        acquired.push(route);
        options.onRoute?.({ route, generation: acquired.length, reportStall: vi.fn(),
          signal: route === "direct" ? direct.signal : undefined });
        return { bindingRevision: 2, bindingId: "b", resourceId: route, leaseId: route };
      },
    });
    try {
      const [first] = await source.candidates();
      const connected = new Set([first.name]);
      expect((await source.others(connected))[0]).toBe(first);
      direct.abort();
      const [next] = await source.others(connected);
      expect(next).toMatchObject({ transport: { route: "uplink", generation: 2 }, connectTimeoutMs: 30_000 });
      expect(acquired).toEqual(["direct", "uplink"]);
      expect(cancel).toHaveBeenCalledWith(host, first.socketPath, older.ready.socketPath, expect.objectContaining({ resourceId: "direct" }));
      source.invalidate(first, true);
      expect((await source.others(connected))[0]).toBe(next);
      expect(cancel).toHaveBeenCalledOnce();
    } finally {
      source.close();
    }
  });

  it("forwards this build's daemon and keeps the token in a private file", async () => {
    const log: string[] = [];
    const source = endpoints(fakeTransport(log));
    const paths = await source.own();
    expect(paths).toMatchObject({ name: "moshi-v1-1.0.0", daemonVersion: "1.0.0" });
    expect(existsSync(paths.socketPath)).toBe(true);
    expect(readdirSync(dir!).filter((name) => name.endsWith(".token"))).toHaveLength(1);
    source.close();
    await new Promise((done) => setTimeout(done, 20));
    expect(readdirSync(dir!)).toEqual([]);
  });

  it("lists the running daemons as candidates after installing this build, starting none", async () => {
    const log: string[] = [];
    const ensured: string[] = [];
    const source = endpoints(fakeTransport(log), {
      onEnsured: ({ start }) => ensured.push(start ? "start" : "prepare"),
    });
    const installer = (source as unknown as { options: RemoteDaemonEndpointsOptions }).options.installer;
    let started = 0;
    installer.ensure = async () => {
      started += 1;
      throw new Error("must not start");
    };
    installer.prepare = async () =>
      ({
        probe: {},
        installation: { root: "/home/dev/.moshi/daemon", endpointName: "moshi-v1-1.0.0", bridge: nodeBridge },
      }) as never;
    const found = await source.candidates();
    expect(found).toMatchObject([{ name: "moshi-v1-0.9.0", daemonVersion: "0.9.0", runtimeDir: "/home/dev/.moshi/daemon/run/p" }]);
    expect(existsSync(found[0].socketPath)).toBe(true);
    expect(started).toBe(0);
    expect(ensured).toEqual(["prepare"]);
    expect(log.map((entry) => entry.split(" ")[0])).toEqual(["forward"]);
    source.close();
    await new Promise((done) => setTimeout(done, 20));
  });

  it("discovers running endpoints without installing the selected engine", async () => {
    const source = endpoints(fakeTransport([]), { prepareBeforeDiscovery: false });
    try {
      expect(await source.candidates()).toMatchObject([{ name: older.endpointName, engine: "node" }]);
    } finally {
      source.close();
      await new Promise((done) => setTimeout(done, 20));
    }
  });

  it("creates nothing for a discovery that finishes after close()", async () => {
    const log: string[] = [];
    const listing = deferred<never>();
    const source = endpoints(fakeTransport(log), {});
    (source as unknown as { options: RemoteDaemonEndpointsOptions }).options.installer.endpoints = () => listing.promise;
    const discovering = source.others(new Set());
    source.close();
    listing.resolve([{ endpointName: "moshi-v1-0.9.0", ready: { ...ready, socketPath: "/r/old.sock" } }] as never);
    await expect(discovering).rejects.toBeInstanceOf(RemoteEndpointsClosedError);
    expect(log).toEqual([]);
    expect(readdirSync(dir!)).toEqual([]);
  });

  it("lets a host closed and opened again keep its new forward: the old cancel runs first", async () => {
    const log: string[] = [];
    const transport = fakeTransport(log, { cancelDelayMs: 100 });
    const first = endpoints(transport);
    const before = await first.own();
    first.close();
    const second = endpoints(transport);
    const after = await second.own();
    expect(after.socketPath).toBe(before.socketPath);
    expect(log.map((entry) => entry.split(" ")[0])).toEqual(["forward", "cancel", "forward"]);
    expect(existsSync(after.socketPath)).toBe(true);
    second.close();
    await new Promise((done) => setTimeout(done, 150));
  });

  it("leaves no token behind when the forward fails", async () => {
    const source = endpoints(fakeTransport([], { failForward: true }));
    await expect(source.own()).rejects.toThrow("forwarding refused");
    expect(readdirSync(dir!)).toEqual([]);
  });

  it("refuses a local directory others can write to", async () => {
    dir = mkdtempSync("/tmp/zz-rde-");
    chmodSync(dir, 0o777);
    const source = endpoints(fakeTransport([]));
    await expect(source.own()).rejects.toThrow(/not a private directory/u);
    expect(readdirSync(dir)).toEqual([]);
  });

  it("ends a bridge channel that opens after the bridge was closed", async () => {
    const transport = fakeTransport([]);
    const opening = deferred<ChildProcessWithoutNullStreams>();
    transport.spawn = opening.promise;
    const source = endpoints(transport, { forwarding: "bridge" });
    const paths = await source.own();
    const socket = connect(paths.socketPath);
    await new Promise<void>((done) => socket.once("connect", () => done()));
    await new Promise((done) => setTimeout(done, 20));
    source.close();
    await new Promise((done) => setTimeout(done, 20));
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      exitCode: null,
      killed: [] as string[],
      kill(signal: string) {
        this.killed.push(signal);
        return true;
      },
    });
    opening.resolve(child as unknown as ChildProcessWithoutNullStreams);
    await new Promise((done) => setTimeout(done, 20));
    expect(child.killed).toEqual(["SIGTERM"]);
    socket.destroy();
  });
});

function bridgeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough({ highWaterMark: 16 }), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null, signalCode: null, killed: false, kill: vi.fn(),
  });
}

async function bridgeSockets(handshakeTimeoutMs = 10_000) {
  dir ??= mkdtempSync("/tmp/zz-rde-");
  const path = join(dir, "half-open.sock");
  const child = bridgeChild();
  const cleanup = vi.fn();
  const accepted = deferred<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    pipeBridge(socket, child as unknown as ChildProcessWithoutNullStreams, cleanup, handshakeTimeoutMs);
    accepted.resolve(socket);
  });
  server.listen(path);
  await once(server, "listening");
  const client = connect({ path, allowHalfOpen: true });
  const socket = await accepted.promise;
  return { child, client, socket, cleanup, close: () => {
    client.destroy(); socket.destroy(); server.close();
  } };
}

describe("pipeBridge", () => {
  it("forwards stdin EOF while preserving the remote reply", async () => {
    const { child, client, cleanup, close } = await bridgeSockets();
    try {
      const input: Buffer[] = [];
      child.stdin.on("data", (chunk) => input.push(chunk));
      child.stdin.once("end", () => child.stdout.end(Buffer.from("reply after EOF")));
      const reply: Buffer[] = [];
      client.on("data", (chunk) => reply.push(chunk));
      const ended = once(client, "end");
      client.end("request");
      child.stdout.write(Buffer.from(`${BRIDGE_READY_LINE}\n`));
      await ended;
      expect(Buffer.concat(input).toString()).toBe("request");
      expect(Buffer.concat(reply).toString()).toBe("reply after EOF");
      await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
    } finally { close(); }
  });

  it("flushes output on remote EOF while the local write half remains open", async () => {
    const { child, client, close } = await bridgeSockets();
    try {
      const ended = once(client, "end");
      client.resume();
      child.stdout.end(Buffer.from(`${BRIDGE_READY_LINE}\nreply first`));
      await ended;
      const input = once(child.stdin, "data");
      client.end("still writing");
      expect((await input)[0].toString()).toBe("still writing");
    } finally { close(); }
  });

  it("applies downstream backpressure to the bytes sharing the ready packet", async () => {
    const { child, client, close } = await bridgeSockets();
    try {
      const first = Buffer.alloc(512 * 1024, 0x61);
      const rest = Buffer.alloc(512 * 1024, 0x62);
      const pause = vi.spyOn(child.stdout, "pause");
      const received: Buffer[] = [];
      client.pause();
      child.stdout.write(Buffer.from("login chatter\nMOSHI_BR"));
      child.stdout.write(Buffer.concat([Buffer.from("IDGE_READY\n"), first]));
      expect(pause).toHaveBeenCalledOnce();
      expect(child.stdout.readableFlowing).toBe(false);
      child.stdout.end(rest);
      const ended = once(client, "end");
      client.on("data", (chunk) => received.push(chunk));
      client.resume();
      await ended;
      expect(Buffer.concat(received).equals(Buffer.concat([first, rest]))).toBe(true);
      client.end();
    } finally { close(); }
  });

  it("pauses local input until the SSH stdin can drain", async () => {
    const { child, client, socket, close } = await bridgeSockets();
    try {
      const data = Buffer.alloc(256 * 1024, 0x5a);
      child.stdout.write(Buffer.from(`${BRIDGE_READY_LINE}\n`));
      client.end(data);
      await vi.waitFor(() => expect(socket.isPaused()).toBe(true));
      const input: Buffer[] = [];
      const ended = once(child.stdin, "end");
      child.stdin.on("data", (chunk) => input.push(chunk));
      await ended;
      expect(Buffer.concat(input).equals(data)).toBe(true);
    } finally { close(); }
  });

  it("delivers queued output and its tail after the SSH child exits with an error", async () => {
    const { child, client, socket, cleanup, close } = await bridgeSockets();
    try {
      const payload = Buffer.concat([Buffer.alloc(1024 * 1024, 0x61), Buffer.from("last reply\n")]);
      client.pause();
      child.stdout.write(Buffer.concat([Buffer.from(`${BRIDGE_READY_LINE}\n`), payload]));
      expect(socket.writableLength).toBeGreaterThan(32 * 1024);
      child.stdout.end();
      child.stderr.end(Buffer.from("connection closed by remote host"));
      child.emit("close", 255, null);
      expect(socket.destroyed).toBe(false);
      const received: Buffer[] = [];
      const ended = once(client, "end");
      client.on("data", (chunk) => received.push(chunk));
      client.resume();
      await ended;
      expect(Buffer.concat(received).equals(payload)).toBe(true);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "SSH bridge exited (255)" }), "connection closed by remote host",
      );
    } finally { close(); }
  });

  it("drains stderr, bounds diagnostics and cleans up once on handshake timeout", async () => {
    const { child, client, socket, cleanup, close } = await bridgeSockets(30);
    try {
      const closed = once(client, "end");
      client.resume();
      child.stderr.write(Buffer.from(`discard-this-${"x".repeat(24_000)}-diagnostic-tail`));
      await closed;
      child.emit("error", new Error("late spawn error"));
      child.emit("close", 1, null);
      socket.emit("close");
      expect(cleanup).toHaveBeenCalledOnce();
      expect(cleanup.mock.calls[0][0].message).toBe("SSH bridge handshake timed out");
      expect(cleanup.mock.calls[0][1]).toMatch(/^x+-diagnostic-tail$/u);
      expect(cleanup.mock.calls[0][1]).toHaveLength(4096);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    } finally { close(); }
  });
});

it("falls back to each discovered endpoint's own bridge when SSH forwarding fails", async () => {
  const rustId = `rust-${"a".repeat(64)}`;
  const rustBridge = { kind: "rust" as const, executable: `/r/versions/${rustId}/moshi-daemon` };
  const rust = { ...older, endpointName: `moshi-v1-${rustId}`, installId: rustId, engine: "rust" as const,
    bridge: rustBridge, ready: { ...ready, daemonVersion: rustId, socketPath: "/r/rust.sock" } };
  const transport = fakeTransport([], { failForward: true });
  const spawnStream = vi.spyOn(transport, "spawnStream").mockImplementation(async () => {
    const child = bridgeChild();
    child.stdout.end(Buffer.from(`${BRIDGE_READY_LINE}\nbridge reply`));
    return child as unknown as ChildProcessWithoutNullStreams;
  });
  const source = endpoints(transport, { forwarding: "auto", prepareBeforeDiscovery: false });
  const installer = (source as unknown as { options: RemoteDaemonEndpointsOptions }).options.installer;
  installer.endpoints = async () => [rust, older];
  try {
    const paths = await source.candidates();
    expect(paths.map(({ engine }) => engine)).toEqual(["rust", "node"]);
    for (const path of paths) {
      const client = connect(path.socketPath);
      const data: Buffer[] = [];
      client.on("data", (chunk) => data.push(chunk));
      await once(client, "end");
      expect(Buffer.concat(data).toString()).toBe("bridge reply");
    }
    expect(spawnStream.mock.calls.map(([, argv]) => argv)).toEqual([
      [rustBridge.executable, "bridge", rust.ready.socketPath],
      [nodeBridge.nodePath, "-e", BRIDGE_SCRIPT, older.ready.socketPath],
    ]);
  } finally {
    source.close();
    await new Promise((done) => setTimeout(done, 20));
  }
});
