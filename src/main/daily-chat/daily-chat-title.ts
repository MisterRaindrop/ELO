import { createHash } from "node:crypto";
import type { Language } from "../../shared/contracts";
import { DAILY_CHAT_MAX_TITLE_CHARS, type DailyChatTargetBinding } from "../../shared/daily-chat";
import { pluginModelNameProblem, type PluginModelSettings } from "../../shared/plugins/plugin-model-settings";
import { fetchWithAiHttpClient } from "../network/http-client";
import { pluginModelRequestBody, rejectsMaxTokens, type RequestShape } from "../plugins/plugin-model";
import { dailyChatApiEndpoint, dailyChatApiProviderInfo, dailyChatEnvApiKey } from "./daily-chat-models";

export const DAILY_CHAT_AUTO_TITLE_MAX_CHARS = 40;
export const DAILY_CHAT_AUTO_TITLE_DEFAULT_TIMEOUT_MS = 10_000;
export const DAILY_CHAT_AUTO_TITLE_MAX_RESPONSE_BYTES = 65_536;

export interface DailyChatAutoTitleInput {
  userText: string;
  userImageCount: number;
  assistantText: string;
  authFingerprint?: string;
  language?: Language;
}

export type DailyChatAutoTitleApiTarget = Extract<DailyChatTargetBinding, { kind: "api" }>;
export type DailyChatAutoTitleCliTarget = Extract<DailyChatTargetBinding, { kind: "cli" }> & { provider: "codex" | "claude" };
export type DailyChatAutoTitleTarget = DailyChatAutoTitleApiTarget | DailyChatAutoTitleCliTarget;

export type DailyChatAutoTitleGenerator = (
  input: DailyChatAutoTitleInput,
  target: DailyChatAutoTitleTarget,
  signal: AbortSignal,
) => Promise<string | undefined>;

export interface ApiDailyChatTitleOptions {
  settings: () => PluginModelSettings;
  apiKey: (secretId: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxResponseBytes?: number;
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const titleControls = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;
const titlePrefix = /^(?:(?:对话|聊天)?标题|(?:(?:chat|conversation)\s+)?title|summary)\s*[:：]\s*/iu;
const titlePunctuation = /[。！？.!?:：]+$/u;
const titleWrappers = [
  ['"', '"'], ["'", "'"], ["“", "”"], ["‘", "’"], ["「", "」"], ["『", "』"], ["《", "》"], ["`", "`"], ["**", "**"],
] as const;
const refusal = /^(?:很?抱歉|对不起|(?:我|很遗憾[，, ]?我)?(?:无法|不能)(?:为你|为您)?(?:生成|提供|回答|协助|完成|创建|帮)|(?:i\s+(?:am\s+)?sorry|i['’]m (?:sorry|unable to)|sorry|i\s+(?:cannot|can['’]t|am unable to)|unable to generate (?:a )?title)\b)/iu;
const acknowledgment = /^(?:好(?:的|呀|吧)?|行|嗯|可以|收到|明白(?:了)?|了解(?:了)?|没问题|ok(?:ay)?|sure|yes|got it|understood|of course|certainly)$/iu;
const titlePlaceholder = /^(?:(?:对话|聊天|会话|自动)?标题|新(?:聊天|对话|会话)|无标题|(?:这是|以下是)(?:建议的|对话)?标题|(?:(?:chat|conversation) )?title|summary|untitled(?: (?:chat|conversation))?|new (?:chat|conversation)|here(?:['’]s| is) (?:a|the|your) (?:suggested )?title)$/iu;
const visibleContent = /[\p{L}\p{N}\p{S}]/u;
const privateKey = /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----|$)/gu;
const credential = /(?<![A-Za-z0-9_])(?:(?:sk-|ghp_|github_pat_)[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{8,}|AKIA[A-Z0-9]{16}|Bearer\s+[A-Za-z0-9._~+/-]+=*)/giu;
const credentialLabel = String.raw`(?<![A-Za-z0-9_])(?:[A-Z0-9_]+_(?:API_KEY|TOKEN|SECRET|PASSWORD)|api_?key|secret|token|password|passwd|private_key|authorization)(?![A-Za-z0-9_])`;
const credentialLabelInTitle = new RegExp(credentialLabel, "iu");
const quotedCredentialValue = String.raw`"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)|'(?:[^'\\]|\\[\s\S])*(?:'|\\?$)|\x60(?:[^\x60\\]|\\[\s\S])*(?:\x60|\\?$)`;
const unquotedCredentialValue = String.raw`(?:(?:Bearer|Basic)[^\S\r\n]+)?(?:\\[\s\S]|[^\s,;}\]&"'\x60\\])+\\?`;
const credentialField = new RegExp(
  String.raw`["'\x60]?${credentialLabel}["'\x60]?\s*[:=]\s*(?:${quotedCredentialValue}|\[REDACTED\]|${unquotedCredentialValue})?`,
  "giu",
);
const redactedCredential = "[REDACTED]";

function redactCredentials(text: string): string {
  return text.replace(privateKey, redactedCredential).replace(credentialField, redactedCredential).replace(credential, redactedCredential);
}

function meaningfulText(text: string): string {
  const remaining = text.replaceAll(redactedCredential, "").replace(/\p{Default_Ignorable_Code_Point}/gu, "").replace(/\s+/gu, " ").trim();
  return visibleContent.test(remaining) ? remaining : "";
}

function isAcknowledgment(text: string): boolean {
  const phrases = text.split(/[，,。！？.!?:：]+/u).map((phrase) => phrase.trim()).filter(Boolean);
  return phrases.length > 0 && phrases.every((phrase) => acknowledgment.test(phrase));
}

export function sanitizeGeneratedTitle(raw: string): string | undefined {
  let title = raw.split(/\r\n?|[\n\u2028\u2029]/u)
    .map((line) => line.replace(titleControls, "").trim())
    .find(Boolean) ?? "";
  for (;;) {
    const previous = title;
    title = title.replace(titlePrefix, "").replace(titlePunctuation, "").trim();
    const wrapper = titleWrappers.find(([start, end]) => (
      title.length >= start.length + end.length && title.startsWith(start) && title.endsWith(end)
    ));
    if (wrapper) title = title.slice(wrapper[0].length, -wrapper[1].length).trim();
    if (title === previous) break;
  }
  title = title.replace(/\s+/gu, " ");
  if (refusal.test(title) || isAcknowledgment(title) || titlePlaceholder.test(title)) return undefined;
  if (credentialLabelInTitle.test(title) || redactCredentials(title) !== title || /-----BEGIN|^(?:sk-|ghp_|github_pat_|Bearer(?:\s|$))/iu.test(title)) return undefined;

  let length = 0;
  let count = 0;
  for (const { index, segment } of segmenter.segment(title)) {
    const end = index + segment.length;
    if (count === DAILY_CHAT_AUTO_TITLE_MAX_CHARS || end > DAILY_CHAT_MAX_TITLE_CHARS) break;
    length = end;
    count += 1;
  }
  const clipped = title.slice(0, length).trimEnd();
  return meaningfulText(clipped) ? clipped : undefined;
}

function prepareTitleText(text: string, maxChars: number): string {
  // Redact first so a credential straddling the cutoff is removed in full.
  const redacted = redactCredentials(text.trim());
  const lastMarker = redacted.lastIndexOf(redactedCredential, maxChars - 1);
  const end = lastMarker >= 0 && lastMarker + redactedCredential.length > maxChars ? lastMarker : maxChars;
  return redacted.slice(0, end).replace(/[\uD800-\uDBFF]$/u, "").trimEnd();
}

export function prepareAutoTitleInput(input: DailyChatAutoTitleInput): DailyChatAutoTitleInput | undefined {
  if (!input.assistantText.trim()) return undefined;
  const assistantText = prepareTitleText(input.assistantText, 800);
  const assistantMeaning = meaningfulText(assistantText).replace(/^[#>*_` ]+|[*_` ]+$/gu, "");
  if (!assistantMeaning || refusal.test(assistantMeaning) || isAcknowledgment(assistantMeaning)) return undefined;
  const userText = prepareTitleText(input.userText, 1000);
  const { userImageCount, authFingerprint, language } = input;
  return {
    userText, userImageCount, assistantText,
    ...(authFingerprint === undefined ? {} : { authFingerprint }),
    ...(language === undefined ? {} : { language }),
  };
}

/** Pass the prepared first turn so only the redacted excerpts go into the prompt. */
export function buildAutoTitleMessages(input: DailyChatAutoTitleInput): { system: string; prompt: string } {
  const english = input.language === "en";
  const images = input.userImageCount > 0
    ? english ? ` (images attached: ${input.userImageCount})` : `（含 ${input.userImageCount} 张图片）`
    : "";
  return {
    system: english
      ? "Write a short title for the first exchange. Match the language of the user's message. If there is no user text, match the assistant's first reply and use English if the language is unclear. Return only the title without quotation marks, Markdown, a prefix, or a suffix. Aim for 3 to 8 words in English or a similarly short title in other languages."
      : "根据对话首轮生成简短的标题。标题使用与用户消息相同的语言。用户没有提供文字时，使用助手首答的语言。只输出标题文本本身，不带引号、Markdown、前缀或后缀。中文标题 6~18 字，英文标题 3~8 词。",
    prompt: [
      english
        ? "Summarize the exchange as a title. The first user message and assistant reply below are quoted as JSON strings."
        : "不要回答下面的对话内容，只总结标题。以下是用 JSON 字符串表示的用户首问与助手首答。",
      "<user>", JSON.stringify(input.userText + images), "</user>",
      "<assistant>", JSON.stringify(input.assistantText), "</assistant>",
    ].join("\n"),
  };
}

async function readTitleResponse(response: Response, signal: AbortSignal, maxBytes: number): Promise<string | undefined> {
  if (!response.body) return undefined;
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) return Buffer.concat(chunks, size).toString("utf8");
      size += value.byteLength;
      if (size > maxBytes) return undefined;
      if (value.byteLength) chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function openAiTitle(body: string): string | undefined {
  const data = JSON.parse(body) as { choices?: Array<{ finish_reason?: string; message?: { content?: string; refusal?: unknown } }> };
  const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
  if (choice?.finish_reason !== "stop" || typeof choice.message?.content !== "string") return undefined;
  if (choice.message.refusal != null && choice.message.refusal !== "") return undefined;
  return sanitizeGeneratedTitle(choice.message.content);
}

function geminiTitle(body: string): string | undefined {
  const data = JSON.parse(body) as {
    promptFeedback?: { blockReason?: unknown };
    candidates?: Array<{ finishReason?: string; content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
  };
  const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : undefined;
  const parts = candidate?.content?.parts;
  const blockReason = data?.promptFeedback?.blockReason;
  if ((blockReason != null && blockReason !== "") || candidate?.finishReason !== "STOP" || !Array.isArray(parts)) return undefined;
  return sanitizeGeneratedTitle(parts.filter((part) => part?.thought !== true && typeof part?.text === "string").map((part) => part.text).join(""));
}

type ApiTitleAuthOptions = Pick<ApiDailyChatTitleOptions, "settings" | "apiKey" | "env">;

function boundApiTitleEndpoint(
  options: ApiTitleAuthOptions,
  { provider, endpointFingerprint }: DailyChatAutoTitleApiTarget,
) {
  const endpoint = dailyChatApiEndpoint(provider, options.settings());
  return endpoint?.endpointFingerprint === endpointFingerprint ? endpoint : undefined;
}

async function readApiTitleAuth(
  options: ApiTitleAuthOptions,
  { provider, endpointFingerprint }: DailyChatAutoTitleApiTarget,
) {
  const { secretId } = dailyChatApiProviderInfo(provider);
  const keychainKey = (await options.apiKey(secretId))?.trim();
  const key = keychainKey || dailyChatEnvApiKey(provider, await options.env ?? process.env);
  if (!key) return undefined;

  const source = keychainKey ? "keychain" : "env";
  const fingerprint = createHash("sha256").update(`${source}\0${provider}\0${endpointFingerprint}\0${key}`).digest("hex").slice(0, 24);
  return { key, fingerprint };
}

export async function resolveApiTitleAuthFingerprint(
  options: ApiTitleAuthOptions,
  binding: DailyChatAutoTitleApiTarget,
): Promise<string | undefined> {
  const target = { ...binding };
  try {
    if (!boundApiTitleEndpoint(options, target)) return undefined;
    const auth = await readApiTitleAuth(options, target);
    return auth && boundApiTitleEndpoint(options, target) ? auth.fingerprint : undefined;
  } catch {
    return undefined;
  }
}

async function requestApiTitle(
  options: ApiDailyChatTitleOptions,
  input: DailyChatAutoTitleInput,
  target: DailyChatAutoTitleApiTarget,
  signal: AbortSignal,
): Promise<string | undefined> {
  const { provider, model } = target;
  if (signal.aborted || !model.trim() || pluginModelNameProblem(model)) return undefined;

  const { system, prompt } = buildAutoTitleMessages(input);
  const gemini = provider === "gemini";
  const tokenFields: RequestShape["tokenField"][] = gemini || provider === "openai"
    ? ["max_completion_tokens"] : ["max_tokens", "max_completion_tokens"];
  let expectedFingerprint = input.authFingerprint;
  for (const tokenField of tokenFields) {
    if (signal.aborted || !boundApiTitleEndpoint(options, target)) return undefined;
    const auth = await readApiTitleAuth(options, target);
    if (!auth || (expectedFingerprint !== undefined && auth.fingerprint !== expectedFingerprint)) return undefined;
    expectedFingerprint = auth.fingerprint;
    const { key } = auth;
    const endpoint = boundApiTitleEndpoint(options, target);
    if (!endpoint || signal.aborted) return undefined;
    const url = gemini
      ? `${endpoint.baseUrl}/models/${encodeURIComponent(model)}:generateContent`
      : `${endpoint.baseUrl}/chat/completions`;
    const body = gemini ? {
      systemInstruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { maxOutputTokens: 256 },
    } : pluginModelRequestBody(model, { system, prompt, maxOutputTokens: tokenField === "max_tokens" ? 128 : 256 }, {
      tokenField, responseFormat: false,
    });
    const response = await (options.fetchImpl ?? fetchWithAiHttpClient)(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: gemini ? { "content-type": "application/json", "x-goog-api-key": key } : { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    const canRetry = tokenField === "max_tokens" && (response.status === 400 || response.status === 422);
    if (signal.aborted || (!response.ok && !canRetry)) {
      void response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await readTitleResponse(response, signal, options.maxResponseBytes ?? DAILY_CHAT_AUTO_TITLE_MAX_RESPONSE_BYTES);
    if (text === undefined || signal.aborted) return undefined;
    if (response.ok) return gemini ? geminiTitle(text) : openAiTitle(text);
    if (!rejectsMaxTokens(response.status, text)) return undefined;
  }
  return undefined;
}

export function createApiDailyChatTitleGenerator(options: ApiDailyChatTitleOptions): DailyChatAutoTitleGenerator {
  return async (input, target, signal) => {
    if (target.kind !== "api" || signal.aborted) return undefined;
    let combined: AbortSignal | undefined;
    let onAbort = () => {};
    try {
      combined = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? DAILY_CHAT_AUTO_TITLE_DEFAULT_TIMEOUT_MS)]);
      const prepared = prepareAutoTitleInput(input);
      if (!prepared || combined.aborted) return undefined;

      // Keychain and injected HTTP clients can ignore cancellation. Race the entire request.
      const aborted = new Promise<undefined>((resolve) => { onAbort = () => resolve(undefined); });
      combined.addEventListener("abort", onAbort, { once: true });
      return await Promise.race([requestApiTitle(options, prepared, { ...target }, combined), aborted]);
    } catch {
      return undefined;
    } finally {
      combined?.removeEventListener("abort", onAbort);
    }
  };
}
