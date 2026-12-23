// Bundled worker for the Custom Appearance (Skin Studio) plugin.
// The Skin Studio UI and full-window skin overlay are rendered by the desktop renderer when this
// plugin is enabled; this worker handles plugin lifecycle and command invocations.
import { runPluginWorker } from "../../../src/shared/plugins/worker-runtime";

runPluginWorker(() => ({
  async invokeCommand(commandId: string) {
    if (commandId === "studio.open") return { ok: true, action: "open-skin-studio" };
    throw new Error(`Unknown command: ${commandId}`);
  },
  async callMcpTool(name: string) {
    throw new Error(`Unknown MCP tool: ${name}`);
  },
  async handlePanelRequest(_panelId: string, method: string) {
    throw new Error(`Unknown panel request: ${method}`);
  },
}));
