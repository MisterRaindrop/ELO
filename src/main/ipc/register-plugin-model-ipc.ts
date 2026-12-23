import { agentSecretIds, pluginModelChannels } from "../../shared/settings/plugin-model-channels";
import type { KeychainService } from "../hosts";
import { isPluginModelProvider } from "../../shared/plugins/plugin-model-settings";
import { PluginModelCatalogService } from "../plugins/plugin-model-catalog";

export interface PluginModelSettingsIpcDependencies {
  keychain: Pick<KeychainService, "referenceForAgent" | "getSecret" | "setSecret" | "deleteSecret">;
  availabilityChanged(): void;
  retryHeldHandoffs(): void;
  fetchModels?: typeof fetch;
  catalog?: PluginModelCatalogService;
}

/** Provider keys shared by plugin models and the DeepSeek Agent. registerBotIpc guards these calls. */
export function pluginModelSettingsHandlers({ keychain, availabilityChanged, retryHeldHandoffs, fetchModels, catalog: sharedCatalog }: PluginModelSettingsIpcDependencies) {
  const readSecret = async (id: string): Promise<string | null> => keychain.getSecret(keychain.referenceForAgent(id));
  const catalog = sharedCatalog ?? new PluginModelCatalogService({
    apiKey: readSecret,
    fetch: fetchModels ?? ((url, init) => fetch(url, init)),
  });
  const secretAgentId = (input: unknown): string => {
    const agentId = (input as { agentId?: unknown } | null)?.agentId;
    if (typeof agentId !== "string" || !agentSecretIds.includes(agentId)) throw new Error("不支持为这个 Agent 保存密钥");
    return agentId;
  };
  return {
    [pluginModelChannels.catalog]: async (input: unknown) => {
      const value = input as { provider?: unknown; customBaseUrl?: unknown; refresh?: unknown } | null;
      if (!value || !isPluginModelProvider(value.provider) || typeof value.refresh !== "boolean"
        || (value.customBaseUrl !== undefined && typeof value.customBaseUrl !== "string")) throw new Error("Invalid model catalog request");
      return catalog.get({ provider: value.provider, customBaseUrl: value.customBaseUrl, refresh: value.refresh });
    },
    [pluginModelChannels.agentSecretStatus]: async () => Object.fromEntries(await Promise.all(agentSecretIds.map(async (agentId) =>
      [agentId, Boolean(await readSecret(agentId).catch(() => null))]))),
    [pluginModelChannels.agentSecretSet]: async (input: unknown) => {
      const agentId = secretAgentId(input);
      const secret = (input as { secret?: unknown }).secret;
      if (typeof secret !== "string" || !secret.trim() || secret.length > 500 || /\s/u.test(secret.trim())) throw new Error("密钥格式不对");
      await keychain.setSecret(keychain.referenceForAgent(agentId), secret.trim()).catch(() => { throw new Error("Could not save API key"); });
      catalog.invalidateSecret(agentId);
      availabilityChanged();
      // Work held for lack of an Agent may run now.
      retryHeldHandoffs();
      return true;
    },
    [pluginModelChannels.agentSecretClear]: async (input: unknown) => {
      const agentId = secretAgentId(input);
      const result = await keychain.deleteSecret(keychain.referenceForAgent(agentId)).catch(() => { throw new Error("Could not clear API key"); });
      catalog.invalidateSecret(agentId);
      availabilityChanged();
      return result;
    },
  };
}
