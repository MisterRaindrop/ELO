// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
export interface Bounds { left: number; top: number; width: number; height: number }
export interface Viewport { width: number; height: number; bottomGap?: number; topGap?: number }
export interface AnchoredBounds { anchorX: "left" | "right"; anchorY: "top" | "bottom"; offsetX: number; offsetY: number; width: number; height: number }
export interface Point { x: number; y: number }
// Match the panel's CSS tuning block. Geometry stays in renderer CSS pixels.
export const panelMetrics = { minWidth: 420, minHeight: 280, safeTop: 36, edge: 8, statusGap: 36, triggerSize: 36, clearGap: 8 } as const;
const clamp = (v: number, min: number, max: number): number => Math.min(Math.max(v, min), Math.max(min, max));
const ceiling = (v: Viewport): number => v.topGap ?? panelMetrics.safeTop;
const floor = (v: Viewport): number => v.height - (v.bottomGap ?? panelMetrics.statusGap);
export function panelViewport(v: Viewport, floatingTrigger: boolean): Viewport {
  return { ...v, bottomGap: (v.bottomGap ?? panelMetrics.statusGap) + (floatingTrigger ? panelMetrics.triggerSize + panelMetrics.clearGap : 0) };
}
export function clampBounds(b: Bounds, v: Viewport): Bounds {
  const availableWidth = Math.max(1, v.width - panelMetrics.edge * 2);
  const availableHeight = Math.max(1, floor(v) - ceiling(v));
  const width = clamp(b.width, Math.min(panelMetrics.minWidth, availableWidth), availableWidth);
  const height = clamp(b.height, Math.min(panelMetrics.minHeight, availableHeight), availableHeight);
  return { left: clamp(b.left, panelMetrics.edge, v.width - width - panelMetrics.edge), top: clamp(b.top, ceiling(v), floor(v) - height), width, height };
}
export function defaultBounds(v: Viewport): Bounds {
  const width = Math.min(920, Math.max(panelMetrics.minWidth, v.width - 48));
  const height = Math.min(560, Math.max(panelMetrics.minHeight, v.height - 96));
  return clampBounds({ left: v.width - width - 24, top: v.height - height - 84, width, height }, v);
}
/** Reconcile only default placements; user bounds never go through keep-clear. */
export function keepPanelClear(requested: Bounds, obstacles: readonly Bounds[], v: Viewport): Bounds {
  const start = clampBounds(requested, v); const gap = panelMetrics.clearGap;
  const covers = (a: Bounds, b: Bounds): boolean => a.left < b.left + b.width + gap && a.left + a.width + gap > b.left && a.top < b.top + b.height + gap && a.top + a.height + gap > b.top;
  if (!obstacles.some((b) => covers(start, b))) return start;
  const clear = (b: Bounds): boolean => !obstacles.some((obstacle) => covers(b, obstacle));
  const moved = obstacles.flatMap((b) => [
    { ...start, top: b.top - start.height - gap }, { ...start, top: b.top + b.height + gap },
    { ...start, left: b.left - start.width - gap }, { ...start, left: b.left + b.width + gap },
  ]).map((b) => clampBounds(b, v)).find(clear);
  if (moved) return moved;
  // A short window can still fit a usable panel above or beside the composer.
  const regions = obstacles.flatMap((b) => [
    { left: panelMetrics.edge, top: ceiling(v), width: v.width - 16, height: b.top - gap - ceiling(v) },
    { left: panelMetrics.edge, top: b.top + b.height + gap, width: v.width - 16, height: floor(v) - b.top - b.height - gap },
    { left: panelMetrics.edge, top: ceiling(v), width: b.left - gap - panelMetrics.edge, height: floor(v) - ceiling(v) },
    { left: b.left + b.width + gap, top: ceiling(v), width: v.width - panelMetrics.edge - b.left - b.width - gap, height: floor(v) - ceiling(v) },
  ]);
  for (const region of regions) {
    if (region.width < panelMetrics.minWidth || region.height < panelMetrics.minHeight) continue;
    const b = clampBounds({ left: Math.max(region.left, Math.min(start.left, region.left + region.width - Math.min(start.width, region.width))), top: region.top, width: Math.min(start.width, region.width), height: Math.min(start.height, region.height) }, v);
    if (clear(b)) return b;
  }
  return start;
}
export function maximizeBounds(v: Viewport): Bounds { return clampBounds({ left: 12, top: ceiling(v), width: v.width - 24, height: floor(v) - ceiling(v) }, v); }
export function anchorBounds(b: Bounds, v: Viewport): AnchoredBounds {
  const left = b.left + b.width / 2 <= v.width / 2; const top = b.top + b.height / 2 <= v.height / 2;
  return { anchorX: left ? "left" : "right", anchorY: top ? "top" : "bottom", offsetX: left ? b.left : v.width - b.left - b.width, offsetY: top ? b.top : v.height - b.top - b.height, width: b.width, height: b.height };
}
export function resolveBounds(b: AnchoredBounds | Bounds, v: Viewport): Bounds {
  return clampBounds("anchorX" in b ? { left: b.anchorX === "left" ? b.offsetX : v.width - b.width - b.offsetX, top: b.anchorY === "top" ? b.offsetY : v.height - b.height - b.offsetY, width: b.width, height: b.height } : b, v);
}
export function resizeBounds(b: Bounds, edge: string, dx: number, dy: number, v: Viewport): Bounds {
  const next = { ...b }; const right = b.left + b.width; const bottom = b.top + b.height;
  // Clamp the moving edge, preserving the opposite edge even at a viewport boundary.
  if (edge.includes("e")) next.width = clamp(b.width + dx, Math.min(panelMetrics.minWidth, b.width), v.width - panelMetrics.edge - b.left);
  if (edge.includes("s")) next.height = clamp(b.height + dy, Math.min(panelMetrics.minHeight, b.height), floor(v) - b.top);
  if (edge.includes("w")) { next.left = clamp(b.left + dx, panelMetrics.edge, right - Math.min(panelMetrics.minWidth, b.width)); next.width = right - next.left; }
  if (edge.includes("n")) { next.top = clamp(b.top + dy, ceiling(v), bottom - Math.min(panelMetrics.minHeight, b.height)); next.height = bottom - next.top; }
  return clampBounds(next, v);
}
export function clampTrigger(point: Point, v: Viewport): Point {
  return { x: clamp(point.x, panelMetrics.edge, v.width - panelMetrics.triggerSize - panelMetrics.edge), y: clamp(point.y, panelMetrics.safeTop, floor(v) - panelMetrics.triggerSize) };
}
export function defaultTrigger(v: Viewport): Point { return clampTrigger({ x: v.width - 60, y: v.width < 440 ? 72 : v.height - 108 }, v); }
/** Prefer below, then above, then beside protected content, as in the upstream launcher. */
export function keepTriggerClear(point: Point, obstacles: readonly Bounds[], v: Viewport): Point {
  const start = clampTrigger(point, v); const s = panelMetrics.triggerSize; const gap = panelMetrics.clearGap;
  const covers = (p: Point, b: Bounds): boolean => p.x < b.left + b.width + gap && p.x + s + gap > b.left && p.y < b.top + b.height + gap && p.y + s + gap > b.top;
  const covered = obstacles.filter((b) => covers(start, b)); if (!covered.length) return start;
  const candidates = [...covered, ...obstacles.filter((b) => !covered.includes(b))].flatMap((b) => [
    { x: start.x, y: b.top + b.height + gap }, { x: start.x, y: b.top - s - gap },
    { x: b.left - s - gap, y: start.y }, { x: b.left + b.width + gap, y: start.y },
  ]).map((p) => clampTrigger(p, v));
  // A fully covered viewport may have no free spot. Keep the first (panel) obstacle
  // clear even in that case so its controls and content always remain accessible.
  return candidates.find((p) => !obstacles.some((b) => covers(p, b))) ?? candidates.find((p) => !covers(p, obstacles[0])) ?? start;
}
