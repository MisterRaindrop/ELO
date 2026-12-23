// Socket-free integration: real MCP SDK client/server, with in-memory transports and a fake listener.
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MoshiMcpServer } from "./MoshiMcpServer";
import type { MoshiLookup } from "./MoshiLookup";

const http = vi.hoisted(() => ({ handle: undefined as unknown as (request: unknown, response: unknown) => void }));
vi.mock("node:http", () => ({
  createServer: (handle: typeof http.handle) => {
    http.handle = handle;
    return Object.assign(new EventEmitter(), {
      listen: (_port: number, _host: string, ready: () => void) => ready(),
      address: () => ({ port: 45555 }),
      close: (done: () => void) => done(),
    });
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", () => ({
  StreamableHTTPServerTransport: class {
    constructor() {
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      return Object.assign(serverTransport, {
        handleRequest: async (_request: unknown, response: { end(text: string): void }, body: { method: string; params?: { name: string; arguments: Record<string, unknown> } }) => {
          const client = new Client({ name: "socket-free-test", version: "1" });
          await client.connect(clientTransport);
          const result = body.method === "tools/list" ? await client.listTools() : await client.callTool(body.params!);
          response.end(JSON.stringify(result));
          await client.close();
        },
      });
    }
  },
}));

const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const done of cleanup.splice(0).reverse()) await done(); });

function world(legacy?: Record<string, unknown>) {
  mkdirSync(join(process.cwd(), ".vite-cache"), { recursive: true });
  const directory = mkdtempSync(join(process.cwd(), ".vite-cache/mcp-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const stateFile = join(directory, "moshi-mcp.json");
  if (legacy) writeFileSync(stateFile, JSON.stringify(legacy));
  let secret: string | null = null;
  const keychain = {
    referenceForAgent: vi.fn((id: string) => `keychain://runtime-profile/agent:${id}:api-key`),
    getSecret: vi.fn(async () => secret),
    setSecret: vi.fn(async (_reference: string, value: string) => { secret = value; }),
  };
  const pluginCall = vi.fn(async () => ({ text: "written" }));
  const server = new MoshiMcpServer({ stateFile, keychain, lookup: { listSessions: () => "sessions" } as MoshiLookup,
    plugins: { tools: () => [{ pluginKey: "test.plugin", tool: { name: "plugin_write", description: "write", readOnly: false, inputSchema: { type: "object", properties: {} } } }], call: pluginCall },
  });
  cleanup.push(() => server.stop());
  return { server, keychain, pluginCall, stateFile, secret: () => secret, state: () => JSON.parse(readFileSync(stateFile, "utf8")) };
}

async function request(token: string, method = "tools/list", name = "plugin_write"): Promise<{ status: number; result: any }> {
  return new Promise((resolve) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify({ method, params: { name, arguments: {} } }))]), {
      headers: { host: "127.0.0.1:45555", authorization: `Bearer ${token}` }, url: "/mcp", method: "POST",
    });
    let status = 200;
    const res = Object.assign(new EventEmitter(), {
      writeHead: (code: number) => { status = code; return res; },
      end: (text: string) => { resolve({ status, result: status === 200 ? JSON.parse(text) : text }); return res; },
    });
    http.handle(req, res);
  });
}

describe("hosted MCP security", () => {
  it("moves a legacy token into the runtime-profile Keychain and keeps only port and permission in JSON", async () => {
    const token = "a".repeat(32);
    const w = world({ port: 45555, hostedToken: token });
    await w.server.start();
    expect(w.keychain.setSecret).toHaveBeenCalledWith("keychain://runtime-profile/agent:mcp-hosted:api-key", token);
    expect(w.state()).toEqual({ port: 45555, mayWrite: false });
    if (process.platform !== "win32") expect(statSync(w.stateFile).mode & 0o777).toBe(0o600);
    expect(w.server.hostedStatus()).toEqual({ running: true, url: w.server.url, configured: true, scope: "read-only", mayWrite: false });
    expect((await request(token)).status).toBe(200);
    await w.server.stop();
    await w.server.start();
    expect(w.keychain.setSecret).toHaveBeenCalledOnce();
    expect((await request(token)).status).toBe(200);
  });

  it("leaves the legacy file intact if Keychain migration fails, without starting an insecure fallback", async () => {
    const w = world({ port: 45555, hostedToken: "a".repeat(32) });
    w.keychain.setSecret.mockRejectedValueOnce(new Error("locked"));
    await expect(w.server.start()).rejects.toThrow();
    expect(w.state().hostedToken).toBe("a".repeat(32));
    expect(w.server.hostedStatus().running).toBe(false);
  });

  it("copies the real Claude and Codex setup only inside main, returning no credential", async () => {
    const w = world();
    await w.server.start();
    const copy = vi.fn();
    expect(w.server.copyHostedSetup("claude-command", copy)).toEqual({ ok: true });
    expect(copy).toHaveBeenLastCalledWith(`claude mcp add --scope user --transport http moshi ${w.server.url} --header "Authorization: Bearer ${w.secret()}"`);
    expect(w.server.copyHostedSetup("codex-config", copy)).toEqual({ ok: true });
    expect(copy).toHaveBeenLastCalledWith(`[mcp_servers.moshi]\nurl = "${w.server.url}"\nhttp_headers = { Authorization = "Bearer ${w.secret()}" }`);
    expect(JSON.stringify(w.server.hostedStatus())).not.toContain(w.secret());
    expect("hostedSetup" in w.server).toBe(false);
  });

  it("rotates only after the atomic Keychain update succeeds and rejects the old token immediately", async () => {
    const w = world();
    await w.server.start();
    const old = w.secret()!;
    let finish!: () => void;
    const persist = w.keychain.setSecret.getMockImplementation()!;
    w.keychain.setSecret.mockImplementationOnce(async (reference, value) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      await persist(reference, value);
    });
    const rotating = w.server.regenerateHostedToken();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect((await request(old)).status).toBe(200);
    finish();
    await rotating;
    expect((await request(old)).status).toBe(401);
    const next = w.keychain.setSecret.mock.calls.at(-1)![1];
    expect(next).not.toBe(old);
    expect(w.secret()).toBe(next);
    expect((await request(next)).status).toBe(200);
    w.keychain.setSecret.mockRejectedValueOnce(new Error("locked"));
    await expect(w.server.regenerateHostedToken()).rejects.toThrow();
    expect((await request(next)).status).toBe(200);
    expect(w.state()).not.toHaveProperty("hostedToken");
    // A crash after the Keychain update but before legacy cleanup must not restore the old token.
    await w.server.stop();
    writeFileSync(w.stateFile, JSON.stringify({ port: 45555, hostedToken: old }));
    await w.server.start();
    expect((await request(old)).status).toBe(401);
    expect((await request(next)).status).toBe(200);
    expect(w.state()).not.toHaveProperty("hostedToken");
  });

  it("blocks hosted plugin writes by default, enables explicitly, persists scope, and leaves scoped grants alone", async () => {
    const w = world();
    await w.server.start();
    const token = w.secret()!;
    expect((await request(token)).result.tools.map((tool: { name: string }) => tool.name)).not.toContain("plugin_write");
    expect((await request(token, "tools/call")).result.isError).toBe(true);
    expect(w.pluginCall).not.toHaveBeenCalled();
    const bot = w.server.grant({ label: "Bot", scopes: new Set(["plugin_write"]) })!;
    const execution = w.server.grant({ label: "write-scoped execution", mayWrite: true, scopes: new Set(["plugin_write"]) })!;
    expect((await request(execution.token, "tools/call")).result.isError).not.toBe(true);
    await w.server.setHostedMayWrite(true);
    expect(w.state().mayWrite).toBe(true);
    expect((await request(token, "tools/call")).result.isError).not.toBe(true);
    expect((await request(bot.token, "tools/call")).result.isError).toBe(true);
    await w.server.stop();
    await w.server.start();
    expect(w.server.hostedStatus().mayWrite).toBe(true);
    await w.server.setHostedMayWrite(false);
    expect((await request(token, "tools/call")).result.isError).toBe(true);
    expect(w.state().mayWrite).toBe(false);
  });
});
