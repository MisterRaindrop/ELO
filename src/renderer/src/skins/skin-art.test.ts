import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { builtinSkins } from "../../../shared/skins";
import { contrast, readableAccent, skinVariables } from "./skin-art";
import { extractPalette } from "./image-palette";
import { createPetal, petalCount, stepPetal } from "./sakura";

describe("image palettes and readable chrome", () => {
  it("keeps small sidebar text and destructive actions above 4.5:1 in both defaults", () => {
    const tokens = readFileSync(new URL("../shell/redesign-tokens.css", import.meta.url), "utf8");
    const styles = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
    const light = tokens.split('[data-theme="light"] {')[1];
    const color = (css: string, token: string) => css.split(`--${token}: `)[1].split(";")[0];
    expect(contrast(color(light, "elo-muted"), color(light, "elo-sidebar"))).toBeGreaterThanOrEqual(4.5);
    for (const mode of [styles, styles.slice(styles.indexOf("--mac-danger-fill:") + 1)]) {
      expect(contrast("#ffffff", color(mode, "mac-danger-fill"))).toBeGreaterThanOrEqual(4.5);
    }
  });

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
