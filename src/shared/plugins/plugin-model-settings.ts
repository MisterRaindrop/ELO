import type { ModelPurpose } from "../../../plugins/knowledge/src/host-api";
import { isSafeAccountId, SYSTEM_ACCOUNT_ID } from "../provider-accounts";

/**
 * Which model plugins reach through `model.complete` (设置 → AI 提供商账户 → 插件用的模型).
 * Only the part that is not secret lives here and in Core's settings table; each provider's API
 * key stays in the Keychain under its own `agentSecretIds` slot and never comes back to the window.
 */
export const pluginModelProviders = ["deepseek", "openai", "custom"] as const;
export type PluginModelProvider = (typeof pluginModelProviders)[number];

export const pluginReasoningEfforts = ["none", "minimal", "low", "medium", "high", "xhigh"] as const;
export type PluginReasoningEffort = (typeof pluginReasoningEfforts)[number];

export function isPluginReasoningEffort(value: unknown): value is PluginReasoningEffort {
  return typeof value === "string" && (pluginReasoningEfforts as readonly string[]).includes(value);
}

export const pluginModelPurposes = ["summary", "experience", "skill", "report"] as const satisfies readonly ModelPurpose[];

export interface PluginCliFallbackSettings {
  enabled: boolean;
  consented: boolean;
  provider: "claude" | "codex";
  accountId?: string;
  budgets: Record<ModelPurpose, number>;
}

export const defaultPluginCliFallbackSettings: PluginCliFallbackSettings = {
  enabled: false,
  consented: false,
  provider: "claude",
  budgets: { summary: 30, experience: 10, skill: 5, report: 5 },
};

export interface PluginModelSettings {
  provider: PluginModelProvider;
  /** The model name per provider; "" is unset: DeepSeek then uses its default, the others refuse to call. */
  models: Record<PluginModelProvider, string>;
  /** Base URL of the 「其他（OpenAI 兼容）」 API, without `/chat/completions`, e.g. http://127.0.0.1:11434/v1; "" while unset. */
  customBaseUrl: string;
  /** Optional `reasoning_effort` passed to reasoning-capable API models; `""` clears back to default. */
  reasoningEffort?: PluginReasoningEffort | "";
  cliFallback?: PluginCliFallbackSettings;
}

export interface PluginModelProviderInfo {
  /** The choice as the settings page shows it. */
  label: string;
  /** The provider as error messages name it. */
  name: string;
  /** Its API key as the settings page and messages name it. */
  keyLabel: string;
  /** The preset base URL; the custom provider takes the user's. */
  baseUrl?: string;
  /** The Keychain slot of its API key (`agentSecretIds`). */
  secretId: string;
  /** An example for the empty model field; never sent. */
  modelPlaceholder: string;
}

/**
 * DeepSeek's model while its field is blank: the DeepSeek Agent's own model (`DEEPSEEK_MODEL` in
 * src/main/agents/deepseek.ts, which a test keeps equal to this).
 */
export const DEEPSEEK_DEFAULT_PLUGIN_MODEL = "deepseek-v4-pro";

export const pluginModelProviderInfo: Record<PluginModelProvider, PluginModelProviderInfo> = {
  deepseek: { label: "DeepSeek", name: "DeepSeek", keyLabel: "DeepSeek API 密钥", baseUrl: "https://api.deepseek.com", secretId: "deepseek", modelPlaceholder: `默认 ${DEEPSEEK_DEFAULT_PLUGIN_MODEL}` },
  openai: { label: "OpenAI", name: "OpenAI", keyLabel: "OpenAI API 密钥", baseUrl: "https://api.openai.com/v1", secretId: "openai", modelPlaceholder: "例如 gpt-4o-mini" },
  custom: { label: "其他（OpenAI 兼容）", name: "OpenAI 兼容接口", keyLabel: "OpenAI 兼容接口的 API 密钥", secretId: "openai-compatible", modelPlaceholder: "例如 qwen2.5:7b" },
};

/** Today's behaviour: DeepSeek with its default model and the DeepSeek Agent's key. */
export const defaultPluginModelSettings: PluginModelSettings = {
  provider: "deepseek",
  models: { deepseek: "", openai: "", custom: "" },
  customBaseUrl: "",
};

const MODEL_NAME_MAX = 200;
/** An OpenAI-style key (`sk-…`, `sk-proj-…`), pasted where a name or address goes. */
const KEY_LIKE = /^sk-[A-Za-z0-9_-]{16,}$/u;
const BASE_URL_MAX = 500;

export function isPluginModelProvider(value: unknown): value is PluginModelProvider {
  return typeof value === "string" && (pluginModelProviders as readonly string[]).includes(value);
}

/** What is wrong with a model name as typed, or undefined; blank is allowed (unset). */
export function pluginModelNameProblem(name: string): string | undefined {
  const value = name.trim();
  if (value.length > MODEL_NAME_MAX) return `模型名太长（最多 ${MODEL_NAME_MAX} 个字符）`;
  if (/[\s\p{Cc}]/u.test(value)) return "模型名里不能有空格或换行";
  // A key pasted into the wrong box would otherwise be saved in the settings table.
  if (KEY_LIKE.test(value)) return "这里填模型名，密钥请填在密钥框里";
  return undefined;
}

/** The base URL as kept: trimmed, without trailing slashes or a pasted `/chat/completions`. */
export function normalizePluginModelBaseUrl(text: string): string {
  return text.trim().replace(/\/+$/u, "").replace(/\/chat\/completions$/iu, "").replace(/\/+$/u, "");
}

/** What is wrong with the 「其他（OpenAI 兼容）」 base URL as typed, or undefined; blank is allowed (unset). */
export function pluginModelBaseUrlProblem(text: string): string | undefined {
  const value = normalizePluginModelBaseUrl(text);
  if (!value) return undefined;
  if (value.length > BASE_URL_MAX) return `基础地址太长（最多 ${BASE_URL_MAX} 个字符）`;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return "基础地址格式如 https://example.com/v1";
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return "基础地址要以 https:// 或 http:// 开头";
  // Credentials or query parameters would be kept in the settings table in plain text.
  if (url.username || url.password) return "基础地址里不能带账号密码，密钥请填在密钥框里";
  if (value.includes("?") || value.includes("#")) return "基础地址不能带 ? 或 # 后面的参数";
  if (url.pathname.split("/").some((segment) => KEY_LIKE.test(decoded(segment)))) return "基础地址里不能带密钥，密钥请填在密钥框里";
  // The key goes in a header; over plain http it would cross the network readable.
  if (url.protocol === "http:" && !isNearbyHost(url.hostname)) return "远程的基础地址要用 https://，http:// 只能用于本机或局域网地址";
  return undefined;
}

function decoded(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** This Mac, a private network (RFC 1918, Tailscale's 100.64/10, IPv6 ULA) or an mDNS name. */
function isNearbyHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "::1" || /^f[cd][0-9a-f]{2}:/u.test(host)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}

export function isPluginCliBudget(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function isCliProvider(value: unknown): value is PluginCliFallbackSettings["provider"] {
  return value === "claude" || value === "codex";
}

function isCliAccountId(value: unknown): value is string {
  return value === SYSTEM_ACCOUNT_ID || isSafeAccountId(value);
}

function readCliFallback(value: Record<string, unknown>): PluginCliFallbackSettings {
  const budgets = { ...defaultPluginCliFallbackSettings.budgets };
  const stored = record(value.budgets);
  for (const purpose of pluginModelPurposes) {
    const limit = stored?.[purpose];
    // A malformed stored limit must not grant more calls.
    if (limit !== undefined) budgets[purpose] = isPluginCliBudget(limit) ? limit : 0;
  }
  const provider = isCliProvider(value.provider) ? value.provider : undefined;
  const accountId = provider && isCliAccountId(value.accountId) ? value.accountId : undefined;
  return {
    enabled: Boolean(provider) && value.enabled === true,
    consented: Boolean(accountId) && value.consented === true,
    provider: provider ?? defaultPluginCliFallbackSettings.provider,
    ...(accountId !== undefined ? { accountId } : {}),
    budgets,
  };
}

function parseCliFallback(input: unknown): PluginCliFallbackSettings {
  const value = record(input);
  if (!value || !isCliProvider(value.provider) || typeof value.enabled !== "boolean" || typeof value.consented !== "boolean"
    || (value.accountId !== undefined && !isCliAccountId(value.accountId))
    || (value.consented && value.accountId === undefined)) {
    throw new Error("插件用的模型：CLI 回退设置无效");
  }
  const budgets = record(value.budgets);
  if (!budgets || pluginModelPurposes.some((purpose) => !isPluginCliBudget(budgets[purpose]))) {
    throw new Error("插件用的模型：CLI 每日预算必须是非负整数");
  }
  return readCliFallback(value);
}

/** The stored value, read leniently: anything missing or malformed falls back to the default (DeepSeek). */
export function readPluginModelSettings(value: unknown): PluginModelSettings {
  const stored = typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
  const models = typeof stored.models === "object" && stored.models !== null ? stored.models as Record<string, unknown> : {};
  const fallback = record(stored.cliFallback);
  return {
    provider: isPluginModelProvider(stored.provider) ? stored.provider : defaultPluginModelSettings.provider,
    models: Object.fromEntries(pluginModelProviders.map((provider) => [
      provider, typeof models[provider] === "string" ? (models[provider] as string).trim() : defaultPluginModelSettings.models[provider],
    ])) as Record<PluginModelProvider, string>,
    customBaseUrl: typeof stored.customBaseUrl === "string" ? normalizePluginModelBaseUrl(stored.customBaseUrl) : defaultPluginModelSettings.customBaseUrl,
    ...(isPluginReasoningEffort(stored.reasoningEffort) ? { reasoningEffort: stored.reasoningEffort } : {}),
    ...(fallback ? { cliFallback: readCliFallback(fallback) } : {}),
  };
}

/** A value to save, checked; a field left out keeps `current`. Throws an Error that says what is wrong. */
export function parsePluginModelSettings(input: unknown, current: PluginModelSettings): PluginModelSettings {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("插件用的模型设置无效");
  const value = input as Record<string, unknown>;
  if (value.provider !== undefined && !isPluginModelProvider(value.provider)) throw new Error("插件用的模型：没有这个服务商");
  if (value.models !== undefined && (typeof value.models !== "object" || value.models === null || Array.isArray(value.models))) throw new Error("插件用的模型：模型名无效");
  const models = (value.models ?? {}) as Record<string, unknown>;
  const next: PluginModelSettings = {
    provider: (value.provider as PluginModelProvider | undefined) ?? current.provider,
    models: { ...current.models },
    customBaseUrl: current.customBaseUrl,
    ...(current.reasoningEffort ? { reasoningEffort: current.reasoningEffort } : {}),
    ...(current.cliFallback ? { cliFallback: current.cliFallback } : {}),
  };
  for (const provider of pluginModelProviders) {
    const name = models[provider];
    if (name === undefined) continue;
    if (typeof name !== "string") throw new Error("插件用的模型：模型名无效");
    const problem = pluginModelNameProblem(name);
    if (problem) throw new Error(`插件用的模型：${problem}`);
    next.models[provider] = name.trim();
  }
  if (value.customBaseUrl !== undefined) {
    if (typeof value.customBaseUrl !== "string") throw new Error("插件用的模型：基础地址无效");
    const problem = pluginModelBaseUrlProblem(value.customBaseUrl);
    if (problem) throw new Error(`插件用的模型：${problem}`);
    next.customBaseUrl = normalizePluginModelBaseUrl(value.customBaseUrl);
  }
  if (value.reasoningEffort !== undefined) {
    if (value.reasoningEffort === "" || value.reasoningEffort === null) {
      delete next.reasoningEffort;
    } else if (isPluginReasoningEffort(value.reasoningEffort)) {
      next.reasoningEffort = value.reasoningEffort;
    } else {
      throw new Error("插件用的模型：思考深度设置无效");
    }
  }
  if (value.cliFallback !== undefined) next.cliFallback = parseCliFallback(value.cliFallback);
  return next;
}
