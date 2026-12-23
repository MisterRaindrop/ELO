/*
 * Codex's price table, cost rules and token-delta rules follow Orca (https://github.com/stablyai/orca):
 * src/main/codex-usage/codex-model-pricing.ts, codex-usage-cost-estimate.ts and codex-usage-token-delta.ts.
 * Prices are USD per million tokens; a model Orca does not list stays unpriced.
 *
 * MIT License
 *
 * Copyright (c) 2026 Lovecast Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

type CodexTokenRates = { input: number; cachedInput: number; output: number };
type CodexModelPricing = CodexTokenRates & {
  /** Long-context rates apply to the entire request, including cached input and output. */
  longContext?: CodexTokenRates;
};

export const CODEX_LONG_CONTEXT_THRESHOLD_TOKENS = 272_000;

export const CODEX_MODEL_PRICING: Record<string, CodexModelPricing> = {
  "gpt-5": { input: 1.25, cachedInput: 0.125, output: 10 },
  "gpt-5.1": { input: 1.25, cachedInput: 0.125, output: 10 },
  "gpt-5.1-codex": { input: 1.25, cachedInput: 0.125, output: 10 },
  "gpt-5.1-codex-max": { input: 1.25, cachedInput: 0.125, output: 10 },
  "gpt-5.2": { input: 1.75, cachedInput: 0.175, output: 14 },
  "gpt-5.2-pro": { input: 21, cachedInput: 21, output: 168 },
  "gpt-5.2-codex": { input: 1.75, cachedInput: 0.175, output: 14 },
  "gpt-5.3": { input: 1.75, cachedInput: 0.175, output: 14 },
  "gpt-5.3-codex": { input: 1.75, cachedInput: 0.175, output: 14 },
  "gpt-5.3-codex-spark": { input: 1.75, cachedInput: 0.175, output: 14 },
  "gpt-5.4-mini": { input: 0.75, cachedInput: 0.075, output: 4.5 },
  "gpt-5.4-nano": { input: 0.2, cachedInput: 0.02, output: 1.25 },
  "gpt-5.4-pro": { input: 30, cachedInput: 30, output: 180, longContext: { input: 60, cachedInput: 60, output: 270 } },
  "gpt-5.4": { input: 2.5, cachedInput: 0.25, output: 15, longContext: { input: 5, cachedInput: 0.5, output: 22.5 } },
  "gpt-5.5-pro": { input: 30, cachedInput: 30, output: 180, longContext: { input: 60, cachedInput: 60, output: 270 } },
  "gpt-5.5": { input: 5, cachedInput: 0.5, output: 30, longContext: { input: 10, cachedInput: 1, output: 45 } },
  // Promotional Sol rates are listed through at least 2026-11-21.
  "gpt-5.6-sol": { input: 4, cachedInput: 0.4, output: 20, longContext: { input: 8, cachedInput: 0.8, output: 30 } },
  "gpt-5.6-terra": { input: 2, cachedInput: 0.2, output: 12, longContext: { input: 4, cachedInput: 0.4, output: 18 } },
  "gpt-5.6-luna": { input: 0.2, cachedInput: 0.02, output: 1.2, longContext: { input: 0.4, cachedInput: 0.04, output: 1.8 } },
  "gpt-6-astra": { input: 10, cachedInput: 1, output: 50, longContext: { input: 20, cachedInput: 2, output: 75 } },
  "gpt-6-sol": { input: 2, cachedInput: 0.2, output: 10, longContext: { input: 4, cachedInput: 0.4, output: 15 } },
  "gpt-6.1-sol": { input: 2, cachedInput: 0.1, output: 10, longContext: { input: 4, cachedInput: 0.2, output: 15 } },
  "gpt-6.2-sol": { input: 2, cachedInput: 0.1, output: 10, longContext: { input: 4, cachedInput: 0.2, output: 15 } },
  "gpt-6-luna": { input: 0.1, cachedInput: 0.01, output: 0.5, longContext: { input: 0.2, cachedInput: 0.02, output: 0.75 } },
};

const REASONING_TIER_SUFFIXES = ["minimal", "low", "medium", "high", "xhigh", "auto", "none"];
// Preserve model names ending in "-max"; only strip max/ultra inside parentheses.
const PARENTHESIZED_REASONING_TIERS = [...REASONING_TIER_SUFFIXES, "max", "ultra"];

function stripParenthesizedReasoningTier(model: string): string | null {
  const match = model.match(/^(.*)\(([^()]*)\)$/);
  if (!match) return model;
  const tier = match[2].trim().toLowerCase();
  if (!PARENTHESIZED_REASONING_TIERS.includes(tier)) return null;
  return match[1];
}

function stripDashReasoningTiers(model: string): string {
  let current = model;
  for (let index = 0; index < 4; index++) {
    const suffix = REASONING_TIER_SUFFIXES.find((tier) => current.endsWith(`-${tier}`));
    if (!suffix) return current;
    current = current.slice(0, -suffix.length - 1);
  }
  return current;
}

// Most specific first: "gpt-5.1-codex-max" before "gpt-5.1-codex" before "gpt-5.1".
const PREFIXED_MODELS = [
  "gpt-5.1-codex-max", "gpt-5.1-codex", "gpt-5.1",
  "gpt-5.2-pro", "gpt-5.2-codex", "gpt-5.2",
  "gpt-5.3-codex-spark", "gpt-5.3-codex", "gpt-5.3",
  "gpt-5.4-mini", "gpt-5.4-nano", "gpt-5.4-pro", "gpt-5.4",
  "gpt-5.5-pro", "gpt-5.5",
  "gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna",
  "gpt-6-astra", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.2-sol", "gpt-6-luna",
];

export function normalizeCodexModel(model: string | null): string | null {
  if (!model) return null;
  const lower = stripParenthesizedReasoningTier(model.toLowerCase().trim());
  if (!lower) return null;
  const normalized = stripDashReasoningTiers(lower);
  if (normalized === "gpt-5" || normalized === "gpt-5-codex") return "gpt-5";
  const prefixed = PREFIXED_MODELS.find((key) => normalized === key || normalized.startsWith(`${key}-`));
  if (prefixed) return prefixed;
  // Exact alias match avoids assigning Sol rates to future cheaper variants.
  if (normalized === "gpt-5.6") return "gpt-5.6-sol";
  return null;
}

/** Long-context counts are subsets of the corresponding token totals. */
export interface CodexBillableTokens {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  longContextInputTokens: number;
  longContextCachedInputTokens: number;
  longContextOutputTokens: number;
}

function priceTokens(rates: CodexTokenRates, inputTokens: number, cachedInputTokens: number, outputTokens: number): number {
  const clampedCached = Math.min(Math.max(cachedInputTokens, 0), Math.max(inputTokens, 0));
  // Cached tokens are included in input; subtract them to avoid charging both rates.
  const nonCachedInputTokens = Math.max(inputTokens - clampedCached, 0);
  return nonCachedInputTokens * rates.input + clampedCached * rates.cachedInput + Math.max(outputTokens, 0) * rates.output;
}

/** USD, or null for a model without a price. */
export function estimateCodexCostUsd(model: string | null, tokens: CodexBillableTokens): number | null {
  const normalized = normalizeCodexModel(model);
  if (!normalized) return null;
  const pricing = CODEX_MODEL_PRICING[normalized];
  if (!pricing.longContext) return priceTokens(pricing, tokens.inputTokens, tokens.cachedInputTokens, tokens.outputTokens) / 1_000_000;
  const longInput = Math.min(tokens.longContextInputTokens, tokens.inputTokens);
  const longCached = Math.min(tokens.longContextCachedInputTokens, tokens.cachedInputTokens);
  const longOutput = Math.min(tokens.longContextOutputTokens, tokens.outputTokens);
  return (
    priceTokens(pricing, tokens.inputTokens - longInput, tokens.cachedInputTokens - longCached, tokens.outputTokens - longOutput) +
    priceTokens(pricing.longContext, longInput, longCached, longOutput)
  ) / 1_000_000;
}

// ---------------------------------------------------------------- cumulative token_count events

/** One token_count usage object: input includes cached input; output includes reasoning. */
export interface CodexRawUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

type CodexDeltaResolution =
  | { kind: "event"; delta: CodexRawUsage; nextTotals: CodexRawUsage | null }
  | { kind: "baseline"; nextTotals: CodexRawUsage };

const ensureNumber = (value: unknown): number => typeof value === "number" && Number.isFinite(value) ? value : 0;

export function normalizeCodexRawUsage(value: unknown): CodexRawUsage | null {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const inputTokens = ensureNumber(record.input_tokens);
  const cachedInputTokens = ensureNumber(record.cached_input_tokens ?? record.cache_read_input_tokens);
  const outputTokens = ensureNumber(record.output_tokens);
  const reasoningOutputTokens = ensureNumber(record.reasoning_output_tokens);
  const totalTokens = ensureNumber(record.total_tokens);
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    // Legacy logs may omit totals; reasoning is already included in output.
    totalTokens: totalTokens > 0 ? totalTokens : inputTokens + outputTokens,
  };
}

function subtractRawUsage(current: CodexRawUsage, previous: CodexRawUsage | null): CodexRawUsage {
  return {
    inputTokens: Math.max(current.inputTokens - (previous?.inputTokens ?? 0), 0),
    cachedInputTokens: Math.max(current.cachedInputTokens - (previous?.cachedInputTokens ?? 0), 0),
    outputTokens: Math.max(current.outputTokens - (previous?.outputTokens ?? 0), 0),
    reasoningOutputTokens: Math.max(current.reasoningOutputTokens - (previous?.reasoningOutputTokens ?? 0), 0),
    totalTokens: Math.max(current.totalTokens - (previous?.totalTokens ?? 0), 0),
  };
}

function addRawUsage(left: CodexRawUsage, right: CodexRawUsage): CodexRawUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    cachedInputTokens: left.cachedInputTokens + right.cachedInputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    reasoningOutputTokens: left.reasoningOutputTokens + right.reasoningOutputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  };
}

function rawUsageEquals(left: CodexRawUsage, right: CodexRawUsage): boolean {
  return left.inputTokens === right.inputTokens && left.cachedInputTokens === right.cachedInputTokens &&
    left.outputTokens === right.outputTokens && left.reasoningOutputTokens === right.reasoningOutputTokens;
}

function rawUsageIsMonotonic(current: CodexRawUsage, previous: CodexRawUsage): boolean {
  return current.inputTokens >= previous.inputTokens && current.cachedInputTokens >= previous.cachedInputTokens &&
    current.outputTokens >= previous.outputTokens && current.reasoningOutputTokens >= previous.reasoningOutputTokens;
}

function rawUsageMagnitude(usage: CodexRawUsage): number {
  return usage.inputTokens + usage.cachedInputTokens + usage.outputTokens + usage.reasoningOutputTokens;
}

function looksLikeStaleRegression(current: CodexRawUsage, previous: CodexRawUsage, last: CodexRawUsage): boolean {
  const previousTotal = rawUsageMagnitude(previous);
  const currentTotal = rawUsageMagnitude(current);
  const lastTotal = rawUsageMagnitude(last);
  if (previousTotal <= 0 || currentTotal <= 0 || lastTotal <= 0) return false;
  return currentTotal * 100 >= previousTotal * 98 || currentTotal + lastTotal * 2 >= previousTotal;
}

/**
 * Codex writes cumulative totals and, in newer versions, the last request's usage. The billable
 * increment is last_token_usage when present (compaction and resume can rewrite totals), else the
 * difference from the previous totals; a repeated or regressed snapshot counts nothing.
 */
export function resolveCodexUsageDelta(
  totalUsage: CodexRawUsage | null,
  lastUsage: CodexRawUsage | null,
  previousTotals: CodexRawUsage | null,
): CodexDeltaResolution | null {
  if (totalUsage && lastUsage && previousTotals) {
    if (rawUsageEquals(totalUsage, previousTotals)) return null;
    if (!rawUsageIsMonotonic(totalUsage, previousTotals) && looksLikeStaleRegression(totalUsage, previousTotals, lastUsage)) return null;
    return { kind: "event", delta: lastUsage, nextTotals: totalUsage };
  }
  if (totalUsage && lastUsage) return { kind: "event", delta: lastUsage, nextTotals: totalUsage };
  if (totalUsage && previousTotals) {
    if (rawUsageEquals(totalUsage, previousTotals)) return null;
    if (!rawUsageIsMonotonic(totalUsage, previousTotals)) return { kind: "baseline", nextTotals: totalUsage };
    return { kind: "event", delta: subtractRawUsage(totalUsage, previousTotals), nextTotals: totalUsage };
  }
  if (totalUsage) return { kind: "event", delta: totalUsage, nextTotals: totalUsage };
  if (lastUsage && previousTotals) return { kind: "event", delta: lastUsage, nextTotals: addRawUsage(previousTotals, lastUsage) };
  if (lastUsage) return { kind: "event", delta: lastUsage, nextTotals: null };
  return null;
}

/** Forks rewrite session ids but keep usage records, so the key leaves the session out. */
export function codexUsageEventKey(recordIdentity: string, totalUsage: CodexRawUsage | null, lastUsage: CodexRawUsage | null): string {
  const tupleOf = (usage: CodexRawUsage | null): string => usage
    ? [usage.inputTokens, usage.cachedInputTokens, usage.outputTokens, usage.reasoningOutputTokens, usage.totalTokens].join(",")
    : "";
  return [recordIdentity, tupleOf(totalUsage), tupleOf(lastUsage)].join("|");
}
