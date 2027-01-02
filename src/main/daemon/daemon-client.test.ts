import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BINARY_STREAM_CAPABILITY, INPUT_RECEIPT_CAPABILITY, PROTOCOL_VERSION, TERMINAL_IDENTITY_CAPABILITY } from "../../daemon/protocol/daemon-protocol";
import { openControl } from "../../daemon/endpoint/daemon-control-client";
import { DaemonClient, type DaemonClientOptions } from "./daemon-client";
import { DaemonManager } from "./daemon-manager";
import { encodeStreamFrame, StreamKind } from "./stream-v2";

const openSocket = vi.hoisted(() => vi.fn());
const verifyPipe = vi.hoisted(() => vi.fn());
vi.mock("./windows-daemon-host", async (importOriginal) => ({
  ...await importOriginal<typeof import("./windows-daemon-host")>(),
  connectVerifiedWindowsPipe: verifyPipe,
}));
vi.mock("node:net", async (importOriginal) => ({ ...await importOriginal<typeof import("node:net")>(), connect: openSocket }));

class Socket extends EventEmitter {
  destroyed = false;
  constructor(readonly write: (data: string) => void) { super(); }
  pause(): void {}
  resume(): void {}
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    queueMicrotask(() => this.emit("close"));
  }
}

let dir: string;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  openSocket.mockReset();
  verifyPipe.mockReset();
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function mockSockets(binary = false, capabilities: string[] = []) {
  vi.useFakeTimers();
  vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "");
  const sockets: Socket[] = [];
  const hellos: { role: string; capabilities: string[] }[] = [];
  const requests: { type: string; id: string }[] = [];
  openSocket.mockImplementation(() => {
    const socket = new Socket((data) => {
      const request = JSON.parse(data);
      if (request.type !== "hello") {
        requests.push(request);
        return;
      }
      hellos.push(request);
      queueMicrotask(() => socket.emit("data", Buffer.from(JSON.stringify({
        type: "hello", ok: true, daemon: {
          pid: 1, launchNonce: "test", capabilities, protocolVersion: PROTOCOL_VERSION, daemonVersion: "1.0.0",
        },
        capabilities: binary ? [BINARY_STREAM_CAPABILITY] : [],
      }) + "\n")));
    });
    sockets.push(socket);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const reply = (index: number, payload: unknown = {}) => sockets[0].emit("data",
    Buffer.from(JSON.stringify({ id: requests[index].id, ok: true, payload }) + "\n"));
  const output = () => sockets[1].emit("data", binary
    ? encodeStreamFrame({ kind: StreamKind.DATA, sessionId: "id", seq: 1n, payload: Buffer.from("private output") })
    : Buffer.from('{"type":"event","event":"data","sessionId":"id","data":"private output"}\n'));
  return { sockets, requests, reply, output, hellos };
}

async function connectedPair(route: "uplink" | "direct", binary = false, capabilities: string[] = []) {
  const pair = mockSockets(binary, capabilities);
  const client = fixture({ transport: { route, generation: 1, reportStall: vi.fn() } });
  const disconnected = vi.fn();
  client.onDisconnected(disconnected);
  await client.connect();
  return { ...pair, client, disconnected };
}

it.each([false, true])("routes 1,000 events to one of 100 session subscriptions, binary=%s", async (binary) => {
  const { client, output } = await connectedPair("direct", binary);
  const global = vi.fn();
  const other = vi.fn();
  const selected = vi.fn();
  const off = Array.from({ length: 99 }, (_, i) => client.onSessionEvent(`other-${i}`, other));
  off.push(client.onSessionEvent("id", selected));
  client.onEvent(global);
  for (let i = 0; i < 1_000; i++) output();
  expect(selected).toHaveBeenCalledTimes(1_000);
  expect(global).toHaveBeenCalledTimes(1_000);
  expect(other).not.toHaveBeenCalled();
  for (const unsubscribe of off) unsubscribe();
  expect(client["sessionListeners"].size).toBe(0);
  output();
  expect(selected).toHaveBeenCalledTimes(1_000);
  expect(global).toHaveBeenCalledTimes(1_001);
  client.disconnect();
});

it.each(["stream close", "handover fence"])("interrupts only unconfirmed terminal prefixes on %s", async (reason) => {
  const { client, sockets, requests, reply } = await connectedPair("direct", true, [INPUT_RECEIPT_CAPABILITY]);
  const interrupt = vi.fn();
  client.onEvent(interrupt);
  const pin = { expectedLineageId: "lineage", expectedGeneration: 2, expectedPid: 42 };
  for (const id of ["confirmed", "lost", "lost"]) {
    expect(client.notify("write", { id, data: "prefix", ...pin })).toBe(true);
  }
  expect(requests[0]).toMatchObject({ payload: { receipt: true } });
  reply(0);
  if (reason === "stream close") sockets[1].emit("close");
  else client.interruptUnconfirmed();
  client.disconnect();
  expect(interrupt).toHaveBeenCalledExactlyOnceWith({
    type: "event", event: "inputInterrupted", sessionId: "lost",
    terminal: { id: "lost", pid: 42, lineageId: "lineage", generation: 2 },
  });
  expect(client["receipts"].size).toBe(0);
});

it("delivers a control rejection before a following ping even after negotiating a binary stream", async () => {
  const { client, sockets, reply } = await connectedPair("direct", true);
  const terminal = { id: "work", lineageId: "lineage", generation: 2, pid: 42 };
  const rejected = { type: "event", event: "inputInterrupted", sessionId: "work", terminal };
  const seen: unknown[] = [];
  client.onEvent((event) => seen.push(event));
  client.notify("write", { id: "work", data: "prefix" });
  const fence = client.request("ping").then(() => seen.push("ping"));
  sockets[0].emit("data", Buffer.from(JSON.stringify(rejected) + "\n"));
  reply(1);
  await fence;
  expect(seen).toEqual([rejected, "ping"]);
  expect(client.connected).toBe(true);
  client.disconnect();
});

it("isolates faulty session listeners and ignores stale removal after a reconnect", async () => {
  const { client, sockets, output } = await connectedPair("direct");
  const selected = vi.fn();
  client.onSessionEvent("id", () => { throw new Error("sync"); });
  client.onSessionEvent("id", async () => { throw new Error("async"); });
  const removeOld = client.onSessionEvent("id", selected);
  output();
  expect(selected).toHaveBeenCalledOnce();
  client.disconnect();
  expect(client["sessionListeners"].size).toBe(0);
  await client.connect();
  const removeNew = client.onSessionEvent("id", selected);
  removeOld();
  output(); // Old transport.
  expect(selected).toHaveBeenCalledOnce();
  sockets[3].emit("data", Buffer.from('{"type":"event","event":"exit","sessionId":"id","exitCode":0,"signal":null}\n'));
  expect(selected).toHaveBeenLastCalledWith(expect.objectContaining({ event: "exit" }));
  removeNew();
  removeNew();
  expect(client["sessionListeners"].size).toBe(0);
  client.disconnect();
});

it("holds notifications and requests in wire order across repeated drain events, dropping aborted writes", async () => {
  const { client, sockets: [socket], requests, reply } = await connectedPair("direct");
  const write = socket.write;
  vi.spyOn(socket, "write").mockImplementation((data) => { write(data); return false; });
  const first = client.request("write", { id: "term", data: "paste" });
  reply(0); // The daemon can acknowledge before the local socket drains.
  await first;
  const abort = new AbortController();
  const skipped = expect(client.request("write", { id: "term", data: "skip" }, { signal: abort.signal })).rejects.toThrow();
  client.notify("resize", { id: "term", rows: 30, cols: 90 });
  const submit = client.request("write", { id: "term", data: "\r" });
  abort.abort();
  await skipped;
  expect(requests.map(({ type }) => type)).toEqual(["write"]);
  socket.emit("drain");
  expect(requests.map(({ type }) => type)).toEqual(["write", "resize"]);
  socket.emit("drain");
  expect(requests[2]).toMatchObject({ type: "write", payload: { data: "\r" } });
  reply(2);
  await submit;
  client.disconnect();
  expect(socket.listenerCount("drain")).toBe(0);
});

it.each([false, true])("fences backpressured input across same-connection reuse, identity=%s", async (modern) => {
  const { client, sockets: [control, stream], requests, reply, hellos } =
    await connectedPair("direct", false, modern ? [TERMINAL_IDENTITY_CAPABILITY] : []);
  expect(hellos.find((hello) => hello.role === "control")?.capabilities).toContain(INPUT_RECEIPT_CAPABILITY);
  const write = control.write;
  vi.spyOn(control, "write").mockImplementationOnce((data) => { write(data); return false; });
  const id = "work";
  const events = vi.fn();
  client.onEvent(events);
  const first = client.request("ping");
  reply(0);
  await first;
  const pin = modern ? { expectedLineageId: "A", expectedGeneration: 4, expectedPid: 50 } : {};
  expect(client.notify("write", { id, data: "prefix", ...pin })).toBe(true);
  expect(client.notify("resize", { id, rows: 28, cols: 82, ...pin })).toBe(true);
  const paste = client.request("write", { id, data: "x".repeat(4096) + "\r", ...pin });
  const kill = client.request("kill", { id, ...pin });
  const results = Promise.allSettled([paste, kill]);
  stream.emit("data", Buffer.from('{"type":"event","event":"closed","sessionId":"work"}\n'));
  control.emit("drain");
  if (modern) {
    expect(requests.map((request) => request.type)).toEqual(["ping", "write", "resize", "write", "kill"]);
    for (const request of requests.slice(1)) expect(request).toMatchObject({ payload: pin });
    for (const request of requests.slice(3)) control.emit("data",
      Buffer.from(JSON.stringify({ id: request.id, ok: false, code: "ESTALE" }) + "\n"));
  } else {
    expect(requests.map((request) => request.type)).toEqual(["ping"]);
    expect(events).toHaveBeenCalledWith(expect.objectContaining({ event: "inputInterrupted", sessionId: id }));
  }
  for (const result of await results) expect(result).toMatchObject({ status: "rejected", reason: { code: "ESTALE" } });
  client.disconnect();
});

it("cancels legacy writes and kills on a replacement list reply before drain and delayed lifecycle events", async () => {
  const { sockets, requests, reply } = mockSockets();
  dir = mkdtempSync(join(tmpdir(), "dm-list-"));
  const manager = new DaemonManager({ runtimeDir: dir, daemonVersion: "1.0.0", entryPath: "/unused" });
  writeFileSync(manager.ownPaths.tokenPath, "fake-token");
  const owner = await manager["tryConnect"]({ ...manager.ownPaths, socketPath: join(dir, "test.sock") });
  const [control, stream] = sockets;
  const id = "work";
  const old = { id, pid: 1001, daemon: { lineageId: "A", generation: 0 } };
  const replacement = { id, pid: 1002, daemon: { lineageId: "B", generation: 0 } };
  const initial = manager["listConnectedTerminals"]();
  reply(0, [old]);
  await initial;
  const pin = manager.terminalIdentity(id)!;
  const interrupted = vi.fn();
  const off = manager.watchInput(pin, interrupted);

  const write = control.write;
  vi.spyOn(control, "write").mockImplementationOnce((data) => { write(data); return false; });
  const listing = manager["listConnectedTerminals"]();
  expect(manager.notify("write", { id, data: "private" }, pin)).toBe(true);
  const kill = expect(manager.request("kill", { id }, pin)).rejects.toMatchObject({ code: "ESTALE" });
  await vi.waitFor(() => expect(owner!.client["queuedControl"].size).toBe(2));
  expect(requests.map(({ type }) => type)).toEqual(["list", "list"]);
  reply(1, [replacement]);
  control.emit("drain");
  expect(requests.map(({ type }) => type)).toEqual(["list", "list"]);
  await kill;
  await listing;
  expect(interrupted).toHaveBeenCalledOnce();
  expect(manager.terminalIdentity(id)).toMatchObject({ pid: 1002, lineageId: "B" });
  stream.emit("data", Buffer.from(JSON.stringify({ type: "event", event: "closed", sessionId: id, terminal: pin }) + "\n"));
  stream.emit("data", Buffer.from(JSON.stringify({ type: "event", event: "created", sessionId: id, info: replacement }) + "\n"));
  expect(manager.notify("write", { id, data: "fresh" })).toBe(true);
  expect(requests.slice(2)).toEqual([expect.objectContaining({ type: "write", payload: { id, data: "fresh" } })]);
  off();
  manager.stop();
});

it("never sends a queued write after a transport replacement", async () => {
  const { client, sockets: [old], requests } = await connectedPair("direct");
  const write = old.write;
  vi.spyOn(old, "write").mockImplementationOnce((data) => { write(data); return false; });
  expect(client.notify("write", { id: "term", data: "first" })).toBe(true);
  const queued = expect(client.request("write", { id: "term", data: "never" })).rejects.toThrow("Disconnected");
  client.disconnect();
  await queued;
  await client.connect();
  old.emit("drain");
  client.notify("write", { id: "term", data: "new" });
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({ payload: { data: "new" } });
  client.disconnect();
});

it.each(["stream", "binary", "control"])("keeps both channels when a list times out after recent %s activity", async (activity) => {
  const pair = await connectedPair("uplink", activity === "binary");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const event = vi.fn();
  pair.client.onEvent(event);
  const list = expect(pair.client.request("list")).rejects.toMatchObject({ code: "ETIMEDOUT" });
  await vi.advanceTimersByTimeAsync(29_500);
  if (activity === "control") {
    const ping = pair.client.request("ping");
    pair.reply(1);
    await ping;
  } else {
    pair.output();
    expect(event).toHaveBeenCalledWith(expect.objectContaining({ data: "private output" }));
  }
  await vi.advanceTimersByTimeAsync(6_500);
  await list;
  expect(pair.requests.map(({ type }) => type)).toEqual(activity === "control" ? ["list", "ping"] : ["list"]);
  expect(pair.disconnected).not.toHaveBeenCalled();
  expect(pair.sockets.every((socket) => !socket.destroyed)).toBe(true);
  expect(warn).toHaveBeenCalledExactlyOnceWith("[daemon] RPC timed out", {
    route: "uplink", type: "list", timeoutMs: 30_000, timeoutPolicy: "verify-transport", recentActivity: true,
  });
  pair.client.disconnect();
});

it.each(["direct", "uplink"] as const)("keeps %s processInfo and diagnostic timeouts request-only, even when idle", async (route) => {
  const pair = await connectedPair(route);
  const info = expect(pair.client.request("processInfo", { id: "private-id" })).rejects.toMatchObject({ code: "ETIMEDOUT" });
  const ping = expect(pair.client.request("ping", undefined, {
    timeoutMs: 2_000, timeoutPolicy: "request-only",
  })).rejects.toMatchObject({ code: "ETIMEDOUT" });
  await vi.advanceTimersByTimeAsync(40_000);
  await Promise.all([info, ping]);
  expect(pair.requests.map(({ type }) => type)).toEqual(["processInfo", "ping"]);
  expect(pair.disconnected).not.toHaveBeenCalled();
  expect(pair.client.connected).toBe(true);
  pair.client.disconnect();
});

it.each(["ping", "late list", "stream", "partial snapshot"])("shares one verification across slow requests and accepts a %s during it", async (proof) => {
  const pair = await connectedPair("uplink");
  const failed = [1, 2].map(() => expect(pair.client.request("list", undefined, 6_000)).rejects.toMatchObject({ code: "ETIMEDOUT" }));
  await vi.advanceTimersByTimeAsync(6_000);
  await Promise.all(failed);
  pair.client.checkHealth();
  expect(pair.requests.map(({ type }) => type)).toEqual(["list", "list", "ping"]);
  await vi.advanceTimersByTimeAsync(3_100);
  expect(pair.disconnected).not.toHaveBeenCalled();
  expect(pair.requests.map(({ type }) => type)).toEqual(["list", "list", "ping", "ping"]);
  if (proof === "stream") pair.output();
  else if (proof === "partial snapshot") pair.sockets[0].emit("data", Buffer.from('{"id":"req-1","ok":true,"payload":['));
  else pair.reply(proof === "ping" ? 3 : 0);
  await vi.advanceTimersByTimeAsync(3_000);
  expect(pair.disconnected).not.toHaveBeenCalled();
  expect(pair.sockets.every((socket) => !socket.destroyed)).toBe(true);
  expect(pair.sockets.map((socket) => socket.listenerCount("data"))).toEqual([1, 1]);
  pair.client.disconnect();
});

it("does not let a pending verification affect a replacement socket pair", async () => {
  const pair = await connectedPair("uplink");
  pair.client.checkHealth();
  await vi.advanceTimersByTimeAsync(3_100);
  pair.client.disconnect();
  await pair.client.connect();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pair.disconnected).toHaveBeenCalledOnce();
  expect(pair.sockets.map((socket) => socket.destroyed)).toEqual([true, true, false, false]);
  pair.client.disconnect();
});

it.each(["direct", "uplink"] as const)("bounds and deduplicates network checks on a silent %s route", async (route) => {
  const pair = await connectedPair(route);
  pair.client.checkHealth();
  pair.client.checkHealth();
  const attempts = route === "uplink" ? 2 : 1;
  await vi.advanceTimersByTimeAsync(attempts * 3_000 - 1);
  expect(pair.requests.map(({ type }) => type)).toEqual(Array(attempts).fill("ping"));
  expect(pair.disconnected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(pair.disconnected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stalled: true }));
  expect(pair.sockets.every((socket) => socket.destroyed)).toBe(true);
});

const pipe = String.raw`\\.\pipe\moshi-hub-fixture`;
const host = { binaryPath: "moshi-daemon.exe", fingerprint: "f".repeat(64) };

function fixture(options: Partial<DaemonClientOptions> = {}): DaemonClient {
  dir = mkdtempSync(join(tmpdir(), "moshi-hello-"));
  const tokenPath = options.tokenPath ? join(dir, options.tokenPath) : join(dir, "test-token");
  writeFileSync(tokenPath, "fake-token");
  return new DaemonClient({ socketPath: join(dir, "test.sock"), connectTimeoutMs: 500, ...options, tokenPath });
}

it("tears down a blackholed control/stream pair, rejects its peers, and preserves ETIMEDOUT", async () => {
  const client = fixture();
  const sockets: Socket[] = [];
  openSocket.mockImplementation(() => {
    const socket = new Socket((data) => {
      if (JSON.parse(data).type === "hello") queueMicrotask(() => {
        socket.emit("data", Buffer.from('{"type":"hello","ok":true,"daemon":{"pid":1,"launchNonce":"n"}}\n'));
      });
    });
    sockets.push(socket);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const disconnected = vi.fn();
  client.onDisconnected(disconnected);
  await client.connect();
  const controller = new AbortController();
  const cancelled = client.request("list", undefined, 500, controller.signal);
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
  expect(client.connected).toBe(true);
  const peer = expect(client.request("list")).rejects.toMatchObject({ retryable: true });
  await expect(client.request("ping", undefined, 10)).rejects.toMatchObject({ code: "ETIMEDOUT" });
  await peer;
  expect(client.connected).toBe(false);
  expect(sockets).toHaveLength(2);
  expect(sockets.every((socket) => socket.destroyed)).toBe(true);
  expect(disconnected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stalled: true }));
});

it.each(["control", "stream"])("rejects a closed %s forward during hello without an unhandled socket error", async (closedRole) => {
  const client = fixture();
  let unhandled: unknown;
  openSocket.mockImplementation(() => {
    const socket = new Socket((data) => queueMicrotask(() => {
      if (JSON.parse(data).role === closedRole) {
        try { socket.emit("error", new Error("write EPIPE")); }
        catch (error) { unhandled = error; }
        socket.destroy();
      } else {
        socket.emit("data", Buffer.from('{"type":"hello","ok":true,"daemon":{"pid":1,"launchNonce":"test"}}\n'));
      }
    }));
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  await expect(client.connect()).rejects.toMatchObject({ retryable: true });
  expect(unhandled).toBeUndefined();
  expect(client.connected).toBe(false);
});

it.each(["control closed", "client disconnected"])("rejects the pair when %s while the stream socket is joining", async (reason) => {
  const client = fixture();
  let control: Socket;
  openSocket.mockImplementation(() => {
    const socket = new Socket((data) => queueMicrotask(() => {
      if (JSON.parse(data).role === "control") control = socket;
      else if (reason === "control closed") control.destroy();
      else client.disconnect();
      socket.emit("data", Buffer.from('{"type":"hello","ok":true,"daemon":{"pid":1,"launchNonce":"test"}}\n'));
    }));
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  await expect(client.connect()).rejects.toMatchObject({ retryable: true });
  expect(client.connected).toBe(false);
});

it("verifies both Windows handles before sending their hello tokens", async () => {
  vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "");
  const client = fixture({ socketPath: pipe, windowsRustHost: async () => host });
  const trace: string[] = [];
  const sockets: Socket[] = [];
  verifyPipe.mockImplementation(async (selectedHost, selectedPipe, timeout) => {
    expect([selectedHost, selectedPipe, timeout]).toEqual([host, pipe, 500]);
    const role = sockets.length === 0 ? "control" : "stream";
    const socket = new Socket((data) => {
      const hello = JSON.parse(data);
      expect(hello).toMatchObject({ role, token: "fake-token" });
      trace.push(`hello:${role}`);
      queueMicrotask(() => socket.emit("data", Buffer.from(JSON.stringify({
        type: "hello", ok: true, daemon: { pid: 1, launchNonce: "test" },
        capabilities: role === "stream" ? [BINARY_STREAM_CAPABILITY] : [],
      }) + "\n")));
    });
    sockets.push(socket);
    await Promise.resolve();
    trace.push(`verified:${role}`);
    return socket;
  });

  await client.connect();
  expect(trace).toEqual(["verified:control", "hello:control", "verified:stream", "hello:stream"]);
  expect(client.binaryStream).toBe(true);
  expect(openSocket).not.toHaveBeenCalled();
  sockets[1].destroy();
  await vi.waitFor(() => expect(sockets[0].destroyed).toBe(true));
  expect(client.connected).toBe(false);
});

it.each(["control", "stream"])("fails closed when Windows %s verification rejects the pipe", async (role) => {
  const client = fixture({ socketPath: pipe, windowsRustHost: async () => host });
  const control = new Socket(vi.fn(() => queueMicrotask(() => control.emit("data",
    Buffer.from('{"type":"hello","ok":true,"daemon":{"pid":1,"launchNonce":"test"}}\n')))));
  if (role === "stream") verifyPipe.mockResolvedValueOnce(control);
  verifyPipe.mockRejectedValueOnce(new Error("owner SID mismatch"));

  await expect(client.connect()).rejects.toThrow("owner SID mismatch");
  expect(openSocket).not.toHaveBeenCalled();
  expect(control.write).toHaveBeenCalledTimes(role === "stream" ? 1 : 0);
  expect(control.destroyed).toBe(role === "stream");
  expect(client.connected).toBe(false);
});

it("refuses a local Rust pipe without a verifier in both Electron and the Node control client", async () => {
  vi.stubEnv("MOSHI_DAEMON_WINDOWS_BRIDGE", undefined);
  vi.stubEnv("MOSHI_DAEMON_WINDOWS_BRIDGE_SHA256", undefined);
  const tokenPath = "moshi-v1-0.9.5+rust.local.1.token";
  await expect(fixture({ socketPath: pipe, tokenPath }).connect()).rejects.toThrow("verified pipe connector");
  await expect(openControl(pipe, "fake-token", { tokenPath })).rejects.toThrow("verified pipe connector");
  expect(openSocket).not.toHaveBeenCalled();
  expect(verifyPipe).not.toHaveBeenCalled();
});
