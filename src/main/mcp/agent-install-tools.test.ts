import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MOSHI_MCP_TOOLS, MoshiMcpServer, type McpCaller } from "./MoshiMcpServer";
import type { MoshiLookup } from "./MoshiLookup";

it("exposes only lookup tools to a Bot caller, with no Agent installation tool or shell execution", async () => {
  const owner = new MoshiMcpServer({
    lookup: {} as MoshiLookup,
    stateFile: join(tmpdir(), `moshi-unused-mcp-settings-${process.pid}.json`),
    keychain: { referenceForAgent: () => "test-mcp-hosted", getSecret: vi.fn(), setSecret: vi.fn() },
  });
  // Exercise the same per-request tool registration without starting an HTTP listener.
  const server = (owner as unknown as { mcp(caller: McpCaller): McpServer }).mcp({
    label: "Bot",
    mayWrite: true,
    scopes: new Set([...MOSHI_MCP_TOOLS, "install_agent"]),
  });
  const client = new Client({ name: "install-boundary-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual([...MOSHI_MCP_TOOLS].sort());
    expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
    expect(tools.some((tool) => /install|shell|exec_command/u.test(tool.name))).toBe(false);
    const response = await client.callTool({ name: "install_agent", arguments: { agent: "gemini", hostId: "local" } });
    expect(response.isError).toBe(true);
  } finally {
    await client.close();
    await server.close();
  }
});
