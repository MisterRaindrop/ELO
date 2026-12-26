import { describe, expect, it } from "vitest";
import {
  computeOutwardCollapseBounds,
  computeOutwardExpandBounds,
  fitBoundsToWorkArea,
} from "./window-bounds";

describe("fitBoundsToWorkArea", () => {
  it("shrinks an external-display window to the laptop work area", () => {
    expect(
      fitBoundsToWorkArea(
        { x: 1800, y: 40, width: 1900, height: 1200 },
        { x: 0, y: 25, width: 1512, height: 957 },
      ),
    ).toEqual({ x: 0, y: 25, width: 1512, height: 957 });
  });

  it("keeps an already visible window unchanged", () => {
    const bounds = { x: 120, y: 80, width: 1200, height: 800 };
    expect(
      fitBoundsToWorkArea(bounds, { x: 0, y: 25, width: 1512, height: 957 }),
    ).toEqual(bounds);
  });
});

describe("outward surface window expansion", () => {
  const workArea = { x: 0, y: 25, width: 1728, height: 1080 };

  it("expands purely rightward when display space allows and collapses back to the exact original bounds", () => {
    const base = { x: 100, y: 80, width: 1000, height: 820 };
    const expanded = computeOutwardExpandBounds(base, 560, workArea);
    expect(expanded.bounds).toEqual({ x: 100, y: 80, width: 1560, height: 820 });
    expect(expanded.anchor).toMatchObject({ appliedDeltaWidth: 560, shiftedLeft: 0 });

    const collapsed = computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 560, workArea, 820);
    expect(collapsed).toEqual(base);
  });

  it("shifts left when near the right display edge and restores original x on collapse unless manually moved", () => {
    const base = { x: 700, y: 80, width: 1000, height: 820 };
    const expanded = computeOutwardExpandBounds(base, 560, workArea);
    expect(expanded.bounds).toEqual({ x: 168, y: 80, width: 1560, height: 820 });
    expect(expanded.anchor).toMatchObject({ appliedDeltaWidth: 560, shiftedLeft: 532, expandedX: 168 });

    // Unmoved window restores exact pre-expand coordinates.
    expect(computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 560, workArea, 820)).toEqual(base);

    // Manually dragged window keeps the user's new horizontal position.
    const dragged = { ...expanded.bounds, x: 40 };
    expect(computeOutwardCollapseBounds(dragged, expanded.anchor!, 560, workArea, 820)).toEqual({
      x: 40,
      y: 80,
      width: 1000,
      height: 820,
    });
  });

  it("shrinks by the updated panel width after an inner splitter resize and respects minWidth", () => {
    const base = { x: 100, y: 80, width: 1000, height: 820 };
    const expanded = computeOutwardExpandBounds(base, 560, workArea);
    // User dragged the inner splitter from 560 -> 420 (main grew by +140).
    expect(computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 420, workArea, 820)).toEqual({
      x: 100,
      y: 80,
      width: 1140,
      height: 820,
    });
    // Never collapses below minWidth.
    expect(computeOutwardCollapseBounds(expanded.bounds, expanded.anchor!, 900, workArea, 820)).toEqual({
      x: 100,
      y: 80,
      width: 820,
      height: 820,
    });
  });

  it("degrades to a no-op when the window already fills the work area width", () => {
    const full = { x: 0, y: 25, width: 1728, height: 1080 };
    const expanded = computeOutwardExpandBounds(full, 560, workArea);
    expect(expanded).toEqual({ bounds: full, anchor: null });
  });
});
