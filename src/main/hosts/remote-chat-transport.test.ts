import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { RemoteProcessSpawner } from "../providers/ccmux/ssh-runner";
import { FakeChild } from "../structured-chat/structured-chat-test-support";
import { hostSyncFixture, testHome } from "./host-sync-test-support";
import { RemoteChatTransport } from "./remote-chat-transport";

const host = hostSyncFixture().snapshot.hosts[0].host;
const ping = { version: "1", nodeVersion: "v22.5.0" };
afterEach(() => vi.useRealTimers());

function setup() {
  const children: FakeChild[] = [];
  const routes: AbortController[] = [];
  const reportStall = vi.fn();
  const spawnStream = vi.fn<RemoteProcessSpawner["spawnStream"]>(async (_, argv, options) => {
    const lease = new AbortController();
    routes.push(lease);
    options?.onRoute?.({
      route: routes.length < 3 ? "direct" : "uplink", generation: routes.length, signal: lease.signal, reportStall,
    });
    const child = new FakeChild(argv[0], argv.slice(1));
    children.push(child);
    child.stdout.write("SSH login banner\n");
    child.onFrame = ({ id, method }) => {
      if (method === "ping" || method === "subscribe") {
        child.send({ id, ok: true, result: method === "ping" ? ping : { ok: true } });
      }
    };
    return child.asChild();
  });
  const transport = new RemoteChatTransport({ spawnStream });
  onTestFinished(() => transport.close());
  return { children, routes, reportStall, spawnStream, transport };
}

describe("RemoteChatTransport", () => {
  it("coalesces probes, expires cached capabilities and invalidates a changed target", async () => {
    vi.useFakeTimers();
    const { transport, spawnStream, children } = setup();
    expect(await Promise.all([transport.probeHost(host), transport.probeHost(host)])).toEqual([
      { available: true, ...ping }, { available: true, ...ping },
    ]);
    expect(children[0].received).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_001);
    await transport.probeHost(host);
    expect(children[0].received).toHaveLength(2);
    await transport.probeHost({ ...host, address: "new.test" });
    expect(children[0].stdin.writableEnded).toBe(true);
    transport.invalidate(host.id);
    await transport.probeHost(host);
    expect(spawnStream).toHaveBeenCalledTimes(3);
    expect(await transport.probeHost({ ...host, id: "local" })).toEqual({ available: false });
  });

  it("multiplexes responses by ID and never puts chat payloads in the SSH command line", async () => {
    const { transport, spawnStream, children } = setup();
    await transport.probeHost(host);
    const rpc = children[0];
    const a = transport.call(host.id, "send", { text: "private content" });
    const b = transport.call(host.id, "list");
    const send = await rpc.next((entry) => entry.method === "send");
    const list = await rpc.next((entry) => entry.method === "list");
    const line = Buffer.from(JSON.stringify({ id: list.id, ok: true, result: { chats: ["中文"] } }) + "\n");
    const split = line.indexOf("中") + 1;
    rpc.stdout.write(line.subarray(0, split));
    rpc.stdout.write(line.subarray(split));
    expect(await b).toEqual({ chats: ["中文"] });
    rpc.send({ id: send.id, ok: false, error: { code: "conflict", message: "busy" } });
    await expect(a).rejects.toMatchObject({ code: "conflict", message: "busy" });
    expect(spawnStream).toHaveBeenCalledOnce();
    expect(rpc.args.join(" ")).not.toMatch(/private content|moshi_chat_watchdog|kill\b/);
    expect(rpc.args.join(" ")).toContain('detached: true, stdio: "ignore"');
    expect(rpc.args.join(" ")).toContain("chat-host/chat-host.sock");
  });

  it("resubscribes on a new lease with backoff and only ends client streams on quit", async () => {
    vi.useFakeTimers();
    const { transport, children, routes } = setup();
    await transport.probeHost(host);
    const listener = vi.fn(), reconnected = vi.fn();
    const off = transport.subscribe(host.id, listener, reconnected);
    await vi.advanceTimersByTimeAsync(0);
    const event = { event: "chat.summary", data: { title: "聊天" } };
    children[1].send({ event: "other", data: {} });
    children[1].send({ event: "chat.patch", data: { chatId: "bad", version: 1 } });
    children[1].send(event);
    expect(listener).toHaveBeenCalledExactlyOnceWith(event);
    routes[1].abort();
    children[1].send(event);
    await vi.advanceTimersByTimeAsync(499);
    expect(children).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(children[2].received).toMatchObject([{ method: "subscribe" }]);
    expect(reconnected).toHaveBeenCalledOnce();
    children[2].send(event);
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    transport.close();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(children).toHaveLength(3);
    for (const child of children) {
      expect(child.stdin.writableEnded).toBe(true);
      expect(child.signals).toEqual([]);
      expect(child.received.every(({ method }) => ["ping", "subscribe"].includes(method))).toBe(true);
    }
    await expect(transport.call(host.id, "list")).rejects.toThrow("disconnected");
  });

  it("rejects outstanding writes on connection loss without replay, even after reconnect", async () => {
    const { transport, children } = setup();
    await transport.probeHost(host);
    const result = transport.call(host.id, "create", { agent: "codex" });
    await children[0].next((frame) => frame.method === "create");
    children[0].exit(255);
    await expect(result).rejects.toThrow("disconnected");
    expect(await transport.probeHost(host)).toEqual({ available: true, ...ping });
    expect(children[1].received.map((frame) => frame.method)).toEqual(["ping"]);
  });

  it("starts one detached daemon on a cold socket, retries the socket, and exits only the bridge on EOF", async () => {
    vi.useFakeTimers();
    const { transport, children } = setup();
    await transport.probeHost(host);
    const sockets: PassThrough[] = [];
    const connect = vi.fn(() => {
      const socket = new PassThrough();
      sockets.push(socket);
      return socket;
    });
    const daemon = { on: vi.fn(), unref: vi.fn(), kill: vi.fn() };
    const launch = vi.fn(() => daemon);
    const proc = {
      env: { HOME: "/fake" }, versions: { node: "22.5.0" }, version: "v22.5.0", execPath: "/bin/node",
      stdin: new PassThrough(), stdout: new PassThrough(), exit: vi.fn(),
    };
    runInNewContext(children[0].args.at(-1)!, {
      process: proc, Date, setTimeout,
      require: (name: string) => ({
        "node:net": { connect }, "node:child_process": { spawn: launch }, "node:fs": { existsSync: () => true },
      })[name],
    });
    for (const code of ["ENOENT", "ECONNREFUSED"]) {
      sockets.at(-1)!.emit("error", Object.assign(new Error(), { code }));
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(launch).toHaveBeenCalledExactlyOnceWith("/bin/node", ["--experimental-sqlite", "/fake/.moshi/bin/elo-chat-host.mjs"],
      { detached: true, stdio: "ignore", cwd: "/fake" });
    expect(daemon.unref).toHaveBeenCalledOnce();
    expect(connect).toHaveBeenLastCalledWith("/fake/.moshi/chat-host/chat-host.sock");
    sockets.at(-1)!.emit("connect");
    expect(JSON.parse(proc.stdout.read().toString())).toEqual({ bridgeReady: true, nodeVersion: proc.version });
    proc.stdin.end();
    await vi.advanceTimersByTimeAsync(100);
    expect(proc.exit).toHaveBeenCalled();
    expect(daemon.kill).not.toHaveBeenCalled();
  });

  it("bounds a stalled probe and retries only after invalidation", async () => {
    vi.useFakeTimers();
    const { transport, spawnStream } = setup();
    spawnStream.mockImplementationOnce(async () => new FakeChild().asChild());
    const probe = transport.probeHost(host);
    await vi.advanceTimersByTimeAsync(12_000);
    expect(await probe).toMatchObject({ available: false, reason: "Chat host timed out" });
    expect(await transport.probeHost(host)).toEqual(await probe);
    expect(spawnStream).toHaveBeenCalledOnce();
    transport.invalidate(host.id);
    expect(await transport.probeHost(host)).toMatchObject({ available: true });
  });

  it.skipIf(process.platform === "win32")("executes the SSH bridge in an empty HOME and cleanly detects an undeployed host", async () => {
    const home = await testHome();
    const transport = new RemoteChatTransport({
      spawnStream: async (_, argv) => spawn(argv[0], argv.slice(1), { cwd: home, env: { HOME: home, PATH: process.env.PATH } }),
    });
    onTestFinished(() => transport.close());
    expect(await transport.probeHost(host)).toMatchObject({
      available: false, nodeVersion: process.version, reason: "elo-chat-host.mjs is not installed",
    });
  });
});
