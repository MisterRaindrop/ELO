import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createNdjsonParser, encodeNdjson } from "../../daemon/shared/ndjson-framer";
import type { HostRecord } from "../../shared/contracts";
import { MCP_BRIDGE_MAX_FRAME_BYTES, MCP_REVERSE_CAPABILITY, type McpReverseDaemonFrame } from "../../shared/mcp/mcp-bridge-protocol";
import type { McpCaller } from "../mcp/MoshiMcpServer";
import type { RemoteRelayEndpoint } from "../remote-daemon/remote-daemon-hosts";
import { RemoteMcpBridge } from "./remote-mcp-bridge";
import { RemoteShareStore } from "./remote-share-store";

const host: HostRecord = {
  id: "linux", displayName: "Linux", address: "linux.example", sshPort: 22, username: "dev",
  authKind: "ssh-agent", preferredTransport: "ssh", createdAt: "", updatedAt: "",
};
const options = { macLabel: "My Mac", profile: "dev" };
const proxySocketPath = "/remote/mcp-proxy.sock";
const descriptorPath = "/remote/mcp-proxies/test.json";
const registered = { type: "mcp.registered", proxySocketPath, descriptorPath, active: true } as const;

describe("RemoteMcpBridge over a Unix socket", () => {
  let directory: string;
  let endpoint: RemoteRelayEndpoint;
  let server: Server;
  let sockets: Socket[];
  let frames: Array<Record<string, unknown>>;
  let handshake: Record<string, unknown>;
  let store: RemoteShareStore;
  let bridge: RemoteMcpBridge;
  const handleJsonRpc = vi.fn<(payload: unknown, caller: McpCaller, signal?: AbortSignal) => Promise<unknown>>();
  const listToolsForCaller = vi.fn<(caller: McpCaller) => Promise<unknown[]>>();

  function expectFrame(frame: Record<string, unknown>): Promise<void> {
    return vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining(frame)), { interval: 5 });
  }

  function send(frame: McpReverseDaemonFrame, socket = sockets.at(-1)!): void {
    socket.write(encodeNdjson(frame));
  }

  beforeEach(async () => {
    directory = mkdtempSync("/tmp/moshi-mcp-test-");
    endpoint = { socketPath: join(directory, "daemon.sock"), tokenPath: join(directory, "token"),
      runtimeDir: "/remote", daemonVersion: "test", engine: "rust", relayOnly: true };
    writeFileSync(endpoint.tokenPath, "test-token\n", { mode: 0o600 });
    store = new RemoteShareStore(directory);
    store.enable(host);
    handleJsonRpc.mockReset().mockResolvedValue({ jsonrpc: "2.0", id: 1, result: { ok: true } });
    listToolsForCaller.mockReset().mockImplementation(async (caller) => [
      { name: "kb_search" }, ...[...caller.allowedWriteTools ?? []].map((name) => ({ name })),
    ]);
    bridge = new RemoteMcpBridge({ store, mcpServer: { handleJsonRpc, listToolsForCaller },
      retryInitialMs: 15, retryMaxMs: 50, handshakeTimeoutMs: 500 });
    sockets = [];
    frames = [];
    handshake = { type: "hello", ok: true, daemon: { capabilities: [MCP_REVERSE_CAPABILITY] } };
    server = createServer((socket) => {
      sockets.push(socket);
      socket.on("error", () => socket.destroy());
      const parser = createNdjsonParser((value) => {
        const frame = value as Record<string, unknown>;
        frames.push(frame);
        if (frame.type === "hello") socket.write(encodeNdjson(handshake));
        if (frame.type === "mcp.register") send(registered, socket);
      });
      socket.setEncoding("utf8").on("data", parser.feed);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(endpoint.socketPath, resolve);
    });
  });

  afterEach(async () => {
    bridge.closeAll();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(directory, { recursive: true, force: true });
  });

  it("authenticates with role mcp, registers the scoped tools and invokes kb-remote", async () => {
    expect(await bridge.connect(host, endpoint, options)).toEqual({
      relayState: "connected", engine: "rust", proxySocketPath, descriptorPath,
    });
    expect(frames[0]).toMatchObject({
      type: "hello", version: 1, token: "test-token", clientId: expect.any(String), role: "mcp",
      connectionGeneration: expect.any(String), capabilities: [MCP_REVERSE_CAPABILITY],
    });
    expect(frames[1]).toEqual({ type: "mcp.register", ...options, toolsCache: [{ name: "kb_search" }] });
    const payload = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    send({ type: "mcp.request", requestId: "one", payload });
    await expectFrame({ type: "mcp.response", requestId: "one", payload: { jsonrpc: "2.0", id: 1, result: { ok: true } } });
    const [body, caller, signal] = handleJsonRpc.mock.calls[0];
    expect(body).toEqual(payload);
    expect(caller).toMatchObject({
      label: "远程 Agent (Linux)", scope: "kb-remote", hostId: host.id, allowCrossHostRaw: false,
      allowedWriteTools: new Set(), macLabel: options.macLabel,
    });
    expect(caller.isAuthorized?.()).toBe(true);
    expect(signal?.aborted).toBe(false);
  });

  it.each([
    { type: "hello", ok: false, error: "Invalid role" },
    { type: "hello", ok: true, daemon: {} },
  ])("stops retrying when the daemon requires an upgrade %j", async (reply) => {
    handshake = reply;
    const reconnectEndpoint = vi.fn(async () => endpoint);
    expect(await bridge.connect(host, endpoint, { ...options, reconnectEndpoint })).toMatchObject({ relayState: "upgrade_required" });
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(reconnectEndpoint).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
    expect(frames.map((frame) => frame.type)).toEqual(["hello"]);
  });

  it("immediately revokes and aborts an in-flight request when sharing is closed", async () => {
    handleJsonRpc.mockImplementationOnce(() => new Promise(() => {}));
    await bridge.connect(host, endpoint, options);
    send({ type: "mcp.request", requestId: "in-flight", payload: {} });
    await vi.waitFor(() => expect(handleJsonRpc).toHaveBeenCalledOnce(), { interval: 5 });
    const [, caller, signal] = handleJsonRpc.mock.calls[0];
    store.disable(host.id);
    expect(caller.isAuthorized?.()).toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(bridge.state(host.id).relayState).toBe("disabled");
    await expectFrame({ type: "mcp.response", requestId: "in-flight", error: {
      code: "unauthorized", message: "远程知识库共享已关闭或已撤销",
    } });
    await expectFrame({ type: "mcp.unregister" });
    expect(await bridge.connect(host, endpoint, options)).toEqual({ relayState: "disabled" });
  });

  it("propagates cancellation and discards a late result with the same ID", async () => {
    let finish!: (result: unknown) => void;
    handleJsonRpc.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await bridge.connect(host, endpoint, options);
    send({ type: "mcp.request", requestId: "one", payload: {} });
    await vi.waitFor(() => expect(handleJsonRpc).toHaveBeenCalledOnce(), { interval: 5 });
    const [, caller, signal] = handleJsonRpc.mock.calls[0];
    send({ type: "mcp.cancel", requestId: "one" });
    await vi.waitFor(() => expect(signal?.aborted).toBe(true), { interval: 5 });
    expect(caller.isAuthorized?.()).toBe(false);
    handleJsonRpc.mockResolvedValueOnce("new result");
    send({ type: "mcp.request", requestId: "one", payload: {} });
    finish("late result");
    await expectFrame({ type: "mcp.response", requestId: "one", payload: "new result" });
    expect(frames.filter((frame) => frame.type === "mcp.response")).toHaveLength(1);
  });

  it("refreshes the per-host tool snapshot and applies only the new grant to later requests", async () => {
    await bridge.connect(host, endpoint, options);
    const oldCaller = listToolsForCaller.mock.calls[0][0];
    store.updatePolicy(host.id, { allowWrite: true, allowCrossHostRaw: true });
    expect(oldCaller.isAuthorized?.()).toBe(false);
    await expectFrame({ type: "mcp.update_tools", toolsCache: [
      { name: "kb_search" }, { name: "kb_propose_entry" }, { name: "kb_save_document" },
    ] });
    send({ type: "mcp.request", requestId: "write", payload: {} });
    await expectFrame({ type: "mcp.response", requestId: "write" });
    expect(handleJsonRpc.mock.calls[0][1]).toMatchObject({
      allowedWriteTools: new Set(["kb_propose_entry", "kb_save_document"]), allowCrossHostRaw: true,
    });
    listToolsForCaller.mockResolvedValueOnce([{ name: "kb_new_plugin_tool" }]);
    await bridge.refreshTools(host.id);
    await expectFrame({ type: "mcp.update_tools", toolsCache: [{ name: "kb_new_plugin_tool" }] });
  });

  it("returns a bounded error when a response is too large", async () => {
    handleJsonRpc.mockResolvedValueOnce("雪".repeat(Math.ceil(MCP_BRIDGE_MAX_FRAME_BYTES / 3)));
    await bridge.connect(host, endpoint, options);
    send({ type: "mcp.request", requestId: "large", payload: {} });
    await expectFrame({ type: "mcp.response", requestId: "large", error: expect.objectContaining({ code: "payload_too_large" }) });
    expect(bridge.state(host.id).relayState).toBe("connected");
  });

  it("reconnects with a fresh token and generation after a dropped link, then stops on explicit disconnect", async () => {
    const reconnectEndpoint = vi.fn(async () => endpoint);
    await bridge.connect(host, endpoint, { ...options, reconnectEndpoint });
    const first = frames[0];
    writeFileSync(endpoint.tokenPath, "fresh-token\n");
    sockets[0].destroy();
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(2);
      expect(bridge.state(host.id).relayState).toBe("connected");
    }, { interval: 5 });
    expect(reconnectEndpoint).toHaveBeenCalledOnce();
    expect(frames.filter((frame) => frame.type === "hello")[1]).toMatchObject({
      clientId: first.clientId, token: "fresh-token", connectionGeneration: expect.not.stringMatching(String(first.connectionGeneration)),
    });
    bridge.disconnect(host.id, { sendUnregister: false });
    expect(bridge.state(host.id).relayState).toBe("disabled");
    await new Promise((resolve) => setTimeout(resolve, 65));
    expect(reconnectEndpoint).toHaveBeenCalledOnce();
    expect(frames.filter((frame) => frame.type === "mcp.unregister")).toHaveLength(0);
  });
});
