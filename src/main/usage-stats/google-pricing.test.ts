import { describe, expect, it } from "vitest";
import { estimateGoogleCostUsd, normalizeGoogleModel } from "./google-pricing";

describe("google model pricing", () => {
  it("normalizes known text models with prefixes and release/preview suffixes", () => {
    expect(normalizeGoogleModel("gemini-2.5-pro")).toBe("gemini-2.5-pro");
    expect(normalizeGoogleModel("models/gemini-2.5-flash-lite-preview-06-17")).toBe("gemini-2.5-flash-lite");
    expect(normalizeGoogleModel("google/gemini-2.5-flash-001")).toBe("gemini-2.5-flash");
    expect(normalizeGoogleModel("gemini-3-pro-preview")).toBe("gemini-3-pro");
    expect(normalizeGoogleModel("gemini-3.1-pro-2026-05-01")).toBe("gemini-3.1-pro");
    expect(normalizeGoogleModel("gemini-2.5-flash-preview-09-2025")).toBe("gemini-2.5-flash");
    expect(normalizeGoogleModel("gemini-2.5-flash-lite-preview-09-2025")).toBe("gemini-2.5-flash-lite");
    expect(normalizeGoogleModel("gemini-4-neon-high")).toBe("gemini-4-neon");
    expect(normalizeGoogleModel("gemini-4-neon-xhigh")).toBe("gemini-4-neon");
    expect(normalizeGoogleModel("gemini-4-hydrogen-tiered-high")).toBe("gemini-4-hydrogen");
  });

  it("leaves specialized modalities and unknown variants unpriced", () => {
    expect(normalizeGoogleModel("gemini-2.5-flash-preview-tts")).toBeNull();
    expect(normalizeGoogleModel("gemini-2.5-flash-image")).toBeNull();
    expect(normalizeGoogleModel("gemini-2.5-flash-native-audio")).toBeNull();
    expect(normalizeGoogleModel("gemini-9-unknown-preview")).toBeNull();
    expect(normalizeGoogleModel(null)).toBeNull();
  });

  it("applies standard and long-context (>200k) pricing accurately", () => {
    const standard = estimateGoogleCostUsd("gemini-2.5-pro", {
      inputTokens: 100_000,
      cachedInputTokens: 500_000,
      outputTokens: 20_000,
      longContextInputTokens: 0,
      longContextCachedInputTokens: 0,
      longContextOutputTokens: 0,
    });
    // (100k*1.25 + 500k*0.125 + 20k*10) / 1M = (125000 + 62500 + 200000) / 1M = 0.3875
    expect(standard).toBeCloseTo(0.3875);

    const mixed = estimateGoogleCostUsd("gemini-2.5-pro", {
      inputTokens: 300_000,
      cachedInputTokens: 200_000,
      outputTokens: 30_000,
      longContextInputTokens: 200_000,
      longContextCachedInputTokens: 100_000,
      longContextOutputTokens: 10_000,
    });
    // Standard part: 100k*1.25 + 100k*0.125 + 20k*10 = 125000 + 12500 + 200000 = 337500
    // Long part:     200k*2.5  + 100k*0.25  + 10k*15 = 500000 + 25000 + 150000 = 675000
    expect(mixed).toBeCloseTo(1.0125);

    expect(estimateGoogleCostUsd("gemini-4-neon-high", {
      inputTokens: 1_000_000, cachedInputTokens: 2_000_000, outputTokens: 100_000,
      longContextInputTokens: 0, longContextCachedInputTokens: 0, longContextOutputTokens: 0,
    })).toBeCloseTo(4.8);

    expect(estimateGoogleCostUsd("gemini-4-hydrogen-tiered-high", {
      inputTokens: 1_000_000, cachedInputTokens: 2_000_000, outputTokens: 100_000,
      longContextInputTokens: 0, longContextCachedInputTokens: 0, longContextOutputTokens: 0,
    })).toBeCloseTo(2.4);

    expect(estimateGoogleCostUsd("gemini-2.5-flash-preview-tts", {
      inputTokens: 1000, cachedInputTokens: 0, outputTokens: 1000,
      longContextInputTokens: 0, longContextCachedInputTokens: 0, longContextOutputTokens: 0,
    })).toBeNull();
  });
});
