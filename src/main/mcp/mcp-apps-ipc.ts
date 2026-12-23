import type { IpcMainInvokeEvent } from "electron";
import { mcpAppChannels } from "../../shared/mcp-apps";
import type { McpCaller, MoshiMcpServer } from "./MoshiMcpServer";

export type McpAppServerProvider = () => Pick<MoshiMcpServer, "handleJsonRpc"> | undefined;

const LOCAL_SERVER_NAMES = new Set(["moshi", "elo", "moshi-mcp", "elo-mcp", "local"]);
/**
 * Strict read-only allowlist for inline MCP App bridge tool calls.
 * Cross-conversation private transcript lookups (`list_conversations`, `read_conversation`,
 * `search_messages`, `read_session`, `read_agent_chat`, `memory_list`) and all write/browser/secret
 * tools are deliberately excluded from unauthenticated iframe bridge calls.
 */
export const ALLOWED_MCP_APP_READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "list_tasks",
  "get_task",
  "tasks_overview",
  "list_executions",
  "get_execution",
  "list_sessions",
  "item_list",
  "item_show",
  "schedule_list",
]);
const MAX_SERVER_NAME_LEN = 128;
const MAX_TOOL_NAME_LEN = 160;
const MAX_URI_LEN = 2048;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isLocalMoshiServer(serverName: string): boolean {
  return LOCAL_SERVER_NAMES.has(serverName.trim().toLowerCase());
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

function unwrapJsonRpcResult(response: unknown): unknown {
  if (!isPlainObject(response)) return response;
  const rpc = response as JsonRpcResponse;
  if (rpc.error) {
    throw new Error(rpc.error.message || "MCP JSON-RPC error");
  }
  return rpc.result;
}

export async function handleMcpAppCallTool(
  getServer: McpAppServerProvider | undefined,
  payload: unknown,
): Promise<unknown> {
  if (!isPlainObject(payload)) throw new Error("无效的 MCP 工具调用参数");
  const serverName = typeof payload.serverName === "string" ? payload.serverName.trim() : "";
  const toolName = typeof payload.toolName === "string"
    ? payload.toolName.trim()
    : typeof payload.name === "string"
      ? payload.name.trim()
      : "";
  const rawArgs = payload.args ?? payload.arguments ?? {};

  if (!serverName || serverName.length > MAX_SERVER_NAME_LEN) {
    throw new Error("无效的 MCP 服务器名称");
  }
  if (!toolName || toolName.length > MAX_TOOL_NAME_LEN) {
    throw new Error("无效的 MCP 工具名称");
  }
  if (!isPlainObject(rawArgs)) {
    throw new Error("MCP 工具参数必须是对象");
  }
  if (!isLocalMoshiServer(serverName)) {
    throw new Error(`MCP 服务器 "${serverName}" 未连接到桌面主进程桥接`);
  }
  if (!ALLOWED_MCP_APP_READ_ONLY_TOOLS.has(toolName)) {
    throw new Error(`工具 "${toolName}" 不在 MCP App 桌面桥接允许的只读白名单内`);
  }
  const server = getServer?.();
  if (!server) {
    throw new Error("本地 Moshi MCP 服务尚未启动");
  }

  // Never trust renderer-supplied `isReadOnly` to grant write capabilities: bridge calls are
  // strictly single-tool scoped and read-only (`mayWrite: false`).
  const caller: McpCaller = {
    label: "MCP App",
    scopes: new Set([toolName]),
    readOnly: true,
    mayWrite: false,
  };
  const response = await server.handleJsonRpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: rawArgs },
    },
    caller,
  );
  return unwrapJsonRpcResult(response);
}

export async function handleMcpAppReadResource(
  getServer: McpAppServerProvider | undefined,
  payload: unknown,
): Promise<string> {
  if (!isPlainObject(payload)) throw new Error("无效的 MCP 资源读取参数");
  const serverName = typeof payload.serverName === "string" ? payload.serverName.trim() : "";
  const uri = typeof payload.uri === "string" ? payload.uri.trim() : "";

  if (!serverName || serverName.length > MAX_SERVER_NAME_LEN) {
    throw new Error("无效的 MCP 服务器名称");
  }
  if (!uri || uri.length > MAX_URI_LEN) {
    throw new Error("无效的 MCP 资源 URI");
  }
  if (!isLocalMoshiServer(serverName)) {
    throw new Error(`MCP 服务器 "${serverName}" 未连接到桌面主进程桥接`);
  }
  const server = getServer?.();
  if (!server) {
    throw new Error("本地 Moshi MCP 服务尚未启动");
  }

  const caller: McpCaller = {
    label: "MCP App Resource",
    scopes: new Set(),
    readOnly: true,
    mayWrite: false,
  };
  const response = await server.handleJsonRpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "resources/read",
      params: { uri },
    },
    caller,
  );
  const result = unwrapJsonRpcResult(response);
  if (typeof result === "string") return result;
  if (isPlainObject(result) && Array.isArray(result.contents)) {
    for (const item of result.contents) {
      if (isPlainObject(item) && typeof item.text === "string") {
        return item.text;
      }
    }
  }
  return "";
}

export function registerMcpAppsIpc(
  handle: (channel: string, listener: (event: IpcMainInvokeEvent, value: unknown) => unknown) => void,
  getServer: McpAppServerProvider | undefined,
): void {
  handle(mcpAppChannels.callTool, (_event, value) => handleMcpAppCallTool(getServer, value));
  handle(mcpAppChannels.readResource, (_event, value) => handleMcpAppReadResource(getServer, value));
}
