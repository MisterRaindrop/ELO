import { describe, expect, it } from "vitest";
import { seasonArtIds } from "../../../shared/skins";
import { seeded } from "./skin-art";
import { drawSeasonArtwork } from "./season-art";

function draw(kind: (typeof seasonArtIds)[number]): unknown[][] {
  const operations: unknown[][] = [];
  const gradient = { addColorStop: (...args: unknown[]) => operations.push(["stop", ...args]) };
  const context = new Proxy({}, {
    set(_target, key, value) { operations.push([key, value === gradient ? "gradient" : value]); return true; },
    get(_target, key) { return (...args: unknown[]) => { operations.push([key, ...args]); return String(key).includes("Gradient") ? gradient : undefined; }; },
  }) as CanvasRenderingContext2D;
  drawSeasonArtwork(context, kind, 1440, 900, seeded(8150));
  return operations;
}
describe("local seasonal artwork", () => {
  it.each(seasonArtIds)("draws a deterministic, finite %s scene with balanced canvas state", (kind) => {
    const operations = draw(kind);
    expect(operations).toEqual(draw(kind));
    expect(operations.flat().filter((value) => typeof value === "number").every(Number.isFinite)).toBe(true);
    expect(operations.filter(([op]) => op === "save").length).toBe(operations.filter(([op]) => op === "restore").length);
    expect(operations.filter(([op]) => op === "fill").length).toBeGreaterThan(60);
  });
  it("uses four distinct illustrations, not the same landscape with different colors", () => {
    const shapes = seasonArtIds.map((kind) => JSON.stringify(draw(kind).filter(([op]) => ["moveTo", "lineTo", "bezierCurveTo", "ellipse"].includes(String(op)))));
    expect(new Set(shapes).size).toBe(4);
  });
});
