import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSnapshot } from "../../shared/contracts";
import { BotRepository } from "../bots/BotRepository";
import { CoreDatabase } from "../core/database";
import { ExecutionStore } from "../executions/ExecutionStore";
import {
  MOSHI_BROWSER_READ_TOOLS,
  MOSHI_BROWSER_TOOLS,
  MOSHI_BROWSER_WRITE_TOOLS,
  type McpBrowserTools,
} from "./browser-tools";
import { MoshiLookup } from "./MoshiLookup";
import { MOSHI_MCP_READ_ONLY_TOOLS, MoshiMcpServer } from "./MoshiMcpServer";

const SAMPLE_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function connect(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "browser-tools-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  await client.connect(transport);
  return client;
}

function createFakeBrowser(): McpBrowserTools {
  return {
    listTabs: vi.fn(() => [
      {
        id: "browser-1",
        url: "http://127.0.0.1:5173/dashboard",
        title: "Dashboard",
        loading: false,
        profileId: "default",
        isPreview: false,
        consoleErrorCount: 1,
        networkErrorCount: 1,
      },
    ]),
    openUrl: vi.fn(async (url: string) => ({ id: "browser-1", url })),
    navigate: vi.fn(async (id: string, url: string) => ({ id, url })),
    getDiagnostics: vi.fn((id?: string) => ({
      tabId: id ?? "browser-1",
      url: "http://127.0.0.1:5173/dashboard",
      consoleEntries: [
        {
          id: "c1",
          level: "error" as const,
          message: "Uncaught ReferenceError: foo is not defined (sk-proj-testtesttesttesttest)",
          sourceId: "http://127.0.0.1:5173/main.tsx",
          lineNumber: 42,
          timestamp: 1000,
        },
      ],
      networkErrors: [
        {
          id: "n1",
          url: "http://127.0.0.1:5173/api/items",
          method: "GET",
          resourceType: "fetch",
          statusCode: 502,
          timestamp: 1001,
        },
      ],
      consoleErrorCount: 1,
      consoleWarningCount: 0,
      networkErrorCount: 1,
    })),
    captureScreenshot: vi.fn(async () => ({
      dataUrl: `data:image/png;base64,${SAMPLE_PNG_BASE64}`,
      width: 1280,
      height: 720,
      url: "http://127.0.0.1:5173/dashboard",
    })),
    getLastCapture: vi.fn(() => null),
    setInspectMode: vi.fn(async (_id: string, enabled: boolean) => ({ enabled })),
  };
}

describe("MCP browser tools", () => {
  let dir: string;
  let core: CoreDatabase;
  let server: MoshiMcpServer;
  let browser: McpBrowserTools;
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];

  beforeEach(async () => {
    calls.length = 0;
    dir = mkdtempSync(join(tmpdir(), "moshi-browser-mcp-"));
    core = new CoreDatabase(":memory:");
    const bots = new BotRepository(core);
    bots.initialize(null);
    const store = new ExecutionStore(core);
    const snapshot = { language: "zh-CN", stages: [], tasks: [], hosts: [] } as AppSnapshot;
    const lookup = new MoshiLookup({
      bots,
      store,
      snapshot: () => snapshot,
      capture: async () => "",
      agentChat: async () => ({ available: false, reason: "test" }),
    });
    const secrets = new Map<string, string>();
    const keychain = {
      referenceForAgent: (id: string) => `test:${id}`,
      getSecret: async (ref: string) => secrets.get(ref) ?? null,
      setSecret: async (ref: string, value: string) => {
        secrets.set(ref, value);
      },
    };
    browser = createFakeBrowser();
    server = new MoshiMcpServer({
      lookup,
      stateFile: join(dir, "mcp.json"),
      keychain,
      browser,
      onCall: (_caller, tool, args) => calls.push({ tool, args }),
    });
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
    core.close();
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("registers read-only browser tools in MOSHI_MCP_READ_ONLY_TOOLS and hostedToolScopes", () => {
    for (const name of MOSHI_BROWSER_READ_TOOLS) {
      expect(MOSHI_MCP_READ_ONLY_TOOLS.has(name)).toBe(true);
    }
    for (const name of MOSHI_BROWSER_WRITE_TOOLS) {
      expect(MOSHI_MCP_READ_ONLY_TOOLS.has(name)).toBe(false);
    }
    const hosted = server.hostedToolScopes();
    for (const name of MOSHI_BROWSER_TOOLS) {
      expect(hosted.has(name)).toBe(true);
    }
  });

  it("exposes read-only tools and gates write tools when caller is read-only", async () => {
    const grant = server.grant({
      label: "Read-only Agent",
      scopes: new Set(MOSHI_BROWSER_TOOLS),
      mayWrite: false,
    })!;
    expect(MoshiMcpServer.canAutoApprove(grant, "browser_list_tabs", true)).toBe(true);
    expect(MoshiMcpServer.canAutoApprove(grant, "browser_get_console", true)).toBe(true);
    expect(MoshiMcpServer.canAutoApprove(grant, "browser_get_network_errors", true)).toBe(true);
    expect(MoshiMcpServer.canAutoApprove(grant, "browser_navigate", false)).toBe(false);
    expect(MoshiMcpServer.canAutoApprove(grant, "browser_screenshot", false)).toBe(false);

    const client = await connect(grant.url, grant.token);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...MOSHI_BROWSER_READ_TOOLS].sort());

      const listRes = (await client.callTool({ name: "browser_list_tabs", arguments: {} })) as {
        content: Array<{ type: string; text?: string }>;
      };
      expect(listRes.content[0].text).toContain("[browser-1]");
      expect(listRes.content[0].text).toContain("Dashboard");

      const consoleRes = (await client.callTool({
        name: "browser_get_console",
        arguments: { tabId: "browser-1", level: "error" },
      })) as { content: Array<{ type: string; text?: string }> };
      expect(consoleRes.content[0].text).toContain("Uncaught ReferenceError");
      expect(consoleRes.content[0].text).not.toContain("sk-proj-testtesttesttesttest");

      const netRes = (await client.callTool({
        name: "browser_get_network_errors",
        arguments: { tabId: "browser-1" },
      })) as { content: Array<{ type: string; text?: string }> };
      expect(netRes.content[0].text).toContain("HTTP 502");
      expect(netRes.content[0].text).toContain("/api/items");

      // Write tools are rejected in read-only mode
      await expect(
        client.callTool({ name: "browser_navigate", arguments: { url: "https://example.com" } }),
      ).resolves.toMatchObject({ isError: true });
    } finally {
      await client.close();
    }
  });

  it("allows browser_navigate and browser_screenshot (with multimodal image content) when mayWrite is enabled", async () => {
    const grant = server.grant({
      label: "Writable Agent",
      scopes: new Set(MOSHI_BROWSER_TOOLS),
      mayWrite: true,
    })!;
    const client = await connect(grant.url, grant.token);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...MOSHI_BROWSER_TOOLS].sort());

      const navRes = (await client.callTool({
        name: "browser_navigate",
        arguments: { tabId: "browser-1", url: "http://127.0.0.1:5173/settings" },
      })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
      expect(navRes.isError).toBeFalsy();
      expect(browser.navigate).toHaveBeenCalledWith("browser-1", "http://127.0.0.1:5173/settings");
      expect(navRes.content[0].text).toContain("http://127.0.0.1:5173/settings");

      const badNav = (await client.callTool({
        name: "browser_navigate",
        arguments: { url: "javascript:alert(1)" },
      })) as { isError?: boolean };
      expect(badNav.isError).toBe(true);

      const shotRes = (await client.callTool({
        name: "browser_screenshot",
        arguments: { tabId: "browser-1", x: 10, y: 20, width: 300, height: 200 },
      })) as { isError?: boolean; content: Array<{ type: string; data?: string; mimeType?: string; text?: string }> };
      expect(shotRes.isError).toBeFalsy();
      expect(browser.captureScreenshot).toHaveBeenCalledWith("browser-1", {
        x: 10,
        y: 20,
        width: 300,
        height: 200,
      });
      expect(shotRes.content[0]).toEqual({
        type: "image",
        data: SAMPLE_PNG_BASE64,
        mimeType: "image/png",
      });
      expect(shotRes.content[1].text).toContain("1280x720");
    } finally {
      await client.close();
    }
  });
});
