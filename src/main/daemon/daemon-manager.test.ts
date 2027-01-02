// DaemonManager against a daemon server in this process (real PTYs, /bin/sh, private HOME): the
// manager adopts the daemon listening at its build's endpoint, as it would a running one.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import headless from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonServer } from "../../daemon/server/daemon-server";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import type { SpawnPty } from "../../daemon/session/session";
import { DaemonManager, type DaemonEngine, type DaemonEndpointSource } from "./daemon-manager";
import { DaemonClient, DaemonConnectionError, DaemonRequestError } from "./daemon-client";
import * as daemonLauncher from "./daemon-launcher";
import { DAEMON_CAPABILITIES, HANDOVER_CAPABILITY, OWNER_PROOF_CAPABILITY, PROTOCOL_VERSION, type DaemonClientRequestMap, type DaemonEvent, type DaemonIdentity } from "../../daemon/protocol/daemon-protocol";
import { createRequestRouter } from "../../daemon/server/daemon-request-router";
import { TerminalHost } from "../../daemon/server/terminal-host";
import { createNoopDaemonLog } from "../../daemon/shared/daemon-log";
import { DaemonStreamBatcher } from "../../daemon/transport/daemon-stream-batcher";
import { publishDaemonPidFileReplacingDead } from "../../daemon/endpoint/daemon-pid-file";
import type { TerminalChunk } from "../../shared/contracts";
import { daemonViewSizing, openDaemonPty, screenAttachmentObserver } from "../terminal/daemon-pty";
import type { ScreenAttachment } from "../terminal/terminal-screen-source";
import { TerminalManager } from "../terminal/TerminalManager";
import { TerminalDelivery, TerminalMirrors } from "../terminal/terminal-mirror";
import type { PtyLike } from "../terminal/types";

const pty = createRequire(import.meta.url)("node-pty") as typeof import("node-pty");
const spawnPty: SpawnPty = (file, args, options) => pty.spawn(file, args, options);

async function until<T>(read: () => Promise<T> | T, done: (value: T) => boolean, timeoutMs = 8_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out; last value: ${JSON.stringify(value).slice(-400)}`);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
}

function collect(view: PtyLike): { text: () => string; reset: () => void } {
  let text = "";
  view.onData((data) => {
    text += data;
  });
  return { text: () => text, reset: () => (text = "") };
}

describe.skipIf(process.platform === "win32")("DaemonManager views with POSIX shells", () => {
  let root: string;
  let home: string;
  let server: DaemonServer;
  let manager: DaemonManager;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "zdm-"));
    home = join(root, "home");
    mkdirSync(home);
    const paths = daemonEndpointPaths(join(root, "rt"), "0.0.1");
    server = new DaemonServer({ socketPath: paths.socketPath, tokenPath: paths.tokenPath, spawnPty, shell: "/bin/sh", homeDir: home });
    await server.start();
    manager = new DaemonManager({ runtimeDir: join(root, "rt"), daemonVersion: "0.0.1", entryPath: join(root, "missing.js") });
    await manager.start();
    await manager.createTerminal({ id: "v1", cols: 80, rows: 24, cwd: home, env: { HOME: home, PS1: "$ " } });
  });

  afterEach(async () => {
    manager.stop();
    await server.stop("shutdown", true);
    rmSync(root, { recursive: true, force: true });
  });

  it("preserves the Node daemon grid and sync mode in Main Mirror before and after a stream gap", async () => {
    const foreground = await openDaemonPty(manager, "v1", 120, 40);
    foreground.setViewKey("foreground");
    daemonViewSizing(manager).claim("foreground", true);
    const foregroundBytes = collect(foreground);
    const wide = "宽".repeat(50) + "0123456789".repeat(2);
    foreground.write(`stty -echo; PS1=''; printf '\\033[?2026h\\033[?1049h\\033[H%s%s\\033[35;1Hnode-%s-35' '${wide}' first row\r`);
    await until(foregroundBytes.text, (text) => text.includes("node-row-35"));

    const terminal = new TerminalManager({
      resolveTarget: () => ({ host: { id: "local" }, session: { provider: "moshi", remoteSessionId: "v1" } }) as never,
      openDaemon: (_target, cols, rows) => openDaemonPty(manager, "v1", cols, rows),
    });
    const { connectionId } = await terminal.open({ hostId: "local", sessionId: "session", columns: 132, rows: 43 });
    expect(terminal.authorityScreen(connectionId)).toBeUndefined();
    const mirrors = new TerminalMirrors();
    const view = new TerminalDelivery(connectionId, mirrors, 132, 43, vi.fn());
    const frames: TerminalChunk[] = [];
    terminal.onData((chunk) => view.write(chunk, undefined, (output) => frames.push(output)));
    terminal.ready(connectionId);
    const metadata = { reset: true, snapshotSize: { columns: 120, rows: 40 }, synchronizedOutputMode: true };
    const expectRows = async (label: string): Promise<void> => {
      const lines = (await mirrors.screenText(connectionId))?.split("\n");
      expect(lines?.slice(0, 2)).toEqual([wide, label]);
      expect(lines?.[34]).toBe("node-row-35");
      expect(await mirrors.snapshotChunk(connectionId)).toMatchObject({
        snapshotSize: { columns: 132, rows: 43 }, synchronizedOutputMode: true,
      });
    };
    const enqueue = DaemonStreamBatcher.prototype.enqueue;
    const injectGap = vi.spyOn(DaemonStreamBatcher.prototype, "enqueue").mockImplementation(function (
      this: DaemonStreamBatcher, clientId, sessionId, bytes,
    ) {
      if (sessionId === "v1" && bytes.includes("recovered")) {
        this.enqueueControl(clientId, sessionId, { type: "event", event: "dataGap", sessionId });
      } else {
        enqueue.call(this, clientId, sessionId, bytes);
      }
    });
    try {
      expect(frames[0]).toMatchObject(metadata);
      await expectRows("first");
      foreground.write(`printf '\\033[H%s%s' '${wide}' recovered\r`);
      const recovered = await until(() => frames.filter((chunk) => chunk.reset), (chunks) => chunks.length === 2);
      expect(recovered[1]).toMatchObject(metadata);
      await expectRows("recovered");
      foreground.write("printf '\\033[3;131HX\\033[?2026l'\r");
      await until(() => mirrors.screenText(connectionId), (screen) => Boolean(screen?.includes(" ".repeat(130) + "X")));
      expect(await mirrors.snapshotChunk(connectionId)).toMatchObject({ synchronizedOutputMode: false });
    } finally {
      injectGap.mockRestore();
      terminal.closeAll();
      view.close();
      foreground.kill();
    }
  });

  it("keeps a terminal's other view live when one view closes or attaches again", async () => {
    const desktop = await openDaemonPty(manager, "v1", 80, 24);
    const desktopOut = collect(desktop);
    const phone = await openDaemonPty(manager, "v1", 80, 24);
    const phoneOut = collect(phone);
    desktop.write("echo first_$((1+1))\r");
    await until(() => desktopOut.text() + phoneOut.text(), () => desktopOut.text().includes("first_2") && phoneOut.text().includes("first_2"));

    // The phone closes its view: the desktop keeps receiving output.
    phone.kill();
    desktopOut.reset();
    desktop.write("echo second_$((2+2))\r");
    await until(() => desktopOut.text(), (text) => text.includes("second_4"));

    // A new phone view (as a redraw after a gap does), then the desktop closes: the phone stays live.
    const again = await openDaemonPty(manager, "v1", 80, 24);
    const againOut = collect(again);
    desktop.kill();
    again.write("echo third_$((3+3))\r");
    await until(() => againOut.text(), (text) => text.includes("third_6"));
    again.kill();
  });

  it("shares one targeted listener per terminal and releases it on last detach or disconnect", async () => {
    const client = manager["own"]!.client;
    const global = vi.spyOn(client, "onEvent");
    const scoped = vi.spyOn(client, "onSessionEvent");
    try {
      const first = await manager.attach("v1", { onData: vi.fn() });
      const second = await manager.attach("v1", { onData: vi.fn() });
      expect(scoped).toHaveBeenCalledExactlyOnceWith("v1", expect.any(Function));
      expect(global).not.toHaveBeenCalled();
      await first.detach();
      expect(client["sessionListeners"].get("v1")?.size).toBe(1);
      await second.detach();
      expect(client["sessionListeners"].size).toBe(0);
      const onDisconnect = vi.fn();
      await manager.attach("v1", { onData: vi.fn(), onDisconnect });
      manager.stop();
      expect(onDisconnect).toHaveBeenCalledOnce();
      expect(client["sessionListeners"].size).toBe(0);
      expect(manager["subscriptions"].size).toBe(0);
    } finally {
      global.mockRestore();
      scoped.mockRestore();
    }
  });

  it("gives a view attached during heavy output its snapshot and then each later byte exactly once", { timeout: 30_000 }, async () => {
    const first = await openDaemonPty(manager, "v1", 80, 24);
    const firstOut = collect(first);
    first.write("i=0; while [ $i -lt 6000 ]; do echo L$i; i=$((i+1)); done; echo FLOOD-$((1+1))-DONE\r");
    await until(() => firstOut.text(), (text) => /L1\d\d\r\n/u.test(text));
    const second = await openDaemonPty(manager, "v1", 80, 24);
    const secondOut = collect(second);
    await until(() => secondOut.text(), (text) => text.includes("FLOOD-2-DONE\r\n"), 20_000);

    const term = new headless.Terminal({ cols: 80, rows: 24, scrollback: 20_000, allowProposedApi: true });
    await new Promise<void>((resolve) => term.write(secondOut.text(), resolve));
    const numbers: number[] = [];
    for (let row = 0; row < term.buffer.active.length; row += 1) {
      const line = term.buffer.active.getLine(row)?.translateToString(true) ?? "";
      const match = /^L(\d+)$/u.exec(line);
      if (match) numbers.push(Number(match[1]));
    }
    expect(numbers.length).toBeGreaterThan(100);
    expect(numbers.at(-1)).toBe(5999);
    const breaks = numbers.slice(1).filter((value, index) => value !== numbers[index] + 1);
    expect(breaks).toEqual([]);
    first.kill();
    second.kill();
    term.dispose();
  });
});

describe.skipIf(process.platform === "win32")("binary input through DaemonManager with POSIX shells", () => {
  let root: string;
  let server: DaemonServer;
  let manager: DaemonManager;

  afterEach(async () => {
    manager.stop();
    await server.stop("shutdown", true);
    rmSync(root, { recursive: true, force: true });
  });

  /** The 8 bytes the program reads after a view writes an X10 wheel report at column 121, one at column 11, and é. */
  async function bytesRead(options: { capabilities?: string[] }): Promise<string> {
    root = mkdtempSync(join(tmpdir(), "zdm-"));
    const home = join(root, "home");
    mkdirSync(home);
    const paths = daemonEndpointPaths(join(root, "rt"), "0.0.1");
    server = new DaemonServer({ socketPath: paths.socketPath, tokenPath: paths.tokenPath, spawnPty, shell: "/bin/sh", homeDir: home, ...options });
    await server.start();
    manager = new DaemonManager({ runtimeDir: join(root, "rt"), daemonVersion: "0.0.1", entryPath: join(root, "missing.js") });
    await manager.start();
    await manager.createTerminal({ id: "b1", cols: 130, rows: 24, cwd: home, env: { HOME: home, PS1: "$ " } });
    const view = await openDaemonPty(manager, "b1", 130, 24);
    const seen = collect(view);
    view.write("stty raw -echo; od -An -tx1 -N8; stty sane\r");
    await new Promise((resolve) => setTimeout(resolve, 300));
    view.write(Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x99, 0x23]));
    view.write(Buffer.from([0x1b, 0x5b, 0x4d, 0x60, 0x2b, 0x23]));
    view.write("é");
    const text = await until(seen.text, (value) => /(?:^|\$ ) *1b( +[0-9a-f]{2}){7} *$/mu.test(value));
    view.kill();
    return /(?:^|\$ ) *(1b( +[0-9a-f]{2}){7}) *$/mu.exec(text)![1].replace(/ +/gu, " ");
  }

  it("reaches a daemon that takes binary writes byte for byte", async () => {
    expect(await bytesRead({})).toBe("1b 5b 4d 60 99 23 1b 5b");
  });

  it("leaves out what an older daemon would alter, so the program never reads c2 99", async () => {
    // A daemon from before binary writes says nothing about them in its hello.
    expect(await bytesRead({ capabilities: [] })).toBe("1b 5b 4d 60 2b 23 c3 a9");
  });
});

describe("DaemonManager with a remote endpoint source", () => {
  const paths = (dir: string) => ({ ...daemonEndpointPaths(dir, "2.0.0"), socketPath: join(dir, "nowhere.sock") });

  it("launches nothing here, and a stop during the host's deploy leaves no connection or forward", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zz-dm-"));
    try {
      let release: () => void = () => undefined;
      let closed = 0;
      const source = {
        own: () => new Promise<ReturnType<typeof paths>>((resolve) => (release = () => resolve(paths(dir)))),
        others: async () => [],
        cleanup: async () => undefined,
        close: () => void (closed += 1),
      };
      const manager = new DaemonManager({ endpoints: source, runtimeDir: dir, daemonVersion: "2.0.0", entryPath: "/nonexistent/daemon-entry.js" });
      const starting = manager.start();
      await new Promise((resolve) => setTimeout(resolve, 20));
      manager.stop();
      const closedByStop = closed;
      release();
      await expect(starting).rejects.toThrow("已断开");
      expect(closed).toBeGreaterThan(closedByStop);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an unreachable remote daemon instead of starting one on this Mac", async () => {
    const dir = mkdtempSync(join(tmpdir(), "zz-dm-"));
    try {
      const source = { own: async () => paths(dir), others: async () => [], cleanup: async () => undefined, close: () => undefined };
      const manager = new DaemonManager({ endpoints: source, runtimeDir: dir, daemonVersion: "2.0.0", entryPath: "/nonexistent/daemon-entry.js" });
      await expect(manager.start()).rejects.toThrow("后台进程已启动，但无法经 SSH 连接");
      manager.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("DaemonManager connected listing", () => {
  type FakeConnected = {
    paths: { name: string; transport?: { route?: string } };
    client: { connected: boolean; request: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
    id: { engine: "node"; buildId: string; protocol: number; pid: number; nonce: string };
    identity: Record<string, unknown>;
  };

  const terminal = (id: string): never => ({ id, name: id, pid: 1, cols: 80, rows: 24, createdAtMs: 1,
    lastActivityAtMs: 1, attachedClients: 0, oscCwd: null, title: null, alternateScreen: false,
    mouseTracking: false, coldRestored: false, options: {} } as never);

  function fakeConnected(index: number, request: ReturnType<typeof vi.fn>): FakeConnected {
    return {
      paths: { name: `daemon-${index}` }, client: { connected: true, request, disconnect: vi.fn() },
      id: { engine: "node", buildId: `build-${index}`, protocol: PROTOCOL_VERSION, pid: index, nonce: `nonce-${index}` },
      identity: {},
    };
  }

  it("checks exact foreground support on the daemon that owns each terminal", async () => {
    const manager = new DaemonManager({ runtimeDir: "/tmp/daemon-manager-test", daemonVersion: "test", entryPath: "/unused" });
    const current = fakeConnected(1, vi.fn(async () => [terminal("current")]));
    const older = fakeConnected(2, vi.fn(async () => [terminal("older")]));
    Object.assign(current.client, { daemon: { capabilities: DAEMON_CAPABILITIES } });
    Object.assign(older.client, { daemon: { capabilities: ["binary-write"] } });
    const internals = manager as unknown as { daemons: Map<string, FakeConnected>; own: FakeConnected };
    for (const daemon of [current, older]) internals.daemons.set(daemon.paths.name, daemon);
    internals.own = current;
    try {
      await manager.listTerminals({ snapshot: true });
      expect(manager.supportsGuardedForegroundCommand("current")).toBe(true);
      expect(manager.supportsBinaryWrite("older")).toBe(true);
      expect(manager.supportsGuardedForegroundCommand("older")).toBe(false);
      expect(manager.supportsGuardedForegroundCommand("unknown")).toBe(false);
    } finally {
      manager.stop();
    }
  });

  it("lists daemons in insertion order while using at most six concurrent RPCs", async () => {
    const manager = new DaemonManager({ runtimeDir: "/tmp/daemon-manager-test", daemonVersion: "test", entryPath: "/unused" });
    const releases: Array<() => void> = [];
    const gates = Array.from({ length: 8 }, (_, index) => new Promise<void>((resolve) => { releases[index] = resolve; }));
    const started: number[] = [];
    let active = 0;
    let maximum = 0;
    const daemons = Array.from({ length: 8 }, (_, index) => fakeConnected(index, vi.fn(async () => {
      started.push(index);
      active += 1;
      maximum = Math.max(maximum, active);
      await gates[index];
      active -= 1;
      return [terminal(`terminal-${index}`)];
    })));
    const internals = manager as unknown as { daemons: Map<string, FakeConnected>; listConnectedTerminals: (listing: { complete: boolean }) => Promise<unknown[]> };
    for (const daemon of daemons) internals.daemons.set(daemon.paths.name, daemon);
    try {
      const listing = internals.listConnectedTerminals({ complete: true });
      await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4, 5]));
      expect(maximum).toBe(6);
      for (const index of [5, 4, 3, 2, 1, 0]) releases[index]!();
      await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4, 5, 6, 7]));
      releases[7]!(); releases[6]!();
      const rows = await listing;
      expect(rows.map((row) => (row as { id: string }).id)).toEqual(Array.from({ length: 8 }, (_, index) => `terminal-${index}`));
      expect(maximum).toBe(6);
    } finally {
      for (const release of releases) release?.();
      manager.stop();
    }
  });

  it("shares a signal-bound listing without letting one caller abort the other", async () => {
    const manager = new DaemonManager({ runtimeDir: "/tmp/daemon-manager-test", daemonVersion: "test", entryPath: "/unused" });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const request = vi.fn(async () => {
      await gate;
      return [terminal("shared")];
    });
    const daemon = fakeConnected(1, request);
    const internals = manager as unknown as { daemons: Map<string, FakeConnected>; own: FakeConnected };
    internals.daemons.set(daemon.paths.name, daemon);
    internals.own = daemon;
    const firstController = new AbortController();
    const secondController = new AbortController();
    try {
      const first = manager.listTerminals({ snapshot: true, signal: firstController.signal });
      const second = manager.listTerminals({ snapshot: true, signal: secondController.signal });
      await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
      firstController.abort(new Error("first caller stopped waiting"));
      await expect(first).rejects.toThrow("first caller stopped waiting");
      release();
      await expect(second).resolves.toMatchObject([{ id: "shared" }]);
      expect(request).toHaveBeenCalledOnce();
    } finally {
      release();
      manager.stop();
    }
  });
});

describe.skipIf(process.platform === "win32")("DaemonManager across builds of one protocol with POSIX shells", () => {
  let root: string;
  let rt: string;
  let home: string;
  let servers: DaemonServer[];
  let managers: DaemonManager[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "zdm-"));
    rt = join(root, "rt");
    home = join(root, "home");
    mkdirSync(home);
    servers = [];
    managers = [];
  });

  afterEach(async () => {
    for (const manager of managers) manager.stop();
    await Promise.all(servers.map((server) => server.stop("shutdown", true)));
    rmSync(root, { recursive: true, force: true });
  });

  /** A build's daemon in this process, over the shared history; `record`: its PID record, as daemon-main writes it. */
  function daemon(version: string, extra: Partial<ConstructorParameters<typeof DaemonServer>[0]> = {}, record = true): DaemonServer {
    const paths = daemonEndpointPaths(rt, version);
    const launchNonce = `nonce-${version}-${servers.length}`;
    const startedAtMs = Math.round(Date.now() - process.uptime() * 1000);
    const server = new DaemonServer({
      socketPath: paths.socketPath, tokenPath: paths.tokenPath, historyDir: paths.historyDir, historyFlushIntervalMs: 50,
      spawnPty, shell: "/bin/sh", homeDir: home, daemonVersion: version, launchNonce, startedAtMs,
      ...(record
        ? { pidPath: paths.pidPath, publishEndpointOwnership: () => publishDaemonPidFileReplacingDead(paths.pidPath, { pid: process.pid, startedAtMs, launchNonce }) }
        : {}),
      ...extra,
    });
    servers.push(server);
    return server;
  }

  function manager(version: string, extra: Partial<ConstructorParameters<typeof DaemonManager>[0]> = {}): DaemonManager {
    const created = new DaemonManager({ runtimeDir: rt, daemonVersion: version, entryPath: join(root, "missing.js"), ...extra });
    managers.push(created);
    return created;
  }

  const terminal = (id: string) => ({ id, cols: 80, rows: 24, cwd: home, env: { HOME: home, PS1: "$ " } });

  it("keeps using a legacy daemon without owner proof while it runs terminals, new ones included, and starts no second daemon", async () => {
    const older = daemon("0.0.1", { capabilities: [] });
    await older.start();
    older.host.create(terminal("t1"));
    const moshi = manager("0.0.2");
    await moshi.start();
    expect(moshi.ownPaths.daemonVersion).toBe("0.0.1");
    expect((await moshi.createTerminal(terminal("t2"))).daemonVersion).toBe("0.0.1");
    expect(older.host.list().map((info) => info.id)).toEqual(["t1", "t2"]);
    expect(existsSync(daemonEndpointPaths(rt, "0.0.2").tokenPath)).toBe(false);
  });

  it("moves new terminals to this build's daemon once the older one runs none, which then leaves", async () => {
    const older = daemon("0.0.1", { capabilities: [] });
    await older.start();
    older.host.create(terminal("t1"));
    const moshi = manager("0.0.2");
    await moshi.start();
    older.host.kill("t1");
    await until(() => older.host.size, (size) => size === 0);
    // Stands in for the launch: the manager connects to its build's daemon before launching one.
    await daemon("0.0.2").start();
    expect((await moshi.createTerminal(terminal("t3"))).daemonVersion).toBe("0.0.2");
    expect(moshi.ownPaths.daemonVersion).toBe("0.0.2");
    // Told to retire with nothing to run, the older daemon left (its token goes with it).
    await until(() => existsSync(daemonEndpointPaths(rt, "0.0.1").tokenPath), (exists) => !exists);
  });

  it("never adopts a daemon that was told to retire, nor one that runs nothing", async () => {
    const retired = daemon("0.0.1");
    await retired.start();
    retired.host.create(terminal("t1"));
    const client = new DaemonClient({ socketPath: daemonEndpointPaths(rt, "0.0.1").socketPath, tokenPath: daemonEndpointPaths(rt, "0.0.1").tokenPath });
    await client.connect();
    await client.request("retire");
    client.disconnect();
    let launches = 0;
    const prepareLaunch = () => {
      launches += 1;
      throw new Error("launching this build's daemon");
    };
    await expect(manager("0.0.2", { prepareLaunch }).start()).rejects.toThrow("launching this build's daemon");
    expect(launches).toBe(1);
    const idle = daemon("0.0.3");
    await idle.start();
    await expect(manager("0.0.4", { prepareLaunch }).start()).rejects.toThrow("launching this build's daemon");
    expect(launches).toBe(2);
    // The idle one was told to retire: it leaves.
    await until(() => existsSync(daemonEndpointPaths(rt, "0.0.3").tokenPath), (exists) => !exists);
  });

  it("lists a terminal two daemons run once, the original, and passes on only that copy's events", async () => {
    // The newer daemon restored `dup` while the older one still ran it (as builds before the fix
    // did): the older one publishes no PID record here, so the census cannot see it.
    const first = daemon("0.0.2");
    await first.start();
    first.host.create(terminal("dup"));
    const metaPath = join(daemonEndpointPaths(rt, "0.0.2").historyDir, "dup", "meta.json");
    await until(() => existsSync(metaPath), Boolean);
    await first.stop("signal");
    writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), ownerPid: 4_194_305 }));
    const older = daemon("0.0.1", { historyDir: undefined }, false);
    await older.start();
    older.host.create(terminal("dup"));
    const newer = daemon("0.0.2");
    await newer.start();
    expect(newer.host.list().map((info) => [info.id, info.daemon?.generation])).toEqual([["dup", 1]]);

    const moshi = manager("0.0.2");
    await moshi.start();
    const events: string[] = [];
    moshi.onEvent((event, version) => {
      if (event.event === "options") events.push(`${version}:${event.options["@mark"]}`);
    });
    const listed = await moshi.listTerminals();
    expect(listed.map((info) => [info.id, info.daemonVersion, info.daemon?.generation])).toEqual([["dup", "0.0.1", 0]]);
    expect((await moshi.request("info", { id: "dup" })).daemon?.generation).toBe(0);
    for (const [version, mark] of [["0.0.2", "copy"], ["0.0.1", "original"]] as const) {
      const paths = daemonEndpointPaths(rt, version);
      const raw = new DaemonClient({ socketPath: paths.socketPath, tokenPath: paths.tokenPath });
      await raw.connect();
      await raw.request("setOptions", { id: "dup", set: { "@mark": mark } });
      raw.disconnect();
    }
    await until(() => events, (seen) => seen.includes("0.0.1:original"));
    expect(events).toEqual(["0.0.1:original"]);
  });

  for (const [what, capabilities, restored] of [
    ["asks a daemon that restores proven-dead terminals alone to adopt orphans", undefined, ["orphan"]],
    ["never asks an older daemon, which may take a running daemon for dead, to adopt orphans", [], []],
  ] as const) {
    it(what, async () => {
      const own = daemon("0.0.2", capabilities ? { capabilities: [...capabilities] } : {});
      await own.start();
      const moshi = manager("0.0.2", { discoveryRefreshMs: 50 });
      await moshi.start();
      // Another build's daemon ran `orphan` and died.
      const gone = daemon("0.0.1");
      await gone.start();
      gone.host.create(terminal("orphan"));
      const metaPath = join(daemonEndpointPaths(rt, "0.0.1").historyDir, "orphan", "meta.json");
      await until(() => existsSync(metaPath), Boolean);
      await gone.stop("signal");
      writeFileSync(metaPath, JSON.stringify({ ...JSON.parse(readFileSync(metaPath, "utf8")), ownerPid: 4_194_305 }));
      if (restored.length > 0) await until(() => own.host.list().map((info) => info.id), (ids) => ids.length > 0);
      else await new Promise((resolve) => setTimeout(resolve, 600));
      expect(own.host.list().map((info) => info.id)).toEqual(restored);
    });
  }
});

// Exercise the shared local/remote routing policy with the real RPC handlers and POSIX PTYs.
// Only the endpoint launcher and the socket transport are simulated.
describe.skipIf(process.platform === "win32")("DaemonManager engine routing with POSIX shells", () => {
  const home = () => join(root, "home");
  let root: string;
  const endpoints = new Map<string, ReturnType<typeof publish>>();
  const clients = new Map<DaemonClient, ReturnType<typeof publish>>();
  const disconnectListeners = new Map<DaemonClient, Set<() => void>>();
  const eventListeners = new Map<DaemonClient, Set<(event: DaemonEvent) => void>>();
  const managers: DaemonManager[] = [];

  function publish(version: string, engine: DaemonEngine, options: { ownerProof?: boolean; retire?: boolean; appVersion?: string } = {}) {
    const paths = { ...daemonEndpointPaths(root, version), engine, appVersion: options.appVersion };
    const identity: DaemonIdentity = {
      daemonVersion: version, protocolVersion: PROTOCOL_VERSION, pid: process.pid,
      launchNonce: randomUUID(), startedAtMs: Date.now(),
      capabilities: options.ownerProof === false ? [] : [OWNER_PROOF_CAPABILITY],
    };
    let accepting = true;
    const host = new TerminalHost({
      spawnPty, daemonSocketPath: paths.socketPath, shell: "/bin/sh", history: null, log: createNoopDaemonLog(),
      onCreated: () => undefined, onClosed: () => undefined,
    });
    const retire = vi.fn(() => {
      if (options.retire === false) throw new Error("Unknown request retire");
      accepting = false;
    });
    const shutdown = vi.fn();
    const route = createRequestRouter({
      host, identity, retire, shutdown, attach: () => undefined, detach: () => true,
      broadcastOptions: () => undefined, restoreOrphans: async () => [],
      isAcceptingTerminals: () => accepting, homeDir: home(),
    });
    const endpoint = { paths, identity, host, retire, shutdown, route, reachable: true };
    endpoints.set(paths.socketPath, endpoint);
    return endpoint;
  }

  function source(local: boolean) {
    const discover = async () => [...endpoints.values()].filter((entry) => entry.reachable).map(({ paths }) => paths);
    const launchEngine = vi.fn(async (engine: DaemonEngine) => publish(engine === "rust" ? "2.0.0" : "1.1.0", engine).paths);
    return {
      local, candidates: discover, others: discover, launchEngine,
      isDead: async () => false,
      own: vi.fn(async () => { throw new Error("Unexpected legacy launch"); }),
      cleanup: async () => undefined, close: () => undefined,
    } satisfies DaemonEndpointSource;
  }

  function legacyRemoteSource(discover: NonNullable<DaemonEndpointSource["candidates"]>) {
    return {
      candidates: vi.fn(discover), others: vi.fn(discover),
      own: vi.fn<DaemonEndpointSource["own"]>(async () => { throw new Error("Unexpected legacy launch"); }),
      cleanup: async () => undefined, close: () => undefined,
    } satisfies DaemonEndpointSource;
  }

  function manager(endpoints: DaemonEndpointSource, target: DaemonEngine = "node", appVersion?: string, daemonVersion = "1.1.0") {
    const daemon = new DaemonManager({
      endpoints, newSessionTargetEngine: target, runtimeDir: root, daemonVersion, appVersion,
      entryPath: "/unused", discoveryRefreshMs: 20, reconnectDelaysMs: [20], orphanRestoreDelaysMs: [20],
    });
    managers.push(daemon);
    return daemon;
  }

  function drop(endpoint: ReturnType<typeof publish>) {
    endpoint.reachable = false;
    for (const [client, connected] of clients) {
      if (connected !== endpoint) continue;
      clients.delete(client);
      for (const notify of disconnectListeners.get(client) ?? []) notify();
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "dm-route-"));
    mkdirSync(home());
    vi.spyOn(DaemonClient.prototype, "connected", "get").mockImplementation(function (this: DaemonClient) {
      return clients.has(this);
    });
    vi.spyOn(DaemonClient.prototype, "daemon", "get").mockImplementation(function (this: DaemonClient) {
      return clients.get(this)?.identity ?? null;
    });
    vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(async function (this: DaemonClient) {
      const endpoint = endpoints.get(this.socketPath);
      if (!endpoint?.reachable) throw new DaemonConnectionError("Transport unavailable", true);
      clients.set(this, endpoint);
      return endpoint.identity;
    });
    vi.spyOn(DaemonClient.prototype, "disconnect").mockImplementation(function (this: DaemonClient) {
      clients.delete(this);
    });
    vi.spyOn(DaemonClient.prototype, "onDisconnected").mockImplementation(function (this: DaemonClient, listener) {
      const listeners = disconnectListeners.get(this) ?? new Set();
      disconnectListeners.set(this, listeners);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    vi.spyOn(DaemonClient.prototype, "onEvent").mockImplementation(function (this: DaemonClient, listener) {
      const listeners = eventListeners.get(this) ?? new Set();
      eventListeners.set(this, listeners);
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    });
    vi.spyOn(DaemonClient.prototype, "request").mockImplementation(async function (this: DaemonClient, type, payload) {
      const endpoint = clients.get(this);
      if (!endpoint) throw new DaemonConnectionError("Transport unavailable", true);
      try {
        return await endpoint.route(this.clientId, { id: "test", type, payload }) as never;
      } catch (error) {
        const e = error as Error & { code?: string };
        throw new DaemonRequestError(e.message, e.code);
      }
    });
    vi.spyOn(DaemonClient.prototype, "notify").mockImplementation(function (this: DaemonClient, type, payload) {
      if (!clients.has(this)) return false;
      void this.request(type, payload as never);
      return true;
    });
  });

  afterEach(async () => {
    for (const manager of managers.splice(0)) manager.stop();
    for (const { host } of endpoints.values()) {
      await host.endProcessesKeepingHistory(50, 500);
      host.disposeAll();
    }
    endpoints.clear();
    clients.clear();
    disconnectListeners.clear();
    eventListeners.clear();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  const terminal = (id: string) => ({ id, cols: 80, rows: 24, cwd: home(), env: { HOME: home() } });

  describe("terminal.pause-output.v1", () => {
    async function setup(binary = true) {
      const id = "park";
      const endpoint = publish("1.1.0+rust", "rust");
      endpoint.identity.capabilities!.push("terminal.pause-output.v1");
      endpoint.host.create(terminal(id));
      const daemon = manager(source(true), "rust");
      await daemon.listTerminals();
      const [client] = clients.keys();
      vi.spyOn(client, "binaryStream", "get").mockReturnValue(binary);
      vi.spyOn(client, "authoritativeScreen", "get").mockReturnValue(true);
      let emit!: (event: DaemonEvent) => void;
      vi.spyOn(client, "onSessionEvent").mockImplementation((_id, listener) => {
        emit = listener;
        return () => undefined;
      });

      // Add the Rust wire fields and stream marker to the in-process router.
      const state = { streamSeq: 0, resizeGeneration: 0, cols: 80, rows: 24 };
      const transition = vi.fn(async (_paused: boolean): Promise<DaemonClientRequestMap["detach"]["response"]> =>
        ({ detached: false, ...state }));
      const route = endpoint.route;
      endpoint.route = async (clientId, request) => {
        const payload = request.payload as { attachmentId: string; pauseOutput?: boolean };
        if (request.type === "detach" && payload.pauseOutput !== undefined) return transition(payload.pauseOutput);
        const result = await route(clientId, request);
        if (request.type !== "attach") return result;
        const barrier = { attachmentId: payload.attachmentId, generation: 1, snapshotSeq: ++state.streamSeq };
        emit({ type: "event", event: "attached", sessionId: id, streamSeq: binary ? BigInt(state.streamSeq) : undefined, ...barrier });
        return { ...(result as object), ...barrier, screen: {} };
      };
      let screen!: ScreenAttachment;
      const onData = vi.fn();
      const attachment = await screenAttachmentObserver.run((value) => { screen = value; }, () => daemon.attach(id, { onData }));
      await nextTurn();
      const delivery = new TerminalDelivery(id, new TerminalMirrors(), 80, 24, vi.fn(), screen.authority);
      const subscriber = { output: "live" as const, outputSeq: 0 };
      delivery.subscribers.set(1, subscriber);
      delivery.start();
      const park = () => delivery.park(subscriber);
      const restore = async (snapshot: boolean) => {
        const goLive = vi.fn();
        const sendRecovery = vi.fn(() => true);
        expect(await delivery.restoreSubscriber(subscriber, false, {
          current: () => true, flush: vi.fn(), deliver: vi.fn(), setProducerPaused: vi.fn(), sendRecovery, goLive,
        })).toBe(true);
        expect(goLive).toHaveBeenCalledOnce();
        expect(sendRecovery).toHaveBeenCalledTimes(snapshot ? 1 : 0);
        if (snapshot) expect(sendRecovery).toHaveBeenCalledWith(expect.objectContaining({ reset: true }));
      };
      return { id, daemon, state, transition, park, restore, onData, emit, attachment };
    }

    it.each(["idle", "output", "resize", "legacy", "pending", "pause failure", "resume failure"] as const)(
      "restores from the acknowledged stream cut (%s)", async (scenario) => {
        const { state, transition, park, restore, attachment } = await setup();
        if (scenario === "legacy") transition.mockResolvedValue({ detached: false });
        if (scenario === "pause failure") transition.mockRejectedValueOnce(new Error("pause failed"));
        expect(park()).toBe(true);
        if (scenario !== "pending") await nextTurn();
        if (scenario === "output") state.streamSeq++;
        if (scenario === "resize") state.resizeGeneration++;
        if (scenario === "resume failure") transition.mockRejectedValueOnce(new Error("resume failed"));
        await restore(scenario !== "idle");
        expect(transition.mock.calls).toEqual([[true], [false]]);
        await attachment.detach();
      },
    );

    it("rejects matching replies ahead of the received stream and trusts the next snapshot barrier", async () => {
      const { state, park, restore, attachment } = await setup();
      state.streamSeq++; // Output queued at the daemon and cleared by pause before it reaches this client.
      park();
      await nextTurn();
      await restore(true);
      park();
      await nextTurn();
      await restore(false);
      await attachment.detach();
    });

    it("trusts an NDJSON marker only until unsequenced data arrives", async () => {
      const { id, emit, park, restore, attachment } = await setup(false);
      park();
      await nextTurn();
      await restore(false);
      emit({ type: "event", event: "data", sessionId: id, data: "unsequenced" });
      park();
      await nextTurn();
      await restore(true);
      await attachment.detach();
    });

    it("invalidates a pause when an in-flight frame is filtered or another view needs the stream", async () => {
      const { id, daemon, state, transition, park, restore, onData, emit, attachment } = await setup();
      park();
      emit({ type: "event", event: "data", sessionId: id, data: "in flight", streamSeq: BigInt(state.streamSeq) });
      await nextTurn();
      expect(onData).not.toHaveBeenCalled();
      await restore(true);
      const phone = await daemon.attach(id, { onData: vi.fn() });
      transition.mockClear();
      park();
      await nextTurn();
      await restore(true);
      expect(transition).not.toHaveBeenCalled();
      await phone.detach();
      await attachment.detach();
    });
  });

  const foreground = (id: string) => ({
    ...terminal(id),
    command: "stty -echo; echo foreground-ready; while read -r line; do printf 'same-pid=%s %s\\n' \"$$\" \"$line\"; done",
  });

  async function assertForeground(daemon: DaemonManager, id: string, pid: number, input: string) {
    const attached = await daemon.attach(id, { onData: () => undefined });
    expect(attached.info.pid).toBe(pid);
    await attached.detach();
    expect(daemon.notify("resize", { id, cols: 86, rows: 27 })).toBe(true);
    expect(daemon.notify("write", { id, data: input + "\r" })).toBe(true);
    await until(() => daemon.request("capture", { id }), ({ text }) => text.includes(`same-pid=${pid} ${input}`));
  }

  it("starts the local daemon and lists its cold-restored terminal on the first listing", async () => {
    const version = "1.1.0";
    const previous = publish(version, "node");
    const request = terminal("cold");
    const seed = previous.host.create(request).snapshot();
    await previous.host.endProcessesKeepingHistory(50, 500);
    previous.host.disposeAll();
    drop(previous);

    const launch = vi.spyOn(daemonLauncher, "launchDaemon").mockImplementationOnce(async () => {
      const { host, identity, paths: { socketPath, tokenPath } } = publish(version, "node");
      host.create(request, seed);
      return { pid: identity.pid, ready: { type: "ready", ...identity, socketPath, tokenPath } };
    });
    const daemon = new DaemonManager({ runtimeDir: root, daemonVersion: version, entryPath: "/unused" });
    managers.push(daemon);
    const restored = { id: request.id, coldRestored: true };
    await expect(daemon.listTerminals()).resolves.toEqual([expect.objectContaining({ ...restored, daemonVersion: version })]);
    expect(launch).toHaveBeenCalledOnce();
    const attached = await daemon.attach(request.id, { onData: vi.fn() });
    expect(attached.info).toMatchObject(restored);
    await attached.detach();
  });

  it("routes a cold-restored terminal to the replacement at the same legacy remote endpoint", async () => {
    const current = publish("1.1.0", "node");
    // RemoteDaemonEndpoints discovers untagged paths and may still report a dead forward.
    const paths = daemonEndpointPaths(root, "1.1.0");
    const transport = legacyRemoteSource(async () => [paths]);
    const daemon = manager(transport);
    await daemon.start();
    const request = terminal("to-restore");
    await daemon.createTerminal(request);
    const seed = current.host.get(request.id).snapshot();
    await current.host.endProcessesKeepingHistory(50, 500);
    current.host.disposeAll();
    transport.own.mockImplementationOnce(async () => {
      const replacement = publish("1.1.0", "node");
      replacement.host.create(request, seed);
      return paths;
    });
    const events = vi.fn();
    daemon.onEvent(events);
    daemon.onReconnected(() => { throw new Error("one reconnect subscriber failed"); });
    daemon.onReconnected(async () => { throw new Error("another reconnect subscriber rejected"); });
    const reconnected = new Promise<void>((resolve) => daemon.onReconnected(resolve));
    drop(current);
    await reconnected;
    expect(transport.own).toHaveBeenCalledOnce();

    const replacement = endpoints.get(paths.socketPath)!;
    expect(replacement.identity.launchNonce).not.toBe(current.identity.launchNonce);
    const info = replacement.host.get(request.id).info();
    const created = { type: "event", event: "created", sessionId: request.id, info } as const;
    for (const [client, endpoint] of clients) {
      if (endpoint === replacement) for (const listener of eventListeners.get(client) ?? []) listener(created);
    }
    expect(events).toHaveBeenCalledWith(created, "1.1.0");
    const restored = { id: request.id, pid: info.pid, coldRestored: true };
    await expect(daemon.listTerminals()).resolves.toEqual([expect.objectContaining(restored)]);
    await expect(daemon.request("info", { id: request.id })).resolves.toMatchObject(restored);
    const attached = await daemon.attach(request.id, { onData: vi.fn() });
    expect(attached.info).toMatchObject(restored);
    await attached.detach();
  });

  it("relaunches through the legacy source when its adopted older daemon disappears", async () => {
    const old = publish("1.0.0", "node", { ownerProof: false });
    const request = terminal("old-terminal");
    const session = old.host.create(request);
    const transport = legacyRemoteSource(async () => [...endpoints.values()]
      .filter(({ reachable }) => reachable).map(({ paths }) => daemonEndpointPaths(root, paths.daemonVersion)));
    const daemon = manager(transport);
    await daemon.start();
    await expect(daemon.listTerminals()).resolves.toEqual([expect.objectContaining({ id: request.id, daemonVersion: "1.0.0" })]);
    expect(transport.own).not.toHaveBeenCalled();
    const seed = session.snapshot();
    await old.host.endProcessesKeepingHistory(50, 500);
    transport.own.mockImplementationOnce(async () => {
      const replacement = publish("1.1.0", "node");
      replacement.host.create(request, seed);
      return replacement.paths;
    });
    const reconnected = new Promise<void>((resolve) => daemon.onReconnected(resolve));
    drop(old);
    transport.others.mockRejectedValueOnce(new Error("Remote discovery failed"));
    await expect(daemon.request("info", { id: request.id })).rejects.toThrow("unreachable");
    await reconnected;
    expect(transport.own).toHaveBeenCalledOnce();
    expect(daemon.ownPaths.daemonVersion).toBe("1.1.0");
    await expect(daemon.listTerminals()).resolves.toEqual([
      expect.objectContaining({ id: request.id, daemonVersion: "1.1.0", coldRestored: true }),
    ]);
  });

  it("reuses a proven remote Node owner on rollback when the Rust bridge fails", async () => {
    const node = publish("node-stable", "node");
    const rust = publish("rust-unreachable", "rust");
    const original = node.host.create(terminal("old-node"));
    drop(rust);
    const base = source(false);
    const transport = { ...base, preserveBusyAcrossEngines: true,
      candidates: async () => [node.paths, { ...rust.paths, socketPath: "", tokenPath: "" }] };
    const daemon = manager(transport, "node");
    await expect(daemon.createTerminal(terminal("rollback"))).resolves.toMatchObject({ daemonVersion: "node-stable" });
    expect((await daemon.listTerminals()).find(({ id }) => id === original.info().id)?.pid).toBe(original.info().pid);
    expect(transport.launchEngine).not.toHaveBeenCalled();
  });

  it("reports an unreachable opposite engine and keeps existing terminals accessible when creation is blocked", async () => {
    const node = publish("1.1.0", "node");
    const transport = legacyRemoteSource(async () => [...endpoints.values()].map(({ paths }) => paths));
    const daemon = manager(transport);
    await daemon.start();
    const original = await daemon.createTerminal(terminal("existing"));
    const unavailable = publish("1.2.0", "node");
    await daemon.listTerminals();
    drop(unavailable);
    daemon.setNewSessionTargetEngine("rust");
    await expect(daemon.createTerminal(terminal("fallback"))).resolves.toMatchObject({ daemonVersion: "1.1.0" });
    expect(await daemon.listDaemonDiagnostics()).toEqual([expect.objectContaining({
      engine: "node", isCurrentOwn: true, routingBlock: "endpoint-unreachable",
    })]);
    expect(DaemonClient.prototype.request).toHaveBeenCalledWith("ping", undefined, {
      timeoutMs: 2_000, timeoutPolicy: "request-only",
    });

    // With no accepting fallback, a newly connected manager can still access draining sessions.
    node.retire();
    const reconnecting = manager(transport, "rust");
    await expect(reconnecting.createTerminal(terminal("blocked"))).rejects.toThrow("Cannot safely change daemon target");
    await expect(reconnecting.request("setOptions", { id: original.id, set: { "@mark": "reachable" } })).resolves.toBeDefined();
    await expect(reconnecting.listTerminals()).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ id: original.id })]));
    await expect(reconnecting.findByOption("@mark", "reachable")).resolves.toEqual([original.id]);
    const attached = await reconnecting.attach(original.id, { onData: vi.fn() });
    expect(attached.info.pid).toBe(original.pid);
    await attached.detach();
    expect(transport.own).not.toHaveBeenCalled();
  });

  it("resolves live remote owners without discovery and defers ambiguous names or disconnected owners", async () => {
    const first = publish("1.1.0", "node");
    const second = publish("1.0.0", "node");
    first.host.create({ ...terminal("one"), name: "work" });
    second.host.create({ ...terminal("two"), name: "work" });
    const transport = legacyRemoteSource(async () => [first.paths, second.paths]);
    const daemon = manager(transport);
    await daemon.start();
    transport.others.mockClear();
    await expect(daemon.connectedTerminal("work")).resolves.toBeUndefined();
    await expect(daemon.connectedTerminal("missing")).resolves.toBeUndefined();
    vi.mocked(DaemonClient.prototype.request).mockClear();
    await expect(daemon.connectedTerminal("two")).resolves.toMatchObject({ id: "two", daemonVersion: "1.0.0" });
    expect(DaemonClient.prototype.request).toHaveBeenCalledExactlyOnceWith("info", { id: "two" });
    drop(second);
    await expect(daemon.connectedTerminal("two")).resolves.toBeUndefined();
    expect(transport.others).not.toHaveBeenCalled();
  });

  it("does not hand ownership to a duplicate when the original's list times out", async () => {
    const first = publish("1.1.0", "node");
    const second = publish("1.0.0", "node");
    const original = first.host.create(terminal("same")).info();
    second.host.create(terminal("same"));
    const daemon = manager(legacyRemoteSource(async () => [first.paths, second.paths]));
    await daemon.start();
    await expect(daemon.listTerminals({ snapshot: true })).resolves.toMatchObject([{ pid: original.pid }]);
    vi.mocked(DaemonClient.prototype.request).mockRejectedValueOnce(new DaemonRequestError("slow", "ETIMEDOUT"));
    await expect(daemon.listTerminals({ snapshot: true })).rejects.toMatchObject({ retryable: true });
    await expect(daemon.request("info", { id: "same" })).resolves.toMatchObject({ pid: original.pid });
  });

  it("distinguishes a failed census and a partial list from confirmed absence", async () => {
    const node = publish("1.1.0", "node");
    const transport = legacyRemoteSource(async () => [node.paths]);
    const daemon = manager(transport);
    await daemon.start();
    await expect(daemon.listTerminals()).resolves.toEqual([]);
    transport.others.mockRejectedValueOnce(new Error("VPN lost"));
    await expect(daemon.listTerminals()).rejects.toMatchObject({ retryable: true });
    node.host.create(terminal("alive"));
    const missing = { ...node.paths, name: "other", socketPath: "" };
    transport.others.mockResolvedValue([node.paths, missing]);
    await expect(daemon.listTerminals({ target: "other-terminal" })).rejects.toMatchObject({ retryable: true });
    await expect(daemon.listTerminals({ target: "alive" })).resolves.toMatchObject([{ id: "alive" }]);
    vi.mocked(DaemonClient.prototype.request).mockRejectedValueOnce(new DaemonConnectionError("lost", true));
    await expect(daemon.listTerminals()).rejects.toMatchObject({ retryable: true });
  });

  it("ignores proven-dead local daemon leftovers when confirming an empty terminal list", async () => {
    const live = publish("1.2.0", "node");
    const stale = daemonEndpointPaths(root, "1.0.0-dead");
    writeFileSync(stale.tokenPath, "dead-token");
    writeFileSync(stale.pidPath, JSON.stringify({ pid: 999_999_999, startedAtMs: 1_000, launchNonce: "dead" }));
    const daemon = manager({
      local: true,
      own: vi.fn(async () => live.paths),
      others: vi.fn(async () => [live.paths, stale]),
      cleanup: vi.fn(async () => undefined),
      close: vi.fn(),
    });
    await daemon.start();
    await expect(daemon.listTerminals()).resolves.toEqual([]);
  });

  it("retries initial remote discovery when create races a listing's fallback discovery", async () => {
    const old = publish("1.0.0", "node");
    old.host.create(terminal("existing"));
    const transport = legacyRemoteSource(async () => [old.paths]);
    transport.candidates.mockRejectedValueOnce(new Error("Initial discovery failed"));
    let finishListing!: () => void;
    transport.others.mockImplementationOnce(() => new Promise((resolve) => { finishListing = () => resolve([]); }));
    const daemon = manager(transport);
    const listing = daemon.listTerminals();
    await vi.waitFor(() => expect(transport.others).toHaveBeenCalledOnce());
    const creating = daemon.createTerminal(terminal("new"));
    finishListing();
    await expect(listing).rejects.toMatchObject({ retryable: true });
    await expect(creating).resolves.toMatchObject({ daemonVersion: "1.0.0" });
    expect(transport.candidates).toHaveBeenCalledTimes(2);
    expect(transport.own).not.toHaveBeenCalled();
  });

  it("retires an idle legacy daemon before launching the requested engine", async () => {
    const idle = publish("1.0.0", "node", { ownerProof: false });
    const transport = source(false);
    const daemon = manager(transport, "rust");
    await expect(daemon.createTerminal(terminal("new-rust"))).resolves.toMatchObject({ daemonVersion: "2.0.0" });
    expect(idle.retire).toHaveBeenCalledExactlyOnceWith();
    expect(transport.launchEngine).toHaveBeenCalledExactlyOnceWith("rust");
    expect(idle.retire.mock.invocationCallOrder[0]).toBeLessThan(transport.launchEngine.mock.invocationCallOrder[0]);
  });

  it("ignores a stale local endpoint with a dead socket and a reused PID", async () => {
    const stale = daemonEndpointPaths(root, "1.0.0");
    writeFileSync(stale.tokenPath, "stale-token");
    writeFileSync(stale.pidPath, JSON.stringify({ pid: process.pid, startedAtMs: Date.now(), launchNonce: "stale" }));
    const prepareLaunch = vi.fn(() => { throw new Error("Ready to launch"); });
    const daemon = new DaemonManager({ runtimeDir: root, daemonVersion: "1.1.0", entryPath: "/unused", prepareLaunch });
    managers.push(daemon);
    await expect(daemon.start()).rejects.toThrow("Ready to launch");
    expect(prepareLaunch).toHaveBeenCalledOnce();
  });

  it("allows a new launch after a known local daemon loses its socket but its PID is reused", async () => {
    const old = publish("1.0.0", "node", { ownerProof: false });
    old.host.create(terminal("existing"));
    writeFileSync(old.paths.tokenPath, "test-token");
    const prepareLaunch = vi.fn(() => { throw new Error("Ready to launch"); });
    const daemon = new DaemonManager({ runtimeDir: root, daemonVersion: "1.1.0", entryPath: "/unused", prepareLaunch });
    managers.push(daemon);
    await daemon.start();
    expect(daemon.ownPaths.daemonVersion).toBe("1.0.0");

    // The fake transport is gone and the socket path is missing, but the PID is this test process.
    drop(old);
    await expect(daemon.createTerminal(terminal("new"))).rejects.toThrow("Ready to launch");
    expect(prepareLaunch).toHaveBeenCalledOnce();
  });

  it("keeps a busy Node daemon without owner proof as the only accepting endpoint on upgrade", async () => {
    const old = publish("1.0.0", "node", { ownerProof: false });
    old.host.create(terminal("initial"));
    writeFileSync(old.paths.tokenPath, "test-token");
    const prepareLaunch = vi.fn(() => { throw new Error("Unexpected Node launch"); });
    const daemon = new DaemonManager({ runtimeDir: root, daemonVersion: "1.1.0", entryPath: "/unused", prepareLaunch });
    managers.push(daemon);
    await expect(daemon.listDaemonDiagnostics()).resolves.toEqual([]);
    await daemon.start();
    await expect(daemon.createTerminal(terminal("new"))).resolves.toMatchObject({ daemonVersion: "1.0.0" });
    expect(prepareLaunch).not.toHaveBeenCalled();
    expect(old.retire).not.toHaveBeenCalled();
  });

  it.each([true, false])("switches Node → Rust → Node with live foreground commands and reconnects (local=%s)", async (local) => {
    const old = publish("1.0.0", "node");
    const original = old.host.create(foreground("node-live")).info();
    const transport = source(local);
    const first = manager(transport, "node", undefined, old.identity.daemonVersion);
    await first.start();
    await first.listTerminals();
    await until(() => first.request("capture", { id: original.id }), ({ text }) => text.includes("foreground-ready"));

    first.setNewSessionTargetEngine("rust");
    const [rust, another] = await Promise.all([
      first.createTerminal(foreground("rust-live")), first.createTerminal(terminal("rust-extra")),
    ]);
    expect([rust.daemonVersion, another.daemonVersion]).toEqual(["2.0.0", "2.0.0"]);
    expect(transport.launchEngine).toHaveBeenCalledExactlyOnceWith("rust");
    expect(old.retire).toHaveBeenCalledOnce();
    await until(() => first.request("capture", { id: rust.id }), ({ text }) => text.includes("foreground-ready"));

    const rustEndpoint = endpoints.get(daemonEndpointPaths(root, "2.0.0").socketPath)!;
    const reconnected = new Promise<void>((resolve) => first.onReconnected(resolve));
    drop(rustEndpoint);
    rustEndpoint.reachable = true;
    await reconnected;
    await assertForeground(first, rust.id, rust.pid, "after-current-link");

    drop(old);
    await expect(first.request("kill", { id: original.id })).rejects.toThrow("unreachable");
    old.reachable = true;
    await assertForeground(first, original.id, original.pid, "after-node-link");

    first.stop();
    const second = manager(transport, "rust");
    const listed = await second.listTerminals();
    expect(listed.find(({ id }) => id === original.id)?.pid).toBe(original.pid);
    await assertForeground(second, rust.id, rust.pid, "after-main-restart");

    second.setNewSessionTargetEngine("node");
    await expect(second.createTerminal(terminal("node-return"))).resolves.toMatchObject({ daemonVersion: "1.1.0" });
    expect(rustEndpoint.retire).toHaveBeenCalledOnce();
    expect(transport.launchEngine.mock.calls).toEqual([["rust"], ["node"]]);
    drop(rustEndpoint);
    rustEndpoint.reachable = true;
    await assertForeground(second, rust.id, rust.pid, "after-rust-link");
    await assertForeground(second, original.id, original.pid, "after-rollback");

    second.stop();
    const third = manager(transport);
    expect(await third.listDaemonDiagnostics()).toEqual([]);
    await third.start();
    expect(await third.listDaemonDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ engine: "node", daemonVersion: "1.0.0", acceptingTerminals: false, terminals: 1 }),
      expect.objectContaining({ engine: "rust", daemonVersion: "2.0.0", acceptingTerminals: false, terminals: 2 }),
      expect.objectContaining({ engine: "node", daemonVersion: "1.1.0", isCurrentOwn: true, acceptingTerminals: true }),
    ]));
    await assertForeground(third, original.id, original.pid, "after-rollback-main-restart");
    await third.request("kill", { id: rust.id });
    await until(() => rustEndpoint.host.list().map(({ id }) => id), (ids) => !ids.includes(rust.id));
    expect(old.host.get(original.id).info().pid).toBe(original.pid);
    for (const endpoint of endpoints.values()) expect(endpoint.shutdown).not.toHaveBeenCalled();
  });

  it.each(["legacy", "rejected"] as const)("drains a proven Rust owner with live PTYs (%s)", async (mode) => {
    const old = publish("0.28.3+rust", "rust");
    const previous = old.host.create(terminal("existing")).info();
    const transport = source(true);
    const prepare = vi.fn();
    if (mode === "rejected") {
      old.identity.capabilities!.push(HANDOVER_CAPABILITY);
      const route = old.route;
      old.route = async (client, request) => {
        if (request.type === "prepareHandover") { prepare(); return { ticket: "one-use" }; }
        return route(client, request);
      };
      transport.launchEngine.mockImplementationOnce(async () => {
        const next = publish("2.0.0", "rust");
        next.identity.capabilities!.push(HANDOVER_CAPABILITY);
        return next.paths;
      });
    }
    const daemon = manager(transport, "rust");
    await daemon.start();
    expect(prepare).toHaveBeenCalledTimes(mode === "rejected" ? 1 : 0);
    expect(old.retire).toHaveBeenCalledOnce();
    expect(old.shutdown).not.toHaveBeenCalled();
    expect((await daemon.createTerminal(terminal("new"))).daemonVersion).toBe("2.0.0");
    expect(await daemon.listTerminals()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "existing", pid: previous.pid, daemonVersion: "0.28.3+rust" }),
      expect.objectContaining({ id: "new", daemonVersion: "2.0.0" }),
    ]));
    await daemon.request("write", { id: previous.id, data: "echo retained-$((7+8))\r" });
    await until(() => daemon.request("capture", { id: previous.id }), (result) => result.text.includes("retained-15"));
  });

  it.each(["manager", "other desktop", "joined mid-transfer", "lost reply", "rollback", "peer rollback"])("keeps active views and pending keys across handover (%s)", async (initiator) => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "active";
    const live = old.host.create(terminal(id));
    let current = "1.0.0+rust";
    const transport = { ...source(true), isCurrentBuild: ({ buildId }: { buildId: string }) => buildId === current };
    const daemon = manager(transport, "rust");
    await daemon.listTerminals();
    const listeners = new Map<string, (event: DaemonEvent) => void>();
    vi.spyOn(DaemonClient.prototype, "binaryStream", "get").mockReturnValue(true);
    vi.spyOn(DaemonClient.prototype, "authoritativeScreen", "get").mockReturnValue(true);
    vi.spyOn(DaemonClient.prototype, "onSessionEvent").mockImplementation(function (this: DaemonClient, _id, listener) {
      listeners.set(this.socketPath, listener);
      return () => { listeners.delete(this.socketPath); };
    });
    let seq = 0;
    const lineage = { lineageId: randomUUID(), generation: 2 };
    let committed = false;
    const prepare = vi.fn();
    const attach = (endpoint: typeof old) => {
      const route = endpoint.route;
      endpoint.route = async (client, request) => {
        if (initiator === "lost reply" && request.type === "list" && (endpoint === old || committed)) {
          return [{ ...live.info(), daemon: lineage }];
        }
        if (request.type === "prepareHandover") { prepare(); return { ticket: "one-use" }; }
        if (request.type === "handover") {
          expect(request.payload).toEqual({ ticket: "one-use" });
          expect(daemon.notify("write", { id, data: "queued" })).toBe(true);
          if (initiator === "rollback") throw new Error("target rejected handover");
          drop(old);
          committed = true;
          if (initiator === "lost reply") throw new Error("lost handover response");
          return { ids: [id] };
        }
        if (request.type === "attach") {
          const { attachmentId } = request.payload as { attachmentId: string };
          const barrier = { attachmentId, generation: 0, snapshotSeq: ++seq };
          listeners.get(endpoint.paths.socketPath)!({ type: "event", event: "attached", sessionId: id, streamSeq: BigInt(seq), ...barrier });
          return { ...barrier, info: live.info(), snapshot: live.snapshot(), screen: {} };
        }
        return route(client, request);
      };
    };
    attach(old);
    const handlers = { onData: vi.fn(), onSnapshot: vi.fn(), onExit: vi.fn(), onDisconnect: vi.fn() };
    const observer = vi.fn();
    const view = await screenAttachmentObserver.run(observer, () => daemon.attach(id, handlers));
    const second = await daemon.attach(id, handlers);
    await nextTurn();
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    attach(next);
    const writes = vi.spyOn(DaemonClient.prototype, "notify").mockImplementation(() => true);
    if (initiator === "manager" || initiator === "lost reply" || initiator === "rollback") {
      await daemon.createTerminal(terminal("new"));
      expect(prepare).toHaveBeenCalledOnce();
    } else {
      const [client] = clients.keys();
      const { pid, launchNonce: nonce, startedAtMs } = next.identity;
      const emit = (event: DaemonEvent) => { for (const listener of eventListeners.get(client) ?? []) listener(event); };
      const commit: DaemonEvent = { type: "event", event: "handover", sessionId: id, ids: [id], target: { pid, nonce, startedAtMs } };
      if (initiator === "joined mid-transfer") emit(commit);
      else emit({ type: "event", event: "handoverStart", sessionId: id });
      expect(daemon.notify("write", { id, data: "queued" })).toBe(true);
      expect(writes).not.toHaveBeenCalled();
      if (initiator === "peer rollback") {
        emit({ type: "event", event: "handoverCancel", sessionId: id });
      } else {
        if (initiator === "other desktop") emit(commit);
        drop(old);
      }
      expect(prepare).not.toHaveBeenCalled();
    }
    const rollback = initiator === "rollback" || initiator === "peer rollback";
    if (!rollback) await until(() => handlers.onSnapshot.mock.calls.length, (n) => n === 2);
    await nextTurn();
    expect(daemon.ownPaths.daemonVersion).toBe(initiator === "peer rollback" ? old.identity.daemonVersion : current);
    expect(observer).toHaveBeenCalledTimes(rollback ? 1 : 2);
    expect(old.retire).toHaveBeenCalledTimes(initiator === "rollback" ? 1 : 0);
    expect(handlers.onDisconnect).not.toHaveBeenCalled();
    expect(handlers.onExit).not.toHaveBeenCalled();
    const owner = rollback ? old : next;
    expect(writes).toHaveBeenCalledExactlyOnceWith("write", { id, data: "queued" });
    expect(writes.mock.instances.at(-1)).toBe([...clients.keys()].find((client) => client.socketPath === owner.paths.socketPath));
    listeners.get(owner.paths.socketPath)!({ type: "event", event: "data", sessionId: id, data: "after", streamSeq: BigInt(++seq) });
    expect(handlers.onData).toHaveBeenCalledTimes(2);
    expect(handlers.onData).toHaveBeenCalledWith("after");
    await view.detach();
    await second.detach();
    expect(listeners.size).toBe(0);
  });

  it("keeps an idle newer Node daemon even when this build is also present", async () => {
    const newer = publish("1.2.0", "node");
    publish("1.1.0", "node");
    const transport = source(true);
    const daemon = manager(transport);
    await expect(daemon.createTerminal(terminal("newer"))).resolves.toMatchObject({ daemonVersion: "1.2.0" });
    expect(newer.retire).not.toHaveBeenCalled();
    expect(transport.launchEngine).not.toHaveBeenCalled();
  });

  function schema2Client(appVersion: string, ...ownBuilds: string[]) {
    let discoverPeers = false;
    const isCurrentBuild: NonNullable<DaemonEndpointSource["isCurrentBuild"]> = ({ buildId }) => ownBuilds.includes(buildId);
    const discover = async () => [...endpoints.values()].map(({ paths }) => paths)
      .filter(({ daemonVersion }) => discoverPeers || ownBuilds.includes(daemonVersion));
    const transport = { ...source(false), candidates: discover, others: discover, isCurrentBuild, preserveBusyAcrossEngines: true };
    return { daemon: manager(transport, "node", appVersion), transport, revealPeers: () => { discoverPeers = true; } };
  }

  it.each([
    ["0.12.6", "0.12.7"],
    ["0.12.7-dev.2", "0.12.7-dev.10"],
    ["0.12.7-rc.2", "0.12.7"],
  ])("lets only the newer client retire its peer (%s → %s) with opaque install IDs", async (oldVersion, newVersion) => {
    // The hashes sort in the opposite order from the app versions.
    const oldId = `node-${"f".repeat(64)}`;
    const newId = `node-${"a".repeat(64)}`;
    const old = publish(oldId, "node", { appVersion: oldVersion });
    const fresh = publish(newId, "node", { appVersion: newVersion });
    const olderClient = schema2Client(oldVersion, oldId);
    const newerClient = schema2Client(newVersion, newId);
    await Promise.all([olderClient.daemon.start(), newerClient.daemon.start()]);
    expect(olderClient.daemon.ownPaths.daemonVersion).toBe(oldId);
    expect(newerClient.daemon.ownPaths.daemonVersion).toBe(newId);

    olderClient.revealPeers();
    newerClient.revealPeers();
    await vi.waitFor(() => expect(old.retire).toHaveBeenCalledOnce());
    expect(fresh.retire).not.toHaveBeenCalled();
    const terminals = await Promise.all([
      olderClient.daemon.createTerminal(terminal("after-upgrade-old-client")),
      newerClient.daemon.createTerminal(terminal("after-upgrade-new-client")),
    ]);
    expect(terminals.map(({ daemonVersion }) => daemonVersion)).toEqual([newId, newId]);
    expect(await newerClient.daemon.listDaemonDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ daemonVersion: oldId, acceptingTerminals: false }),
      expect.objectContaining({ daemonVersion: newId, acceptingTerminals: true, terminals: 2 }),
    ]));
    expect(olderClient.transport.launchEngine).not.toHaveBeenCalled();
    expect(newerClient.transport.launchEngine).not.toHaveBeenCalled();
  });

  it("prefers a discovered newer idle daemon even while the older client's exact build is still active", async () => {
    const oldId = `node-${"f".repeat(64)}`;
    const newId = `node-${"a".repeat(64)}`;
    const old = publish(oldId, "node", { appVersion: "0.12.6" });
    const fresh = publish(newId, "node", { appVersion: "0.12.7" });
    const olderClient = schema2Client("0.12.6", oldId);
    await olderClient.daemon.createTerminal(terminal("old-existing"));

    olderClient.revealPeers();
    await vi.waitFor(async () => expect(await olderClient.daemon.listDaemonDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ daemonVersion: newId, acceptingTerminals: true, terminals: 0 }),
    ])));
    expect((await olderClient.daemon.createTerminal(terminal("prefer-newer"))).daemonVersion).toBe(newId);
    expect(old.retire).not.toHaveBeenCalled();
    expect(fresh.retire).not.toHaveBeenCalled();
  });

  it("keeps both same-version rebuilds accepting even when both clients discover each other", async () => {
    const aId = `node-${"a".repeat(64)}`;
    const bId = `node-${"b".repeat(64)}`;
    const aVersion = "0.12.7+build.a";
    const bVersion = "0.12.7+build.b";
    const a = publish(aId, "node", { appVersion: aVersion });
    const b = publish(bId, "node", { appVersion: bVersion });
    const first = schema2Client(aVersion, aId);
    const second = schema2Client(bVersion, bId);
    first.revealPeers();
    second.revealPeers();
    await Promise.all([first.daemon.start(), second.daemon.start()]);
    expect((await first.daemon.createTerminal(terminal("a"))).daemonVersion).toBe(aId);
    expect((await second.daemon.createTerminal(terminal("b"))).daemonVersion).toBe(bId);
    expect(a.retire).not.toHaveBeenCalled();
    expect(b.retire).not.toHaveBeenCalled();
  });

  it("switches same-version Node → Rust → Node while another client keeps routing to Node", async () => {
    const version = "0.12.7";
    const nodeId = `node-${"a".repeat(64)}`;
    const rustId = `rust-${"b".repeat(64)}`;
    const node = publish(nodeId, "node", { appVersion: version });
    const switching = schema2Client(version, nodeId, rustId);
    const staying = schema2Client(version, nodeId, rustId);
    switching.revealPeers();
    staying.revealPeers();
    switching.transport.launchEngine.mockImplementationOnce(async () => publish(rustId, "rust", { appVersion: version }).paths);
    const original = await switching.daemon.createTerminal(terminal("on-node"));
    switching.daemon.setNewSessionTargetEngine("rust");
    const [onRust, onNode] = await Promise.all([
      switching.daemon.createTerminal(terminal("on-rust")),
      staying.daemon.createTerminal(terminal("still-node")),
    ]);
    expect([onRust.daemonVersion, onNode.daemonVersion]).toEqual([rustId, nodeId]);
    switching.daemon.setNewSessionTargetEngine("node");
    expect((await switching.daemon.createTerminal(terminal("node-again"))).daemonVersion).toBe(nodeId);
    expect(await switching.daemon.listTerminals()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: original.id, pid: original.pid }),
      expect.objectContaining({ id: onRust.id, pid: onRust.pid }),
    ]));
    expect(node.retire).not.toHaveBeenCalled();
    expect(endpoints.get(daemonEndpointPaths(root, rustId).socketPath)?.retire).not.toHaveBeenCalled();
  });

  it("uses the latest target when rollback races a launch already in progress", async () => {
    const old = publish("1.0.0", "node");
    old.host.create(terminal("still-running"));
    const transport = source(false);
    let release: () => void = () => undefined;
    let started: () => void = () => undefined;
    const launching = new Promise<void>((resolve) => { started = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    transport.launchEngine.mockImplementationOnce(async () => {
      started();
      await held;
      return publish("2.0.0", "rust").paths;
    });
    const daemon = manager(transport);
    await daemon.start();
    daemon.setNewSessionTargetEngine("rust");
    const first = daemon.createTerminal(terminal("first-create"));
    await launching;
    daemon.setNewSessionTargetEngine("node");
    const second = daemon.createTerminal(terminal("second-create"));
    await new Promise<void>((resolve) => setImmediate(resolve));
    release();
    expect((await Promise.all([first, second])).map(({ daemonVersion }) => daemonVersion)).toEqual(["1.0.0", "1.0.0"]);
    expect(transport.launchEngine).toHaveBeenCalledExactlyOnceWith("rust");
    expect(old.retire).not.toHaveBeenCalled();
  });

  it("keeps routing to a legacy Node daemon without owner proof", async () => {
    const old = publish("1.0.0", "node", { ownerProof: false });
    old.host.create(terminal("legacy"));
    const transport = source(false);
    const daemon = manager(transport, "rust");
    await expect(daemon.createTerminal(terminal("fallback"))).resolves.toMatchObject({ daemonVersion: "1.0.0" });
    expect(transport.launchEngine).not.toHaveBeenCalled();
    expect(old.retire).not.toHaveBeenCalled();
    expect(await daemon.listDaemonDiagnostics()).toEqual([expect.objectContaining({
      engine: "node", isCurrentOwn: true, capabilities: [], routingBlock: "missing-owner-proof",
    })]);
  });

  it("stops sending new terminals to the previous engine even when it cannot retire", async () => {
    const old = publish("1.0.0", "node", { retire: false });
    const existing = old.host.create(terminal("kept")).info();
    const transport = source(false);
    const daemon = manager(transport);
    await daemon.start();
    daemon.setNewSessionTargetEngine("rust");
    await expect(daemon.createTerminal(terminal("new-rust"))).resolves.toMatchObject({ daemonVersion: "2.0.0" });
    expect(old.retire).toHaveBeenCalledOnce();
    expect(old.shutdown).not.toHaveBeenCalled();
    expect(old.host.list().map(({ id }) => id)).toEqual([existing.id]);
    expect((await daemon.request("info", { id: existing.id })).pid).toBe(existing.pid);
    daemon.setNewSessionTargetEngine("node");
    await expect(daemon.createTerminal(terminal("back"))).resolves.toMatchObject({ daemonVersion: "1.0.0" });
    expect(transport.launchEngine).toHaveBeenCalledExactlyOnceWith("rust");
  });
});
