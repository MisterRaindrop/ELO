/**
 * Shared wire contract (`mcp-bridge.v1`) between the persistent stdio MCP shim
 * (`moshi-mcp-stdio`) and its upstream Unix socket (local Moshi Hub socket in 2A,
 * or remote daemon proxy socket in 2B).
 *
 * Transport: NDJSON (one UTF-8 JSON object per `\n`).
 */

export const MCP_BRIDGE_PROTOCOL_VERSION = 1 as const;
export const MCP_REVERSE_CAPABILITY = "mcp.reverse.v1" as const;
export const MCP_BRIDGE_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const MCP_BRIDGE_REQUEST_TIMEOUT_MS = 90_000;
export const MCP_REVERSE_DAEMON_TIMEOUT_MS = 60_000;
export const MCP_REVERSE_MAX_CONCURRENT = 16;
export const MCP_BRIDGE_SUPPORTED_MCP_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

/** Published atomically under `<runtimeDir>/mcp-proxies/<shortId>.json` by each daemon holding an active MCP upstream. */
export interface McpProxyDescriptor {
  version: 1;
  pid: number;
  launchNonce: string;
  socketPath: string;
  registeredAtMs: number;
  macLabel: string;
  profile: string;
  engine?: "rust" | "node";
}

/** Frames sent by Mac (`role: "mcp"`) to the remote daemon over its dedicated bidirectional NDJSON connection. */
export type McpReverseMacFrame =
  | { type: "mcp.register"; macLabel: string; profile: string; toolsCache?: unknown[] }
  | { type: "mcp.update_tools"; toolsCache: unknown[] }
  | { type: "mcp.response"; requestId: string; payload?: unknown; error?: { code: McpBridgeErrorCode; message: string } }
  | { type: "mcp.unregister" };

/** Frames sent by the remote daemon to Mac over the dedicated `role: "mcp"` connection. */
export type McpReverseDaemonFrame =
  | { type: "mcp.registered"; proxySocketPath: string; descriptorPath: string; active: boolean }
  | { type: "mcp.request"; requestId: string; payload: unknown }
  | { type: "mcp.cancel"; requestId: string };

export type McpBridgeClientFrame =
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "subscribe"; profile?: string }
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "rpc"; id: string; payload: unknown }
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "cancel"; id: string };

export type McpBridgeErrorCode =
  | "upstream_offline"
  | "unauthorized"
  | "timeout"
  | "cancelled"
  | "payload_too_large"
  | "bad_request"
  | "internal_error";

export type McpBridgeServerFrame =
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "ready"; profile: string; macLabel?: string; tools?: unknown[] }
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "rpc_result"; id: string; payload: unknown }
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "rpc_error"; id: string; code: McpBridgeErrorCode; message: string }
  | { v: typeof MCP_BRIDGE_PROTOCOL_VERSION; kind: "tools_changed"; tools?: unknown[] };

export function isMcpBridgeClientFrame(value: unknown): value is McpBridgeClientFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.v !== MCP_BRIDGE_PROTOCOL_VERSION) return false;
  if (record.kind === "subscribe") return record.profile === undefined || typeof record.profile === "string";
  if (record.kind === "rpc") return typeof record.id === "string" && record.id.length > 0 && record.id.length <= 128 && "payload" in record;
  if (record.kind === "cancel") return typeof record.id === "string" && record.id.length > 0 && record.id.length <= 128;
  return false;
}

export function isMcpBridgeServerFrame(value: unknown): value is McpBridgeServerFrame {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.v !== MCP_BRIDGE_PROTOCOL_VERSION) return false;
  if (record.kind === "ready") return typeof record.profile === "string";
  if (record.kind === "rpc_result") return typeof record.id === "string" && "payload" in record;
  if (record.kind === "rpc_error") return typeof record.id === "string" && typeof record.code === "string" && typeof record.message === "string";
  if (record.kind === "tools_changed") return true;
  return false;
}

export function negotiateMcpProtocolVersion(requested: unknown): string {
  if (typeof requested === "string" && (MCP_BRIDGE_SUPPORTED_MCP_VERSIONS as readonly string[]).includes(requested)) {
    return requested;
  }
  return MCP_BRIDGE_SUPPORTED_MCP_VERSIONS[0];
}
