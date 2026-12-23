import { describe, expect, it } from "vitest";
import { clampImageZoom, clampOpacity, clampSwipeRatio, computeRgbaPixelDiff } from "./index";

function image(width: number, height: number, pixels: number[]) {
  return { width, height, data: Uint8ClampedArray.from(pixels) };
}

const unchanged = [0, 0, 0, 0];
const changed = [255, 0, 0, 255];

describe("computeRgbaPixelDiff", () => {
  it("returns a transparent diff for identical pixels", () => {
    const original = image(2, 1, [0, 100, 200, 255, 25, 50, 75, 100]);
    const { metrics, diffRgba } = computeRgbaPixelDiff(original, original);
    expect(metrics).toEqual({
      width: 2,
      height: 1,
      totalPixels: 2,
      changedPixels: 0,
      changedRatio: 0,
      dimensionMismatch: false,
    });
    expect(diffRgba).toEqual(Uint8ClampedArray.of(...unchanged, ...unchanged));
  });

  it("counts RGB and alpha differences once per pixel and applies the inclusive tolerance", () => {
    const before = image(3, 1, [10, 20, 30, 255, 40, 50, 60, 255, 0, 100, 100, 255]);
    const after = image(3, 1, [20, 20, 30, 255, 40, 50, 60, 244, 100, 0, 0, 255]);
    expect(computeRgbaPixelDiff(before, after).metrics.changedPixels).toBe(3);

    const { metrics, diffRgba } = computeRgbaPixelDiff(before, after, 10);
    expect(metrics.changedPixels).toBe(2);
    expect(metrics.changedRatio).toBe(2 / 3);
    expect(diffRgba).toEqual(Uint8ClampedArray.of(...unchanged, ...changed, ...changed));
    expect(before.data).toEqual(Uint8ClampedArray.of(10, 20, 30, 255, 40, 50, 60, 255, 0, 100, 100, 255));
    expect(after.data).toEqual(Uint8ClampedArray.of(20, 20, 30, 255, 40, 50, 60, 244, 100, 0, 0, 255));
  });

  it("uses each image's row stride and marks every position outside the overlap", () => {
    const top = [5, 6, 7, 255];
    const bottom = [8, 9, 10, 255];
    const before = image(2, 2, [...top, ...unchanged, ...bottom, ...changed]);
    const after = image(1, 3, [...top, ...bottom, ...unchanged]);
    const { metrics, diffRgba } = computeRgbaPixelDiff(before, after, 255);
    expect(metrics).toEqual({
      width: 2,
      height: 3,
      totalPixels: 6,
      changedPixels: 4,
      changedRatio: 4 / 6,
      dimensionMismatch: true,
    });
    expect(diffRgba).toEqual(
      Uint8ClampedArray.of(...unchanged, ...changed, ...unchanged, ...changed, ...changed, ...changed),
    );
    expect(computeRgbaPixelDiff(after, before)).toEqual({ metrics, diffRgba });
  });

  it("handles empty buffers and fully non-overlapping images", () => {
    const empty = image(0, 0, []);
    expect(computeRgbaPixelDiff(empty, empty)).toEqual({
      metrics: { width: 0, height: 0, totalPixels: 0, changedPixels: 0, changedRatio: 0, dimensionMismatch: false },
      diffRgba: new Uint8ClampedArray(),
    });
    expect(computeRgbaPixelDiff(empty, image(1, 1, unchanged)).metrics).toMatchObject({
      totalPixels: 1,
      changedPixels: 1,
      changedRatio: 1,
      dimensionMismatch: true,
    });
  });

  it("rejects dimensions and buffer lengths that cannot represent RGBA pixels", () => {
    const valid = image(1, 1, unchanged);
    expect(() => computeRgbaPixelDiff(image(-1, 1, []), valid)).toThrow(RangeError);
    expect(() => computeRgbaPixelDiff(valid, image(2, 1, unchanged))).toThrow(RangeError);
  });
});

describe("image diff controls", () => {
  it.each([clampSwipeRatio, clampOpacity])("keeps unit interval values in range", (clamp) => {
    expect(clamp(-1)).toBe(0);
    expect(clamp(0.3)).toBe(0.3);
    expect(clamp(2)).toBe(1);
    expect(clamp(Number.NaN)).toBe(0.5);
  });

  it("keeps image zoom between 25% and 400%", () => {
    expect(clampImageZoom(0)).toBe(0.25);
    expect(clampImageZoom(2.5)).toBe(2.5);
    expect(clampImageZoom(Infinity)).toBe(4);
    expect(clampImageZoom(Number.NaN)).toBe(1);
  });
});
