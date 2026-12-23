/** Settings for Agents connecting to Moshi. */
export const agentAccessChannels = {
  /** Public status only; credentials never cross IPC. */
  mcpStatus: "bot:mcp-status",
  /** McpCopyTarget → { ok }; main writes the credential-bearing text to the clipboard. */
  mcpCopy: "bot:mcp-copy",
  /** Rotate in Keychain, immediately revoke the old token, and return public status. */
  mcpRegenerate: "bot:mcp-regenerate",
  /** boolean → public status. Applies only to the long-lived local CLI token. */
  mcpWriteAllow: "bot:mcp-write-allow",
} as const;

export const agentAccessInvokeChannels: readonly string[] = Object.values(agentAccessChannels);

export type McpCopyTarget = "claude-command" | "codex-config";

export interface McpPublicStatus {
  running: boolean;
  url: string | null;
  configured: boolean;
  scope: "read-only" | "read-write";
  mayWrite: boolean;
}
