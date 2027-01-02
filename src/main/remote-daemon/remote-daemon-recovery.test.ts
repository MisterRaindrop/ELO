// Exercise both production handshakes and the SSH control commands without a real VPN.
// Only the SSH executable, helper, remote census and socket peer are stand-ins.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { duplexPair, type Duplex } from "node:stream";
import { expect, it, vi } from "vitest";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { PROTOCOL_VERSION } from "../../daemon/protocol/daemon-protocol";
import type { HostRecord } from "../../shared/contracts";
import { DaemonManager } from "../daemon/daemon-manager";
import { HostBindingRegistry } from "../hosts/host-binding";
import { HostUplinkStore } from "../hosts/host-uplink-store";
import { UplinkOrchestrator } from "../hosts/uplink-orchestrator";
import { KeychainSshRunner } from "../providers/ccmux/keychain-ssh-runner";
import { DaemonBackend } from "../sessions/DaemonBackend";
import { openDaemonPty } from "../terminal/daemon-pty";
import { TerminalManager } from "../terminal/TerminalManager";
import { RemoteDaemonEndpoints } from "./remote-daemon-endpoints";

const connect = vi.hoisted(() => vi.fn());
const createServer = vi.hoisted(() => vi.fn());
vi.mock("node:net", async (original) => ({ ...await original<typeof import("node:net")>(), connect, createServer }));

it.skipIf(process.platform === "win32").each(["uplink", "direct"] as const)(
  "keeps the attached %s PTY live during a 6.3s list and slow health checks", async (route) => {
    const dir = mkdtempSync("/tmp/elo-list-");
    const controller = new AbortController();
    const transport = { route, generation: 1, signal: controller.signal, reportStall: vi.fn() };
    const paths = { ...daemonEndpointPaths(dir, "1.0.0"), transport };
    writeFileSync(paths.tokenPath, "test-token");
    const others = vi.fn(async () => [paths]);
    const invalidate = vi.fn();
    const manager = new DaemonManager({
      runtimeDir: dir, daemonVersion: paths.daemonVersion, entryPath: "", discoveryRefreshMs: 60_000,
      endpoints: { candidates: others, others, own: vi.fn(), invalidate, cleanup: vi.fn(async () => {}), close: vi.fn() },
    });
    const host = { id: "remote", address: "box.test", username: "dev" } as HostRecord;
    const backend = new DaemonBackend(manager, { remote: {
      client: () => manager, wanted: () => true, list: () => manager.listTerminals(), gitRoot: vi.fn(), directoryExists: vi.fn(),
    } });
    const info = { id: "d0123456789", name: "work", pid: 4242 };
    const daemon = { pid: 1, launchNonce: "same", daemonVersion: paths.daemonVersion, protocolVersion: PROTOCOL_VERSION };
    const snapshot = { cols: 80, rows: 24, scrollbackAnsi: "", rehydrateSequences: "", snapshotAnsi: "initial" };
    const terminal = new TerminalManager({
      resolveTarget: () => ({ host, session: { id: "session", provider: "moshi", remoteSessionId: info.id } }),
      openDaemon: (_target, cols, rows) => openDaemonPty(manager, info.id, cols, rows),
    });
    const exit = vi.fn(), data = vi.fn();
    terminal.onExit(exit);
    terminal.onData(data);
    const sockets: Duplex[] = [];
    const requests: string[] = [];
    let stream!: Duplex;
    let slow = false;
    connect.mockImplementation(() => {
      const [socket, peer] = duplexPair();
      sockets.push(socket);
      peer.on("data", (chunk: Buffer) => {
        const { type, role, id } = JSON.parse(chunk.toString());
        if (type === "hello") {
          if (role === "stream") stream = peer;
          peer.write(JSON.stringify({ type, ok: true, daemon }) + "\n");
          return;
        }
        requests.push(type);
        if (slow && (type === "ping" || type === "processInfo")) return;
        const payload = type === "list" ? [info] : type === "info" ? info : type === "attach" ? { info, snapshot }
          : { terminals: 1, acceptingTerminals: true };
        const reply = () => peer.write(JSON.stringify({ id, ok: true, payload }) + "\n");
        if (slow && type === "list") setTimeout(reply, 6_300);
        else reply();
      });
      queueMicrotask(() => socket.emit("connect"));
      return socket;
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    try {
      await manager.start();
      others.mockClear();
      expect(await backend.terminalId(host, "work")).toBe(info.id);
      expect(await backend.terminalId(host, info.id)).toBe(info.id);
      expect(requests.slice(-2)).toEqual(["list", "info"]);
      expect(others).not.toHaveBeenCalled();
      const { connectionId } = await terminal.open({ hostId: host.id, sessionId: "session", columns: 80, rows: 24 });
      terminal.ready(connectionId);
      await new Promise<void>((resolve) => setImmediate(resolve));
      slow = true;
      requests.length = 0;
      const listing = manager.listTerminals({ snapshot: true });
      const result = route === "uplink" ? expect(listing).resolves.toMatchObject([info])
        : expect(listing).rejects.toMatchObject({ retryable: true });
      const diagnostics = manager.listDaemonDiagnostics();
      manager.checkHealth();
      manager.checkHealth();
      for (const text of ["first", "second", "third"]) {
        await vi.advanceTimersByTimeAsync(2_000);
        stream.write(JSON.stringify({ type: "event", event: "data", sessionId: info.id, data: text }) + "\n");
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(data).toHaveBeenLastCalledWith({ connectionId, data: text });
      }
      await vi.advanceTimersByTimeAsync(300);
      await result;
      expect(await diagnostics).toEqual([]);
      expect(requests).toEqual(["list", "ping", "ping"]);
      const processInfo = expect(manager.request("processInfo", { id: info.id })).rejects.toMatchObject({ code: "ETIMEDOUT" });
      await vi.advanceTimersByTimeAsync(30_000);
      await processInfo;
      expect(requests.at(-1)).toBe("processInfo");
      expect(sockets).toHaveLength(2);
      expect(sockets.every((socket) => !socket.destroyed)).toBe(true);
      expect(invalidate).not.toHaveBeenCalled();
      expect(exit).not.toHaveBeenCalled();
      expect(terminal.has(connectionId)).toBe(true);

      if (route === "uplink") controller.abort();
      else {
        manager.checkHealth();
        await vi.advanceTimersByTimeAsync(3_000);
      }
      expect(exit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        connectionId, transport: "daemon", reason: route === "uplink" ? "route-changed" : "rpc-timeout",
      }));
      expect(invalidate).toHaveBeenCalledExactlyOnceWith(paths, route === "direct");
    } finally {
      backend.dispose();
      manager.stop();
      vi.useRealTimers();
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

it.skipIf(process.platform === "win32")("keeps a cold Uplink bridge open past 10s and bounds the handshake at 30s", async () => {
  const dir = mkdtempSync("/tmp/elo-bridge-");
  const reportStall = vi.fn();
  const owner = { route: "uplink" as const, generation: 7, reportStall };
  const ready = { daemonVersion: "1.0.0", launchNonce: "nonce", pid: 1, startedAtMs: 1,
    protocolVersion: PROTOCOL_VERSION, type: "ready" as const, socketPath: "/remote/d.sock", tokenPath: "/remote/token" };
  const server = Object.assign(new EventEmitter(), {
    listen: (_local: string, done: () => void) => done(), close: (done: () => void) => done(),
  });
  createServer.mockImplementationOnce((_options, accept) => server.on("connection", accept));
  const endpoints = new RemoteDaemonEndpoints({
    host: () => ({ id: "test" } as HostRecord), localDir: dir, profile: "dev", forwarding: "bridge",
    transport: {
      routeOwner: async () => owner, spawnStream: () => new Promise(() => undefined),
      forwardUnixSocket: vi.fn(), cancelUnixForward: vi.fn(),
    },
    installer: {
      ensure: vi.fn(), cleanup: async () => [], readToken: async () => "token",
      endpoints: async () => [{
        endpointName: "endpoint", engine: "node", ready, installId: ready.daemonVersion, runtimeDir: "/remote",
        state: "live", pid: 1, nonce: ready.launchNonce, bridge: { kind: "node", nodePath: "/remote/node" },
      }],
    },
  });
  vi.useFakeTimers();
  try {
    const [paths] = await endpoints.candidates();
    expect(paths.connectTimeoutMs).toBe(30_000);
    const [socket] = duplexPair();
    server.emit("connection", socket);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(socket.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBe(true);
    expect(reportStall).toHaveBeenCalledOnce();
  } finally {
    endpoints.close();
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.skipIf(process.platform === "win32")("rebuilds both channels on Uplink after a VPN health check blackholes", { timeout: 12_000 }, async () => {
  const dir = mkdtempSync("/tmp/elo-recovery-");
  const ssh = join(dir, "ssh");
  const log = join(dir, "calls");
  writeFileSync(ssh, `#!/bin/sh
printf '%s\\n' "$*" >> "${log}"
case "$*" in
  *ProxyCommand*) echo recovered ;;
  *pending-census*) exec sleep 20 ;;
esac
`, { mode: 0o700 });
  const target = { address: "box.test", username: "dev", sshPort: 22 };
  const host: HostRecord = { ...target, id: "box", authKind: "ssh-agent", displayName: "box",
    preferredTransport: "ssh", sessionKeeper: "daemon", createdAt: "", updatedAt: "" };
  const store = new HostUplinkStore(join(dir, "bindings.json"), new HostBindingRegistry());
  const relay = { relayUrl: "https://relay.test", spaceId: "team" };
  await store.saveSpace({ ...relay, enabled: true, clientId: "mac", bypassSystemProxy: true });
  await store.saveBinding({ ...relay, bindingId: "binding", bindingRevision: 1, localHostId: host.id,
    uplinkHostId: "host_0123456789abcdef", noisePubKey: "pub", sshLoopbackPort: 22,
    boundTarget: target, enrolledAt: "", routePolicy: "auto" });
  let runner: KeychainSshRunner;
  const orchestrator = new UplinkOrchestrator({
    store, profile: "dev", healthIntervalMs: 0, resolveProxy: async () => "DIRECT",
    resolvePaths: () => ({ binaryPath: "/test/elo-uplink", socketPath: "/test/helper", controlDir: dir }),
    runProbe: async () => ({ exitCode: 0 }), closeDirectMaster: (host) => runner.closeDirectMaster(host),
    helper: {
      health: vi.fn(), restart: vi.fn(), setProxyConfig: async () => {},
      resolveLease: async ({ bindingId, bindingRevision, localHostId }) =>
        ({ bindingId, bindingRevision, localHostId, profile: "dev", generation: 7, leaseId: "lease" }),
    },
  });
  runner = new KeychainSshRunner({ acquireForHost: vi.fn() }, ssh, join(dir, "direct-%C"), orchestrator.resolveRoute, orchestrator);
  const daemon = { pid: 42, launchNonce: "same-daemon", daemonVersion: "1.0.0", protocolVersion: PROTOCOL_VERSION };
  const ready = { ...daemon, type: "ready" as const, startedAtMs: 1, socketPath: "/remote/d.sock", tokenPath: "/remote/token" };
  const readToken = vi.fn(async () => "daemon-token");
  const ensure = vi.fn();
  const endpoints = new RemoteDaemonEndpoints({
    host: () => host, localDir: dir, transport: runner, profile: "dev", forwarding: "master",
    installer: { ensure, readToken, cleanup: async () => [], endpoints: async () => [{
      ...daemon, endpointName: "endpoint", engine: "node", ready, installId: daemon.daemonVersion, runtimeDir: "/remote",
      state: "live", nonce: daemon.launchNonce, bridge: null,
    }] },
  });
  const manager = new DaemonManager({ endpoints, runtimeDir: "/remote", entryPath: "", daemonVersion: daemon.daemonVersion,
    discoveryRefreshMs: 60_000, reconnectDelaysMs: [10] });
  const backend = new DaemonBackend(manager, { remote: {
    client: () => manager, wanted: () => true, list: () => manager.listTerminals(), gitRoot: vi.fn(), directoryExists: vi.fn(),
  } });
  const sockets: Duplex[] = [];
  const roles: string[] = [];
  let blackhole = false;
  connect.mockImplementation(() => {
    const [socket, peer] = duplexPair();
    sockets.push(socket);
    const direct = orchestrator.getState(host.id).activeRoute === "direct";
    peer.on("data", (chunk: Buffer) => {
      if (direct && blackhole) return;
      for (const line of chunk.toString().trim().split("\n")) {
        const { type, role, id, token } = JSON.parse(line);
        if (type === "hello") {
          roles.push(`${direct ? "direct" : "uplink"}-${role}`);
          peer.write(JSON.stringify({ type: "hello", ok: token === "daemon-token", daemon }) + "\n");
        } else {
          const payload = type === "list" ? [{ id: "d0123456789", name: "work" }] : { terminals: 1, acceptingTerminals: true };
          peer.write(JSON.stringify({ id, ok: true, payload }) + "\n");
        }
      }
    });
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  try {
    await manager.start();
    expect(await backend.terminalId(host, "work")).toBe("d0123456789");
    const reconnect = new Promise<void>((resolve) => manager.onReconnected(resolve));
    // A census already in progress must not hold the manager behind a 60s SSH timeout.
    const pending = runner.run(host, ["pending-census"], { timeoutMs: 60_000, retryableRead: true });
    await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain("pending-census"));
    blackhole = true;
    await orchestrator.onNetworkChanged();
    manager.checkHealth();
    await reconnect;
    expect((await pending).stdout.trim()).toBe("recovered");
    expect(roles).toEqual(["direct-control", "direct-stream", "uplink-control", "uplink-stream"]);
    expect(sockets.slice(0, 2).every((socket) => socket.destroyed)).toBe(true);
    expect(readToken).toHaveBeenCalledTimes(2);
    expect(ensure).not.toHaveBeenCalled();
    expect(await backend.terminalId(host, "work")).toBe("d0123456789");
    const commands = readFileSync(log, "utf8").trim().split("\n");
    expect(commands.filter((line) => line.includes("-O forward"))).toEqual([
      expect.stringContaining("direct-%C"), expect.stringContaining("ProxyCommand="),
    ]);
    expect(commands).toContainEqual(expect.stringContaining("-O exit -o ControlPath="));
  } finally {
    backend.dispose();
    manager.stop();
    orchestrator.dispose();
    await runner.closeAll();
    rmSync(dir, { recursive: true, force: true });
  }
});
