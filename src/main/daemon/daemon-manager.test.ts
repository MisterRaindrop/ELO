// DaemonManager against a daemon server in this process (real PTYs, /bin/sh, private HOME): the
// manager adopts the daemon listening at its build's endpoint, as it would a running one.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import headless from "@xterm/headless";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonServer } from "../../daemon/server/daemon-server";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import type { SpawnPty } from "../../daemon/session/session";
import { DaemonManager, type DaemonEngine, type DaemonEndpointSource } from "./daemon-manager";
import { noteLaunch, startAgent, typeCommand } from "./daemon-agent-ops";
import { DaemonClient, DaemonConnectionError, DaemonRequestError } from "./daemon-client";
import * as daemonLauncher from "./daemon-launcher";
import { DAEMON_CAPABILITIES, HANDOVER_CAPABILITY, INPUT_RECEIPT_CAPABILITY, TERMINAL_IDENTITY_CAPABILITY, OWNER_PROOF_CAPABILITY, PROTOCOL_VERSION, type DaemonClientRequestMap, type DaemonEvent, type DaemonIdentity } from "../../daemon/protocol/daemon-protocol";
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

describe("DaemonManager legacy control backpressure", () => {
  const id = "work";
  const original = { id, pid: 1001, daemon: { lineageId: "A", generation: 0 } };
  const replacement = { id, pid: 1002, daemon: { lineageId: "B", generation: 0 } };
  let manager: DaemonManager;

  beforeEach(() => {
    manager = new DaemonManager({ runtimeDir: tmpdir(), daemonVersion: "1.0.0", entryPath: "/unused" });
  });
  afterEach(() => manager.stop());

  // Exercise the real control queue. Each reply can arrive before the socket drains.
  async function legacyControl(version: string) {
    const paths = daemonEndpointPaths(tmpdir(), version);
    const socket = new PassThrough();
    const identity = { pid: 42, launchNonce: randomUUID(), startedAtMs: 1, protocolVersion: PROTOCOL_VERSION, daemonVersion: version };
    const connect = vi.spyOn(DaemonClient.prototype, "connect").mockImplementationOnce(async function (this: DaemonClient) {
      this["identity"] = identity;
      this["controlSocket"] = socket;
      return identity;
    });
    const endpoint = await manager["tryConnect"](paths);
    connect.mockRestore();
    if (!endpoint) throw new Error("Legacy connection failed");
    manager["own"] ??= endpoint;
    const { client } = endpoint;
    const sent: { id: string; type: string }[] = [];
    vi.spyOn(socket, "write").mockImplementation((line) => {
      sent.push(JSON.parse(String(line)));
      return false;
    });
    const reply = (type: string, payload: unknown) => {
      const request = sent.shift();
      expect(request?.type).toBe(type);
      client["settle"]({ id: request!.id, ok: true, payload });
    };
    return { client, reply, sent, drain: () => socket.emit("drain") };
  }

  async function attachedView() {
    const control = await legacyControl("1.0.0");
    const list = manager["listConnectedTerminals"]();
    control.reply("list", [original]);
    control.drain();
    await list;
    const onDisconnect = vi.fn();
    const onInputFailure = vi.fn();
    const joining = manager.attach(id, { onData: vi.fn(), onDisconnect, onInputFailure });
    await nextTurn();
    control.reply("attach", { info: original, snapshot: {} });
    control.drain();
    const view = await joining;
    return { ...control, view, pin: view.identity!, onDisconnect, onInputFailure };
  }

  it("rejects fresh input from the old view while a second legacy list is still pending", async () => {
    const first = await attachedView();
    const slow = await legacyControl("1.1.0");
    const listing = manager["listConnectedTerminals"]();
    first.reply("list", [replacement]);
    expect(first.onDisconnect).toHaveBeenCalledOnce();
    expect(manager.notify("write", { id, data: "secret" }, first.pin)).toBe(false);
    await expect(manager.request("kill", { id }, first.pin)).rejects.toMatchObject({ code: "ESTALE" });
    await first.view.detach();
    expect(first.client["queuedControl"].size).toBe(0);
    first.drain();
    expect(first.sent).toEqual([]);
    slow.reply("list", []);
    slow.drain();
    expect(await listing).toContainEqual(expect.objectContaining({ id, pid: replacement.pid }));
  });

  it.each(["A first", "B first"])("routes the first full listing, attach and write to the lowest generation (%s)", async (order) => {
    const a = await attachedView();
    const b = await legacyControl("1.1.0");
    const restored = { ...replacement, daemon: { ...replacement.daemon, generation: 1 } };
    const live = { ...replacement, pid: 1003 };
    const listing = manager.listTerminals({ snapshot: true });
    expect(manager.notify("write", { id, data: "private" }, a.pin)).toBe(true);
    const kill = expect(manager.request("kill", { id }, a.pin)).rejects.toMatchObject({ code: "ESTALE" });
    await nextTurn();
    expect(a.client["queuedControl"].size).toBe(2);
    if (order === "B first") b.reply("list", [live]);
    a.reply("list", [restored]);
    const pinBeforeMerge = manager.terminalIdentity(id);
    expect.soft(a.client["queuedControl"].size).toBe(0);
    expect.soft(a.onInputFailure).toHaveBeenCalledOnce();
    expect.soft(a.onDisconnect).toHaveBeenCalledOnce();
    expect.soft(manager.notify("write", { id, data: "\r" }, a.pin)).toBe(false);
    a.drain();
    if (order === "A first") b.reply("list", [live]);
    b.drain();
    const [rows] = await Promise.all([listing, kill]);
    expect(rows).toEqual([{ ...live, daemonVersion: "1.1.0" }]);
    expect(pinBeforeMerge).toBeUndefined();
    const opening = manager.attach(id, { onData: vi.fn() });
    await nextTurn();
    b.reply("attach", { info: live, snapshot: {} });
    b.drain();
    const view = await opening;
    expect(manager.notify("write", { id, data: "fresh" }, view.identity)).toBe(true);
    expect(b.sent).toMatchObject([{ type: "write", payload: { id, data: "fresh" } }]);
    expect(a.sent).toEqual([]);
  });

  it("keeps a replaced pin retired when the caller cancels before the listing merges", async () => {
    const a = await attachedView();
    const b = await legacyControl("1.1.0");
    const controller = new AbortController();
    const listing = manager.listTerminals({ snapshot: true, signal: controller.signal });
    a.reply("list", [replacement]);
    controller.abort();
    await expect(listing).rejects.toBe(controller.signal.reason);
    expect(a.onDisconnect).toHaveBeenCalledOnce();
    expect(manager.terminalIdentity(id)).toBeUndefined();
    expect(manager.notify("write", { id, data: "private" }, a.pin)).toBe(false);
    await expect(manager.request("kill", { id }, a.pin)).rejects.toMatchObject({ code: "ESTALE" });
    await a.view.detach();
    a.drain();
    b.reply("list", []);
    b.drain();
    await nextTurn();
    expect(a.sent).toEqual([]);
    expect(manager.terminalIdentity(id)).toBeUndefined();
  });

  it.each(["before", "after"])("preserves lifecycle changes %s a legacy replacement row", async (when) => {
    const a = await attachedView();
    const b = await legacyControl("1.1.0");
    const listing = manager.listTerminals({ snapshot: true });
    const latest = { ...replacement, pid: 1004, daemon: { lineageId: "C", generation: 2 } };
    if (when === "after") a.reply("list", [replacement]);
    a.client["emit"]({ type: "event", event: "closed", sessionId: id });
    a.client["emit"]({ type: "event", event: "created", sessionId: id, info: latest } as DaemonEvent);
    if (when === "before") a.reply("list", [replacement]);
    b.reply("list", [original]);
    a.drain();
    b.drain();
    expect(await listing).toEqual([{ ...latest, daemonVersion: "1.0.0" }]);
    expect(manager.terminalIdentity(id)?.pid).toBe(latest.pid);
  });

  it("retires a legacy pin and cancels queued writes and kills on a mismatched info reply", async () => {
    const first = await attachedView();
    const info = manager.request("info", { id }, first.pin);
    await nextTurn();
    expect(manager.notify("write", { id, data: "secret" }, first.pin)).toBe(true);
    const kill = manager.request("kill", { id }, first.pin);
    const results = Promise.allSettled([info, kill]);
    await nextTurn();
    expect(first.client["queuedControl"].size).toBe(2);
    first.reply("info", replacement);
    first.drain();
    expect(first.sent).toEqual([]);
    for (const result of await results) expect(result).toMatchObject({ status: "rejected", reason: { code: "ESTALE" } });
    expect(first.onInputFailure).toHaveBeenCalledOnce();
    expect(first.onDisconnect).toHaveBeenCalledOnce();
    expect(manager.notify("write", { id, data: "\r" }, first.pin)).toBe(false);
  });
});

describe("DaemonManager connected listing", () => {
  type FakeConnected = {
    paths: { name: string; transport?: { route?: string } };
    client: { connected: boolean; request: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };
    id: { engine: "node"; buildId: string; protocol: number; pid: number; nonce: string };
    identity: Record<string, unknown>;
    terminals: Map<string, unknown>;
  };

  const terminal = (id: string): never => ({ id, name: id, pid: 1, cols: 80, rows: 24, createdAtMs: 1,
    lastActivityAtMs: 1, attachedClients: 0, oscCwd: null, title: null, alternateScreen: false,
    mouseTracking: false, coldRestored: false, options: {} } as never);

  function fakeConnected(index: number, request: ReturnType<typeof vi.fn>): FakeConnected {
    return {
      paths: { name: `daemon-${index}` }, client: { connected: true, request, disconnect: vi.fn() },
      id: { engine: "node", buildId: `build-${index}`, protocol: PROTOCOL_VERSION, pid: index, nonce: `nonce-${index}` },
      identity: {}, terminals: new Map(),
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
    const launchNonce = `nonce-${version.replace(/[^A-Za-z0-9_-]/gu, "_")}-${servers.length}`;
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
      return { id, daemon, state, transition, park, restore, onData, emit, attachment, screen, endpoint };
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

    it("never captures a reused id through a legacy view's viewport authority", async () => {
      const { id, screen, endpoint, attachment } = await setup();
      const old = endpoint.host.get(id).info();
      const replacement = { ...old, pid: old.pid + 1, daemon: { ...old.daemon!, lineageId: randomUUID() } };
      broadcast(endpoint, { type: "event", event: "closed", sessionId: id });
      broadcast(endpoint, { type: "event", event: "created", sessionId: id, info: replacement });
      const route = vi.spyOn(endpoint, "route");
      const cut = vi.fn();
      await expect(screen.authority!.captureViewport(true, cut)).resolves.toBeUndefined();
      expect(cut).not.toHaveBeenCalled();
      expect(route.mock.calls.some(([, req]) => req.type === "attach")).toBe(false);
      await attachment.detach();
    });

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
    expect(DaemonClient.prototype.request).toHaveBeenCalledExactlyOnceWith("info", { id: "two" }, { onInfoReply: expect.any(Function) });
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

  it("does not retire a non-transferable daemon while its claimed terminals are restoring", async () => {
    const old = publish("0.28.5+rust", "rust");
    old.host.create(terminal("restoring"));
    const route = old.route;
    old.route = async (client, request) => request.type === "ping"
      ? { ...old.identity, terminals: 1, restoring: true, acceptingTerminals: true }
      : route(client, request);
    const daemon = manager(source(true), "rust");
    await daemon.start();
    expect(old.retire).not.toHaveBeenCalled();
    expect((await daemon.createTerminal(terminal("new"))).daemonVersion).toBe("2.0.0");
    expect(old.retire).not.toHaveBeenCalled();
  });

  it("pins a pending restore by lineage until attach publishes its real PID", async () => {
    const endpoint = publish("1.0.0+rust", "rust");
    endpoint.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "pending";
    const actual = endpoint.host.create(terminal(id)).info();
    const route = endpoint.route;
    const requests: unknown[] = [];
    endpoint.route = async (client, req) => {
      if (req.type === "list") return [{ ...actual, restoring: true, pid: 0 }];
      if (req.type === "attach" || req.type === "resize") requests.push(req.payload);
      return route(client, req);
    };
    const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
    await daemon.listTerminals();
    const view = await daemon.attach(id, { onData: vi.fn() });
    expect(requests[0]).toMatchObject({ id, expectedLineageId: actual.daemon!.lineageId, expectedGeneration: actual.daemon!.generation });
    expect(requests[0]).not.toHaveProperty("expectedPid");
    expect(view.identity?.pid).toBe(actual.pid);
    expect(Object.isFrozen(view.identity)).toBe(true);
    await daemon.request("resize", { id, cols: 100, rows: 32 });
    expect(requests[1]).toMatchObject({ expectedPid: actual.pid });
    await view.detach();
  });

  function broadcast(endpoint: ReturnType<typeof publish>, event: DaemonEvent) {
    for (const [client, connected] of clients) if (connected === endpoint) {
      for (const emit of eventListeners.get(client) ?? []) emit(event);
    }
  }

  it("fences Node requests and notifications while lifecycle delivery is delayed on the same connection", async () => {
    const id = "work";
    const node = publish("1.1.0", "node");
    expect(DAEMON_CAPABILITIES).toContain(TERMINAL_IDENTITY_CAPABILITY);
    node.identity.capabilities!.push(TERMINAL_IDENTITY_CAPABILITY);
    const original = node.host.create(terminal(id)).info();
    const daemon = manager(source(false));
    await daemon.listTerminals();
    const view = await daemon.attach(id, { onData: vi.fn() });
    node.host.kill(id);
    await until(() => node.host.find(id), (t) => !t);
    const replacement = node.host.create(terminal(id));
    const written = vi.spyOn(replacement, "write");
    const resized = vi.spyOn(replacement, "resize");
    const route = vi.spyOn(node, "route");
    const notifications: Promise<unknown>[] = [];
    vi.mocked(DaemonClient.prototype.notify).mockImplementation(function (this: DaemonClient, method, payload) {
      notifications.push(this.request(method, payload as never));
      return true;
    });
    expect(daemon.notify("write", { id, data: "prefix" }, view.identity)).toBe(true);
    expect(daemon.notify("resize", { id, cols: 91, rows: 31 }, view.identity)).toBe(true);
    const results = await Promise.allSettled([
      ...notifications, daemon.request("write", { id, data: "p".repeat(4096) + "\r" }),
      daemon.request("sendText", { id, text: "paste", paste: true }),
      daemon.request("sendKeys", { id, keys: ["Enter"] }),
      daemon.request("setOptions", { id, set: { "@moshi_state": "wrong" } }),
      daemon.request("rename", { id, name: "wrong" }), noteLaunch(daemon, id, null),
      typeCommand(daemon, id, "unsafe"), daemon.attach(id, { onData: vi.fn() }, undefined, view.identity),
      daemon.request("kill", { id }),
    ]);
    for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { code: "ESTALE" } });
    expect(route.mock.calls.find(([, req]) => req.type === "guardedWrite")?.[1].payload).toMatchObject({
      expectedLineageId: original.daemon!.lineageId, expectedGeneration: original.daemon!.generation, expectedPid: original.pid,
      expect: { identity: { lineageId: original.daemon!.lineageId, generation: original.daemon!.generation } },
    });
    const { pid, daemon: lineage } = replacement.info();
    const valid = { expectedLineageId: lineage!.lineageId, expectedGeneration: lineage!.generation, expectedPid: pid };
    for (const bad of [{ expectedPid: pid + 1 }, { expectedLineageId: "stale" }, { expectedGeneration: lineage!.generation + 1 }]) {
      await expect(node.route("viewer", { id: "check", type: "write", payload: { id, data: "unsafe", ...valid, ...bad } }))
        .rejects.toMatchObject({ code: "ESTALE" });
    }
    expect(written).not.toHaveBeenCalled();
    expect(resized).not.toHaveBeenCalled();
    expect(node.host.get(id)).toBe(replacement);
    expect(replacement.info().name).not.toBe("wrong");
    expect(replacement.info().options["@moshi_state"]).not.toBe("wrong");
    await view.detach();
  });

  it("includes the nested foreground identity for pre-capability Node hosts", async () => {
    const id = "work";
    const node = publish("1.1.0", "node");
    const original = node.host.create(terminal(id)).info();
    const daemon = manager(source(false));
    await daemon.listTerminals();
    node.host.kill(id);
    await until(() => node.host.find(id), (t) => !t);
    const replacement = node.host.create(terminal(id));
    const written = vi.spyOn(replacement, "write");
    const route = vi.spyOn(node, "route");
    await expect(typeCommand(daemon, id, "unsafe")).rejects.toThrow();
    const payload = route.mock.calls.find(([, request]) => request.type === "guardedWrite")?.[1].payload;
    expect(payload).toMatchObject({ expect: { identity: {
      lineageId: original.daemon!.lineageId, generation: original.daemon!.generation,
    } } });
    expect(payload).not.toHaveProperty("expectedLineageId");
    expect(written).not.toHaveBeenCalled();
  });

  it.each(["kill", "rename", "setOptions", "typeCommand", "startAgent", "cleanup"] as const)(
    "rejects cold %s when info returns a replacement on the same socket", async (op) => {
      const id = "work";
      const node = publish("1.1.0", "node");
      node.identity.capabilities!.push(TERMINAL_IDENTITY_CAPABILITY);
      node.host.create(terminal(id));
      const daemon = manager(source(false));
      await daemon.listTerminals();
      const owner = daemon["owners"].get(id)!;
      owner.terminals.clear();
      node.host.kill(id);
      await until(() => node.host.find(id), (t) => !t);
      const replacement = node.host.create(terminal(id));
      const route = node.route;
      const calls: string[] = [];
      node.route = async (client, req) => {
        calls.push(req.type);
        if (req.type === "info") {
          broadcast(node, { type: "event", event: "closed", sessionId: id });
          broadcast(node, { type: "event", event: "created", sessionId: id, info: replacement.info() });
        }
        return route(client, req);
      };
      const result = op === "cleanup" ? noteLaunch(daemon, id, null)
        : op === "startAgent" ? startAgent(daemon, id, "codex")
        : op === "typeCommand" ? typeCommand(daemon, id, "unsafe")
        : daemon.request(op, { id, name: "wrong", set: { "@moshi_state": "wrong" } });
      await expect(result).rejects.toMatchObject({ code: "ESTALE" });
      expect(calls).toEqual(["info"]);
      expect(daemon["owners"].get(id)).toBe(owner);
      expect(daemon.terminalIdentity(id)?.pid).toBe(replacement.pid);
    },
  );

  it.each(["lineage", "connection"])("pins a legacy view to its original %s across an owner switch", async (proof) => {
    const id = "work";
    const old = publish("1.0.0", "node");
    const original = old.host.create(terminal(id));
    const next = publish("1.1.0", "node");
    const route = old.route;
    const info = original.info();
    if (proof === "connection") delete info.daemon;
    const wire: unknown[] = [];
    old.route = async (client, req) => {
      if (req.type === "list") return [info];
      if (req.type === "info") return info;
      if (req.type === "attach") {
        wire.push(req.payload);
        return { info, snapshot: original.snapshot() };
      }
      return route(client, req);
    };
    const daemon = manager(source(false));
    await daemon.listTerminals();
    const observer = vi.fn();
    const view = await screenAttachmentObserver.run(observer, () => openDaemonPty(daemon, id, 80, 24));
    const pin = daemon.terminalIdentity(id)!;
    expect(Object.isFrozen(pin)).toBe(true);
    expect(pin).toMatchObject(proof === "lineage" ? { lineageId: info.daemon!.lineageId }
      : { endpointIdentity: { launchNonce: old.identity.launchNonce }, connectionEpoch: expect.any(Number) });
    expect(wire[0]).not.toHaveProperty("expectedLineageId");
    const exited = vi.fn();
    view.onExit(exited);
    await nextTurn();
    const other = next.host.create(terminal(id));
    const sent = vi.spyOn(next, "route");
    broadcast(old, { type: "event", event: "closed", sessionId: id });
    broadcast(next, { type: "event", event: "created", sessionId: id, info: other.info() });
    view.write("secret\r");
    view.write("p".repeat(8192));
    view.resize(95, 30);
    expect(daemon.notify("write", { id, data: "stale" }, pin)).toBe(false);
    await expect(daemon.attach(id, { onData: vi.fn() }, undefined, pin)).rejects.toMatchObject({ code: "ESTALE" });
    await nextTurn();
    expect(exited).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "daemon-disconnected" }));
    expect(sent.mock.calls.filter(([, req]) => ["attach", "write", "resize"].includes(req.type))).toEqual([]);
    expect(daemon.terminalIdentity(id)?.pid).toBe(other.pid);
  });

  it.each(["typeCommand", "startAgent"])("pins cold %s through launch recording, guarded write and cleanup", async (operation) => {
    const id = "work";
    const old = publish("1.0.0+rust", "rust");
    const next = publish("1.1.0+rust", "rust");
    for (const endpoint of [old, next]) endpoint.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const original = old.host.create(terminal(id));
    original.setOptions({ "@moshi_session": id });
    const daemon = manager(source(false), "rust");
    expect(await daemon.findByOption("@moshi_session", id)).toEqual([id]);
    expect(daemon.terminalIdentity(id)?.pid).toBe(original.pid);
    daemon["owners"].get(id)!.terminals.clear();
    const replacement = next.host.create(terminal(id));
    const route = old.route;
    const recorded = vi.fn();
    const attempted = vi.fn();
    old.route = async (client, req) => {
      if (req.type === "noteAgentLaunch") {
        recorded(req.payload);
        broadcast(old, { type: "event", event: "closed", sessionId: id });
        broadcast(next, { type: "event", event: "created", sessionId: id, info: replacement.info() });
        return { noted: true };
      }
      if (req.type === "guardedWrite") attempted(req);
      return route(client, req);
    };
    const sent = vi.spyOn(next, "route");
    const result = operation === "startAgent" ? startAgent(daemon, id, "codex")
      : typeCommand(daemon, id, "unsafe", { agent: "codex", args: [], env: {}, launchId: "0123456789abcdef" });
    await expect(result).rejects.toMatchObject({ code: "ESTALE" });
    expect(recorded).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      expectedPid: original.pid, expectedLineageId: original.info().daemon!.lineageId,
    }));
    expect(attempted).not.toHaveBeenCalled();
    expect(sent.mock.calls.filter(([, req]) => ["guardedWrite", "noteAgentLaunch"].includes(req.type))).toEqual([]);
  });

  it.each(["kill", "rename", "setOptions"] as const)("rejects cold-cache %s when the original owner reconnects to another shell", async (op) => {
    const id = "work";
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const original = old.host.create(terminal(id)).info();
    const next = publish("1.1.0+rust", "rust");
    const daemon = manager(source(false), "rust");
    await daemon.listTerminals();
    const replacement = next.host.create(terminal(id));
    daemon["owners"].get(id)!.terminals.clear();
    const route = old.route;
    const sent = vi.spyOn(next, "route");
    old.route = async (client, req) => {
      if (req.type === "info") {
        broadcast(old, { type: "event", event: "closed", sessionId: id });
        drop(old);
        broadcast(next, { type: "event", event: "created", sessionId: id, info: replacement.info() });
        return original;
      }
      return route(client, req);
    };
    await expect(daemon.request(op, { id, name: "wrong", set: { "@moshi_state": "wrong" } })).rejects.toMatchObject({ code: "ESTALE" });
    expect(daemon.terminalIdentity(id)?.pid).toBe(replacement.pid);
    expect(sent.mock.calls.some(([, req]) => req.type === op)).toBe(false);
    expect(next.host.get(id).info().options["@moshi_state"]).not.toBe("wrong");
  });

  it("ends an old PTY and fences a queued command, kill and subsequent keys on id reuse", async () => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    const original = old.host.create(terminal(id)).info();
    const identity = { id, pid: original.pid, lineageId: original.daemon!.lineageId, generation: original.daemon!.generation };
    let current = old.identity.daemonVersion;
    const daemon = manager({ ...source(true), isCurrentBuild: ({ buildId }) => buildId === current }, "rust");
    await daemon.listTerminals();
    const view = await openDaemonPty(daemon, id, 80, 24);
    const exits = vi.fn();
    view.onExit(exits);
    await nextTurn();
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const second = next.host.create(terminal(id));
    const delivered = vi.fn();
    const oldRoute = old.route;
    old.route = (client, req) => req.type === "prepareHandover" ? Promise.resolve({ ticket: "move" }) : oldRoute(client, req);
    const route = next.route;
    let ops!: Promise<PromiseSettledResult<unknown>[]>;
    let listing!: Promise<unknown>;
    next.route = async (client, req) => {
      if (req.type === "handover") {
        view.write("prefix");
        ops = Promise.allSettled([
          typeCommand(daemon, id, "echo UNSAFE"),
          daemon.request("kill", { id }),
          daemon.request("rename", { id, name: "wrong" }),
          daemon.request("setOptions", { id, set: { "@moshi_state": "wrong" } }),
        ]);
        listing = daemon.listTerminals({ snapshot: true });
        drop(old);
        return { ids: [id], terminals: [identity] };
      }
      if (["write", "resize", "kill", "guardedWrite", "rename", "setOptions"].includes(req.type)) delivered(req);
      return route(client, req);
    };
    await daemon.createTerminal(terminal("fresh"));
    expect(await listing).toEqual(expect.arrayContaining([expect.objectContaining({ id, pid: second.pid })]));
    expect((await ops).map((result) => result.status)).toEqual(Array(4).fill("rejected"));
    expect(exits).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ reason: "daemon-disconnected" }));
    view.write("old-password\r");
    view.write("A".repeat(8192));
    view.resize(100, 40);
    await nextTurn();
    expect(delivered).not.toHaveBeenCalled();
    expect(next.host.get(id).pid).toBe(second.pid);
    expect(daemon.notify("write", { id, expectedLineageId: identity.lineageId, expectedGeneration: identity.generation,
      expectedPid: identity.pid, data: "stale" })).toBe(false);
  });

  it("interrupts both PTYs when the decision is lost in a two-view resize resync gap", async () => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    const info = old.host.create(terminal(id)).info();
    const identity = { id, pid: info.pid, generation: info.daemon!.generation, lineageId: info.daemon!.lineageId };
    const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
    await daemon.listTerminals();
    const first = await openDaemonPty(daemon, id, 80, 24);
    const second = await openDaemonPty(daemon, id, 100, 24);
    const observed = [first, second].map((pty) => {
      const onData = vi.fn();
      const exit = vi.fn();
      pty.onData(onData);
      pty.onExit(exit);
      return { onData, exit };
    });
    await nextTurn();
    const writes = vi.spyOn(DaemonClient.prototype, "notify").mockReturnValue(true);
    broadcast(old, { type: "event", event: "handoverStart", sessionId: id, terminals: [identity] });
    expect(daemon.notify("write", { id, data: "prefix" })).toBe(true);
    first.resize(80, 24);
    second.resize(80, 24);
    first.write("suffix\r");
    await nextTurn();
    expect(daemon["subscriptions"].size).toBe(0);
    broadcast(old, { type: "event", event: "handoverUnknown", sessionId: id, terminals: [identity], ids: [id],
      target: { pid: 500, nonce: "missing", startedAtMs: 1 } });
    await nextTurn();
    for (const { onData, exit } of observed) {
      expect(onData.mock.calls.flat().join("")).toContain("input was interrupted");
      expect(exit).toHaveBeenCalledOnce();
    }
    expect(daemon.notify("write", { id, data: "\r" })).toBe(false);
    expect(writes.mock.calls.filter(([kind]) => kind === "write")).toEqual([]);
  });

  it("keeps an unobserved interruption until the PTY acknowledges the original rejected prefix", async () => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY, INPUT_RECEIPT_CAPABILITY);
    const id = "work";
    old.host.create(terminal(id));
    const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
    await daemon.listTerminals();
    const route = old.route;
    const resets = vi.fn();
    old.route = async (client, req) => {
      if (req.type === "clearInputInterrupted") { resets(req.payload); return { cleared: true }; }
      return route(client, req);
    };
    for (const notificationId of ["notify_prefix", "notify_suffix"]) {
      broadcast(old, { type: "event", event: "inputInterrupted", sessionId: id, notificationId });
    }
    expect(daemon.notify("write", { id, data: "\r" })).toBe(false);
    await expect(openDaemonPty(daemon, id, 80, 24)).rejects.toMatchObject({ code: "EHANDOVER" });
    expect(resets).not.toHaveBeenCalled();
    const fresh = await openDaemonPty(daemon, id, 80, 24);
    expect(resets).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id, notificationId: "notify_prefix" }));
    fresh.kill();
  });

  it.each(["before", "after"])("routes a claim rejection %s PID publication only to the original lineage", async (timing) => {
    const endpoint = publish("1.0.0+rust", "rust");
    endpoint.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "pending";
    const info = endpoint.host.create(terminal(id)).info();
    const route = endpoint.route;
    endpoint.route = (client, req) => req.type === "list" ? Promise.resolve([{ ...info, pid: 0, restoring: true }])
      : route(client, req);
    const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
    await daemon.listTerminals();
    const reject = (lineageId: string) => broadcast(endpoint, { type: "event", event: "inputInterrupted",
      sessionId: id, terminal: { id, pid: 0, lineageId, generation: info.daemon!.generation } });
    const writes = vi.mocked(DaemonClient.prototype.notify).mockReturnValue(true);
    reject("previous");
    expect(daemon.notify("write", { id, data: "prefix" })).toBe(true);
    if (timing === "before") reject(info.daemon!.lineageId);
    broadcast(endpoint, { type: "event", sessionId: id, event: "created", info });
    if (timing === "after") reject(info.daemon!.lineageId);
    expect(daemon.terminalIdentity(id)?.pid).toBe(info.pid);
    expect(daemon.notify("write", { id, data: "suffix\r" })).toBe(false);
    expect(writes).toHaveBeenCalledOnce();
  });

  it("keeps the reconnected owner when another daemon holds a listing open", async () => {
    const first = publish("1.1.0", "node");
    const slow = publish("1.0.0", "node");
    first.identity.capabilities!.push(TERMINAL_IDENTITY_CAPABILITY);
    const id = "work";
    first.host.create(terminal(id));
    const daemon = manager(source(false));
    await daemon.listTerminals();
    const original = daemon["owners"].get(id)!;
    const pin = daemon.terminalIdentity(id)!;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const route = slow.route;
    slow.route = async (client, req) => {
      if (req.type === "list") await gate;
      return route(client, req);
    };
    const listing = daemon["listConnectedTerminals"]();
    await nextTurn();
    drop(first);
    first.reachable = true;
    const fresh = await daemon["tryConnect"](first.paths);
    expect(fresh).not.toBe(original);
    expect(daemon["owners"].get(id)).toBe(fresh);
    release();
    expect(await listing).toContainEqual(expect.objectContaining({ id, pid: pin.pid }));
    expect(daemon["owners"].get(id)).toBe(fresh);
    const send = vi.spyOn(fresh!.client, "notify").mockReturnValue(true);
    expect(daemon.notify("write", { id, data: "hello" }, pin)).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith("write", expect.objectContaining({ id, data: "hello" }));
  });

  it("ignores late census rows after replacement and PID publication without consuming an interruption", async () => {
    const first = publish("1.1.0", "node");
    const slow = publish("1.0.0", "node");
    first.identity.capabilities!.push(TERMINAL_IDENTITY_CAPABILITY);
    const daemon = manager(source(false));
    const id = "work";
    const old = first.host.create(terminal(id)).info();
    const restored = first.host.create(terminal("restored")).info();
    const pending = { ...restored, pid: 0, restoring: true };
    const route = first.route;
    let stale = true;
    first.route = (client, req) => req.type === "list" ? Promise.resolve([stale ? old : first.host.get(id).info(), pending])
      : route(client, req);
    await daemon.listTerminals();
    expect(daemon.terminalIdentity("restored")?.pid).toBe(0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slowRoute = slow.route;
    slow.route = async (client, req) => {
      if (req.type === "list") await gate;
      return slowRoute(client, req);
    };
    const listing = daemon["listConnectedTerminals"]();
    await nextTurn();
    first.host.kill(id);
    await until(() => first.host.find(id), (t) => !t);
    const replacement = first.host.create(terminal(id)).info();
    broadcast(first, { type: "event", event: "closed", sessionId: id });
    broadcast(first, { type: "event", event: "created", sessionId: id, info: replacement });
    const onDisconnect = vi.fn();
    const view = await daemon.attach(id, { onDisconnect, onData: vi.fn() });
    const ready = await daemon.attach("restored", { onDisconnect, onData: vi.fn() });
    const identity = { id: restored.id, pid: restored.pid, lineageId: restored.daemon!.lineageId, generation: restored.daemon!.generation };
    broadcast(first, { type: "event", event: "inputInterrupted", sessionId: restored.id, terminal: identity });
    broadcast(first, { type: "event", event: "closed", sessionId: id, terminal: {
      id, pid: old.pid, lineageId: old.daemon!.lineageId, generation: old.daemon!.generation,
    } });
    release();
    stale = false;
    for (const rows of [await listing, await daemon.listTerminals()]) {
      expect(rows.find((row) => row.id === id)?.pid).toBe(replacement.pid);
      expect(rows.find((row) => row.id === restored.id)?.pid).toBe(restored.pid);
    }
    expect(daemon.terminalIdentity(id)?.pid).toBe(replacement.pid);
    expect(daemon.terminalIdentity(restored.id)).toEqual(identity);
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(daemon.notify("write", { id: restored.id, data: "suffix\r" }, identity)).toBe(false);
    await expect(daemon.preparePty(restored.id)).rejects.toMatchObject({ code: "EHANDOVER" });
    await Promise.all([view.detach(), ready.detach()]);
  });

  it.each(["detach", "failure"])("handles one of two views leaving a pending target attach via %s", async (outcome) => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    const live = old.host.create(terminal(id));
    const info = live.info();
    const identity = { id, pid: info.pid, lineageId: info.daemon!.lineageId, generation: info.daemon!.generation };
    const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
    await daemon.listTerminals();
    const owner = daemon["owners"].get(id)!;
    const first = await openDaemonPty(daemon, id, 80, 24);
    const second = await openDaemonPty(daemon, id, 80, 24);
    const firstExit = vi.fn();
    const secondExit = vi.fn();
    first.onExit(firstExit);
    second.onExit(secondExit);
    const target = publish("2.0.0+rust", "rust");
    target.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const route = target.route;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let attaches = 0;
    target.route = async (client, req) => {
      if (req.type === "list") return [info];
      if (req.type === "attach") {
        const index = ++attaches;
        await gate;
        if (index === 1 && outcome === "failure") throw new DaemonRequestError("Gone", "ENOTERMINAL");
        return { info, snapshot: live.snapshot() };
      }
      return route(client, req);
    };
    const writes = vi.mocked(DaemonClient.prototype.notify).mockClear().mockReturnValue(true);
    const { pid, launchNonce: nonce, startedAtMs } = target.identity;
    broadcast(old, { type: "event", event: "handover", ids: [id], terminals: [identity], sessionId: id,
      transactionId: "two-views", target: { pid, nonce, startedAtMs } });
    const moving = owner.moving;
    await until(() => attaches, (count) => count === 2);
    second.write("queued");
    if (outcome === "detach") first.kill();
    expect(writes).not.toHaveBeenCalled();
    release();
    await moving;
    await nextTurn();
    second.write("\r");
    if (outcome === "detach") {
      expect(firstExit).not.toHaveBeenCalled();
      expect(secondExit).not.toHaveBeenCalled();
      const current = daemon["owners"].get(id)!;
      expect(current.paths.name).toBe(target.paths.name);
      expect(writes.mock.instances).toEqual([current.client, current.client]);
      expect(writes.mock.calls).toEqual(["queued", "\r"].map((data) =>
        ["write", expect.objectContaining({ id, data, expectedPid: info.pid })]));
    } else {
      expect(firstExit).toHaveBeenCalledOnce();
      expect(secondExit).toHaveBeenCalledOnce();
      expect(writes).not.toHaveBeenCalled();
    }
    first.kill();
    second.kill();
  });

  it.each(["stale failure", "stale success", "target rejection"])(
    "supersedes an in-flight dataGap cut on a peer handover with %s", async (outcome) => {
      const old = publish("1.0.0+rust", "rust");
      old.identity.capabilities!.push(HANDOVER_CAPABILITY);
      const id = "work";
      const live = old.host.create(terminal(id));
      const info = live.info();
      const identity = { id, pid: info.pid, lineageId: info.daemon!.lineageId, generation: info.daemon!.generation };
      const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
      await daemon.listTerminals();
      const owner = daemon["owners"].get(id)!;
      const streams = new Map<string, (event: DaemonEvent) => void>();
      vi.spyOn(DaemonClient.prototype, "onSessionEvent").mockImplementation(function (this: DaemonClient, _id, listener) {
        streams.set(this.socketPath, listener);
        return () => streams.delete(this.socketPath);
      });
      const handlers = { onData: vi.fn(), onSnapshot: vi.fn(), onDisconnect: vi.fn(), onInputFailure: vi.fn() };
      const view = await screenAttachmentObserver.run(vi.fn(), () => daemon.attach(id, handlers));
      streams.get(old.paths.socketPath)!({ type: "event", event: "attached", sessionId: id, attachmentId: view.attachmentId! });
      await nextTurn();
      const pending = () => {
        let release!: () => void;
        const wait = new Promise<void>((resolve) => { release = resolve; });
        return { wait, release };
      };
      const before = pending();
      const after = pending();
      const oldRoute = old.route;
      const sourceAttach = vi.fn();
      old.route = async (client, req) => {
        if (req.type === "attach") {
          sourceAttach();
          await before.wait;
          if (outcome !== "stale success") throw new DaemonRequestError("Gone", "ENOTERMINAL");
        }
        return oldRoute(client, req);
      };
      streams.get(old.paths.socketPath)!({ type: "event", event: "dataGap", sessionId: id });
      expect(sourceAttach).toHaveBeenCalledOnce();
      const target = publish("2.0.0+rust", "rust");
      target.identity.capabilities!.push(HANDOVER_CAPABILITY);
      const targetRoute = target.route;
      const targetAttach = vi.fn();
      target.route = async (client, req) => {
        if (req.type === "list") return [info];
        if (req.type === "attach") {
          targetAttach(req.payload);
          await after.wait;
          if (outcome === "target rejection") throw new DaemonRequestError("Gone", "ENOTERMINAL");
          return { info, snapshot: live.snapshot() };
        }
        return targetRoute(client, req);
      };
      const writes = vi.mocked(DaemonClient.prototype.notify).mockReturnValue(true);
      const { pid, launchNonce: nonce, startedAtMs } = target.identity;
      broadcast(old, { type: "event", event: "handover", ids: [id], terminals: [identity], sessionId: id,
        transactionId: "tx", target: { pid, nonce, startedAtMs } });
      const moving = owner.moving;
      expect(daemon.notify("write", { id, data: "during" }, identity)).toBe(true);
      await until(() => targetAttach.mock.calls.length, (n) => n > 0);
      expect(writes).not.toHaveBeenCalled();
      after.release();
      await moving;
      before.release();
      await nextTurn();
      expect(targetAttach).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ expectedPid: info.pid }));
      if (outcome === "target rejection") {
        expect(handlers.onDisconnect).toHaveBeenCalledOnce();
        expect(writes).not.toHaveBeenCalled();
      } else {
        expect(writes).toHaveBeenCalledExactlyOnceWith("write", expect.objectContaining({ data: "during", expectedPid: info.pid }));
        expect((writes.mock.instances[0] as DaemonClient).socketPath).toBe(target.paths.socketPath);
        expect(handlers.onDisconnect).not.toHaveBeenCalled();
        expect(handlers.onSnapshot).toHaveBeenCalledOnce();
        streams.get(target.paths.socketPath)!({ type: "event", event: "data", sessionId: id, data: "after" });
        expect(handlers.onData).toHaveBeenCalledWith("after");
      }
      await view.detach();
    },
  );

  it.each(["cancel", "pending"])("bounds stalled discovery while querying source %s independently", async (decision) => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    old.host.create(terminal(id));
    const endpoints = { ...source(true), isCurrentBuild: () => true };
    const daemon = manager(endpoints, "rust");
    await daemon.listTerminals();
    const owner = daemon["owners"].get(id)!;
    const route = old.route;
    const query = vi.fn();
    old.route = async (client, req) => {
      if (req.type !== "handoverStatus") return route(client, req);
      query();
      return { decision };
    };
    const discover = vi.spyOn(endpoints, "others").mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      broadcast(old, { type: "event", event: "handoverStart", sessionId: id, transactionId: "pending",
        target: { pid: 555, nonce: "unreachable", startedAtMs: 1 } });
      const finished = vi.fn();
      void owner.moving!.then(finished);
      await vi.advanceTimersByTimeAsync(1);
      expect(query).toHaveBeenCalledOnce();
      expect(discover).toHaveBeenCalledOnce();
      if (decision === "pending") {
        expect(finished).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(7999);
        expect(query.mock.calls.length).toBeGreaterThan(1);
      }
      expect(finished).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the final decision before listing and recovers a live attach missing from the census", async () => {
    const id = "work";
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const live = old.host.create(terminal(id));
    const info = live.info();
    const identity = { id, pid: info.pid, generation: info.daemon!.generation, lineageId: info.daemon!.lineageId };
    let current = old.identity.daemonVersion;
    const daemon = manager({ ...source(true), isCurrentBuild: ({ buildId }) => buildId === current }, "rust");
    await daemon.listTerminals();
    const onSnapshot = vi.fn();
    const onDisconnect = vi.fn();
    await daemon.attach(id, { onData: vi.fn(), onSnapshot, onDisconnect });
    await nextTurn();
    const oldRoute = old.route;
    old.route = async (client, req) => {
      if (req.type === "prepareHandover") return { ticket: "ticket", transactionId: "tx" };
      if (req.type === "handoverStatus") return { decision: "unknown" };
      return oldRoute(client, req);
    };
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const route = next.route;
    const writes = vi.spyOn(DaemonClient.prototype, "notify").mockReturnValue(true);
    const sequence: string[] = [];
    let polls = 0;
    next.route = async (client, req) => {
      if (req.type === "handover") {
        sequence.push("proposed");
        expect(daemon.notify("write", { id, data: "one" })).toBe(true);
        throw new Error("reply lost");
      }
      if (req.type === "handoverStatus") {
        if (++polls < 5) return { decision: polls % 2 === 0 ? "pending" : "unknown" };
        sequence.push("commit");
        return { decision: "committed", terminals: [identity] };
      }
      if (req.type === "list" && sequence.length) { sequence.push("list"); return []; }
      if (req.type === "attach") {
        sequence.push("attach");
        expect(req.payload).toMatchObject({ id, expectedPid: info.pid, expectedLineageId: identity.lineageId });
        return { info, snapshot: live.snapshot(), exited: false };
      }
      return route(client, req);
    };
    await daemon.createTerminal(terminal("fresh"));
    expect(sequence.slice(0, 4)).toEqual(["proposed", "commit", "list", "attach"]);
    expect(onSnapshot).toHaveBeenCalledOnce();
    expect(onDisconnect).not.toHaveBeenCalled();
    expect(daemon.terminalIdentity(id)).toEqual(identity);
    expect(writes).toHaveBeenCalledExactlyOnceWith("write", expect.objectContaining({ data: "one", expectedPid: info.pid }));
    expect(daemon.notify("write", { id, data: "two" })).toBe(true);
    expect(writes.mock.instances.map((client) => (client as DaemonClient).socketPath)).toEqual([next.paths.socketPath, next.paths.socketPath]);
  });

  it("follows the peer commit on both desktops when a concurrent prepare fails late", async () => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    const live = old.host.create(terminal(id));
    const info = live.info();
    const identity = { id, pid: info.pid, generation: info.daemon!.generation, lineageId: info.daemon!.lineageId };
    let current = old.identity.daemonVersion;
    const desktops = [0, 1].map(() => manager({ ...source(true), isCurrentBuild: ({ buildId }) => buildId === current }, "rust"));
    const rebound = vi.fn();
    const disconnected = vi.fn();
    for (const desktop of desktops) {
      await desktop.listTerminals();
      await desktop.attach(id, { onData: vi.fn(), onSnapshot: rebound, onDisconnect: disconnected });
    }
    await nextTurn();
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const { pid, launchNonce: nonce, startedAtMs } = next.identity;
    let prepared = 0;
    let both!: () => void;
    const barrier = new Promise<void>((resolve) => { both = resolve; });
    let done!: () => void;
    const committed = new Promise<void>((resolve) => { done = resolve; });
    const oldRoute = old.route;
    old.route = async (client, req) => {
      if (req.type !== "prepareHandover") return oldRoute(client, req);
      if (++prepared === 1) {
        await barrier;
        return { ticket: "winning", transactionId: "peer" };
      }
      both();
      await committed;
      broadcast(old, { type: "event", event: "handoverCancel", sessionId: id, transactionId: "local" });
      throw new Error("already transferred");
    };
    const route = next.route;
    const writes = vi.spyOn(DaemonClient.prototype, "notify").mockReturnValue(true);
    next.route = async (client, req) => {
      if (req.type === "handover") {
        for (const desktop of desktops) expect(desktop.notify("write", { id, data: "held" })).toBe(true);
        broadcast(old, { type: "event", event: "handover", sessionId: id, ids: [id], terminals: [identity],
          transactionId: "peer", target: { pid, nonce, startedAtMs } });
        done();
        return { terminals: [identity], ids: [id] };
      }
      if (req.type === "list") return [info];
      if (req.type === "attach") return { info, snapshot: live.snapshot() };
      return route(client, req);
    };
    await Promise.all(desktops.map((desktop, index) => desktop.createTerminal(terminal("fresh" + index))));
    expect(prepared).toBe(2);
    expect(rebound).toHaveBeenCalledTimes(2);
    expect(disconnected).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(2);
    for (const desktop of desktops) expect(desktop["owners"].get(id)?.paths.name).toBe(next.paths.name);
    expect(old.retire).not.toHaveBeenCalled();
  });

  it("retries the first census and internal listings when migration starts with no owners", async () => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    const info = old.host.create(terminal(id)).info();
    const daemon = manager({ ...source(true), isCurrentBuild: () => true }, "rust");
    await daemon.start();
    expect(daemon["owners"].size).toBe(0);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const route = old.route;
    let lists = 0;
    old.route = async (client, req) => {
      if (req.type === "list" && ++lists === 1) { await gate; return []; }
      return route(client, req);
    };
    const listing = { complete: true };
    const resolved = vi.fn();
    const first = daemon["listConnectedTerminals"](listing).then(resolved);
    const internal = daemon["listConnectedTerminals"]().then(resolved);
    await nextTurn();
    expect(lists).toBe(1);
    broadcast(old, { type: "event", event: "handoverStart", sessionId: id });
    release();
    await nextTurn();
    expect(resolved).not.toHaveBeenCalled();
    broadcast(old, { type: "event", event: "handoverCancel", sessionId: id });
    await Promise.all([first, internal]);
    expect(listing.complete).toBe(true);
    expect(resolved).toHaveBeenCalledTimes(2);
    for (const [rows] of resolved.mock.calls) expect(rows).toMatchObject([{ id, pid: info.pid }]);
  });

  it.each(["timed out", "revoked", "rejected prefix"])("does not lose queued input before handoverStart (%s)", async (failure) => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
    const info = old.host.create(terminal(id)).info();
    let current = old.identity.daemonVersion;
    const daemon = manager({ ...source(true), isCurrentBuild: ({ buildId }) => buildId === current }, "rust");
    await daemon.listTerminals();
    const interrupted = vi.fn();
    await daemon.attach(id, { onData: vi.fn(), onInputFailure: interrupted });
    await nextTurn();
    const writes = vi.spyOn(DaemonClient.prototype, "notify").mockReturnValue(true);
    const oldRoute = old.route;
    old.route = async (client, req) => {
      if (req.type === "prepareHandover") return { ticket: "move", transactionId: "tx" };
      if (req.type === "handoverStatus") return { decision: failure === "timed out" ? "unknown" : "cancel" };
      return oldRoute(client, req);
    };
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const route = next.route;
    next.route = async (client, req) => {
      if (req.type === "handoverStatus") return { decision: "unknown" };
      if (req.type !== "handover") return route(client, req);
      expect(daemon.notify("write", { id, data: "suffix\r" })).toBe(true);
      if (failure === "rejected prefix") {
        for (const [connection, endpoint] of clients) if (endpoint === old) {
          for (const emit of eventListeners.get(connection) ?? []) emit({
            type: "event", event: "inputInterrupted", sessionId: id,
            terminal: { id, pid: info.pid, generation: info.daemon!.generation, lineageId: info.daemon!.lineageId },
          });
        }
        expect(daemon.notify("write", { id, data: "\r" })).toBe(false);
      }
      throw new Error("freeze timeout");
    };
    await daemon.createTerminal(terminal("fresh"));
    if (failure === "revoked") {
      expect(interrupted).not.toHaveBeenCalled();
      expect(writes).toHaveBeenCalledExactlyOnceWith("write", expect.objectContaining({ data: "suffix\r", expectedPid: info.pid }));
    } else {
      expect(interrupted).toHaveBeenCalledOnce();
      expect(writes).not.toHaveBeenCalled();
    }
  });

  it.each(["late source", "target status"])("recovers the complete manifest after disconnect with a cached exit (%s)", async (proof) => {
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const sessions = ["early", "live"].map((id) => old.host.create(terminal(id)));
    const terminals = sessions.map((s) => ({ id: s.id, pid: s.pid, lineageId: s.info().daemon!.lineageId, generation: s.info().daemon!.generation }));
    let current = old.identity.daemonVersion;
    const daemon = manager({ ...source(true), isCurrentBuild: ({ buildId }) => buildId === current }, "rust");
    await daemon.listTerminals();
    const events: string[] = [];
    const listeners = new Map<string, (event: DaemonEvent) => void>();
    vi.spyOn(DaemonClient.prototype, "onSessionEvent").mockImplementation(function (this: DaemonClient, id, listener) {
      const key = this.socketPath + id;
      listeners.set(key, listener);
      return () => { listeners.delete(key); };
    });
    for (const s of sessions) await daemon.attach(s.id, {
      onData: (data) => events.push(data), onSnapshot: (snapshot) => events.push(snapshot.snapshotAnsi),
      onExit: (_code, _signal, unknown) => events.push("exit-" + unknown), onDisconnect: () => events.push("disconnect"),
    });
    await nextTurn();
    const oldRoute = old.route;
    old.route = async (client, req) => {
      if (req.type === "prepareHandover") return { ticket: "one", transactionId: "tx" };
      return oldRoute(client, req);
    };
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const route = next.route;
    let committed = false;
    const status = vi.fn();
    next.route = async (client, req) => {
      if (req.type === "handover") {
        committed = true;
        drop(next);
        next.reachable = true;
        const { pid, launchNonce: nonce, startedAtMs } = next.identity;
        if (proof === "late source") setTimeout(() => {
          for (const [connection, endpoint] of clients) if (endpoint === old) {
            for (const emit of eventListeners.get(connection) ?? []) emit({
              type: "event", event: "handover", sessionId: "early", terminals, ids: ["early", "live"],
              target: { pid, nonce, startedAtMs }, transactionId: "tx",
            });
          }
        }, 60);
        throw new Error("lost reply");
      }
      if (req.type === "handoverStatus") {
        status(req.payload);
        return proof === "target status" ? { decision: "committed", terminals } : { decision: "unknown" };
      }
      if (committed && req.type === "list") return [sessions[1].info()];
      if (req.type === "attach") {
        const { id } = req.payload as { id: string };
        const s = sessions.find((s) => s.id === id)!;
        expect(req.payload).toMatchObject({ expectedPid: s.pid, expectedLineageId: s.info().daemon!.lineageId });
        if (id === "early") listeners.get(next.paths.socketPath + id)!({
          type: "event", event: "exit", sessionId: id, exitCode: 0, signal: null, exitStatusUnknown: true, terminal: terminals[0],
        });
        return { info: s.info(), snapshot: { ...s.snapshot(), snapshotAnsi: id + "-FINAL" }, exited: id === "early" };
      }
      return route(client, req);
    };
    await daemon.createTerminal(terminal("fresh"));
    await until(() => events, (list) => list.length >= 3);
    expect(events.slice(0, 2).sort()).toEqual(["early-FINAL", "live-FINAL"]);
    expect(events[2]).toBe("exit-true");
    listeners.get(next.paths.socketPath + "live")!({ type: "event", event: "data", sessionId: "live", data: "live-tail" });
    expect(events.slice(3)).toEqual(["live-tail"]);
    if (proof === "target status") expect(status).toHaveBeenCalledWith({ transactionId: "tx" });
  });

  it.each([
    "manager", "other desktop", "joined mid-transfer", "lost reply", "rollback", "peer rollback",
    "reuse", "pid changed", "generation changed", "omitted", "backpressure", "resize retry",
    "exit", "ambiguous", "source commit", "target nonce changed", "target start changed", "target pid changed",
  ])("fences active views and pending keys across handover (%s)", async (initiator) => {
    const replaced = initiator.startsWith("target ");
    const old = publish("1.0.0+rust", "rust");
    old.identity.capabilities!.push(HANDOVER_CAPABILITY);
    const id = "work";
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
    const { lineageId, generation } = live.info().daemon!;
    const lineage = { lineageId, generation };
    const identity = { id, pid: live.pid, ...lineage };
    const expected = { expectedLineageId: lineage.lineageId, expectedGeneration: lineage.generation, expectedPid: live.pid };
    const resizes = vi.fn();
    const events = vi.fn();
    daemon.onEvent(events);
    const emitFrom = (endpoint: typeof old, event: DaemonEvent) => {
      for (const [client, host] of clients) if (host === endpoint) {
        for (const listener of eventListeners.get(client) ?? []) listener(event);
      }
    };
    let committed = false;
    const prepare = vi.fn();
    const attach = (endpoint: typeof old) => {
      const route = endpoint.route;
      endpoint.route = async (client, request) => {
        if (request.type === "info" && endpoint !== old && committed) {
          expect(request.payload).toMatchObject(expected);
          return { ...live.info(), daemon: lineage };
        }
        if (request.type === "list" && (endpoint === old || committed)) {
          if (endpoint !== old && (initiator === "exit" || initiator === "source commit")) return [];
          if (endpoint !== old && initiator === "pid changed") return [{ ...live.info(), pid: identity.pid + 1, daemon: lineage }];
          if (endpoint !== old && initiator === "generation changed") return [{ ...live.info(), daemon: { ...lineage, generation: generation + 1 } }];
          if (endpoint !== old && initiator === "reuse") return [{ ...live.info(), daemon: { ...lineage, lineageId: randomUUID() } }];
          return [{ ...live.info(), daemon: lineage }];
        }
        if (request.type === "resize") { resizes(request.payload); return { resized: true }; }
        if (request.type === "prepareHandover") { prepare(); return { ticket: "one-use" }; }
        if (request.type === "handover") {
          expect(request.payload).toEqual({ ticket: "one-use" });
          expect(daemon.notify("write", { id, data: "queued" })).toBe(true);
          if (initiator === "rollback") {
            emitFrom(old, { type: "event", event: "handoverCancel", sessionId: id });
            throw new Error("target rejected handover");
          }
          const { pid, launchNonce: nonce, startedAtMs } = endpoint.identity;
          if (initiator === "ambiguous") {
            emitFrom(old, { type: "event", event: "handoverUnknown", sessionId: id, terminals: [identity], ids: [id], target: { pid, nonce, startedAtMs } });
            throw new Error("unresolved decision");
          }
          if (initiator === "source commit") {
            emitFrom(old, { type: "event", event: "handover", sessionId: id, terminals: [identity], ids: [id], target: { pid, nonce, startedAtMs } });
          }
          if (initiator === "backpressure" || initiator === "resize retry") {
            for (const cols of [80, 120]) expect(daemon.notify("resize", { id, rows: 40, cols })).toBe(true);
            if (initiator === "backpressure") expect(daemon.notify("write", { id, data: "suffix" })).toBe(true);
          }
          if (initiator === "exit" || initiator === "source commit" || initiator === "reuse") {
            emitFrom(endpoint, { type: "event", event: "closed", sessionId: id, terminal: identity });
          }
          drop(old);
          committed = true;
          if (initiator === "lost reply" || replaced) {
            drop(endpoint);
            if (replaced) {
              endpoint.identity = {
                ...endpoint.identity,
                ...(initiator === "target nonce changed" ? { launchNonce: randomUUID() } : {}),
                ...(initiator === "target pid changed" ? { pid: pid + 1 } : {}),
                ...(initiator === "target start changed" ? { startedAtMs: startedAtMs + 1 } : {}),
              };
            }
            endpoint.reachable = true;
            throw new Error("target connection lost");
          }
          if (initiator === "source commit") throw new Error("lost handover response");
          if (initiator === "omitted") return { ids: [], terminals: [] };
          return { ids: [id], terminals: [identity] };
        }
        if (request.type === "attach") {
          const { attachmentId } = request.payload as { attachmentId: string };
          const barrier = { attachmentId, generation: 0, snapshotSeq: ++seq };
          listeners.get(endpoint.paths.socketPath)!({ type: "event", event: "attached", sessionId: id, streamSeq: BigInt(seq), ...barrier });
          if (endpoint !== old) expect(request.payload).toMatchObject(expected);
          const exited = endpoint !== old && (initiator === "exit" || initiator === "source commit");
          if (exited) listeners.get(endpoint.paths.socketPath)!({
            type: "event", event: "exit", sessionId: id, terminal: identity, exitCode: 0,
            exitStatusUnknown: true, signal: null, streamSeq: BigInt(++seq),
          });
          return { ...barrier, exited, info: { ...live.info(), daemon: lineage }, snapshot: live.snapshot(), screen: {} };
        }
        return route(client, request);
      };
    };
    attach(old);
    const handlers = { onInputFailure: vi.fn(), onData: vi.fn(), onSnapshot: vi.fn(), onExit: vi.fn(), onDisconnect: vi.fn() };
    const observer = vi.fn();
    const view = await screenAttachmentObserver.run(observer, () => daemon.attach(id, handlers));
    const second = await daemon.attach(id, handlers);
    await nextTurn();
    current = "2.0.0";
    const next = publish(current, "rust");
    next.identity.capabilities!.push(HANDOVER_CAPABILITY);
    attach(next);
    const writes = vi.spyOn(DaemonClient.prototype, "notify").mockImplementation((type) => initiator !== "backpressure" && !(initiator === "resize retry" && type === "resize"));
    if (!["other desktop", "joined mid-transfer", "peer rollback"].includes(initiator)) {
      if (replaced) {
        await expect(daemon.createTerminal(terminal("new"))).rejects.toThrow();
        expect(writes).not.toHaveBeenCalled();
        expect(handlers.onSnapshot).not.toHaveBeenCalled();
        return;
      }
      await daemon.createTerminal(terminal("new"));
      expect(prepare).toHaveBeenCalledOnce();
    } else {
      const [client] = clients.keys();
      const { pid, launchNonce: nonce, startedAtMs } = next.identity;
      const emit = (event: DaemonEvent) => { for (const listener of eventListeners.get(client) ?? []) listener(event); };
      const commit: DaemonEvent = { type: "event", event: "handover", sessionId: id, ids: [id], terminals: [identity], target: { pid, nonce, startedAtMs } };
      if (initiator === "joined mid-transfer") { committed = true; emit(commit); }
      else emit({ type: "event", event: "handoverStart", sessionId: id });
      expect(daemon.notify("write", { id, data: "queued" })).toBe(true);
      expect(writes).not.toHaveBeenCalled();
      if (initiator === "peer rollback") {
        emit({ type: "event", event: "handoverCancel", sessionId: id });
      } else {
        if (initiator === "other desktop") { committed = true; emit(commit); }
        drop(old);
      }
      expect(prepare).not.toHaveBeenCalled();
    }
    if (["reuse", "ambiguous", "pid changed", "generation changed", "omitted"].includes(initiator)) {
      expect(writes).not.toHaveBeenCalled();
      expect(handlers.onSnapshot).not.toHaveBeenCalled();
      return;
    }
    const rollback = initiator === "rollback" || initiator === "peer rollback";
    if (!rollback) await until(() => handlers.onSnapshot.mock.calls.length, (n) => n === 2);
    await nextTurn();
    expect(daemon.ownPaths.daemonVersion).toBe(initiator === "peer rollback" ? old.identity.daemonVersion : current);
    expect(observer).toHaveBeenCalledTimes(rollback ? 1 : 2);
    expect(old.retire).toHaveBeenCalledTimes(initiator === "rollback" ? 1 : 0);
    expect(handlers.onDisconnect).not.toHaveBeenCalled();
    if (initiator === "exit" || initiator === "source commit") {
      expect(handlers.onExit).toHaveBeenCalledTimes(2);
      expect(handlers.onExit).toHaveBeenCalledWith(0, null, true);
      expect(events).toHaveBeenCalledWith(expect.objectContaining({ event: "closed", terminal: identity }), current);
      expect(writes).not.toHaveBeenCalled();
      return;
    }
    if (initiator === "backpressure") {
      expect(writes.mock.calls.filter(([kind]) => kind === "write")).toHaveLength(1);
      expect(writes).toHaveBeenCalledTimes(2);
      expect(writes).toHaveBeenLastCalledWith("resize", { id, cols: 120, rows: 40, ...expected });
      expect(handlers.onInputFailure).toHaveBeenCalledOnce();
      return;
    }
    expect(handlers.onExit).not.toHaveBeenCalled();
    if (initiator === "resize retry") {
      expect(resizes).toHaveBeenCalledExactlyOnceWith({ id, cols: 120, rows: 40, ...expected });
      expect(writes).toHaveBeenCalledTimes(2);
      return;
    }
    const owner = rollback ? old : next;
    expect(writes).toHaveBeenCalledExactlyOnceWith("write", { id, data: "queued", ...expected });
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
