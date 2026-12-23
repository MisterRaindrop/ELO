import type {
  DailyChatAdapterContract, DailyChatAdapterOutcome, DailyChatAdapterTurn, DailyChatAdapterUpdate, DailyChatTargetBinding,
  DailyChatTranscriptUserEntry,
} from "../../../shared/daily-chat";
import { pluginModelNameProblem, type PluginModelSettings } from "../../../shared/plugins/plugin-model-settings";
import type { ChatEvent, ChatImage } from "../../../shared/structured-chat";
import { fetchWithAiHttpClient } from "../../network/http-client";
import { parseStreamData, readSseLines } from "../../network/sse-stream";
import { dailyChatReplyLanguage, type LocalizedDailyChatTurn } from "../daily-chat-language";
import { dailyChatApiEndpoint, dailyChatApiProviderInfo, dailyChatEnvApiKey } from "../daily-chat-models";

const MAX_HISTORY_TURNS = 40;
const MAX_HISTORY_CHARS = 120_000;

export interface ApiDailyChatAdapterOptions {
  binding: Extract<DailyChatTargetBinding, { kind: "api" }>;
  settings: () => PluginModelSettings;
  apiKey: (secretId: string) => Promise<string | null>;
  env?: NodeJS.ProcessEnv | Promise<NodeJS.ProcessEnv>;
  fetchImpl?: typeof fetch;
}

type UserContent = string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
type Message = { role: "user"; content: UserContent } | { role: "assistant"; content: string };
type GeminiPart = { text: string } | { inlineData: { mimeType: string; data: string } };
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };
type GeminiChunk = {
  promptFeedback?: { blockReason?: string };
  candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> }; finishReason?: string }>;
};
type Emit = (update: DailyChatAdapterUpdate) => void;

function userContent(text: string, images: readonly ChatImage[] = []): UserContent {
  if (!images.length) return text;
  return [
    { type: "text", text },
    ...images.map((image) => ({ type: "image_url" as const, image_url: { url: `data:${image.mimeType};base64,${image.data}` } })),
  ];
}

export function priorDailyChatTurns(
  turn: DailyChatAdapterTurn,
  measure: (user: DailyChatTranscriptUserEntry, answer: string) => number,
): Array<{ user: DailyChatTranscriptUserEntry; answer: string }> {
  const history = new Map<string, {
    user: DailyChatTranscriptUserEntry;
    attempt: number;
    reply: Map<string, string>;
  }>();
  for (const entry of turn.history) {
    if (entry.turnId === turn.turnId || entry.clientMessageId === turn.clientMessageId) continue;
    const row = history.get(entry.turnId);
    if (!row) {
      if (entry.kind === "user") history.set(entry.turnId, { user: entry, attempt: entry.attempt, reply: new Map() });
      continue;
    }
    if (entry.attempt < row.attempt) continue;
    if (entry.attempt > row.attempt) {
      row.attempt = entry.attempt;
      row.reply.clear();
    }
    if (entry.kind === "assistant") {
      for (const event of entry.events) {
        if (event.kind === "assistant") row.reply.set(event.id, event.text);
      }
    }
  }

  const prior: Array<{ user: DailyChatTranscriptUserEntry; answer: string }> = [];
  let remaining = MAX_HISTORY_CHARS;
  // Build a contiguous suffix of prior turns and keep the current message in full.
  for (const { user, reply } of [...history.values()].slice(-MAX_HISTORY_TURNS).reverse()) {
    const answer = [...reply.values()].filter(Boolean).join("\n\n");
    const size = measure(user, answer);
    if (size > remaining) break;
    remaining -= size;
    prior.push({ user, answer });
  }
  return prior.reverse();
}

function apiHistory(turn: DailyChatAdapterTurn) {
  return priorDailyChatTurns(turn, (user, answer) => user.text.length + answer.length + (user.images ?? []).reduce(
    (total, image) => total + image.mimeType.length + image.data.length + "data:;base64,".length, 0,
  ));
}

function messagesForTurn(turn: DailyChatAdapterTurn): Message[] {
  const messages: Message[] = [];
  for (const { user, answer } of apiHistory(turn)) {
    messages.push({ role: "user", content: userContent(user.text, user.images) });
    if (answer) messages.push({ role: "assistant", content: answer });
  }
  messages.push({ role: "user", content: userContent(turn.text, turn.images) });
  return messages;
}

function geminiContentsForTurn(turn: DailyChatAdapterTurn): GeminiContent[] {
  const userMessage = (text: string, images: readonly ChatImage[] = []): GeminiContent => ({
    role: "user",
    parts: [{ text }, ...images.map(({ mimeType, data }) => ({ inlineData: { mimeType, data } }))],
  });
  const contents: GeminiContent[] = [];
  for (const { user, answer } of apiHistory(turn)) {
    contents.push(userMessage(user.text, user.images));
    if (answer) contents.push({ role: "model", parts: [{ text: answer }] });
  }
  contents.push(userMessage(turn.text, turn.images));
  return contents;
}

export class ApiDailyChatAdapter implements DailyChatAdapterContract {
  private readonly binding: ApiDailyChatAdapterOptions["binding"];
  private readonly active = new Map<string, { controller: AbortController; outcome: Promise<DailyChatAdapterOutcome> }>();
  private closed = false;

  constructor(private readonly options: ApiDailyChatAdapterOptions) {
    this.binding = { ...options.binding };
  }

  sendTurn(turn: LocalizedDailyChatTurn, emit: Emit): Promise<DailyChatAdapterOutcome> {
    if (this.closed) return Promise.resolve({ state: "stopped" });
    if (this.active.has(turn.turnId)) return Promise.resolve({ state: "failed", error: "这条消息正在生成回复。" });
    const controller = new AbortController();
    const outcome = this.runTurn(turn, emit, controller.signal).finally(() => this.active.delete(turn.turnId));
    this.active.set(turn.turnId, { controller, outcome });
    return outcome;
  }

  async stopTurn(turnId: string): Promise<void> {
    this.active.get(turnId)?.controller.abort();
  }

  async close(): Promise<void> {
    this.closed = true;
    const turns = [...this.active.values()];
    for (const { controller } of turns) controller.abort();
    await Promise.all(turns.map(({ outcome }) => outcome));
  }

  isRunning(): boolean {
    return this.active.size > 0;
  }

  private async runTurn(turn: LocalizedDailyChatTurn, emit: Emit, signal: AbortSignal): Promise<DailyChatAdapterOutcome> {
    let stop = () => {};
    const stopped = new Promise<DailyChatAdapterOutcome>((resolve) => {
      stop = () => resolve({ state: "stopped" });
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      // Stop can resolve even if a pending Keychain read or injected transport ignores the signal.
      return await Promise.race([this.request(turn, emit, signal), stopped]);
    } catch {
      if (signal.aborted) return { state: "stopped" };
      // Provider errors can include credentials, URLs, headers and the request body.
      return { state: "failed", error: "API 模型调用失败，请检查网络、模型设置和密钥。" };
    } finally {
      signal.removeEventListener("abort", stop);
    }
  }

  private async request(turn: LocalizedDailyChatTurn, emit: Emit, signal: AbortSignal): Promise<DailyChatAdapterOutcome> {
    const { provider, model, endpointFingerprint } = this.binding;
    const endpoint = dailyChatApiEndpoint(provider, this.options.settings());
    if (!endpoint || endpoint.endpointFingerprint !== endpointFingerprint) {
      return { state: "failed", error: "API 地址已变更，为防止对话内容发送到新端点已暂停发送，请新建对话继续。" };
    }
    if (!model || pluginModelNameProblem(model)) return { state: "failed", error: "API 模型名称无效，请新建对话并选择模型。" };
    const { secretId, keyLabel } = dailyChatApiProviderInfo(provider);
    const key = (await this.options.apiKey(secretId).catch(() => null))?.trim()
      || dailyChatEnvApiKey(provider, await this.options.env ?? process.env);
    signal.throwIfAborted();
    if (!key) return { state: "failed", error: `尚未配置 ${keyLabel}。` };

    const gemini = provider === "gemini";
    const instruction = dailyChatReplyLanguage(turn.language);
    const url = gemini
      ? `${endpoint.baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`
      : `${endpoint.baseUrl}/chat/completions`;
    const response = await (this.options.fetchImpl ?? fetchWithAiHttpClient)(url, {
      method: "POST",
      redirect: "error",
      signal,
      headers: gemini ? { "content-type": "application/json" } : { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(gemini ? {
        contents: geminiContentsForTurn(turn),
        ...(instruction ? { systemInstruction: { parts: [{ text: instruction }] } } : {}),
      } : {
        model, stream: true, messages: [
          ...(instruction ? [{ role: "system", content: instruction }] : []),
          ...messagesForTurn(turn),
        ],
      }),
    });
    if (signal.aborted || !response.ok || !response.body) {
      void response.body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      if (response.status === 401 || response.status === 403) return { state: "failed", error: "API 拒绝了请求，请检查密钥和访问权限。" };
      if (response.status === 429) return { state: "failed", error: "API 请求太频繁或已达配额，请稍后重试。" };
      return { state: "failed", error: "API 未返回可读取的流式回复，请检查模型、地址和服务状态。" };
    }

    let answer = "";
    let thinking = "";
    const complete = await readSseLines(response.body, signal, (data) => {
      signal.throwIfAborted();
      if (data === "[DONE]") return !gemini || Boolean(answer.trim());
      const chunk = parseStreamData(data);
      let delta: { content?: string; reasoning_content?: string } | undefined;
      let finishReason: string | undefined;
      if (gemini) {
        const frame: GeminiChunk | null = chunk;
        if (!frame) throw new Error("Invalid Gemini stream frame");
        const candidate = frame.candidates?.[0];
        if (frame.promptFeedback?.blockReason || (candidate?.finishReason && candidate.finishReason !== "STOP")) {
          throw new Error("Incomplete generation");
        }
        delta = { content: "", reasoning_content: "" };
        for (const part of candidate?.content?.parts ?? []) {
          if (typeof part?.text === "string") delta[part.thought === true ? "reasoning_content" : "content"] += part.text;
        }
        finishReason = candidate?.finishReason === "STOP" ? "stop" : undefined;
      } else {
        const choice = chunk?.choices?.[0];
        delta = choice?.delta;
        finishReason = choice?.finish_reason;
      }
      const upsert: ChatEvent[] = [];
      if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
        thinking += delta.reasoning_content;
        upsert.push({ id: `${turn.turnId}:thinking`, kind: "thinking", text: thinking, model });
      }
      if (typeof delta?.content === "string" && delta.content) {
        answer += delta.content;
        upsert.push({ id: `${turn.turnId}:assistant`, kind: "assistant", text: answer, model });
      }
      if (upsert.length) emit({ kind: "events", upsert });
      if (finishReason && finishReason !== "stop") throw new Error("Incomplete generation");
      return finishReason === "stop";
    }, { joinDataLines: gemini });
    signal.throwIfAborted();
    return complete || (gemini && answer.trim())
      ? { state: "completed" } : { state: "failed", error: "API 回复在生成完成前中断，请重试。" };
  }
}
