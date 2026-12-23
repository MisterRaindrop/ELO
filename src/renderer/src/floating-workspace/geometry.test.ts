// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { anchorBounds, clampBounds, defaultBounds, maximizeBounds, resolveBounds, resizeBounds, defaultTrigger, keepTriggerClear, keepPanelClear, panelViewport } from "./geometry";

describe("floating workspace geometry", () => {
  const viewport = { width: 1400, height: 900 };
  it("persists edge anchors and restores the same bounds after maximize", () => {
    const bounds = defaultBounds(viewport);
    expect(resolveBounds(anchorBounds(bounds, viewport), viewport)).toEqual(bounds);
    expect(maximizeBounds(viewport)).toEqual({ left: 12, top: 36, width: 1376, height: 828 });
    expect(resolveBounds(anchorBounds(bounds, viewport), viewport)).toEqual(bounds);
  });
  it("starts smaller windows with the reference side gutters instead of stretching to both edges", () => {
    expect(defaultBounds({ width: 800, height: 700 })).toEqual({ left: 24, top: 56, width: 752, height: 560 });
  });
  it("clamps moves and all resize edges, including a smaller viewport", () => {
    expect(clampBounds({ left: -99, top: -99, width: 9999, height: 9999 }, viewport)).toEqual({ left: 8, top: 36, width: 1384, height: 828 });
    expect(resizeBounds({ left: 100, top: 100, width: 600, height: 400 }, "nw", 50, 50, viewport)).toEqual({ left: 150, top: 150, width: 550, height: 350 });
    const small = clampBounds(defaultBounds(viewport), { width: 360, height: 260 });
    expect(small.left + small.width).toBeLessThanOrEqual(360);
    expect(small.top + small.height).toBeLessThanOrEqual(260);
  });
  it("reserves the status bar when moving or resizing against the bottom edge", () => {
    const bounds = clampBounds({ left: 100, top: 899, width: 600, height: 400 }, viewport);
    expect(bounds.top + bounds.height).toBeLessThanOrEqual(864);
    const resized = resizeBounds({ left: 100, top: 100, width: 600, height: 400 }, "se", 900, 900, viewport);
    expect(resized.left).toBe(100);
    expect(resized.top).toBe(100);
    expect(resized.left + resized.width).toBeLessThanOrEqual(1392);
    expect(resized.top + resized.height).toBeLessThanOrEqual(864);
  });
});

it("keeps all parked trigger positions clear through viewport changes and maximization", () => {
  for (const v of [{ width: 1400, height: 900 }, { width: 440, height: 400 }, { width: 360, height: 260 }]) {
    for (const panel of [defaultBounds(panelViewport(v, true)), maximizeBounds(panelViewport(v, true))]) {
      for (const requested of [defaultTrigger(v), { x: panel.left, y: panel.top }, { x: 9999, y: 9999 }, { x: -500, y: -500 }]) {
        const p = keepTriggerClear(requested, [panel], v);
        const overlaps = p.x < panel.left + panel.width && p.x + 36 > panel.left && p.y < panel.top + panel.height && p.y + 36 > panel.top;
        expect(overlaps).toBe(false);
        expect(p.y + 36).toBeLessThanOrEqual(v.height - 36);
        expect(p.x + 36).toBeLessThanOrEqual(v.width - 8);
      }
    }
  }
});
it("preserves the opposite edge for every resize direction", () => {
  const original = { left: 100, top: 100, width: 600, height: 400 };
  for (const edge of ["n", "ne", "e", "se", "s", "sw", "w", "nw"]) {
    const next = resizeBounds(original, edge, 5000, 5000, { width: 1400, height: 900 });
    expect(next.width).toBeGreaterThanOrEqual(420);
    expect(next.height).toBeGreaterThanOrEqual(280);
    if (!edge.includes("w")) expect(next.left).toBe(original.left);
    if (!edge.includes("n")) expect(next.top).toBe(original.top);
    if (edge.includes("w")) expect(next.left + next.width).toBe(700);
    if (edge.includes("n")) expect(next.top + next.height).toBe(500);
  }
});

it("uses measured header/status edges for maximize and all resize handles", () => {
  const v = { width: 820, height: 600, topGap: 60, bottomGap: 36 };
  expect(maximizeBounds(v)).toEqual({ left: 12, top: 60, width: 796, height: 504 });
  expect(resizeBounds({ left: 100, top: 100, width: 500, height: 300 }, "n", 0, -1000, v).top).toBe(60);
  expect(clampBounds({ left: 10, top: -1, width: 600, height: 800 }, v).top).toBe(60);
});
it("moves defaults clear when room exists and preserves a usable panel when no free region fits", () => {
  const v = { width: 1500, height: 960, topGap: 60 };
  const original = defaultBounds(v);
  expect(original).toEqual({ left: 556, top: 316, width: 920, height: 560 });
  expect(keepPanelClear(original, [{ left: 330, top: 796, width: 1100, height: 128 }], v)).toEqual({ ...original, top: 228 });
  expect(keepPanelClear(original, [{ left: 0, top: 0, width: 1500, height: 960 }], v)).toEqual(original);
});
