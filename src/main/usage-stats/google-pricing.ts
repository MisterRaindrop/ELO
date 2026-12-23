/**
 * Google Gemini model pricing (USD per million tokens).
 * Unknown / internal preview models stay unpriced (null) until explicitly listed.
 */

type GoogleTokenRates = {
  input: number;
  cachedInput: number;
  output: number;
};

type GoogleModelPricing = GoogleTokenRates & {
  /** Standard Gemini long-context tier (> 200k prompt tokens). */
  longContext?: GoogleTokenRates;
};

export const GOOGLE_LONG_CONTEXT_THRESHOLD_TOKENS = 200_000;

export const GOOGLE_MODEL_PRICING: Record<string, GoogleModelPricing> = {
  "gemini-2.5-pro": {
    input: 1.25,
    cachedInput: 0.125,
    output: 10,
    longContext: { input: 2.5, cachedInput: 0.25, output: 15 },
  },
  "gemini-2.5-flash": {
    input: 0.3,
    cachedInput: 0.03,
    output: 2.5,
  },
  "gemini-2.5-flash-lite": {
    input: 0.1,
    cachedInput: 0.01,
    output: 0.4,
  },
  "gemini-2.0-flash": {
    input: 0.1,
    cachedInput: 0.025,
    output: 0.4,
  },
  "gemini-2.0-flash-lite": {
    input: 0.075,
    cachedInput: 0.01875,
    output: 0.3,
  },
  "gemini-3-pro": {
    input: 2,
    cachedInput: 0.2,
    output: 12,
    longContext: { input: 4, cachedInput: 0.4, output: 18 },
  },
  "gemini-3.1-pro": {
    input: 2,
    cachedInput: 0.2,
    output: 12,
    longContext: { input: 4, cachedInput: 0.4, output: 18 },
  },
  "gemini-3-flash": {
    input: 0.5,
    cachedInput: 0.05,
    output: 3,
  },
  // Gemini 4 (Antigravity / Gemini API paid tier, USD per 1M tokens).
  "gemini-4-neon": {
    input: 3,
    cachedInput: 0.15,
    output: 15,
  },
  "gemini-4-hydrogen": {
    input: 1.5,
    cachedInput: 0.075,
    output: 7.5,
  },
};

// Tight variant validation: only known text-model release/preview/tier/date suffixes match.
// Specialized modalities (e.g. -tts, -image, -audio, -live) or unknown internal variants stay unpriced.
const BASE_MODEL_PATTERN = /^(gemini-4-neon|gemini-4-hydrogen|gemini-2\.5-flash-lite|gemini-2\.5-flash|gemini-2\.5-pro|gemini-2\.0-flash-lite|gemini-2\.0-flash|gemini-3\.1-pro|gemini-3-pro|gemini-3-flash)(?:-(?:tiered|minimal|low|medium|high|xhigh|preview|exp|latest|00\d|\d{2}-\d{2}|\d{2}-\d{4}|\d{4}-\d{2}-\d{2}))*$/u;

export function normalizeGoogleModel(model: string | null): string | null {
  if (!model) return null;
  let lower = model.toLowerCase().trim();
  if (lower.startsWith("models/")) lower = lower.slice("models/".length);
  if (lower.startsWith("google/")) lower = lower.slice("google/".length);
  const match = BASE_MODEL_PATTERN.exec(lower);
  return match ? match[1]! : null;
}

/**
 * Input tokens here are already uncached new input; cachedInputTokens are disjoint cache reads.
 * Long-context counts are subsets of the corresponding token totals.
 */
export interface GoogleBillableTokens {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  longContextInputTokens: number;
  longContextCachedInputTokens: number;
  longContextOutputTokens: number;
}

function priceTokens(rates: GoogleTokenRates, inputTokens: number, cachedInputTokens: number, outputTokens: number): number {
  return (
    Math.max(inputTokens, 0) * rates.input +
    Math.max(cachedInputTokens, 0) * rates.cachedInput +
    Math.max(outputTokens, 0) * rates.output
  );
}

/** USD, or null for a model without a known public price. */
export function estimateGoogleCostUsd(model: string | null, tokens: GoogleBillableTokens): number | null {
  const normalized = normalizeGoogleModel(model);
  if (!normalized) return null;
  const pricing = GOOGLE_MODEL_PRICING[normalized];
  if (!pricing.longContext) {
    return priceTokens(pricing, tokens.inputTokens, tokens.cachedInputTokens, tokens.outputTokens) / 1_000_000;
  }
  const longInput = Math.min(tokens.longContextInputTokens, tokens.inputTokens);
  const longCached = Math.min(tokens.longContextCachedInputTokens, tokens.cachedInputTokens);
  const longOutput = Math.min(tokens.longContextOutputTokens, tokens.outputTokens);
  return (
    priceTokens(pricing, tokens.inputTokens - longInput, tokens.cachedInputTokens - longCached, tokens.outputTokens - longOutput) +
    priceTokens(pricing.longContext, longInput, longCached, longOutput)
  ) / 1_000_000;
}
