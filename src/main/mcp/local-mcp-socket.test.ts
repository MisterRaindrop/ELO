import { once } from "node:events";
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveDaemonSocketPath } from "../../daemon/endpoint/daemon-socket-endpoint-path";
import { MCP_BRIDGE_MAX_FRAME_BYTES, type McpBridgeClientFrame, type McpBridgeServerFrame } from "../../shared/mcp/mcp-bridge-protocol";
import { LocalMcpSocket, type LocalMcpSocketOptions } from "./local-mcp-socket";

const v = 1;

describe.skipIf(process.platform === "win32")("LocalMcpSocket", () => {
  const roots: string[] = [];
  const servers: LocalMcpSocket[] = [];
  const sockets: Socket[] = [];

  function fixture(overrides: Partial<LocalMcpSocketOptions> = {}) {
    const root = mkdtempSync(join(tmpdir(), "mcp-local-"));
    roots.push(root);
    const runtimeDir = overrides.runtimeDir ?? join(root, "runtime");
    const options = { runtimeDir, profile: "dev", macLabel: "测试 Mac", listTools: () => [{ name: "lookup" }],
      handleJsonRpc: vi.fn((payload) => payload), ...overrides };
    const bridge = new LocalMcpSocket(options);
    servers.push(bridge);
    return { bridge, options, root, socketPath: resolveDaemonSocketPath(runtimeDir, "mcp-local.sock") };
  }

  function client(path: string) {
    const socket = createConnection(path);
    socket.on("error", () => {});
    sockets.push(socket);
    const frames: McpBridgeServerFrame[] = [];
    createInterface({ input: socket }).on("error", () => {}).on("line", (line) => frames.push(JSON.parse(line)));
    return {
      socket, frames,
      send: (frame: McpBridgeClientFrame) => socket.write(`${JSON.stringify(frame)}\n`),
      frame: (index: number) => vi.waitFor(() => {
        expect(frames.length).toBeGreaterThan(index);
        return frames[index];
      }),
    };
  }

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    await Promise.all(servers.splice(0).map((bridge) => bridge.stop()));
    for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true });
    vi.unstubAllEnvs();
  });

  it("publishes a 0700/0600 socket, handles RPC and broadcasts to every subscriber", async () => {
    let tools = [{ name: "lookup" }];
    const handleJsonRpc = vi.fn((payload: unknown) => {
      if (payload === "notify") return undefined;
      if (payload === "fail") throw new Error("handler failed");
      if (payload === "too large") return "雪".repeat(MCP_BRIDGE_MAX_FRAME_BYTES / 2);
      return { result: payload };
    });
    const { bridge, socketPath } = fixture({ listTools: async () => tools, handleJsonRpc });
    await bridge.start();
    expect(bridge.status()).toEqual({ ready: true, socketPath });
    expect(lstatSync(dirname(socketPath)).mode & 0o777).toBe(0o700);
    expect(lstatSync(socketPath).mode & 0o777).toBe(0o600);

    const primary = client(socketPath);
    const secondary = client(socketPath);
    const idle = client(socketPath);
    primary.send({ v, kind: "subscribe", profile: "dev" });
    secondary.send({ v, kind: "subscribe" });
    const ready = { v, kind: "ready", profile: "dev", macLabel: "测试 Mac", tools };
    expect(await primary.frame(0)).toEqual(ready);
    expect(await secondary.frame(0)).toEqual(ready);
    const rpc = Buffer.from(`${JSON.stringify({ v, kind: "rpc", id: "1", payload: "雪" })}\n`);
    const split = rpc.indexOf(Buffer.from("雪")) + 1;
    primary.socket.write(rpc.subarray(0, split));
    primary.socket.write(rpc.subarray(split));
    expect(await primary.frame(1)).toEqual({ v, kind: "rpc_result", id: "1", payload: { result: "雪" } });
    expect(handleJsonRpc).toHaveBeenCalledWith("雪", expect.any(AbortSignal));

    primary.send({ v, kind: "rpc", id: "2", payload: "notify" });
    expect(await primary.frame(2)).toEqual({ v, kind: "rpc_result", id: "2", payload: null });
    primary.send({ v, kind: "rpc", id: "3", payload: "fail" });
    expect(await primary.frame(3)).toMatchObject({ kind: "rpc_error", id: "3", code: "internal_error", message: "handler failed" });
    primary.send({ v, kind: "rpc", id: "4", payload: "too large" });
    expect(await primary.frame(4)).toMatchObject({ kind: "rpc_error", id: "4", code: "payload_too_large" });

    tools = [{ name: "write" }];
    await bridge.notifyToolsChanged();
    expect(await primary.frame(5)).toEqual({ v, kind: "tools_changed", tools });
    expect(await secondary.frame(1)).toEqual({ v, kind: "tools_changed", tools });
    expect(idle.frames).toEqual([]);
  });

  it("aborts only the matching request on cancellation and aborts remaining work on disconnect", async () => {
    const signals = new Map<unknown, AbortSignal>();
    const { bridge, socketPath } = fixture({ handleJsonRpc: (payload, signal) => {
      signals.set(payload, signal);
      return new Promise<string>((done) => signal.addEventListener("abort", () => done("late"), { once: true }));
    } });
    await bridge.start();
    const first = client(socketPath);
    const second = client(socketPath);
    first.send({ v, kind: "rpc", id: "same", payload: "first" });
    first.send({ v, kind: "rpc", id: "remaining", payload: "remaining" });
    second.send({ v, kind: "rpc", id: "same", payload: "second" });
    await vi.waitFor(() => expect(signals.size).toBe(3));

    first.send({ v, kind: "cancel", id: "same" });
    expect(await first.frame(0)).toMatchObject({ kind: "rpc_error", id: "same", code: "cancelled" });
    expect(signals.get("first")?.aborted).toBe(true);
    expect(signals.get("second")?.aborted).toBe(false);
    first.socket.destroy();
    await vi.waitFor(() => expect(signals.get("remaining")?.aborted).toBe(true));
    expect(signals.get("second")?.aborted).toBe(false);
    expect(first.frames).toHaveLength(1);
    await bridge.stop();
    expect(signals.get("second")?.aborted).toBe(true);
  });

  it("rejects a peer with a mismatched UID before dispatching work", async () => {
    const verifyPeerUid = vi.fn(() => false);
    const { bridge, options, socketPath } = fixture({ verifyPeerUid });
    await bridge.start();
    const peer = client(socketPath);
    const closed = new Promise<void>((done) => peer.socket.once("close", () => done()));
    peer.send({ v, kind: "rpc", id: "1", payload: "must not reach the handler" });
    await closed;
    expect(verifyPeerUid).toHaveBeenCalledWith(expect.anything());
    expect(options.handleJsonRpc).not.toHaveBeenCalled();
    expect(peer.frames).toEqual([]);
  });

  it("closes on oversized input, including a line above the byte limit before its newline", async () => {
    const { bridge, options, socketPath } = fixture();
    await bridge.start();
    const peer = client(socketPath);
    const closed = new Promise<void>((done) => peer.socket.once("close", () => done()));
    peer.socket.write("雪".repeat(Math.floor(MCP_BRIDGE_MAX_FRAME_BYTES / 3) + 1));
    await closed;
    expect(options.handleJsonRpc).not.toHaveBeenCalled();
  });

  it("replaces a dead socket but preserves a live listener and regular files", async () => {
    const { options, root } = fixture();
    // Use the same short directory for both names even when macOS TMPDIR is long.
    const socketPath = resolveDaemonSocketPath(root, "mcp-local.sock");
    const bind = join(dirname(socketPath), "old.sock");
    const stale = createServer();
    const bound = once(stale, "listening");
    stale.listen(bind);
    await bound;
    linkSync(bind, socketPath);
    await new Promise<void>((done) => stale.close(() => done()));

    const first = new LocalMcpSocket({ ...options, runtimeDir: root });
    const second = new LocalMcpSocket({ ...options, runtimeDir: root });
    servers.push(first, second);
    await first.start();
    expect(first.status().ready).toBe(true);
    const inode = lstatSync(socketPath).ino;
    await second.start();
    expect(second.status()).toMatchObject({ ready: false, error: expect.stringContaining("already in use") });
    expect(lstatSync(socketPath).ino).toBe(inode);
    const peer = client(socketPath);
    peer.send({ v, kind: "subscribe" });
    expect(await peer.frame(0)).toMatchObject({ kind: "ready" });
    await first.stop();
    expect(lstatSync(socketPath, { throwIfNoEntry: false })).toBeUndefined();

    writeFileSync(socketPath, "keep this entry");
    await second.start();
    expect(second.status().ready).toBe(false);
    expect(lstatSync(socketPath).isFile()).toBe(true);
  });

  it("uses a shortened socket path and refuses a directory accessible to other users", async () => {
    const { root, options } = fixture();
    vi.stubEnv("TMPDIR", root);
    const runtimeDir = join(root, "long".repeat(40));
    const bridge = new LocalMcpSocket({ ...options, runtimeDir });
    servers.push(bridge);
    await bridge.start();
    const socketPath = resolveDaemonSocketPath(runtimeDir, "mcp-local.sock");
    expect(bridge.status()).toEqual({ ready: true, socketPath });
    expect(socketPath).not.toContain(runtimeDir);
    expect(Buffer.byteLength(socketPath)).toBeLessThanOrEqual(process.platform === "darwin" ? 103 : 107);

    const insecure = new LocalMcpSocket({ ...options, runtimeDir: root });
    servers.push(insecure);
    chmodSync(root, 0o755);
    await insecure.start();
    expect(insecure.status()).toMatchObject({ ready: false, error: expect.stringContaining("not a private directory") });
  });
});
