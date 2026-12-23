import { describe, expect, it } from "vitest";
import { builtinSkins } from "../../../shared/skins";
import { contrast, readableAccent, skinVariables } from "./skin-art";
import { extractPalette } from "./image-palette";
import { createPetal, petalCount, stepPetal } from "./sakura";

describe("image palettes and readable chrome", () => {
  it("handles transparent/monochrome images deterministically", () => {
    const pixels = new Uint8ClampedArray([250, 0, 0, 0, 22, 44, 88, 255, 22, 44, 88, 255]);
    const palette = extractPalette(pixels);
    expect(palette).toHaveLength(5);
    expect(palette).toEqual(extractPalette(pixels));
    expect(extractPalette(new Uint8ClampedArray())).toHaveLength(5);
    palette.forEach((color) => expect(color).toMatch(/^#[a-f0-9]{6}$/));
  });
  it("protects accent contrast in both window appearances without touching terminal settings", () => {
    for (const skin of builtinSkins) for (const light of [true, false]) {
      const vars = skinVariables(skin, skin.tuning, light) as Record<string, string>;
      expect(contrast(vars["--skin-accent"], vars["--skin-base"])).toBeGreaterThanOrEqual(4.5);
      expect(Object.keys(vars).every((key) => key.startsWith("--skin-"))).toBe(true);
    }
    expect(contrast(readableAccent("#ffffff", "#ffffff", true), "#ffffff")).toBeGreaterThanOrEqual(4.5);
  });
});
describe("bounded petal simulation", () => {
  it("caps particles, timestep and wraps off-screen petals", () => {
    expect(petalCount(999)).toBe(140); expect(petalCount(-10)).toBe(20);
    const p = createPetal(() => .5, 100, 100), before = p.y;
    stepPetal(p, 60, 100, 100, 0, null);
    expect(p.y - before).toBeLessThan(3);
    p.y = 500; p.x = 500; stepPetal(p, 0, 100, 100, 0, null);
    expect(p.y).toBe(-20); expect(p.x).toBe(-30);
  });
  it("supports wind in either direction and pointer repulsion without NaNs", () => {
    const left = createPetal(() => .5, 500, 500), right = { ...left };
    stepPetal(left, .03, 500, 500, -100, null); stepPetal(right, .03, 500, 500, 100, null);
    expect(right.x).toBeGreaterThan(left.x);
    stepPetal(right, .03, 500, 500, 0, { x: right.x, y: right.y });
    expect(Number.isFinite(right.x) && Number.isFinite(right.y)).toBe(true);
  });
});
