import { agentCatalogInvokeChannels } from "../agent-launch-defaults";
import { providerAccountInvokeChannels } from "../provider-accounts";
import { agentAccessInvokeChannels } from "./agent-access-channels";
import { agentHubInvokeChannels } from "./agent-hub-channels";
import { pluginModelInvokeChannels } from "./plugin-model-channels";
import { botGlobalInvokeChannels } from "./bot-global-channels";
import { terminalSettingsInvokeChannels } from "./terminal-channels";
import { appearanceInvokeChannels } from "./appearance-channels";
import { notificationInvokeChannels } from "./notification-channels";
import { statsInvokeChannels } from "./stats-channels";
import { floatingWorkspaceInvokeChannels } from "./floating-workspace-channels";
import { surfaceWorkbenchInvokeChannels } from "../surface-workbench";

/** Domain-owned invoke lists; adding within a domain does not require editing the preload bridge. */
export const settingsInvokeChannels: readonly string[] = [
  ...agentAccessInvokeChannels,
  ...agentHubInvokeChannels,
  ...pluginModelInvokeChannels,
  ...agentCatalogInvokeChannels,
  ...providerAccountInvokeChannels,
  ...botGlobalInvokeChannels,
  ...terminalSettingsInvokeChannels,
  ...appearanceInvokeChannels,
  ...notificationInvokeChannels,
  ...statsInvokeChannels,
  ...floatingWorkspaceInvokeChannels,
  ...surfaceWorkbenchInvokeChannels,
];
