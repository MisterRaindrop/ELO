import { readFileSync } from "node:fs";

export const providers = JSON.parse(readFileSync(new URL("providers.json", import.meta.url), "utf8"));
for (const config of Object.values(providers)) {
  Object.freeze(config.capabilities);
  Object.freeze(config);
}
Object.freeze(providers);

function orderedProviders(env, preferences, role, requireVision, unavailable) {
  const preferred = Array.isArray(preferences) ? preferences : preferences?.[role];
  return [...new Set([...(preferred ?? []), ...Object.keys(providers)])]
    .filter((id) => Object.hasOwn(providers, id) && !unavailable.has(id))
    .filter((id) => {
      const entry = providers[id];
      return typeof env[entry.keyEnv] === "string" && env[entry.keyEnv].trim() &&
        (!requireVision || entry.capabilities.vision);
    })
    .map((provider) => ({ provider, model: providers[provider].defaultModel }));
}

function reviewerFor(choices, fixer, allowSame) {
  const distinct = choices.find(({ provider }) => provider !== fixer.provider);
  if (distinct) return distinct;
  const alternative = providers[fixer.provider].altModel;
  if (allowSame && alternative && alternative !== fixer.model &&
      choices.some(({ provider }) => provider === fixer.provider)) {
    return { provider: fixer.provider, model: alternative };
  }
}

export function selectProviderPair({
  env = process.env, preferences, requireVision = false, requireDistinctProvider = true,
  allowSameProviderDifferentModel = false, unavailable = new Set(), fixer,
} = {}) {
  const reviewers = orderedProviders(env, preferences, "reviewer", requireVision, unavailable);
  const fixers = fixer ? [fixer] : orderedProviders(env, preferences, "fixer", requireVision, unavailable);
  for (const candidate of fixers) {
    const reviewer = reviewerFor(reviewers, candidate, !requireDistinctProvider && allowSameProviderDifferentModel);
    if (reviewer) return { blocked: false, fixer: candidate, reviewer };
  }
  return { blocked: true, reason: "no_distinct_reviewer_provider" };
}

export class ProviderRoutingError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const circuitStatuses = new Map([[429, "rate_limited"], [402, "payment_required"], [401, "unauthorized"]]);

export class ProviderRouter {
  #env;
  #unavailable = new Set();
  #calls = 0;
  #budgetUsed = 0;
  #reportedTokens = 0;
  #errors = [];

  constructor({
    env = process.env, preferences, fetchImpl = globalThis.fetch,
    maxCalls = 8, maxTokens = 160_000, timeoutMs = 90_000,
  } = {}) {
    for (const value of [maxCalls, maxTokens, timeoutMs]) {
      if (!Number.isSafeInteger(value) || value < 1) throw new Error("Invalid provider limit");
    }
    this.#env = env;
    this.preferences = preferences;
    this.fetch = fetchImpl;
    this.maxCalls = maxCalls;
    this.maxTokens = maxTokens;
    this.timeoutMs = timeoutMs;
  }

  usage() {
    return { calls: this.#calls, chargedTokens: this.#budgetUsed, reportedTokens: this.#reportedTokens, errors: [...this.#errors] };
  }

  selectProviderPair(options) {
    return selectProviderPair({ preferences: this.preferences, ...options, env: this.#env, unavailable: this.#unavailable });
  }

  async complete({
    role, messages, schema, requireVision = false, fixer, maxOutputTokens = 4_096,
    requireDistinctProvider = true, allowSameProviderDifferentModel = false,
  }) {
    if (!["fixer", "reviewer"].includes(role) || (role === "reviewer" && !Object.hasOwn(providers, fixer?.provider))) {
      throw new Error("Invalid provider role or missing fixer identity");
    }
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1) throw new Error("Invalid output limit");

    let images = 0;
    const textMessages = messages.map((message) => ({
      ...message,
      content: Array.isArray(message.content) ? message.content.map((part) => {
        if (part.type !== "image_url") return part;
        images += 1;
        return { type: "image_url" };
      }) : message.content,
    }));
    while (true) {
      // Recompute the pair on each failover. A fixer request also needs an available reviewer.
      const pair = this.selectProviderPair({
        requireVision: requireVision || images > 0, requireDistinctProvider, allowSameProviderDifferentModel,
        fixer: role === "reviewer" ? fixer : undefined,
      });
      if (pair.blocked) throw new ProviderRoutingError(pair.reason);
      const selected = pair[role];
      const { provider, model } = selected;
      const config = providers[provider];
      const body = {
        model,
        messages,
        [provider === "openai" ? "max_completion_tokens" : "max_tokens"]: maxOutputTokens,
        ...(provider === "deepseek" ? { thinking: { type: "disabled" } } : {}),
        ...(schema ? {
          response_format: config.capabilities.jsonSchema
            ? { type: "json_schema", json_schema: { name: "nightly_response", strict: true, schema } }
            : { type: "json_object" },
        } : {}),
      };
      // Charge conservatively before dispatch. Image bytes are transfer size, so reserve
      // a per-image allowance instead of counting the base64 as text tokens.
      const reserved = Buffer.byteLength(JSON.stringify({ ...body, messages: textMessages })) +
        1_024 + maxOutputTokens + images * 16_384;
      if (this.#calls >= this.maxCalls || this.#budgetUsed + reserved > this.maxTokens) {
        throw new ProviderRoutingError("budget_exhausted");
      }
      this.#calls += 1;
      this.#budgetUsed += reserved;
      const signal = AbortSignal.timeout(this.timeoutMs);
      try {
        const response = await this.fetch(`${config.baseUrl}/chat/completions`, {
          method: "POST",
          redirect: "error",
          signal,
          headers: { authorization: `Bearer ${this.#env[config.keyEnv].trim()}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new ProviderRoutingError(circuitStatuses.get(response.status) ?? `http_${response.status}`);
        }
        const result = await response.json();
        const usage = result.usage?.total_tokens;
        if (Number.isSafeInteger(usage) && usage >= 0) {
          this.#reportedTokens += usage;
          this.#budgetUsed += usage - reserved;
        }
        const choice = result.choices?.[0];
        return { ...selected, content: choice?.finish_reason === "length" ? undefined : choice?.message?.content };
      } catch (error) {
        const code = signal.aborted || ["TimeoutError", "AbortError"].includes(error?.name)
          ? "timeout"
          : error instanceof ProviderRoutingError ? error.code : "provider_request_failed";
        this.#errors.push({ provider, role, code });
        if (code !== "timeout" && ![...circuitStatuses.values()].includes(code)) throw new ProviderRoutingError(code);
        this.#unavailable.add(provider);
      }
    }
  }
}
