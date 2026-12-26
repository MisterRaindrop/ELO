import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { BINARY_STREAM_CAPABILITY } from "../../daemon/protocol/daemon-protocol";
import { openControl } from "../../daemon/endpoint/daemon-control-client";
import { DaemonClient, type DaemonClientOptions } from "./daemon-client";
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

async function connectedPair(route: "uplink" | "direct", binary = false) {
  vi.useFakeTimers();
  vi.stubEnv("MOSHI_DISABLE_BINARY_STREAM_V2", "");
  const client = fixture({ transport: { route, generation: 1, reportStall: vi.fn() } });
  const sockets: Socket[] = [];
  const requests: { type: string; id: string }[] = [];
  openSocket.mockImplementation(() => {
    const socket = new Socket((data) => {
      const request = JSON.parse(data);
      if (request.type !== "hello") {
        requests.push(request);
        return;
      }
      queueMicrotask(() => socket.emit("data", Buffer.from(JSON.stringify({
        type: "hello", ok: true, daemon: { pid: 1, launchNonce: "test" },
        capabilities: binary ? [BINARY_STREAM_CAPABILITY] : [],
      }) + "\n")));
    });
    sockets.push(socket);
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const disconnected = vi.fn();
  client.onDisconnected(disconnected);
  await client.connect();
  const reply = (index: number) => sockets[0].emit("data",
    Buffer.from(JSON.stringify({ id: requests[index].id, ok: true, payload: {} }) + "\n"));
  const output = () => sockets[1].emit("data", binary
    ? encodeStreamFrame({ kind: StreamKind.DATA, sessionId: "id", seq: 1n, payload: Buffer.from("private output") })
    : Buffer.from('{"type":"event","event":"data","sessionId":"id","data":"private output"}\n'));
  return { client, sockets, requests, reply, output, disconnected };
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
