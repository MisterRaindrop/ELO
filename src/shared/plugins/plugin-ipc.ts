import type { PluginCapabilityKind } from "./plugin-capabilities";
import type { PluginSetting } from "./plugin-manifest";
import type { PluginHostCallOutcome } from "./plugin-protocol";

/** Main ↔ Moshi's window. Every invoke goes through the trusted-sender check like the rest of Moshi's IPC. */
export const pluginChannels = {
  list: "plugins:list",
  setEnabled: "plugins:set-enabled",
  resetWorker: "plugins:reset-worker",
  saveSettings: "plugins:save-settings",
  invokeCommand: "plugins:invoke-command",
  runSchedule: "plugins:run-schedule",
  panelOpen: "plugins:panel-open",
  panelCall: "plugins:panel-call",
  panelClose: "plugins:panel-close",
} as const;

/** main → window events. */
export const pluginEventChannels = {
  /** The plugin list changed (state, badge, settings): payload PluginSummary[]. */
  changed: "plugins:changed",
  /** A worker posted to its panels: payload PluginPanelPush. */
  panelPush: "plugins:panel-push",
} as const;

export type PluginWorkerState = "stopped" | "starting" | "running" | "restarting" | "errored" | "draining" | "idle";

export interface PluginSummary {
  key: string;
  id: string;
  name: string;
  nameEn?: string;
  version?: string;
  description?: string;
  descriptionEn?: string;
  enabled: boolean;
  /** Why the plugin cannot run at all (bad manifest, missing build). */
  error?: string;
  workerState: PluginWorkerState;
  /** The last crash or start failure. */
  workerError?: string;
  badge: number;
  panels: Array<{ id: string; title: string; titleEn?: string; icon?: string }>;
  commands: Array<{ id: string; title: string; titleEn?: string }>;
  settings: PluginSetting[];
  settingValues: Record<string, unknown>;
  capabilities: PluginCapabilityKind[];
  remotePaths: string[];
  schedules: Array<{ id: string; title: string; titleEn?: string; lastRunAt?: string; nextRunAt?: string; lastError?: string; lastState?: string }>;
  mcpTools: Array<{ name: string; readOnly: boolean }>;
}

export interface PluginPanelEntry {
  /** Authorizes this panel's calls; main binds it to the plugin and panel. */
  token: string;
  partition: string;
  url: string;
}

export interface PluginPanelCall {
  token: string;
  method: string;
  params?: unknown;
  /** The serial of the user gesture the guest preload stamped, 0 without one. */
  gesture?: number;
}

export type PluginPanelCallOutcome = PluginHostCallOutcome;

export interface PluginPanelPush {
  pluginKey: string;
  event: string;
  payload: unknown;
}
