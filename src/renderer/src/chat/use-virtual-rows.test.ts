import { describe, expect, it } from "vitest";
import { computeVirtualWindow } from "./use-virtual-rows";

describe("computeVirtualWindow", () => {
  it("bypasses virtualization only below the threshold, even before layout", () => {
    const smallKeys = Array.from({ length: 20 }, (_, i) => `r-${i}`);
    expect(computeVirtualWindow({
      keys: smallKeys,
      heights: new Map(),
      scrollTop: 500,
      viewportHeight: 600,
    })).toEqual({
      virtualized: false,
      startIndex: 0,
      endIndex: 20,
      topSpacerPx: 0,
      bottomSpacerPx: 0,
    });

    const largeKeys = Array.from({ length: 200 }, (_, i) => `r-${i}`);
    const win = computeVirtualWindow({
      keys: largeKeys,
      heights: new Map(),
      scrollTop: 0,
      viewportHeight: 0,
    });
    expect(win.virtualized).toBe(true);
    expect(win.endIndex).toBeLessThan(20);
  });

  it("windows a 500-row conversation to only visible rows plus overscan with exact spacers", () => {
    const keys = Array.from({ length: 500 }, (_, i) => `r-${i}`);
    const heights = new Map<string, number>();
    for (let i = 0; i < 500; i += 1) heights.set(`r-${i}`, i % 2 === 0 ? 80 : 120);

    const win = computeVirtualWindow({
      keys,
      heights,
      scrollTop: 10_000,
      viewportHeight: 600,
      overscan: 4,
    });

    expect(win.virtualized).toBe(true);
    expect(win.endIndex - win.startIndex).toBeLessThan(20);
    expect(win.topSpacerPx).toBeGreaterThan(9_000);
    expect(win.bottomSpacerPx).toBeGreaterThan(35_000);
  });

  it("keeps the streaming tail rendered when pinTail is true", () => {
    const keys = Array.from({ length: 300 }, (_, i) => `r-${i}`);
    const win = computeVirtualWindow({
      keys,
      heights: new Map(),
      scrollTop: 0, // Scroll metrics still reflect the previous window on first render.
      viewportHeight: 600,
      overscan: 6,
      pinTail: true,
    });

    expect(win.virtualized).toBe(true);
    expect(win.endIndex).toBe(300);
    expect(win.bottomSpacerPx).toBe(0);
    expect(win.endIndex - win.startIndex).toBeLessThanOrEqual(24);
  });
});
