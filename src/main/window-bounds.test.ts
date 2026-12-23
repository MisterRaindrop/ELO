import { describe, expect, it } from "vitest";
import { fitBoundsToWorkArea } from "./window-bounds";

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
