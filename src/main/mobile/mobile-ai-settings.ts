import {
  isActivityAiSummaryProvider,
  type ActivityAiSummarySettingsSnapshot,
} from "../../shared/activity";
import { hasUnsafeText } from "../../shared/bot-text-scan";
import type { PluginModelCatalog, PluginModelCatalogRequest } from "../../shared/plugins/plugin-model-catalog";
import {
  isPluginModelProvider,
  pluginModelBaseUrlProblem,
  pluginModelNameProblem,
  pluginModelProviderInfo,
  pluginModelProviders,
  type PluginModelSettings,
} from "../../shared/plugins/plugin-model-settings";
import type { ProviderAccountPreferences } from "../../shared/provider-accounts";
import { resolveActivityAiSummaryTarget } from "../activity/activity-ai-summary";
import { createMobileTextRedactor } from "./mobile-credential-text";

type ClaudeUsagePolling = ProviderAccountPreferences["claudeUsagePolling"];
type MaybePromise<T> = T | Promise<T>;

export interface MobileAiSettingsSnapshot {
  aiSummary: ActivityAiSummarySettingsSnapshot;
  pluginModel: Pick<PluginModelSettings, "provider" | "models" | "customBaseUrl">;
  claudeUsagePolling: ClaudeUsagePolling;
}

export interface MobilePluginModelCatalog extends Pick<PluginModelCatalog, "status" | "fetchedAt"> {
  models: Array<{ id: string; label?: string }>;
}

export interface MobileAiSettingsDependencies {
  getAiSummarySettings(): MaybePromise<ActivityAiSummarySettingsSnapshot>;
  saveAiSummarySettings(input: unknown): unknown;
  getPluginModelSettings(): MaybePromise<PluginModelSettings>;
  savePluginModelSettings(settings: PluginModelSettings): unknown;
  getPluginModelCatalog(input: Pick<PluginModelCatalogRequest, "provider" | "refresh">): MaybePromise<MobilePluginModelCatalog>;
  getClaudeUsagePolling(): MaybePromise<ClaudeUsagePolling>;
  setClaudeUsagePolling(enabled: ClaudeUsagePolling): unknown;
  onClaudeUsagePollingEnabled?(): MaybePromise<void>;
  getProviderSecrets?(): Promise<readonly string[]>;
}

function requireFields(input: unknown, allowed: readonly string[], message: string): Record<string, unknown> {
  if (!input || typeof input !== "object") throw new Error(message);
  const prototype = Object.getPrototypeOf(input);
  if ((prototype !== Object.prototype && prototype !== null) ||
      Reflect.ownKeys(input).some((key) => typeof key !== "string" || !allowed.includes(key))) {
    throw new Error(message);
  }
  return input as Record<string, unknown>;
}

const redactCredentialText = createMobileTextRedactor();

function readModelUpdates(input: unknown): Partial<PluginModelSettings["models"]> {
  const models = requireFields(input, pluginModelProviders, "Use model names for DeepSeek, OpenAI, or Custom.");
  const updates: Partial<PluginModelSettings["models"]> = {};
  for (const provider of pluginModelProviders) {
    if (!Object.hasOwn(models, provider)) continue;
    const name = models[provider];
    if (typeof name !== "string") throw new Error("Model names must be strings.");
    const problem = pluginModelNameProblem(name);
    if (problem) throw new Error(problem);
    if (redactCredentialText(name) !== name || hasUnsafeText(name.trim())) throw new Error("Enter a model name without credentials or hidden characters.");
    updates[provider] = name.trim();
  }
  return updates;
}

function publicModels(models: PluginModelSettings["models"], publicText: (value: unknown) => string): PluginModelSettings["models"] {
  return {
    deepseek: publicText(models.deepseek),
    openai: publicText(models.openai),
    custom: publicText(models.custom),
  };
}

async function withPublicError<T>(operation: () => MaybePromise<T>, message: string): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error(message);
  }
}

export function createMobileAiSettingsHandlers(deps: MobileAiSettingsDependencies) {
  // Serialize the read/modify/write of partial updates from mobile clients.
  let pluginModelWrite = Promise.resolve();
  let claudePollingWrite = Promise.resolve();

  async function publicTextFilter() {
    const redact = createMobileTextRedactor(await deps.getProviderSecrets?.());
    return (value: unknown) => typeof value === "string" && !hasUnsafeText(value) && redact(value) === value ? value : "";
  }

  const get = (): Promise<MobileAiSettingsSnapshot> => withPublicError(async () => {
    const [aiSummary, pluginModel, claudeUsagePolling, publicText] = await Promise.all([
      Promise.resolve().then(() => deps.getAiSummarySettings()),
      Promise.resolve().then(() => deps.getPluginModelSettings()),
      Promise.resolve().then(() => deps.getClaudeUsagePolling()),
      publicTextFilter(),
    ]);
    const { settings, resolved, availableProviders } = aiSummary;
    const expectedReason = resolveActivityAiSummaryTarget(settings, pluginModel, availableProviders).reason;
    const reason = resolved.reason === expectedReason ? publicText(expectedReason) : "";
    const provider = isPluginModelProvider(resolved.provider) ? resolved.provider : "deepseek";
    const customBaseUrl = publicText(pluginModel.customBaseUrl);
    return {
      aiSummary: {
        settings: {
          enabled: settings.enabled === true,
          provider: isActivityAiSummaryProvider(settings.provider) ? settings.provider : "follow-default",
          models: publicModels(settings.models, publicText),
        },
        resolved: {
          ready: resolved.ready === true,
          provider,
          providerLabel: pluginModelProviderInfo[provider].label,
          model: publicText(resolved.model),
          ...(reason ? { reason } : {}),
        },
        availableProviders: {
          deepseek: availableProviders.deepseek === true,
          openai: availableProviders.openai === true,
          custom: availableProviders.custom === true,
        },
      },
      pluginModel: {
        provider: isPluginModelProvider(pluginModel.provider) ? pluginModel.provider : "deepseek",
        models: publicModels(pluginModel.models, publicText),
        customBaseUrl: pluginModelBaseUrlProblem(customBaseUrl) ? "" : customBaseUrl,
      },
      claudeUsagePolling: claudeUsagePolling === true,
    };
  }, "Could not read AI settings on the Mac.");

  return {
    get,
    async saveAiSummarySettings(input: unknown): Promise<MobileAiSettingsSnapshot> {
      const fields = requireFields(input, ["enabled", "provider", "models"], "Invalid AI summary settings.");
      if (Object.hasOwn(fields, "enabled") && typeof fields.enabled !== "boolean") throw new Error("The AI summary switch must be on or off.");
      if (Object.hasOwn(fields, "provider") && !isActivityAiSummaryProvider(fields.provider)) throw new Error("Invalid AI summary provider.");
      if (Object.hasOwn(fields, "models")) readModelUpdates(fields.models);
      await withPublicError(() => deps.saveAiSummarySettings(input), "Could not save AI summary settings on the Mac.");
      return get();
    },
    async savePluginModel(input: unknown): Promise<MobileAiSettingsSnapshot> {
      const fields = requireFields(input, ["provider", "models"], "Invalid plugin model settings.");
      const { provider } = fields;
      if (!isPluginModelProvider(provider)) throw new Error("Choose DeepSeek, OpenAI, or Custom as the plugin model provider.");
      const models = Object.hasOwn(fields, "models") ? readModelUpdates(fields.models) : {};
      const write = pluginModelWrite.then(() => withPublicError(async () => {
        const current = await deps.getPluginModelSettings();
        await deps.savePluginModelSettings({ ...current, provider, models: { ...current.models, ...models } });
      }, "Could not save plugin model settings on the Mac."));
      pluginModelWrite = write.catch(() => undefined);
      await write;
      return get();
    },
    async getPluginModelCatalog(input: unknown): Promise<MobilePluginModelCatalog> {
      const { provider, refresh } = requireFields(input, ["provider", "refresh"], "Invalid model catalog request.");
      if (!isPluginModelProvider(provider)) throw new Error("Choose DeepSeek, OpenAI, or Custom to list models.");
      if (refresh !== undefined && typeof refresh !== "boolean") throw new Error("The model catalog refresh flag must be true or false.");
      return withPublicError(async () => {
        const [catalog, publicText] = await Promise.all([
          deps.getPluginModelCatalog({ provider, refresh: refresh ?? false }), publicTextFilter(),
        ]);
        return {
          models: catalog.models.flatMap((model) => {
            const id = publicText(model.id);
            const label = publicText(model.label);
            return id ? [{ id, ...(label ? { label } : {}) }] : [];
          }),
          status: ["fetched", "cached", "built-in-fallback", "unavailable"].includes(catalog.status) ? catalog.status : "unavailable",
          fetchedAt: publicText(catalog.fetchedAt) || null,
        };
      }, "Could not read the model catalog on the Mac.");
    },
    async setClaudeUsagePolling(input: unknown): Promise<MobileAiSettingsSnapshot> {
      const { enabled } = requireFields(input, ["enabled"], "Invalid Claude usage polling settings.");
      if (typeof enabled !== "boolean") throw new Error("The Claude usage polling switch must be on or off.");
      const write = claudePollingWrite.then(() => withPublicError(async () => {
        const shouldNotify = enabled && deps.onClaudeUsagePollingEnabled && !(await deps.getClaudeUsagePolling());
        await deps.setClaudeUsagePolling(enabled);
        if (shouldNotify) {
          try {
            await deps.onClaudeUsagePollingEnabled?.();
          } catch {
            // The preference is saved even if the immediate usage refresh fails.
          }
        }
      }, "Could not update Claude usage polling on the Mac."));
      claudePollingWrite = write.catch(() => undefined);
      await write;
      return get();
    },
  };
}
