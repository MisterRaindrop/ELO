import { clipboard } from "electron";
import { agentAccessChannels, type McpPublicStatus } from "../../shared/settings/agent-access-channels";
import type { MoshiMcpServer } from "../mcp/MoshiMcpServer";

/** Composed into registerBotIpc's extraHandlers, retaining its trusted-window checks. */
type SettingsServer = Pick<MoshiMcpServer, "hostedStatus" | "copyHostedSetup" | "regenerateHostedToken" | "setHostedMayWrite">;

export function mcpSettingsHandlers(getServer: () => SettingsServer | undefined) {
  // Explicit allowlist: even an accidental backend addition cannot leak a credential over IPC.
  const status = (): McpPublicStatus => {
    const value = getServer()?.hostedStatus();
    return { running: value?.running === true, url: value?.url ?? null, configured: value?.configured === true,
      scope: value?.mayWrite === true ? "read-write" : "read-only", mayWrite: value?.mayWrite === true };
  };
  return {
    [agentAccessChannels.mcpStatus]: status,
    [agentAccessChannels.mcpCopy]: (input: unknown): { ok: boolean } => {
      if (input !== "claude-command" && input !== "codex-config") throw new Error("Invalid MCP copy target");
      try { return { ok: getServer()?.copyHostedSetup(input, (text) => clipboard.writeText(text)).ok === true }; }
      catch { return { ok: false }; }
    },
    [agentAccessChannels.mcpRegenerate]: async (): Promise<McpPublicStatus> => {
      try {
        const server = getServer();
        if (!server) throw new Error();
        await server.regenerateHostedToken();
        return status();
      } catch { throw new Error("MCP token could not be regenerated"); }
    },
    [agentAccessChannels.mcpWriteAllow]: (input: unknown): Promise<McpPublicStatus> => {
      if (typeof input !== "boolean") throw new Error("Invalid MCP write permission");
      return (async () => {
        try {
          const server = getServer();
          if (!server) throw new Error();
          await server.setHostedMayWrite(input);
          return status();
        } catch { throw new Error("MCP permission could not be saved"); }
      })();
    },
  };
}
