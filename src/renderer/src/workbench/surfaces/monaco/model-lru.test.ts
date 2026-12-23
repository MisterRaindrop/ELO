import { describe, expect, it, vi } from "vitest";
import { pruneHiddenModels, touchLruKey } from "./model-lru";

describe("monaco model LRU pruning", () => {
  it("evicts oldest hidden models beyond count cap while never evicting protected keys", () => {
    const models = new Map<string, { size: number; disposed: boolean }>([
      ["a", { size: 100, disposed: false }],
      ["b", { size: 100, disposed: false }],
      ["c", { size: 100, disposed: false }],
      ["d", { size: 100, disposed: false }],
    ]);
    // Touch "a" so "b" becomes the oldest hidden model.
    touchLruKey(models, "a", models.get("a")!);
    const evicted: string[] = [];

    const count = pruneHiddenModels(models, {
      protectedKeys: new Set(["b"]),
      maxHiddenCount: 1,
      maxHiddenBytes: 10_000,
      estimateBytes: (m) => m.size,
      onEvict: (key, model) => {
        model.disposed = true;
        evicted.push(key);
      },
    });

    expect(count).toBe(2);
    expect(evicted).toEqual(["c", "d"]);
    expect([...models.keys()]).toEqual(["b", "a"]);
  });

  it("evicts hidden models when total byte budget is exceeded", () => {
    const models = new Map<string, { size: number }>([
      ["small", { size: 1_000 }],
      ["huge-1", { size: 6_000_000 }],
      ["huge-2", { size: 6_000_000 }],
      ["active", { size: 20_000_000 }],
    ]);
    const onEvict = vi.fn();

    const count = pruneHiddenModels(models, {
      protectedKeys: new Set(["active"]),
      maxHiddenCount: 10,
      maxHiddenBytes: 8_000_000,
      estimateBytes: (m) => m.size,
      onEvict,
    });

    expect(count).toBe(2);
    expect(onEvict).toHaveBeenCalledTimes(2);
    expect(onEvict.mock.calls.map(([k]) => k)).toEqual(["small", "huge-1"]);
    expect([...models.keys()]).toEqual(["huge-2", "active"]);
  });
});
