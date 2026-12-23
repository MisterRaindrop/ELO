import { describe, expect, it, vi } from "vitest";
import type { McpCaller } from "./MoshiMcpServer";
import { handleMcpAppCallTool, handleMcpAppReadResource } from "./mcp-apps-ipc";

describe("mcp-apps-ipc", () => {
  it("dispatches tools/call to local Moshi MCP server with single-tool scope and readOnly isolation", async () => {
    const handleJsonRpc = vi.fn(async (_body: unknown, _caller: McpCaller) => ({
      jsonrpc: "2.0",
      id: 1,
      result: { content: [{ type: "text", text: "ok" }] },
    }));
    const result = await handleMcpAppCallTool(() => ({ handleJsonRpc }), {
      serverName: "moshi",
      toolName: "list_tasks",
      args: { limit: 5 },
      isReadOnly: true,
    });

    expect(result).toEqual({ content: [{ type: "text", text: "ok" }] });
    expect(handleJsonRpc).toHaveBeenCalledTimes(1);
    const [rpcBody, caller] = handleJsonRpc.mock.calls[0]!;
    expect(rpcBody).toEqual({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "list_tasks", arguments: { limit: 5 } },
    });
    expect(caller.scopes).toEqual(new Set(["list_tasks"]));
    expect(caller.readOnly).toBe(true);
    expect(caller.mayWrite).toBe(false);
  });

  it("extracts HTML text from resources/read responses", async () => {
    const handleJsonRpc = vi.fn(async () => ({
      jsonrpc: "2.0",
      id: 1,
      result: {
        contents: [{ uri: "ui://moshi/chart", mimeType: "text/html", text: "<div>chart</div>" }],
      },
    }));

    const html = await handleMcpAppReadResource(() => ({ handleJsonRpc }), {
      serverName: "elo",
      uri: "ui://moshi/chart",
    });

    expect(html).toBe("<div>chart</div>");
    expect(handleJsonRpc).toHaveBeenCalledWith(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "resources/read",
        params: { uri: "ui://moshi/chart" },
      },
      expect.objectContaining({ readOnly: true, mayWrite: false }),
    );
  });

  it("rejects unknown external servers, missing server, and JSON-RPC errors cleanly", async () => {
    const handleJsonRpc = vi.fn(async (_body: unknown, _caller: McpCaller) => ({
      jsonrpc: "2.0",
      id: 1,
      error: { code: -32602, message: "Tool denied" },
    }));

    await expect(
      handleMcpAppCallTool(() => ({ handleJsonRpc }), {
        serverName: "external-unknown",
        toolName: "foo",
        args: {},
      }),
    ).rejects.toThrow(/未连接到桌面主进程桥接/u);

    await expect(
      handleMcpAppCallTool(() => undefined, {
        serverName: "moshi",
        toolName: "list_tasks",
        args: {},
      }),
    ).rejects.toThrow(/尚未启动/u);

    await expect(
      handleMcpAppCallTool(() => ({ handleJsonRpc }), {
        serverName: "moshi",
        toolName: "list_conversations",
        args: {},
        isReadOnly: true,
      }),
    ).rejects.toThrow(/只读白名单/u);

    await expect(
      handleMcpAppCallTool(() => ({ handleJsonRpc }), {
        serverName: "moshi",
        toolName: "list_tasks",
        args: {},
        isReadOnly: false,
      }),
    ).rejects.toThrow("Tool denied");
    // Even when renderer passes isReadOnly: false, main enforces readOnly: true & mayWrite: false.
    const [, lastCaller] = handleJsonRpc.mock.calls.at(-1)!;
    expect(lastCaller.readOnly).toBe(true);
    expect(lastCaller.mayWrite).toBe(false);
  });
});
