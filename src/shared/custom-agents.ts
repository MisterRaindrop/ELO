export const customAgentChannels = { list: "customAgents:list", upsert: "customAgents:upsert", remove: "customAgents:remove" } as const;
export const diagnosticsChannels = { export: "diagnostics:export", localPerformance: "diagnostics:local-performance" } as const;
export const pluginInstallChannels = { preview: "plugins:previewInstall", install: "plugins:install", uninstall: "plugins:uninstall" } as const;
export const customAgentsAndDiagnosticsInvokeChannels = [...Object.values(customAgentChannels), ...Object.values(diagnosticsChannels), ...Object.values(pluginInstallChannels)] as const;

export type CustomAgentDto = { id: string; displayName: string } & (
  | {
      protocol: "cli" | "acp";
      command: string;
      args: string[];
      envKeys?: string[];
      workingDirectory?: { kind: "workspace" | "home" } | { kind: "absolute"; path: string };
    }
  | { protocol: "openai-compatible"; baseUrl: string; model: string; apiKeyEnv?: string }
);

export type DiagnosticsExportRequest = { format?: "json" | "markdown"; cwd?: string };
export type DiagnosticsExportResult = { canceled?: boolean; filePath?: string; format: "json" | "markdown"; summary: string };
export type PluginInstallPreview = { ok: boolean; error?: string; manifest?: { id: string; name: string; version: string; description?: string; capabilities: Array<{ kind: string; detail?: string }> } };
export type PluginInstallRequest = { sourcePath: string; approvedCapabilities: string[] };
export type PluginInstallResult = { ok: boolean; pluginId?: string; installDir?: string; error?: string };
