import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import { brainProviderLabels, type BrainModelOption } from "../../shared/bot-contracts";
import { INLINE_AI_PROVIDER_META } from "../../shared/code-editor-settings";
import { isNativeDailyChatDriver, type DailyChatApiProvider, type DailyChatCliProvider, type DailyChatModelOption, type DailyChatModelsResponse } from "../../shared/daily-chat";
import {
  DEEPSEEK_DEFAULT_PLUGIN_MODEL, normalizePluginModelBaseUrl, pluginModelBaseUrlProblem,
  pluginModelNameProblem, pluginModelProviderInfo, pluginModelProviders,
  type PluginModelSettings,
} from "../../shared/plugins/plugin-model-settings";
import { SYSTEM_ACCOUNT_ID, type ProviderAccountState } from "../../shared/provider-accounts";
import type { BrainModelCatalogService } from "../executions/BrainModelCatalog";
import { loginEnvironment } from "../login-environment";
import type { ProviderAccountService } from "../provider-accounts/ProviderAccountService";

const cliProviders: readonly DailyChatCliProvider[] = ["codex", "claude", "gemini", "antigravity", "opencode"];
const apiProviders: readonly DailyChatApiProvider[] = [...pluginModelProviders, "gemini"];

export function isDailyChatCliProvider(value: unknown): value is DailyChatCliProvider {
  return cliProviders.some((provider) => provider === value);
}

export function isDailyChatApiProvider(value: unknown): value is DailyChatApiProvider {
  return apiProviders.some((provider) => provider === value);
}

export interface DailyChatModelCatalogOptions {
  brainModelCatalog: Pick<BrainModelCatalogService, "get"> & Partial<Pick<BrainModelCatalogService, "invalidate" | "discoveryPending">>;
  providerAccounts: Pick<ProviderAccountService, "getSnapshot">;
  settings: () => PluginModelSettings;
  hasSecret: (secretId: string) => Promise<boolean>;
  env?: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  findCli?: (provider: DailyChatCliProvider) => Promise<string | undefined>;
}

export function dailyChatApiProviderInfo(provider: DailyChatApiProvider) {
  return provider === "gemini" ? {
    baseUrl: INLINE_AI_PROVIDER_META.gemini.defaultBaseUrl,
    secretId: INLINE_AI_PROVIDER_META.gemini.secretId,
    keyLabel: "Gemini API 密钥",
  } : pluginModelProviderInfo[provider];
}

export function dailyChatApiEndpoint(provider: DailyChatApiProvider, settings: PluginModelSettings) {
  const baseUrl = normalizePluginModelBaseUrl(dailyChatApiProviderInfo(provider).baseUrl ?? settings.customBaseUrl);
  if (!baseUrl || pluginModelBaseUrlProblem(baseUrl)) return undefined;
  return {
    baseUrl,
    endpointFingerprint: createHash("sha256").update(baseUrl).digest("hex").slice(0, 16),
    endpointHost: new URL(baseUrl).host,
  };
}

export function dailyChatEnvApiKey(provider: DailyChatApiProvider, env: NodeJS.ProcessEnv): string | undefined {
  return env[INLINE_AI_PROVIDER_META[provider].envVar]?.trim() || undefined;
}

export async function findDailyChatCli(provider: DailyChatCliProvider, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  const { HOME, PATH } = env ?? await loginEnvironment();
  const home = HOME?.trim() || homedir();
  const name = provider === "antigravity" ? "agy" : provider;
  const directories = new Set([
    ...(PATH ?? "").split(delimiter).filter(Boolean), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin",
    `${home}/.local/bin`, `${home}/.opencode/bin`, `${home}/.npm-global/bin`,
  ]);
  for (const directory of directories) {
    const executable = resolve(directory, name);
    try {
      await access(executable, constants.X_OK);
      if ((await stat(executable)).isFile()) return executable;
    } catch { /* Try the next installation directory. */ }
  }
  return undefined;
}

function cliModels(
  provider: DailyChatCliProvider, models: BrainModelOption[], state: ProviderAccountState | undefined, installed: boolean,
): DailyChatModelOption[] {
  const native = isNativeDailyChatDriver(provider);
  if (provider !== "codex" && provider !== "claude" && !installed) return [];
  const labels = brainProviderLabels[provider];
  const accounts = [
    { id: SYSTEM_ACCOUNT_ID, label: "系统默认", authenticated: provider === "antigravity" || (state?.systemAuthenticated ?? false) },
    ...(state?.accounts ?? []),
  ];
  return accounts.flatMap((account) => {
    // The Bot catalog has the active profile's local model cache. Other profiles keep
    // their own default and only inherit provider-wide aliases from that catalog.
    const choices = models.filter((model) => model.provider === provider && (
      provider === "antigravity" || !model.accountId || model.accountId === account.id || (model.catalogSource === "fallback" && model.id)
    ));
    if (provider === "antigravity" ? !choices.length : !choices.some((model) => model.isDefault || !model.id)) {
      choices.unshift({ provider, id: "", label: `${labels.zh}（默认）`, labelEn: `${labels.en} (default)`, isDefault: true, supportedEfforts: [] });
    }
    return choices.map((model): DailyChatModelOption => {
      const supportedEfforts = native ? [...model.supportedEfforts] : [];
      return {
        id: JSON.stringify([provider, account.id, model.id]),
        driver: provider, provider, providerLabel: labels.zh, providerLabelEn: labels.en,
        model: model.id, label: model.label, labelEn: model.labelEn, isDefault: model.isDefault,
        ...(model.variants ? { variants: model.variants } : {}),
        status: !installed ? "unavailable" : account.authenticated ? "ready" : "candidate",
        ...(!installed ? { unavailableReason: `未找到 ${labels.en} CLI，请先安装。` } : {}),
        binding: {
          kind: "cli", provider, ...(model.id ? { model: model.id } : {}),
          accountId: account.id, accountLabel: account.label,
        },
        capabilities: {
          supportsEffort: supportedEfforts.length > 0, supportedEfforts,
          supportsImages: native, supportsTools: native, resumeMode: native ? "native" : "local-jsonl",
        },
      };
    });
  });
}

export class DailyChatModelCatalogService {
  private cache?: { promise: Promise<DailyChatModelOption[]>; refreshing: boolean; at?: number };
  private revision = 0;

  constructor(private readonly options: DailyChatModelCatalogOptions) {}

  async response(refresh = false): Promise<DailyChatModelsResponse> {
    const revision = this.revision;
    const models = await this.list(refresh);
    // Discovery can also finish while list() is still reading other providers.
    return this.options.brainModelCatalog.discoveryPending || revision !== this.revision
      ? { models, discoveryPending: true } : { models };
  }

  async list(refresh = false): Promise<DailyChatModelOption[]> {
    const age = this.cache?.at === undefined ? 0 : Date.now() - this.cache.at;
    if (!this.cache || age < 0 || age >= 15_000 || (refresh && !this.cache.refreshing)) {
      const entry: NonNullable<typeof this.cache> = { promise: this.load(refresh), refreshing: refresh };
      this.cache = entry;
      void entry.promise.then(
        (models) => {
          entry.refreshing = false;
          entry.at = Date.now();
          // A default alone after a failed AGY discovery must not pin an empty catalog.
          const agy = models.filter((option) => option.driver === "antigravity");
          if (this.cache === entry && agy.some((option) => option.status === "ready") && !agy.some((option) => option.model)) {
            this.cache = undefined;
          }
        },
        () => { if (this.cache === entry) this.invalidateLocalOnly(); },
      );
    }
    return structuredClone(await this.cache.promise);
  }

  invalidateLocalOnly(): void {
    this.revision++;
    this.cache = undefined;
  }

  invalidate(): void {
    this.invalidateLocalOnly();
    this.options.brainModelCatalog.invalidate?.();
  }

  private async load(refresh: boolean): Promise<DailyChatModelOption[]> {
    if (refresh) this.options.brainModelCatalog.invalidate?.();
    const current = this.options.settings();
    const settings = { ...current, models: { ...current.models } };
    const [models, snapshot, installations] = await Promise.all([
      this.options.brainModelCatalog.get(),
      this.options.providerAccounts.getSnapshot({ refresh, probeSystemCredentials: false }).catch(() => undefined),
      Promise.all(cliProviders.map((provider) =>
        (this.options.findCli?.(provider) ?? findDailyChatCli(provider)).catch(() => undefined))),
    ]);
    const api = await Promise.all(apiProviders.map((provider) => this.apiModels(provider, models, settings)));
    return [
      ...cliProviders.flatMap((provider, index) => cliModels(
        provider, models, provider === "antigravity" ? undefined : snapshot?.providers[provider], Boolean(installations[index]),
      )),
      ...api.flat(),
    ];
  }

  private async apiModels(provider: DailyChatApiProvider, models: BrainModelOption[], settings: PluginModelSettings): Promise<DailyChatModelOption[]> {
    const endpoint = dailyChatApiEndpoint(provider, settings);
    if (!endpoint) return [];
    const info = dailyChatApiProviderInfo(provider);
    const hasKey = await this.options.hasSecret(info.secretId).catch(() => false)
      || Boolean(dailyChatEnvApiKey(provider, await this.options.env ?? process.env));
    const gemini = INLINE_AI_PROVIDER_META.gemini;
    if (provider === "gemini" && !hasKey) return [];
    const fallback = provider === "gemini" ? gemini.defaultModel
      : provider === "deepseek" ? DEEPSEEK_DEFAULT_PLUGIN_MODEL : provider === "openai" ? "gpt-4o-mini" : "";
    const current = provider === "gemini" ? fallback : settings.models[provider]?.trim() || fallback;
    const choices = new Map<string, string>();
    if (provider !== "gemini") {
      for (const model of models) {
        if (model.provider === provider) choices.set(model.id, model.label);
      }
    }
    for (const model of provider === "gemini" ? [current, ...gemini.suggestedModels] : [current, fallback]) {
      if (!choices.has(model)) choices.set(model, model);
    }
    const { endpointFingerprint, endpointHost } = endpoint;
    const labels = provider === "gemini" ? { zh: "Gemini API", en: "Gemini API" } : brainProviderLabels[provider];
    return [...choices].flatMap(([model, label]): DailyChatModelOption[] => !model || pluginModelNameProblem(model) ? [] : [{
      id: JSON.stringify(provider === "gemini" ? ["api", provider, endpointFingerprint, model] : [provider, endpointFingerprint, model]),
      driver: "api", provider, providerLabel: labels.zh, providerLabelEn: labels.en,
      model, label, isDefault: model === current, status: hasKey ? "ready" : "unconfigured",
      ...(!hasKey ? { unavailableReason: `尚未配置 ${info.keyLabel}` } : {}),
      binding: { kind: "api", provider, model, endpointFingerprint, endpointHost },
      capabilities: { supportsEffort: false, supportedEfforts: [], supportsImages: true, supportsTools: false, resumeMode: "local-jsonl" },
    }]);
  }
}
