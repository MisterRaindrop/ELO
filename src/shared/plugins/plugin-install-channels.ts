import type { PluginCapabilityKind } from "./plugin-capabilities";
import type { PluginCapability } from "./plugin-manifest";

export type ThirdPartyPluginSource =
  | { kind: "local-dir"; path: string }
  | { kind: "git-url"; url: string; ref?: string };

export interface PluginPermissionReview {
  pluginKey: string;
  name: string;
  version: string;
  publisher: string;
  description?: string;
  sha256: string;
  declaredCapabilities: PluginCapability[];
  riskSummary: string[];
  alreadyInstalled: boolean;
}

export interface InstalledThirdPartyPlugin {
  pluginKey: string;
  name: string;
  version: string;
  publisher: string;
  installDir: string;
  source: ThirdPartyPluginSource;
  sha256: string;
  enabled: boolean;
  consentedCapabilities: PluginCapabilityKind[];
  installedAt: string;
  updatedAt: string;
}

export const pluginInstallChannels = {
  inspectSource: "plugin-install:inspect-source",
  install: "plugin-install:install",
  listInstalled: "plugin-install:list-installed",
  setEnabled: "plugin-install:set-enabled",
  updateConsent: "plugin-install:update-consent",
  uninstall: "plugin-install:uninstall",
} as const;

export const pluginInstallInvokeChannels = Object.values(pluginInstallChannels);

export interface PluginInstallInvokeContracts {
  [pluginInstallChannels.inspectSource]: { input: ThirdPartyPluginSource; output: PluginPermissionReview };
  [pluginInstallChannels.install]: {
    input: { source: ThirdPartyPluginSource; sha256: string; consentedCapabilities: PluginCapabilityKind[] };
    output: InstalledThirdPartyPlugin;
  };
  [pluginInstallChannels.listInstalled]: { input: undefined; output: InstalledThirdPartyPlugin[] };
  [pluginInstallChannels.setEnabled]: { input: { pluginKey: string; enabled: boolean }; output: InstalledThirdPartyPlugin };
  [pluginInstallChannels.updateConsent]: {
    input: { pluginKey: string; capabilities: PluginCapabilityKind[] };
    output: InstalledThirdPartyPlugin;
  };
  [pluginInstallChannels.uninstall]: { input: { pluginKey: string }; output: void };
}
