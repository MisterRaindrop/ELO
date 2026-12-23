import type { SurfaceSnapEdge } from "../../shared/surface-workbench";

export const SNAP_ARM_DWELL_MS = 160;
export const SNAP_STOP_MS = 100;
type Point = { x: number; y: number };
type Bounds = Point & { width: number; height: number };

/** BrowserWindow bounds and screen work areas are both in desktop DIPs. */
export function computeNativePreviewBounds(owner: Bounds, edge: SurfaceSnapEdge, area: Bounds = owner): Bounds {
  const horizontal = edge === "top" || edge === "bottom";
  // Intersect first so an edge on another monitor lands on the visible part of
  // the owner. A completely off-screen owner uses the nearest work area.
  const left = Math.max(owner.x, area.x);
  const top = Math.max(owner.y, area.y);
  const right = Math.min(owner.x + owner.width, area.x + area.width);
  const bottom = Math.min(owner.y + owner.height, area.y + area.height);
  const visible = right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : area;
  const width = horizontal ? visible.width : Math.min(visible.width, 240, Math.max(1, Math.round(owner.width * .28)));
  const height = horizontal ? Math.min(visible.height, 160, Math.max(1, Math.round(owner.height * .25))) : visible.height;
  const x = edge === "right" ? visible.x + visible.width - width : visible.x;
  const y = edge === "bottom" ? visible.y + visible.height - height : visible.y;
  return { x, y, width, height };
}

export function detectSnapEdge(cursor: Point, bounds: Bounds): SurfaceSnapEdge | null {
  const x = cursor.x - bounds.x;
  const y = cursor.y - bounds.y;
  if (x < -20 || y < -20 || x > bounds.width + 20 || y > bounds.height + 20) return null;
  const candidates: Array<{ edge: SurfaceSnapEdge; distance: number; inside: number }> = [
    { edge: "top", distance: Math.abs(y), inside: 68 },
    { edge: "bottom", distance: Math.abs(bounds.height - y), inside: 68 },
    { edge: "left", distance: Math.abs(x), inside: 72 },
    { edge: "right", distance: Math.abs(bounds.width - x), inside: 72 },
  ];
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates.find((candidate) => candidate.distance <= candidate.inside)?.edge ?? null;
}

/** A pause is never a release. Both a real mouse-up and a stable window are required. */
export class CodeSnapState {
  edge: SurfaceSnapEdge | null = null;
  private enteredAt = 0;
  private movedAt = 0;
  private dragging = false;
  private released = false;
  private releasedAt = 0;
  get active(): boolean { return this.dragging; }
  move(now: number, pressed = true): void { this.dragging = true; if (pressed) this.released = false; this.movedAt = now; }
  release(now: number): void { if (this.dragging) { this.released = true; this.releasedAt = now; } }
  preview(edge: SurfaceSnapEdge | null, now: number): void {
    if (this.edge !== edge) { this.edge = edge; this.enteredAt = now; }
  }
  releasedAndStopped(now: number): boolean { return this.released && now - this.movedAt >= SNAP_STOP_MS; }
  canDock(now: number): boolean {
    return this.dragging && this.released && this.edge !== null && this.releasedAt - this.enteredAt >= SNAP_ARM_DWELL_MS && now - this.movedAt >= SNAP_STOP_MS;
  }
  clear(): void { this.edge = null; this.dragging = false; this.released = false; this.enteredAt = 0; }
}
