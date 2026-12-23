import {
  INLINE_AI_PROVIDERS,
  INLINE_AI_PROVIDER_META,
  type InlineAiProvider,
} from "../../shared/code-editor-settings";
import type {
  InlineAiListModelsResult,
  InlineAiTestRequest,
  InlineAiTestResult,
  InlineAiRunRequest,
  InlineAiSecretStatusMap,
  SurfaceWorkbenchEvent,
} from "../../shared/surface-workbench";
import { fetchWithAiHttpClient } from "../network/http-client";
import { parseStreamData, readSseLines } from "../network/sse-stream";

const GENERATION_TIMEOUT_MS = 120_000;

export interface InlineAiSecretStore {
  get(secretId: string): Promise<string | null>;
  set(secretId: string, secret: string): Promise<void>;
  clear(secretId: string): Promise<void>;
}

function normalizeBaseUrl(raw: string | undefined, fallback: string): string {
  const chosen = (raw?.trim() || fallback).replace(/\/+$/u, "");
  return chosen.replace(/\/chat\/completions$/iu, "").replace(/\/v1\/messages$/iu, "");
}

async function probeJson(response: Response): Promise<Record<string, unknown>> {
  if (!response.ok) {
    const reason = response.status === 401 || response.status === 403 ? "check the API key and its permissions" :
      response.status === 429 ? "rate or quota limit reached" : response.statusText || "request failed";
    throw new Error(`Provider returned HTTP ${response.status} (${reason})`);
  }
  const data: unknown = await response.json().catch((error: unknown) => {
    if (error instanceof SyntaxError) return null;
    throw error;
  });
  if (typeof data !== "object" || data === null) throw new Error("The provider returned an invalid JSON response");
  return data as Record<string, unknown>;
}

function probeError(error: unknown): string {
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return "The provider request timed out";
  if (error instanceof TypeError) return "Unable to reach the provider. Check the base URL and network connection.";
  return error instanceof Error ? error.message : "Provider request failed";
}

export function extractEditedCodeBlock(fullText: string): string | undefined {
  const fenced = /```[a-zA-Z0-9_+-]*\r?\n([\s\S]*?)```/u.exec(fullText);
  if (fenced) {
    return fenced[1].replace(/\r?\n$/u, "");
  }
  const trimmed = fullText.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function buildSystemPrompt(mode: "ask" | "edit", projectRules?: string): string {
  const rulesBlock = projectRules?.trim()
    ? `\n\nProject conventions (from CLAUDE.md / AGENTS.md):\n${projectRules.trim().slice(0, 3000)}`
    : "";
  if (mode === "edit") {
    return (
      "You are an expert inline code editor inside Moshi Hub. " +
      "Rewrite ONLY the selected code snippet according to the user's instruction. " +
      "Return the exact replacement code inside a single fenced code block (```lang ... ```) with NO extra commentary before or after it. " +
      "Preserve indentation style and surrounding compatibility." +
      rulesBlock
    );
  }
  return (
    "You are a concise, sharp senior engineer embedded inline inside Moshi Hub's code editor. " +
    "Answer the user's question about the selected code clearly in the same language as the user's prompt. " +
    "Use short paragraphs, bullet points, and cite line numbers when helpful." +
    rulesBlock
  );
}

function buildUserPrompt(req: InlineAiRunRequest): string {
  const displayPath = req.relativePath || req.filePath;
  const linesLabel = req.startLine === req.endLine ? `L${req.startLine}` : `L${req.startLine}-L${req.endLine}`;
  const parts = [
    `File: ${displayPath} (${linesLabel}, language: ${req.language})`,
    "",
    "Selected code:",
    `\`\`\`${req.language}`,
    req.selectedCode,
    "```",
  ];
  if (req.surroundingCode?.trim()) {
    parts.push("", "Surrounding context:", `\`\`\`${req.language}`, req.surroundingCode.slice(0, 4000), "```");
  }
  parts.push("", `User instruction: ${req.instruction}`);
  return parts.join("\n");
}

export class InlineAiService {
  private readonly activeControllers = new Map<string, AbortController>();

  constructor(
    private readonly secrets: InlineAiSecretStore,
    private readonly emit: (event: SurfaceWorkbenchEvent) => void,
  ) {}

  async getSecretStatus(): Promise<InlineAiSecretStatusMap> {
    const entries = await Promise.all(
      INLINE_AI_PROVIDERS.map(async (provider) => {
        const meta = INLINE_AI_PROVIDER_META[provider];
        const kc = await this.secrets.get(meta.secretId).catch(() => null);
        if (kc?.trim()) return [provider, { configured: true, source: "keychain" as const }] as const;
        if (process.env[meta.envVar]?.trim()) {
          return [provider, { configured: true, source: "env" as const }] as const;
        }
        return [provider, { configured: false, source: "none" as const }] as const;
      }),
    );
    return Object.fromEntries(entries) as InlineAiSecretStatusMap;
  }

  async setSecret(provider: InlineAiProvider, apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) throw new Error("API Key 不能为空");
    const meta = INLINE_AI_PROVIDER_META[provider];
    if (!meta) throw new Error("不支持的模型提供商");
    await this.secrets.set(meta.secretId, trimmed);
  }

  async clearSecret(provider: InlineAiProvider): Promise<void> {
    const meta = INLINE_AI_PROVIDER_META[provider];
    if (!meta) throw new Error("不支持的模型提供商");
    await this.secrets.clear(meta.secretId);
  }

  cancel(requestId: string): void {
    const controller = this.activeControllers.get(requestId);
    if (controller) {
      controller.abort();
      this.activeControllers.delete(requestId);
    }
  }

  dispose(): void {
    for (const controller of this.activeControllers.values()) controller.abort();
    this.activeControllers.clear();
  }

  private async resolveApiKey(provider: InlineAiProvider): Promise<string | null> {
    const meta = INLINE_AI_PROVIDER_META[provider];
    const fromKeychain = await this.secrets.get(meta.secretId).catch(() => null);
    if (fromKeychain?.trim()) return fromKeychain.trim();
    const fromEnv = process.env[meta.envVar]?.trim();
    return fromEnv || null;
  }

  private async probeConfig(req: InlineAiTestRequest) {
    const meta = INLINE_AI_PROVIDER_META[req.provider];
    if (!meta) throw new Error("Unknown AI provider");
    const key = req.apiKeyOverride?.trim() || await this.resolveApiKey(req.provider);
    if (!key) throw new Error(`Configure an API key for ${meta.label}`);
    let base = normalizeBaseUrl(req.baseUrl, meta.defaultBaseUrl);
    if (!/^https?:\/\//iu.test(base)) throw new Error(`Configure an HTTP or HTTPS base URL for ${meta.label}`);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (req.provider === "claude") {
      if (!base.endsWith("/v1")) base += "/v1";
      headers["x-api-key"] = key;
      headers["anthropic-version"] = "2023-06-01";
    } else if (req.provider !== "gemini") {
      headers.authorization = `Bearer ${key}`;
    }
    return { base, headers, keyQuery: req.provider === "gemini" ? `?key=${encodeURIComponent(key)}` : "" };
  }

  async testConnection(req: InlineAiTestRequest): Promise<InlineAiTestResult> {
    const start = Date.now();
    const model = req.model?.trim() || INLINE_AI_PROVIDER_META[req.provider]?.defaultModel || "";
    try {
      const { base, headers, keyQuery } = await this.probeConfig(req);
      if (!model) throw new Error("Configure a model name to test the connection");
      const gemini = req.provider === "gemini";
      const endpoint = gemini ? `/models/${encodeURIComponent(model)}:generateContent${keyQuery}` :
        req.provider === "claude" ? "/messages" : "/chat/completions";
      const prompt = "Reply OK";
      const body = gemini
        ? { contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 8 } }
        : { model, max_tokens: 8, messages: [{ role: "user", content: prompt }] };
      const response = await fetchWithAiHttpClient(base + endpoint, {
        method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(12_000),
      });
      const data = await probeJson(response);
      const reply = gemini ? data.candidates : req.provider === "claude" ? data.content : data.choices;
      if (!Array.isArray(reply) || !reply.length) throw new Error("The provider returned no model response");
      return { ok: true, latencyMs: Date.now() - start, model, message: "Connection successful" };
    } catch (error) {
      return { ok: false, latencyMs: Date.now() - start, model, message: probeError(error) };
    }
  }

  async listModels(req: InlineAiTestRequest): Promise<InlineAiListModelsResult> {
    try {
      const { base, headers, keyQuery } = await this.probeConfig(req);
      const response = await fetchWithAiHttpClient(`${base}/models${keyQuery}`, { method: "GET", headers, signal: AbortSignal.timeout(10_000) });
      const data = await probeJson(response);
      const gemini = req.provider === "gemini";
      const entries = gemini ? data.models : data.data;
      const models = new Set<string>();
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          const id = gemini ? entry?.name : entry?.id;
          if (typeof id === "string" && id.trim()) models.add(gemini ? id.replace(/^models\//u, "") : id);
        }
      }
      if (!models.size) throw new Error("The provider returned no models");
      return { models: [...models] };
    } catch (error) {
      return { models: [...(INLINE_AI_PROVIDER_META[req.provider]?.suggestedModels ?? [])], error: probeError(error) };
    }
  }

  async generateCommitMessage(params: {
    provider: InlineAiProvider;
    model?: string;
    baseUrl?: string;
    diffText: string;
  }): Promise<string> {
    const meta = INLINE_AI_PROVIDER_META[params.provider];
    if (!meta) throw new Error(`Unsupported AI provider: ${params.provider}`);
    const apiKey = await this.resolveApiKey(params.provider);
    if (!apiKey) {
      throw new Error(
        `尚未配置 ${meta.label} 的 API 密钥，请先前往「设置 › 代码编辑器」配置密钥。`,
      );
    }
    const model = params.model?.trim() || meta.defaultModel;
    const baseUrl = normalizeBaseUrl(params.baseUrl, meta.defaultBaseUrl);
    if (!model || !baseUrl) throw new Error(`尚未完整配置 ${meta.label} 的模型名或地址`);

    const systemPrompt =
      "Write a concise Conventional Commit message (one line, <= 72 chars, e.g. 'feat: ...' or 'fix: ...') " +
      "summarizing the provided git diff. Return ONLY the commit message line with no quotes or markdown.";
    const userPrompt = `Git diff:\n${params.diffText.slice(0, 12000)}`;
    const signal = AbortSignal.timeout(GENERATION_TIMEOUT_MS);

    if (params.provider === "claude") {
      const endpoint = baseUrl.endsWith("/v1") ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
      const res = await fetchWithAiHttpClient(endpoint, {
        method: "POST",
        signal,
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model,
          max_tokens: 120,
          system: systemPrompt,
          messages: [{ role: "user", content: userPrompt }],
        }),
      });
      if (!res.ok) throw new Error(`Claude API ${res.status}`);
      const json = (await res.json()) as { content?: Array<{ text?: string }> };
      return (json.content?.[0]?.text ?? "").trim().split("\n")[0].replace(/^["'`]|["'`]$/gu, "");
    }

    if (params.provider === "gemini") {
      const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const res = await fetchWithAiHttpClient(endpoint, {
        method: "POST",
        signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
        }),
      });
      if (!res.ok) throw new Error(`Gemini API ${res.status}`);
      const json = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      return (json.candidates?.[0]?.content?.parts?.[0]?.text ?? "").trim().split("\n")[0].replace(/^["'`]|["'`]$/gu, "");
    }

    const res = await fetchWithAiHttpClient(`${baseUrl}/chat/completions`, {
      method: "POST",
      signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        max_tokens: 120,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
    });
    if (!res.ok) throw new Error(`${params.provider} API ${res.status}`);
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return (json.choices?.[0]?.message?.content ?? "").trim().split("\n")[0].replace(/^["'`]|["'`]$/gu, "");
  }

  async run(req: InlineAiRunRequest): Promise<{ started: boolean }> {
    const meta = INLINE_AI_PROVIDER_META[req.provider];
    if (!meta) throw new Error(`Unsupported AI provider: ${req.provider}`);
    // Register before the first await: Stop/unmount can race the Keychain lookup.
    this.cancel(req.requestId);
    const controller = new AbortController();
    this.activeControllers.set(req.requestId, controller);
    const cleanup = (): void => {
      if (this.activeControllers.get(req.requestId) === controller) this.activeControllers.delete(req.requestId);
    };
    try {
      const apiKey = await this.resolveApiKey(req.provider);
      if (controller.signal.aborted) return { started: false };
      if (!apiKey) {
        throw new Error(
          `尚未配置 ${meta.label} 的 API 密钥。请前往「设置 › 代码编辑器」配置 ${meta.label} 密钥（或设置环境变量 ${meta.envVar}）。`,
        );
      }
      const model = req.model?.trim() || meta.defaultModel;
      if (!model) {
        throw new Error(`尚未配置 ${meta.label} 的模型名称。请前往「设置 › 代码编辑器」填写模型名。`);
      }
      const baseUrl = normalizeBaseUrl(req.baseUrl, meta.defaultBaseUrl);
      if (!baseUrl) {
        throw new Error(`尚未配置 ${meta.label} 的 Base URL。`);
      }

      void this.executeStream(req, apiKey, model, baseUrl, controller).finally(cleanup);

      return { started: true };
    } catch (error) {
      cleanup();
      throw error;
    } finally {
      if (controller.signal.aborted) cleanup();
    }
  }

  private async executeStream(
    req: InlineAiRunRequest,
    apiKey: string,
    model: string,
    baseUrl: string,
    controller: AbortController,
  ): Promise<void> {
    const systemPrompt = buildSystemPrompt(req.mode, req.projectRules);
    const userPrompt = buildUserPrompt(req);
    let fullText = "";
    let complete = false;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(GENERATION_TIMEOUT_MS)]);

    const pushDelta = (delta: string): void => {
      if (!delta) return;
      fullText += delta;
      this.emit({ type: "ai-chunk", requestId: req.requestId, delta });
    };

    try {
      if (req.provider === "claude") {
        const messages = [
          ...(req.history ?? []).map((h) => ({ role: h.role, content: h.content })),
          { role: "user" as const, content: userPrompt },
        ];
        const endpoint = baseUrl.endsWith("/v1") ? `${baseUrl}/messages` : `${baseUrl}/v1/messages`;
        const response = await fetchWithAiHttpClient(endpoint, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": "2023-06-01",
          },
          body: JSON.stringify({
            model,
            max_tokens: 2048,
            stream: true,
            system: systemPrompt,
            messages,
          }),
        });
        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => "");
          throw new Error(`Claude API ${response.status}: ${text.slice(0, 240)}`);
        }
        complete = await readSseLines(response.body, signal, (data) => {
          if (data === "[DONE]") return true;
          const parsed = parseStreamData(data);
          if (parsed) {
            if (parsed.delta?.stop_reason && parsed.delta.stop_reason !== "end_turn" && parsed.delta.stop_reason !== "stop_sequence") {
              throw new Error(`Provider stopped generation: ${parsed.delta.stop_reason}`);
            }
            if (parsed.type === "content_block_delta" && parsed.delta?.text) {
              pushDelta(parsed.delta.text);
            }
            if (parsed.type === "message_stop") return true;
          }
        });
      } else if (req.provider === "gemini") {
        const contents = [
          ...(req.history ?? []).map((h) => ({
            role: h.role === "assistant" ? "model" : "user",
            parts: [{ text: h.content }],
          })),
          { role: "user", parts: [{ text: userPrompt }] },
        ];
        const endpoint = `${baseUrl}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(apiKey)}`;
        const response = await fetchWithAiHttpClient(endpoint, {
          method: "POST",
          signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents,
            generationConfig: { temperature: req.mode === "edit" ? 0.2 : 0.4 },
          }),
        });
        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => "");
          throw new Error(`Gemini API ${response.status}: ${text.slice(0, 240)}`);
        }
        complete = await readSseLines(response.body, signal, (data) => {
          if (data === "[DONE]") return true;
          const parsed = parseStreamData(data);
          if (parsed) {
            const text = parsed.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
            pushDelta(text);
            const reason = parsed.candidates?.[0]?.finishReason;
            if (reason && reason !== "STOP") throw new Error(`Provider stopped generation: ${reason}`);
            if (reason === "STOP") return true;
          }
        });
      } else {
        // DeepSeek, OpenAI, and OpenAI-compatible custom endpoints
        const messages = [
          { role: "system", content: systemPrompt },
          ...(req.history ?? []).map((h) => ({ role: h.role, content: h.content })),
          { role: "user", content: userPrompt },
        ];
        const endpoint = `${baseUrl}/chat/completions`;
        const response = await fetchWithAiHttpClient(endpoint, {
          method: "POST",
          signal,
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            model,
            stream: true,
            temperature: req.mode === "edit" ? 0.2 : 0.4,
            messages,
          }),
        });
        if (!response.ok || !response.body) {
          const text = await response.text().catch(() => "");
          throw new Error(`${req.provider} API ${response.status}: ${text.slice(0, 240)}`);
        }
        complete = await readSseLines(response.body, signal, (data) => {
          if (data === "[DONE]") return true;
          const parsed = parseStreamData(data);
          if (parsed) {
            const delta = parsed.choices?.[0]?.delta?.content ?? "";
            pushDelta(delta);
            const reason = parsed.choices?.[0]?.finish_reason;
            if (reason && reason !== "stop") throw new Error(`Provider stopped generation: ${reason}`);
            if (reason === "stop") return true;
          }
        });
      }

      signal.throwIfAborted();
      if (!complete) throw new Error("Provider stream ended before generation completed");
      this.emit({
        type: "ai-done",
        requestId: req.requestId,
        fullText,
        ...(req.mode === "edit" ? { editedCode: extractEditedCodeBlock(fullText) } : {}),
      });
    } catch (error) {
      // A replaced/cancelled request must not finish a newer request with the same ID.
      if (this.activeControllers.get(req.requestId) !== controller) return;
      if (controller.signal.aborted) {
        this.emit({ type: "ai-done", requestId: req.requestId, fullText });
        return;
      }
      this.emit({
        type: "ai-error",
        requestId: req.requestId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
