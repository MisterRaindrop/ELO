import { createHash } from "node:crypto";
import type {
  PluginModelCatalog,
  PluginModelCatalogFailureReason,
  PluginModelCatalogRequest,
} from "../../shared/plugins/plugin-model-catalog";
import {
  DEEPSEEK_DEFAULT_PLUGIN_MODEL, normalizePluginModelBaseUrl, pluginModelBaseUrlProblem,
  pluginModelNameProblem, pluginModelProviderInfo, pluginModelProviders, type PluginModelProvider,
} from "../../shared/plugins/plugin-model-settings";

const MAX_BYTES = 1_048_576;
const MAX_MODELS = 500;
const NON_CHAT = /(?:^|[/_.-])(?:embeddings?|tts|whisper|dall-e|image|audio|transcribe|transcription|moderation|sora)(?:$|[/_.\d-])/iu;
const KEY_LIKE = /sk-[A-Za-z0-9_-]{16,}/u;
interface Entry {
  identity: string;
  result?: PluginModelCatalog;
  pending?: Promise<PluginModelCatalog>;
  controller?: AbortController;
}

class CatalogFailure extends Error {
  constructor(
    readonly reason: PluginModelCatalogFailureReason,
    readonly httpStatus?: number,
  ) {
    super(reason);
  }
}

function classifyHttpStatus(status: number): PluginModelCatalogFailureReason {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not-found";
  if (status === 429) return "rate-limited";
  if (status >= 500) return "server-error";
  return "bad-response";
}

function fallback(
  provider: PluginModelProvider,
  problem?: PluginModelCatalog["problem"],
  detail?: { reason?: PluginModelCatalogFailureReason; httpStatus?: number },
): PluginModelCatalog {
  const ids = provider === "deepseek" ? [DEEPSEEK_DEFAULT_PLUGIN_MODEL] : provider === "openai" ? ["gpt-4o-mini"] : [];
  return {
    models: ids.map((id) => ({ id, label: id })),
    status: ids.length ? "built-in-fallback" : "unavailable",
    fetchedAt: null,
    ...(problem ? { problem } : {}),
    ...(detail?.reason ? { reason: detail.reason } : {}),
    ...(detail?.httpStatus !== undefined ? { httpStatus: detail.httpStatus } : {}),
  };
}

function sanitize(data: unknown, key: string): PluginModelCatalog["models"] {
  if (!Array.isArray(data)) throw new CatalogFailure("bad-response");
  const models: PluginModelCatalog["models"] = [];
  const seen = new Set<string>();
  for (const row of data) {
    if (!row || typeof row !== "object" || typeof row.id !== "string") continue;
    const id = row.id.trim();
    if (!id || pluginModelNameProblem(id) || /[<>]/u.test(id) || id.includes(key) || KEY_LIKE.test(id) || NON_CHAT.test(id) || seen.has(id)) continue;
    // Some compatible providers supply a display name; no other provider metadata crosses IPC.
    const rawLabel = typeof row.name === "string" ? row.name : typeof row.display_name === "string" ? row.display_name : id;
    const cleanLabel = rawLabel.replace(/<[^>]*>/gu, "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 120);
    const label = !cleanLabel || rawLabel.includes(key) || cleanLabel.includes(key) || KEY_LIKE.test(rawLabel) || KEY_LIKE.test(cleanLabel) ? id : cleanLabel;
    seen.add(id);
    models.push({ id, label });
    if (models.length === MAX_MODELS) break;
  }
  return models;
}

async function readBounded(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => undefined);
    throw new CatalogFailure(classifyHttpStatus(response.status), response.status);
  }
  if (Number(response.headers.get("content-length")) > MAX_BYTES || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw new CatalogFailure("bad-response");
  }
  const reader = response.body.getReader();
  const cancel = (): void => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", cancel, { once: true });
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new CatalogFailure("bad-response");
      chunks.push(value);
    }
    signal.throwIfAborted();
    try {
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      throw new CatalogFailure("bad-response");
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}

/** Main-only discovery. No timers or requests run until get({ refresh: true }) is invoked. */
export class PluginModelCatalogService {
  // At most one endpoint/revision per provider; changing either discards the previous cache.
  private readonly entries = new Map<PluginModelProvider, Entry>();
  private readonly endpoints = new Map<PluginModelProvider, { url: string }>();
  private readonly revisions = new Map<string, number>();

  constructor(private readonly dependencies: {
    apiKey(id: string): Promise<string | null>;
    fetch: typeof fetch;
    timeoutMs?: number;
    onUpdated?(provider: PluginModelProvider, endpoint: string): void;
  }) {}

  invalidateSecret(secretId: string): void {
    this.revisions.set(secretId, (this.revisions.get(secretId) ?? 0) + 1);
    for (const provider of pluginModelProviders) {
      if (pluginModelProviderInfo[provider].secretId !== secretId) continue;
      this.entries.get(provider)?.controller?.abort();
      this.entries.delete(provider);
    }
  }

  async get(request: PluginModelCatalogRequest): Promise<PluginModelCatalog> {
    const { provider } = request;
    const info = pluginModelProviderInfo[provider];
    const endpoint = normalizePluginModelBaseUrl(info.baseUrl ?? request.customBaseUrl ?? "");
    let endpointState = this.endpoints.get(provider);
    if (endpointState?.url !== endpoint) {
      this.entries.get(provider)?.controller?.abort();
      this.entries.delete(provider);
      endpointState = { url: endpoint };
      this.endpoints.set(provider, endpointState);
    }
    if (!endpoint || pluginModelBaseUrlProblem(endpoint)) {
      this.entries.get(provider)?.controller?.abort();
      this.entries.delete(provider);
      return fallback(provider, "invalid-endpoint");
    }
    const revision = this.revisions.get(info.secretId) ?? 0;
    let key: string | null;
    try {
      key = await this.dependencies.apiKey(info.secretId);
    } catch {
      if ((this.revisions.get(info.secretId) ?? 0) !== revision || this.endpoints.get(provider) !== endpointState) return fallback(provider);
      return fallback(provider, "keychain-error");
    }
    if ((this.revisions.get(info.secretId) ?? 0) !== revision || this.endpoints.get(provider) !== endpointState) return fallback(provider);
    // The fingerprint detects replacements made by other main-process callers, too. It never leaves main.
    const identity = JSON.stringify([endpoint, revision, createHash("sha256").update(key ?? "").digest("hex")]);
    let entry = this.entries.get(provider);
    if (entry?.identity !== identity) {
      entry?.controller?.abort();
      entry = { identity };
      this.entries.set(provider, entry);
    }
    if (!key) return fallback(provider, "missing-key");
    if (!request.refresh) return entry.result ? { ...entry.result, status: "cached" } : fallback(provider);
    if (entry.pending) return entry.pending;
    const current = entry;
    const controller = new AbortController();
    current.controller = controller;
    current.pending = this.discover(provider, endpoint, key, current, controller);
    return current.pending;
  }

  private async discover(provider: PluginModelProvider, endpoint: string, key: string, entry: Entry, controller: AbortController): Promise<PluginModelCatalog> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const interrupted = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener("abort", () => reject(new Error("Discovery interrupted")), { once: true });
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.dependencies.timeoutMs ?? 10_000);
    });
    try {
      const result = await Promise.race([
        (async (): Promise<PluginModelCatalog> => {
          const response = await this.dependencies.fetch(`${endpoint}/models`, {
            method: "GET", headers: { authorization: `Bearer ${key}` }, redirect: "error", signal: controller.signal,
          });
          if (controller.signal.aborted) {
            void response.body?.cancel().catch(() => undefined);
            controller.signal.throwIfAborted();
          }
          const body = await readBounded(response, controller.signal) as { data?: unknown } | null;
          return { models: sanitize(body?.data, key), status: "fetched", fetchedAt: new Date().toISOString() };
        })(),
        interrupted,
      ]);
      if (this.entries.get(provider) !== entry) return fallback(provider);
      if (!result.models.length && entry.result?.models.length) throw new CatalogFailure("bad-response");
      const changed = JSON.stringify(entry.result?.models) !== JSON.stringify(result.models);
      entry.result = result;
      if (changed && result.models.length) this.dependencies.onUpdated?.(provider, endpoint);
      return result;
    } catch (error) {
      if (this.entries.get(provider) !== entry) return fallback(provider);
      const reason: PluginModelCatalogFailureReason = error instanceof CatalogFailure
        ? error.reason
        : timedOut
          ? "timeout"
          : "network-error";
      const httpStatus = error instanceof CatalogFailure ? error.httpStatus : undefined;
      console.warn("[plugin-model-catalog] discovery failed", {
        provider,
        endpoint,
        reason,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(error instanceof Error && !(error instanceof CatalogFailure) ? { errorName: error.name } : {}),
      });
      return entry.result
        ? { ...entry.result, status: "cached", problem: "request-failed", reason, ...(httpStatus !== undefined ? { httpStatus } : {}) }
        : fallback(provider, "request-failed", { reason, httpStatus });
    } finally {
      clearTimeout(timer);
      entry.pending = undefined;
      entry.controller = undefined;
    }
  }
}
