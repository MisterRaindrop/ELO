import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LocalMcpSocket } from "../main/mcp/local-mcp-socket";
import { MCP_BRIDGE_MAX_FRAME_BYTES, type McpBridgeClientFrame, type McpBridgeServerFrame, type McpProxyDescriptor } from "../shared/mcp/mcp-bridge-protocol";
import { resolveDaemonSocketPath } from "./endpoint/daemon-socket-endpoint-path";
import { createMcpStdioSession, parseMcpStdioArgs, type McpStdioSessionOptions } from "./mcp-stdio";

type Message = { jsonrpc: string; id?: string | number | null; result?: unknown; error?: unknown; method?: string };
const listChanged = { jsonrpc: "2.0", method: "notifications/tools/list_changed" };
const v = 1;

describe.skipIf(process.platform === "win32")("MCP stdio session", () => {
  const cleanups: (() => void | Promise<void>)[] = [];

  function fixture(overrides: Partial<McpStdioSessionOptions> = {}) {
    const root = mkdtempSync(join(tmpdir(), "mcp-stdio-"));
    const runtimeDir = join(root, "runtime");
    const socketPath = resolveDaemonSocketPath(runtimeDir, "mcp-local.sock");
    const cachePath = join(root, "tools.json");
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    let err = "";
    stdout.setEncoding("utf8").on("data", (chunk: string) => { out += chunk; });
    stderr.setEncoding("utf8").on("data", (chunk: string) => { err += chunk; });
    const options = { socketPath, cachePath, profile: "dev", mode: "local" as const, stdin, stdout, stderr, ...overrides };
    let session: ReturnType<typeof createMcpStdioSession> | undefined;
    const messages = (): Message[] => out.split("\n").slice(0, -1).map((line) => {
      expect(line).toMatch(/^\{/);
      const message: Message = JSON.parse(line);
      expect(message.jsonrpc).toBe("2.0");
      return message;
    });
    cleanups.push(() => {
      session?.stop();
      rmSync(root, { force: true, recursive: true });
      expect(out === "" || out.endsWith("\n")).toBe(true);
      messages();
    });
    return {
      runtimeDir, cachePath, stdin, socketPath, options, messages, stderr: () => err,
      start: () => (session = createMcpStdioSession(options)),
      send: (message: object) => stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`),
      reply: (id: Message["id"]) => vi.waitFor(() => {
        const reply = messages().find((message) => message.id === id);
        expect(reply).toBeDefined();
        return reply!;
      }),
      changes: () => messages().filter((message) => message.method === listChanged.method),
    };
  }

  function mockUpstream() {
    const outbound = new PassThrough();
    const inbound = new PassThrough();
    const frames: McpBridgeClientFrame[] = [];
    outbound.setEncoding("utf8").on("data", (chunk: string) => {
      for (const line of chunk.trimEnd().split("\n")) frames.push(JSON.parse(line));
    });
    const connect = vi.fn(() => {
      const transport = Duplex.from({ readable: inbound, writable: outbound });
      queueMicrotask(() => transport.emit("connect"));
      return transport;
    });
    const reply = (frame: McpBridgeServerFrame) => inbound.write(`${JSON.stringify(frame)}\n`);
    return { connect, frames, reply };
  }

  function proxyFixture() {
    const connect = vi.fn((socketPath: string) => createConnection({ path: socketPath }));
    const client = fixture({ socketPath: undefined, mode: "remote", connect });
    const proxyDir = join(client.runtimeDir, "mcp-proxies");
    client.options.proxyDir = proxyDir;
    mkdirSync(proxyDir, { recursive: true, mode: 0o700 });
    const descriptor = (id: string, socketPath: string, registeredAtMs: number, profile = "dev") => {
      const descriptor: McpProxyDescriptor = { version: v, pid: process.pid, launchNonce: id, socketPath, registeredAtMs, macLabel: id, profile };
      writeFileSync(join(proxyDir, `${id}.json`), JSON.stringify(descriptor), { mode: 0o600 });
    };
    async function proxy(id: string, registeredAtMs: number) {
      const runtimeDir = join(client.runtimeDir, id);
      const bridge = new LocalMcpSocket({
        runtimeDir, profile: "dev", listTools: () => [{ name: id }],
        handleJsonRpc(payload) { return { jsonrpc: "2.0", id: (payload as Message).id, result: id }; },
      });
      cleanups.push(() => bridge.stop());
      await bridge.start();
      const socketPath = bridge.status().socketPath!;
      expect(bridge.status().ready).toBe(true);
      descriptor(id, socketPath, registeredAtMs);
      return { bridge, socketPath };
    }
    async function initialize() {
      client.start();
      client.send({ id: "init", method: "initialize" });
      await vi.waitFor(() => expect(client.changes()).toEqual([listChanged]));
    }
    return { ...client, connect, descriptor, proxy, initialize };
  }

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  });

  it("starts offline, recovers automatically, forwards tools/call and cancellation, and stays alive across disconnects", async () => {
    const client = fixture();
    const session = client.start();
    client.send({ id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } });
    client.send({ method: "notifications/initialized" });
    client.send({ id: 2, method: "tools/list" });
    client.send({ id: 3, method: "tools/call", params: { name: "lookup" } });
    client.send({ id: 4, method: "custom/offline" });
    expect(await client.reply(1)).toEqual({ jsonrpc: "2.0", id: 1, result: {
      protocolVersion: "2025-03-26", serverInfo: { name: "moshi", version: "1.0.0" },
      capabilities: { tools: { listChanged: true } },
    } });
    expect((await client.reply(2)).result).toEqual({ tools: [] });
    expect((await client.reply(3)).result).toEqual({ isError: true, content: [{ type: "text", text: "ELO is closed or disconnected. Open ELO and try again. You can keep your current agent running." }] });
    expect((await client.reply(4)).error).toMatchObject({ code: -32001 });
    expect(client.messages()).toHaveLength(4);

    let tools = [{ name: "lookup" }];
    const signals = new Map<string, AbortSignal>();
    const successfulCall = { content: [{ type: "text", text: "在线结果" }] };
    const bridge = new LocalMcpSocket({ runtimeDir: client.runtimeDir, profile: "dev", listTools: () => tools,
      handleJsonRpc(payload, upstreamSignal) {
        const request = payload as { id: number; method: string; params?: { name: string } };
        if (request.params?.name === "slow" || request.params?.name === "disconnect") {
          signals.set(request.params.name, upstreamSignal);
          return new Promise((done) => upstreamSignal.addEventListener("abort", () => done({ jsonrpc: "2.0", id: request.id, result: successfulCall }), { once: true }));
        }
        const response = request.method === "tools/list" ? { tools: [{ name: "live" }] } : successfulCall;
        return { jsonrpc: "2.0", id: request.id, result: response };
      },
    });
    cleanups.push(() => bridge.stop());
    await bridge.start();
    await vi.waitFor(() => expect(client.changes()).toEqual([listChanged]), { timeout: 2_000 });
    expect(JSON.parse(readFileSync(client.cachePath, "utf8"))).toEqual({ tools, profile: "dev", mode: "local" });
    expect(statSync(client.cachePath).mode & 0o777).toBe(0o600);

    client.send({ id: 5, method: "tools/call", params: { name: "lookup" } });
    expect((await client.reply(5)).result).toEqual(successfulCall);
    client.send({ id: 6, method: "tools/list" });
    expect((await client.reply(6)).result).toEqual({ tools: [{ name: "live" }] });
    expect(JSON.parse(readFileSync(client.cachePath, "utf8")).tools).toEqual([{ name: "live" }]);

    client.send({ id: 7, method: "tools/call", params: { name: "slow" } });
    await vi.waitFor(() => expect(signals.get("slow")?.aborted).toBe(false));
    client.send({ method: "notifications/cancelled", params: { requestId: 7 } });
    await vi.waitFor(() => expect(signals.get("slow")?.aborted).toBe(true));
    client.send({ id: 7, method: "ping" });
    expect(await client.reply(7)).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect(client.messages().filter((message) => message.id === 7)).toHaveLength(1);

    tools = [{ name: "changed" }];
    await bridge.notifyToolsChanged();
    await vi.waitFor(() => expect(client.changes()).toEqual([listChanged, listChanged]));
    client.send({ id: 8, method: "tools/call", params: { name: "disconnect" } });
    await vi.waitFor(() => expect(signals.get("disconnect")?.aborted).toBe(false));
    await bridge.stop();
    expect((await client.reply(8)).result).toMatchObject({ isError: true });
    expect(signals.get("disconnect")?.aborted).toBe(true);
    client.send({ id: 9, method: "tools/list" });
    expect((await client.reply(9)).result).toEqual({ tools });
    await bridge.start();
    await vi.waitFor(() => expect(client.changes()).toEqual([listChanged, listChanged, listChanged]), { timeout: 2_000 });
    client.stdin.end();
    await session.closed;
    expect(client.stderr()).toBe("");
  });

  it.each([
    { profile: "dev", mode: "local", tools: [{ name: "cached" }] },
    { profile: "other", mode: "local", tools: [] },
    { profile: "dev", mode: "remote", tools: [] },
  ] as const)("uses offline cache only for the matching profile and mode ($profile/$mode)", async ({ profile, mode, tools }) => {
    const client = fixture({ profile, mode });
    writeFileSync(client.cachePath, JSON.stringify({ profile: "dev", mode: "local", tools: [{ name: "cached" }] }), { mode: 0o600 });
    const session = client.start();
    client.send({ id: 1, method: "tools/list" });
    expect((await client.reply(1)).result).toEqual({ tools });
    client.stdin.destroy();
    await session.closed;
  });

  it("falls back when an online list fails, ignores duplicate snapshots, and cancels timed-out calls", async () => {
    const upstream = mockUpstream();
    const client = fixture({ connect: upstream.connect, requestTimeoutMs: 150 });
    const session = client.start();
    client.send({ id: "init", method: "initialize", params: { protocolVersion: "unknown" } });
    expect((await client.reply("init")).result).toMatchObject({ protocolVersion: "2025-06-18" });
    await vi.waitFor(() => expect(upstream.frames[0]).toEqual({ v, kind: "subscribe", profile: "dev" }));
    const tools = [{ name: "cache" }];
    upstream.reply({ v, kind: "ready", profile: "dev", tools });
    upstream.reply({ v, kind: "tools_changed", tools });
    await vi.waitFor(() => expect(client.changes()).toEqual([listChanged]));

    client.send({ id: "list", method: "tools/list" });
    const listFrame = await vi.waitFor(() => {
      expect(upstream.frames[1]?.kind).toBe("rpc");
      return upstream.frames[1] as Extract<McpBridgeClientFrame, { kind: "rpc" }>;
    }, { interval: 5 });
    upstream.reply({ v, kind: "rpc_error", id: listFrame.id, code: "internal_error", message: "list unavailable" });
    expect((await client.reply("list")).result).toEqual({ tools });
    client.send({ id: "call", method: "tools/call" });
    expect((await client.reply("call")).result).toEqual({ isError: true, content: [{ type: "text", text: expect.stringContaining("timed out") }] });
    expect(upstream.frames[3]).toEqual({ v, kind: "cancel", id: expect.any(String) });
    expect(client.changes()).toEqual([listChanged]);
    client.stdin.end();
    await session.closed;
  });

  it("reports denied tool access in English without changing the JSON-RPC error code", async () => {
    const upstream = mockUpstream();
    const client = fixture({ connect: upstream.connect });
    const session = client.start();
    client.send({ id: "init", method: "initialize" });
    await client.reply("init");
    await vi.waitFor(() => expect(upstream.frames[0]?.kind).toBe("subscribe"));
    upstream.reply({ v, kind: "ready", profile: "dev", tools: [] });
    await vi.waitFor(() => expect(client.changes()).toEqual([listChanged]));
    const message = "ELO has not authorized this tool, or access has been disabled.";
    for (const [index, method] of ["tools/call", "custom/request"].entries()) {
      client.send({ id: index, method });
      const frame = await vi.waitFor(() => {
        const frame = upstream.frames[index + 1];
        expect(frame?.kind).toBe("rpc");
        return frame as Extract<McpBridgeClientFrame, { kind: "rpc" }>;
      });
      upstream.reply({ v, kind: "rpc_error", id: frame.id, code: "unauthorized", message: "denied upstream" });
      const result = method === "tools/call"
        ? { result: { isError: true, content: [{ type: "text", text: message }] } }
        : { error: { code: -32603, message } };
      expect(await client.reply(index)).toEqual({ jsonrpc: "2.0", id: index, ...result });
    }
    client.stdin.end();
    await session.closed;
  });

  it("returns valid JSON-RPC for malformed input and skips unsafe cache files", async () => {
    const client = fixture();
    writeFileSync(client.cachePath, JSON.stringify({ profile: "dev", mode: "local", tools: [{ name: "unsafe" }] }));
    chmodSync(client.cachePath, 0o644);
    const session = client.start();
    client.stdin.write("bad JSON\n[]\n");
    client.stdin.write(`${"x".repeat(MCP_BRIDGE_MAX_FRAME_BYTES + 1)}\n`);
    client.send({ id: 1, method: "tools/list" });
    expect((await client.reply(1)).result).toEqual({ tools: [] });
    expect(client.messages().slice(0, 3)).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: null, error: { code: -32600 } },
      { id: null, error: { code: -32600 } },
    ]);
    client.stdin.end();
    await session.closed;
  });

  it("selects the newest live descriptor for its profile by registeredAtMs", async () => {
    const client = proxyFixture();
    const older = await client.proxy("a-older", 5);
    const newer = await client.proxy("z-newer", 10);
    client.descriptor("other-profile", older.socketPath, 20, "other");
    await client.initialize();
    expect(client.connect.mock.calls).toEqual([[newer.socketPath]]);
    client.send({ id: 1, method: "tools/call" });
    expect((await client.reply(1)).result).toBe("z-newer");
  });

  it("skips a dead socket before reaching an older live descriptor", async () => {
    const client = proxyFixture();
    const live = await client.proxy("live", 5);
    const dead = resolveDaemonSocketPath(client.runtimeDir, "missing.sock");
    client.descriptor("dead", dead, 10);
    await client.initialize();
    expect(client.connect.mock.calls).toEqual([[dead], [live.socketPath]]);
  });

  it("rescans descriptors after disconnect and switches an existing stdio session to a new proxy", async () => {
    const client = proxyFixture();
    const old = await client.proxy("old", 5);
    await client.initialize();
    const disconnected = once(client.connect.mock.results[0].value!, "close");
    await old.bridge.stop();
    await disconnected;
    client.send({ id: "offline", method: "tools/call" });
    expect((await client.reply("offline")).result).toEqual({ isError: true, content: [{ type: "text",
      text: "The ELO knowledge base is disconnected. Make sure ELO is open on your Mac and connected to this host, then try again. You can keep your current agent running." }] });
    const fresh = await client.proxy("fresh", 10);
    await vi.waitFor(() => expect(client.changes()).toEqual([listChanged, listChanged]), { timeout: 2_000 });
    expect(client.connect.mock.calls).toEqual([[old.socketPath], [fresh.socketPath]]);
    client.send({ id: "after", method: "tools/call" });
    expect((await client.reply("after")).result).toBe("fresh");
  });
});

it("parses explicit stdio flags with environment defaults", () => {
  const env = { MOSHI_MCP_SOCKET: "/tmp/test.sock", MOSHI_MCP_PROFILE: "dev", MOSHI_MCP_CACHE: "/tmp/cache", MOSHI_MCP_MODE: "remote" };
  expect(parseMcpStdioArgs([], env)).toEqual({ socketPath: "/tmp/test.sock", profile: "dev", cachePath: "/tmp/cache", mode: "remote" });
  expect(parseMcpStdioArgs(["--socket", "/tmp/override", "--profile", "prod", "--mode", "local"], env))
    .toEqual({ socketPath: "/tmp/override", profile: "prod", cachePath: "/tmp/cache", mode: "local" });
  expect(() => parseMcpStdioArgs(["--cache"], env)).toThrow("Missing value");
  expect(() => parseMcpStdioArgs(["--mode", "invalid"], env)).toThrow("mode must be local or remote");
  expect(parseMcpStdioArgs(["--proxy-dir", "/tmp/proxies", "--profile", "dev"], {}))
    .toEqual({ proxyDir: "/tmp/proxies", profile: "dev", cachePath: undefined, mode: "remote" });
});
