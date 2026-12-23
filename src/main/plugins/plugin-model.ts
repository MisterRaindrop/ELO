import { createHash } from "node:crypto";
import { DEEPSEEK_MODEL } from "../agents/deepseek";
import type { ModelPurpose, ModelStatus, ModelStatusReason } from "../../../plugins/knowledge/src/host-api";
import { PluginCallError } from "../../shared/plugins/plugin-protocol";
import {
  defaultPluginCliFallbackSettings,
  normalizePluginModelBaseUrl,
  pluginModelBaseUrlProblem,
  pluginModelNameProblem,
  pluginModelProviderInfo,
  type PluginModelSettings,
  type PluginReasoningEffort,
} from "../../shared/plugins/plugin-model-settings";
import type { PluginCliFallback } from "./plugin-cli-fallback";

export interface PluginCompleteRequest {
  system: string;
  prompt: string;
  json?: boolean;
  maxOutputTokens?: number;
  purpose?: ModelPurpose;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const COMPLETE_TIMEOUT_MS = 180_000;
const SETTINGS_PLACE = "设置 → AI 提供商账户 → 插件用的模型";
/** Added to the system message when the server would not take `response_format`. */
const JSON_ONLY = "只输出一个 JSON 对象，不要输出其他文字。";

/** A provider's name at the start of a Chinese phrase: a space after Latin letters only (「OpenAI 返回」, 「OpenAI 兼容接口返回」). */
const lead = (name: string): string => /[A-Za-z0-9]$/u.test(name) ? `${name} ` : name;

/** Where one call goes, worked out from the settings. */
export interface PluginModelTarget {
  /** The provider as messages name it. */
  name: string;
  /** Its API key as messages name it. */
  keyLabel: string;
  endpoint: string;
  model: string;
  /** The Keychain slot of its key (`agentSecretIds`). */
  secretId: string;
  /** OpenAI's newer models refuse `max_tokens`; DeepSeek and most compatible servers know only it. */
  tokenField: "max_tokens" | "max_completion_tokens";
  /** Optional `reasoning_effort` for reasoning-capable API models. */
  reasoningEffort?: PluginReasoningEffort;
  custom: boolean;
}

class ModelConfigurationError extends PluginCallError {
  constructor(readonly reasonCode: ModelStatusReason, message: string) {
    super("unavailable", message);
  }
}

function configuredModel(settings: PluginModelSettings): string {
  return settings.models[settings.provider].trim() || (settings.provider === "deepseek" ? DEEPSEEK_MODEL.split("/").at(-1)! : "");
}

/** The chosen provider's endpoint and model; refuses while a needed field is unset. */
export function pluginModelTarget(settings: PluginModelSettings): PluginModelTarget {
  const info = pluginModelProviderInfo[settings.provider];
  const custom = settings.provider === "custom";
  const model = configuredModel(settings);
  if (!model) throw new ModelConfigurationError("missing_model", `还没有设置 ${lead(info.name)}的模型名（${SETTINGS_PLACE}）`);
  if (pluginModelNameProblem(model)) throw new ModelConfigurationError("invalid_model", `${lead(info.name)}的模型名无效（${SETTINGS_PLACE}）`);
  const baseUrl = info.baseUrl ?? normalizePluginModelBaseUrl(settings.customBaseUrl);
  if (!baseUrl) throw new ModelConfigurationError("missing_base_url", `还没有设置 ${lead(info.name)}的基础地址（${SETTINGS_PLACE}）`);
  const problem = pluginModelBaseUrlProblem(baseUrl);
  if (problem) throw new ModelConfigurationError("invalid_base_url", `${problem}（${SETTINGS_PLACE}）`);
  return {
    name: info.name, keyLabel: info.keyLabel, endpoint: `${baseUrl}/chat/completions`, model, secretId: info.secretId,
    tokenField: settings.provider === "openai" ? "max_completion_tokens" : "max_tokens",
    ...(settings.reasoningEffort ? { reasoningEffort: settings.reasoningEffort } : {}),
    custom,
  };
}

/** How to shape one request: output-limit field, JSON `response_format`, and optional `reasoning_effort`. */
export interface RequestShape {
  tokenField: "max_tokens" | "max_completion_tokens";
  responseFormat: boolean;
  reasoningEffort?: PluginReasoningEffort | false;
}

/** The `/chat/completions` body. Without `response_format`, a JSON request says so in the system message instead. */
export function pluginModelRequestBody(model: string, request: PluginCompleteRequest, shape: RequestShape): Record<string, unknown> {
  const jsonInPrompt = request.json && !shape.responseFormat;
  const system = jsonInPrompt ? (request.system ? `${request.system}\n\n${JSON_ONLY}` : JSON_ONLY) : request.system;
  return {
    model,
    messages: [{ role: "system", content: system }, { role: "user", content: request.prompt }],
    stream: false,
    ...(request.maxOutputTokens ? { [shape.tokenField]: request.maxOutputTokens } : {}),
    ...(request.json && shape.responseFormat ? { response_format: { type: "json_object" } } : {}),
    ...(shape.reasoningEffort ? { reasoning_effort: shape.reasoningEffort } : {}),
  };
}

/** A 400 saying the model wants `max_completion_tokens` (OpenAI's o-series and GPT-5, also behind compatible gateways). */
export function rejectsMaxTokens(status: number, body: string): boolean {
  if (status !== 400 && status !== 422) return false;
  return /max_completion_tokens/u.test(body) || (/max_tokens/u.test(body) && /unsupported|not supported|unrecognized|unknown|extra (?:inputs|fields)/iu.test(body));
}

/** A 400 turning down `response_format` (servers without JSON mode, or with only `json_schema`). */
export function rejectsResponseFormat(status: number, body: string): boolean {
  return (status === 400 || status === 422) && /response_format|json_object/iu.test(body);
}

/** A 400 turning down `reasoning_effort` (non-reasoning models, or an unsupported effort level on this model). */
export function rejectsReasoningEffort(status: number, body: string): boolean {
  return (status === 400 || status === 422) && /reasoning_effort/iu.test(body);
}

/** The JSON inside one code fence, when a model without JSON mode wrapped its answer in one. */
function withoutFence(text: string): string {
  const fenced = /^\s*```(?:json)?[^\S\n]*\n([\s\S]*?)\n?```\s*$/iu.exec(text);
  return fenced ? fenced[1] : text;
}

/**
 * `model.complete` for plugins: one chat completion against the model chosen in 设置 → AI 提供商账户 →
 * 插件用的模型: DeepSeek (the default, with the DeepSeek Agent's key), OpenAI, or another
 * OpenAI-compatible API. The Bot reaches DeepSeek only through OpenCode, which has no plain
 * completion, so this is the minimal direct path. The key goes only into the request header: it is
 * never logged nor put in an error, and no text of the server's reply is put in one either.
 *
 * When a server turns down `max_tokens` or `response_format`, the call is sent once more without it;
 * once such a try is answered, later calls to that endpoint and model skip the refused field (kept in
 * memory until restart).
 */
export class PluginModel {
  private readonly learned = new Map<string, Partial<RequestShape>>();
  private localCliFallback?: PluginCliFallback;

  constructor(
    private readonly settings: () => PluginModelSettings,
    private readonly apiKey: (secretId: string) => Promise<string | null>,
    private readonly fetchImpl: FetchLike,
    private readonly cliFallback?: Pick<PluginCliFallback, "complete" | "status">,
  ) {}

  private readSettings(): PluginModelSettings {
    try {
      return this.settings();
    } catch {
      throw new ModelConfigurationError("settings_error", "读不到插件用的模型设置");
    }
  }

  private async readProviderKey(settings: PluginModelSettings): Promise<string | null> {
    const info = pluginModelProviderInfo[settings.provider];
    try {
      return await this.apiKey(info.secretId);
    } catch {
      throw new ModelConfigurationError("keychain_error", `读不到 ${info.keyLabel}，请检查钥匙串（${SETTINGS_PLACE}）`);
    }
  }

  private async fallback() {
    if (this.cliFallback) return this.cliFallback;
    if (!this.localCliFallback && process.versions.electron) {
      const [{ app }, { createLocalPluginCliFallback }] = await Promise.all([
        import("electron"), import("./plugin-cli-fallback"),
      ]);
      this.localCliFallback ??= createLocalPluginCliFallback(app.getPath("userData"));
    }
    return this.localCliFallback;
  }

  async status(pluginKey?: string): Promise<ModelStatus> {
    const result: ModelStatus = { ready: false, mode: "none", provider: "", model: "", reasonCode: "settings_error" };
    let settings: PluginModelSettings;
    try {
      settings = this.readSettings();
    } catch {
      return result;
    }
    const { enabled, consented, provider, accountId } = settings.cliFallback ?? defaultPluginCliFallbackSettings;
    let keyAbsent = false;
    try {
      const model = configuredModel(settings);
      result.provider = settings.provider;
      result.model = pluginModelNameProblem(model) ? "" : model;
      pluginModelTarget(settings);
      const key = await this.readProviderKey(settings);
      if (key) {
        Object.assign(result, { ready: true, mode: "api", reasonCode: "ready" });
      } else {
        keyAbsent = true;
        result.reasonCode = "missing_key";
      }
    } catch (error) {
      if (error instanceof ModelConfigurationError) {
        result.reasonCode = error.reasonCode;
        // When CLI fallback is enabled, only allow it if no API key is saved; if a key exists, surface the API config error.
        if (enabled && (error.reasonCode === "missing_model" || error.reasonCode === "missing_base_url")) {
          try {
            const key = await this.readProviderKey(settings);
            if (!key) keyAbsent = true;
          } catch (keyError) {
            if (keyError instanceof ModelConfigurationError) result.reasonCode = keyError.reasonCode;
          }
        }
      }
    }
    result.cliFallback = { enabled, consented, provider, ...(accountId ? { accountId } : {}) };
    let available = false;
    if (settings.cliFallback && accountId) {
      try {
        const executor = await this.fallback();
        const cli = await executor?.status(settings.cliFallback, pluginKey);
        if (cli) {
          available = cli.available;
          result.cliFallback = cli.cliFallback;
        }
      } catch { /* Keep API readiness and the saved CLI configuration. */ }
    }
    if (keyAbsent && enabled) {
      if (!consented) result.reasonCode = "cli_not_consented";
      else if (!available) result.reasonCode = "cli_unavailable";
      else Object.assign(result, { ready: true, mode: "cli", reasonCode: "cli_ready" });
    }
    return result;
  }

  async complete(request: PluginCompleteRequest, signal?: AbortSignal, context?: { pluginKey?: string }): Promise<string> {
    if (signal?.aborted) throw new PluginCallError("cancelled", "已取消");
    const settings = this.readSettings();
    let target: PluginModelTarget;
    let key: string | null = null;
    try {
      target = pluginModelTarget(settings);
      key = await this.readProviderKey(settings);
    } catch (error) {
      const canCheckFallback = error instanceof ModelConfigurationError
        && (error.reasonCode === "missing_model" || error.reasonCode === "missing_base_url");
      const config = settings.cliFallback;
      if (canCheckFallback && config?.enabled && config.consented && config.accountId && context?.pluginKey) {
        // Fallback only applies when no API key is saved.
        const savedKey = await this.readProviderKey(settings);
        if (!savedKey) {
          const executor = await this.fallback();
          if (executor) return executor.complete(config, request, context.pluginKey, signal);
        }
      }
      throw error;
    }
    if (signal?.aborted) throw new PluginCallError("cancelled", "已取消");
    if (!key) {
      const config = settings.cliFallback;
      if (config?.enabled && config.consented && config.accountId && context?.pluginKey) {
        const executor = await this.fallback();
        if (executor) return executor.complete(config, request, context.pluginKey, signal);
      }
      throw new PluginCallError("unavailable", `还没有设置 ${target.keyLabel}（${SETTINGS_PLACE}）`);
    }
    const timeout = AbortSignal.timeout(COMPLETE_TIMEOUT_MS);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const keyFingerprint = createHash("sha256").update(key).digest("hex").slice(0, 16);
    const learnedKey = `${target.endpoint}\n${target.model}\n${target.reasoningEffort ?? ""}\n${keyFingerprint}`;
    const known = this.learned.get(learnedKey) ?? {};
    /** What this call dropped after a refusal; kept for later calls only once a try without it is answered. */
    const dropped: Partial<RequestShape> = {};
    // Each fallback drops what the server refused, so there are at most four tries; the timeout covers them all.
    for (;;) {
      const shape: RequestShape = {
        tokenField: dropped.tokenField ?? known.tokenField ?? target.tokenField,
        responseFormat: dropped.responseFormat ?? known.responseFormat ?? true,
        reasoningEffort: dropped.reasoningEffort ?? known.reasoningEffort ?? target.reasoningEffort,
      };
      let response: Awaited<ReturnType<FetchLike>>;
      try {
        response = await this.fetchImpl(target.endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
          body: JSON.stringify(pluginModelRequestBody(target.model, request, shape)),
          signal: combined,
        });
      } catch (error) {
        if (signal?.aborted) throw new PluginCallError("cancelled", "已取消");
        if (timeout.aborted) throw new PluginCallError("timeout", `${lead(target.name)}没有及时回应`);
        throw new PluginCallError("unavailable", `连不上 ${target.name}：${error instanceof Error ? error.name : "网络错误"}`);
      }
      const body = await response.text().catch(() => {
        if (signal?.aborted) throw new PluginCallError("cancelled", "已取消");
        if (timeout.aborted) throw new PluginCallError("timeout", `${lead(target.name)}没有及时回应`);
        return "";
      });
      if (!response.ok) {
        if (request.maxOutputTokens && shape.tokenField === "max_tokens" && rejectsMaxTokens(response.status, body)) {
          dropped.tokenField = "max_completion_tokens";
          continue;
        }
        if (request.json && shape.responseFormat && rejectsResponseFormat(response.status, body)) {
          dropped.responseFormat = false;
          continue;
        }
        if (shape.reasoningEffort && rejectsReasoningEffort(response.status, body)) {
          dropped.reasoningEffort = false;
          continue;
        }
        if (response.status === 401 || response.status === 403) throw new PluginCallError("action_failed", `${lead(target.name)}拒绝了密钥，请在设置里更新`);
        if (response.status === 402) throw new PluginCallError("rate_limited", `${lead(target.name)}余额不足（预算已用完）`, 300_000);
        if (response.status === 429) throw new PluginCallError("rate_limited", `${lead(target.name)}请求太频繁，稍后再试`, 60_000);
        if (response.status === 404) throw new PluginCallError("action_failed", `${lead(target.name)}返回 404（检查模型名${target.custom ? "和基础地址" : ""}）`);
        throw new PluginCallError(response.status >= 500 ? "unavailable" : "action_failed", `${lead(target.name)}返回 ${response.status}`);
      }
      const text = this.answer(target.name, body, Boolean(request.json && !shape.responseFormat));
      // Kept only once a real answer came: a 400 that merely echoed the request (a wrong model name,
      // say) does not turn JSON mode off for good.
      if (Object.keys(dropped).length) {
        this.learned.set(learnedKey, { ...this.learned.get(learnedKey), ...dropped });
        if (this.learned.size > 128) this.learned.delete(this.learned.keys().next().value!);
      }
      return text;
    }
  }

  private answer(name: string, body: string, jsonInPrompt: boolean): string {
    let choice: { message?: { content?: unknown; refusal?: unknown }; finish_reason?: unknown } | undefined;
    try {
      choice = (JSON.parse(body) as { choices?: Array<NonNullable<typeof choice>> }).choices?.[0];
    } catch { /* handled below */ }
    const content = choice?.message?.content;
    if (typeof content === "string" && content.trim()) return jsonInPrompt ? withoutFence(content) : content;
    if (typeof choice?.message?.refusal === "string" && choice.message.refusal) throw new PluginCallError("action_failed", `${lead(name)}拒绝回答这个请求`);
    // Reasoning models spend the output limit on thinking first and may have nothing left to say.
    if (choice?.finish_reason === "length") throw new PluginCallError("action_failed", `${lead(name)}用完了输出长度上限，没有给出回答`);
    if (typeof content === "string") return content;
    throw new PluginCallError("action_failed", `${lead(name)}的回答无法识别`);
  }
}
