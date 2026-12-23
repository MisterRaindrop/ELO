import { normalizePluginModelBaseUrl, pluginModelBaseUrlProblem, pluginModelNameProblem, pluginModelProviders, type PluginModelProvider, type PluginModelSettings } from "../../../shared/plugins/plugin-model-settings";

/** Validate only the visible provider, retaining the existing hidden-field normalization. */
export function pluginModelOf(value: PluginModelSettings): { pluginModel: PluginModelSettings } | { error: string } {
  // Only the fields of the chosen provider are on screen, so only they hold saving back; a wrong value
  // left in a hidden one is saved as unset instead.
  const chosen = value.provider;
  const models = {} as Record<PluginModelProvider, string>;
  for (const provider of pluginModelProviders) {
    const name = value.models[provider].trim();
    const problem = pluginModelNameProblem(name);
    if (problem && provider === chosen) return { error: problem };
    models[provider] = problem ? "" : name;
  }
  const baseUrlProblem = pluginModelBaseUrlProblem(value.customBaseUrl);
  if (baseUrlProblem && chosen === "custom") return { error: baseUrlProblem };
  const pluginModel: PluginModelSettings = {
    provider: chosen,
    models,
    customBaseUrl: baseUrlProblem ? "" : normalizePluginModelBaseUrl(value.customBaseUrl),
    ...(value.reasoningEffort !== undefined ? { reasoningEffort: value.reasoningEffort } : {}),
  };
  if (value.cliFallback) {
    pluginModel.cliFallback = {
      ...value.cliFallback,
      consented: Boolean(value.cliFallback.accountId) && value.cliFallback.consented,
      budgets: { ...value.cliFallback.budgets },
    };
  }
  return { pluginModel };
}
