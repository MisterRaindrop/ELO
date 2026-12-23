import { describe, expect, it } from "vitest";
import { prunePeekModelCache } from "./peek-model-cache";

describe("Peek model cache", () => {
  it("keeps every model in the current result, including results larger than the idle cache", () => {
    const results = Array.from({ length: 30 }, (_, i) => `result-${i}`);
    const idle = Array.from({ length: 20 }, (_, i) => `old-${i}`);
    const { retained, evicted } = prunePeekModelCache([...idle, ...results, "dirty-open"], new Set(["dirty-open"]), new Set(results));
    expect(retained).toEqual([...idle.slice(-12), ...results]);
    expect(evicted).toEqual(idle.slice(0, 8));
    expect(evicted).not.toContain("dirty-open");
    const next = prunePeekModelCache([...retained, "next"], new Set(), new Set(["next"]));
    expect(next.retained).toEqual([...results.slice(-12), "next"]);
    expect(next.evicted).toHaveLength(30);
  });

  it("removes promoted buffers from the eviction queue without disposing them", () => {
    expect(prunePeekModelCache(["old", "promoted", "old", "new"], new Set(["promoted"]), new Set(["new"]), 0))
      .toEqual({ retained: ["new"], evicted: ["old"] });
  });
});
