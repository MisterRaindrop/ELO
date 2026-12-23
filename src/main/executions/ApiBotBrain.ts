import type { Language } from "../../shared/contracts";
import type { ChildProcess } from "node:child_process";
import {
  DEEPSEEK_DEFAULT_PLUGIN_MODEL,
  isPluginModelProvider,
  normalizePluginModelBaseUrl,
  pluginModelBaseUrlProblem,
  pluginModelNameProblem,
  pluginModelProviderInfo,
  type PluginModelSettings,
} from "../../shared/plugins/plugin-model-settings";
import { rejectsMaxTokens, rejectsResponseFormat, type RequestShape } from "../plugins/plugin-model";
import { BrainError, chatPrompt, imageBlocks, killTree, parseBrainJson, PromptBrain, reviewRulesWithFallback, type AutoModeRules, type BrainCompletion, type ChatInput } from "./BotBrain";

export interface ApiBotBrainOptions {
  language?: Language;
  settings: () => PluginModelSettings;
  apiKey: (secretId: string) => Promise<string | null>;
  fetchImpl: typeof fetch;
  timeoutMs?: number;
}

/** OpenAI-compatible completions, chosen by the conversation, independently of the plugin default. */
export class ApiBotBrain extends PromptBrain {
  private readonly controllers = new Set<AbortController>();
  private readonly ruleChildren = new Set<ChildProcess>();
  private readonly learned = new Map<string, RequestShape>();
  private disposed = false;

  constructor(private readonly options: ApiBotBrainOptions) { super(options.language); }

  dispose(): void {
    this.disposed = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    for (const child of this.ruleChildren) killTree(child);
    this.ruleChildren.clear();
  }

  protected reviewRules(language?: Language): Promise<AutoModeRules> {
    return reviewRulesWithFallback({ timeoutMs: this.options.timeoutMs, language }, this.ruleChildren, () => this.disposed);
  }

  protected async complete<T>(call: BrainCompletion): Promise<T> {
    return parseBrainJson<T>(await this.request(call), call.language);
  }

  async chat(input: ChatInput): Promise<string> {
    // Notebook changes still use the same structured envelope as the subscription CLIs.
    if (input.memory?.save) return super.chat(input);
    const language = this.languageFor(input);
    return (await this.request({ ...input, language, prompt: chatPrompt({ ...input, language }, "text") })).trim();
  }

  private async request(call: Omit<BrainCompletion, "schema"> & { schema?: object }): Promise<string> {
    const { language } = call;
    if (this.disposed) throw new BrainError((language === "en" ? "Moshi is shutting down. The API request was canceled." : "Moshi 正在退出，API 请求已取消。"));
    const controller = new AbortController();
    this.controllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, this.options.timeoutMs ?? 180_000);
    // Race setup, fetch and body reads too: injected fetches/key stores need not honor AbortSignal.
    let onAbort: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new BrainError(timedOut ? (language === "en" ? "The API model did not respond in time. Try again in a moment." : "API 模型没有及时回应，请稍后重试。") : (language === "en" ? "The API request was canceled." : "API 请求已取消。")));
      controller.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([this.requestOnce(call, controller.signal), cancelled]);
    } catch (error) {
      if (controller.signal.aborted) throw new BrainError(timedOut ? (language === "en" ? "The API model did not respond in time. Try again in a moment." : "API 模型没有及时回应，请稍后重试。") : (language === "en" ? "The API request was canceled." : "API 请求已取消。"));
      // Never expose fetch/keychain exception messages, URLs or response bodies (they may echo a key).
      throw error instanceof BrainError ? error : new BrainError((language === "en" ? "The API model call failed. Check your network, model settings, and API key." : "API 模型调用失败，请检查网络、模型设置和密钥。"));
    } finally {
      clearTimeout(timer);
      controller.signal.removeEventListener("abort", onAbort);
      this.controllers.delete(controller);
    }
  }

  private async requestOnce(call: Omit<BrainCompletion, "schema"> & { schema?: object }, signal: AbortSignal): Promise<string> {
    const { language } = call;
    const checkCancelled = () => { if (signal.aborted) throw new BrainError((language === "en" ? "The API request was canceled." : "API 请求已取消。")); };
    let settings: PluginModelSettings;
    try { settings = this.options.settings(); } catch { throw new BrainError((language === "en" ? "Could not read API model settings. Check the settings and try again." : "读不到 API 模型设置，请检查设置后重试。")); }
    // Default only when a standalone caller omitted provider; an explicit CLI provider is an error.
    const provider = call.provider ?? settings.provider;
    if (!isPluginModelProvider(provider)) throw new BrainError((language === "en" ? "The API adapter supports DeepSeek, OpenAI, and custom endpoints. Check the bot's selected model." : "ApiBotBrain 仅支持 DeepSeek、OpenAI 和自定义 API，请检查 Bot 的模型选择。"));
    const info = pluginModelProviderInfo[provider];
    const providerName = language === "en" && provider === "custom" ? "OpenAI-compatible endpoint" : info.name;
    const baseUrl = provider === "custom" ? normalizePluginModelBaseUrl(settings.customBaseUrl) : info.baseUrl!;
    const model = call.model?.trim() || settings.models[provider]?.trim() || (provider === "deepseek" ? DEEPSEEK_DEFAULT_PLUGIN_MODEL : provider === "openai" ? "gpt-4o-mini" : "");
    if (!baseUrl || pluginModelBaseUrlProblem(baseUrl)) throw new BrainError((language === "en" ? "Enter a valid custom API base URL in settings." : "请在设置中填写有效的自定义 API 基础地址。"));
    if (!model || pluginModelNameProblem(model)) throw new BrainError((language === "en" ? `Enter a valid model name for ${providerName} in settings.` : `请在设置中填写有效的 ${providerName} 模型名。`));
    const key = await this.options.apiKey(info.secretId).catch(() => null);
    checkCancelled();
    if (!key) throw new BrainError((language === "en" ? `Add the API key for ${providerName} in settings.` : `还没有设置 ${info.keyLabel}，请在设置中填写密钥。`));
    const images = await imageBlocks(call.images ?? []);
    checkCancelled();
    const content = images.length ? [
      { type: "text", text: call.prompt },
      ...images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.source.media_type};base64,${image.source.data}` } })),
    ] : call.prompt;
    const endpoint = `${baseUrl}/chat/completions`;
    const cacheKey = `${endpoint}\n${model}`;
    let shape: RequestShape = { ...(this.learned.get(cacheKey) ?? { tokenField: "max_tokens", responseFormat: true }) };
    for (;;) {
      checkCancelled();
      const system = call.schema
        ? (language === "en" ? `Output only JSON that conforms to the schema below. Write any human-facing text in English.\n${JSON.stringify(call.schema)}` : `只输出符合以下 JSON Schema 的 JSON，不要输出其他文字。\n${JSON.stringify(call.schema)}`)
        : (language === "en" ? "Reply directly to the user in English using plain text." : "直接用中文回复用户，输出纯文本。");
      const response = await this.options.fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model, stream: false,
          messages: [{ role: "system", content: system }, { role: "user", content }],
          [shape.tokenField]: 8192,
          ...(call.schema && shape.responseFormat ? { response_format: { type: "json_object" } } : {}),
        }),
        signal,
      }).catch(() => { throw new BrainError((language === "en" ? "Could not connect to the API model. Check your network and proxy." : "连不上 API 模型，请检查网络和代理。")); });
      checkCancelled();
      const body = await response.text().catch(() => { throw new BrainError((language === "en" ? "Could not read the API model response. Check your network and try again." : "无法读取 API 模型回答，请检查网络后重试。")); });
      checkCancelled();
      if (!response.ok) {
        if (shape.tokenField === "max_tokens" && rejectsMaxTokens(response.status, body)) {
          shape = { ...shape, tokenField: "max_completion_tokens" };
          continue;
        }
        if (call.schema && shape.responseFormat && rejectsResponseFormat(response.status, body)) {
          shape = { ...shape, responseFormat: false };
          continue;
        }
        if (response.status === 401 || response.status === 403) throw new BrainError((language === "en" ? `${providerName} rejected the API key. Update it in settings.` : `${providerName} 拒绝了密钥，请在设置中更新。`));
        if (response.status === 429) throw new BrainError((language === "en" ? `${providerName} rate-limited the request. Try again in a moment.` : `${providerName} 请求太频繁，请稍后重试。`));
        throw new BrainError((language === "en" ? `${providerName} returned HTTP ${response.status}. Check the model, endpoint, and service status.` : `${providerName} 返回 HTTP ${response.status}，请检查模型、地址和服务状态。`));
      }
      let choice: { message?: { content?: unknown; refusal?: unknown }; finish_reason?: string } | undefined;
      try { choice = JSON.parse(body).choices?.[0]; } catch { /* safe error below */ }
      const answer = choice?.message?.content;
      if (typeof answer !== "string" || !answer.trim()) {
        if (choice?.message?.refusal) throw new BrainError((language === "en" ? `${providerName} declined to answer this request.` : `${providerName} 拒绝回答这个请求。`));
        if (choice?.finish_reason === "length") throw new BrainError((language === "en" ? `${providerName} reached its output limit before returning an answer.` : `${providerName} 用完输出长度上限，没有给出回答。`));
        throw new BrainError((language === "en" ? `${providerName} did not return a valid response. Try again.` : `${providerName} 没有返回有效回答，请重试。`));
      }
      // Learn only after a usable answer, never from a gateway echoing a rejected request.
      if (call.schema) parseBrainJson(answer, language);
      this.learned.set(cacheKey, shape);
      return answer;
    }
  }
}
