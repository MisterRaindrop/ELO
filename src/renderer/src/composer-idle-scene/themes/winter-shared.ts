export type Ctx = CanvasRenderingContext2D;

export interface Point {
  x: number;
  y: number;
}

export function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function rect(ctx: Ctx, color: string, x: number, y: number, w: number, h: number): void {
  ctx.fillStyle = color;
  ctx.fillRect(x, y, w, h);
}

export function oval(ctx: Ctx, color: string, x: number, y: number, rx: number, ry: number, angle = 0): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, angle, 0, Math.PI * 2);
  ctx.fill();
}

export function glint(ctx: Ctx, x: number, y: number, radius: number, color: string): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(x, y - radius * 1.25);
  ctx.lineTo(x + radius * 0.25, y - radius * 0.25);
  ctx.lineTo(x + radius, y);
  ctx.lineTo(x + radius * 0.25, y + radius * 0.25);
  ctx.lineTo(x, y + radius * 1.25);
  ctx.lineTo(x - radius * 0.25, y + radius * 0.25);
  ctx.lineTo(x - radius, y);
  ctx.lineTo(x - radius * 0.25, y - radius * 0.25);
  ctx.fill();
}

export function snowball(ctx: Ctx, x: number, y: number, r: number): void {
  oval(ctx, "#3b7099", x, y, r, r);
  oval(ctx, "#a4d6f4", x, y - r * 0.05, r * 0.8, r * 0.8);
  oval(ctx, "#e3f7ff", x - r * 0.1, y - r * 0.25, r * 0.73, r * 0.61);
  oval(ctx, "#ffffff", x - r * 0.23, y - r * 0.4, r * 0.5, r * 0.39);
}

export function facet(ctx: Ctx, color: string, ...points: number[]): void {
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) ctx.lineTo(points[i], points[i + 1]);
  ctx.fill();
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export function ease(t: number): number {
  const u = Math.min(1, Math.max(0, t));
  return u * u * (3 - 2 * u);
}

/** Cross the rim at speed and coast to rest at the destination.
 * Reverse the clock to push off from rest on the way out. */
export function arrive(t: number): number {
  const u = clamp(t, 0, 1);
  return u * (1.5 - 0.5 * u * u);
}

export function edge(width: number, direction: number, margin = 22): number {
  return direction > 0 ? width + margin : -margin;
}

/** Keep the entire silhouette beyond the edge at rest, without making
 * the audience wait for a slow-moving skater to cross the hidden margin. */
export function rimMargin(seconds: number, margin = 22): number {
  return margin * (1 - arrive(seconds / 0.34));
}

export const TAU = 2 * Math.PI;

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function snap(n: number, dpr: number): number {
  return Math.round(n * dpr) / dpr;
}

export function line(ctx: Ctx, color: string, width: number, x: number, y: number, x2: number, y2: number): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

export function curve(
  ctx: Ctx,
  color: string,
  width: number,
  x: number,
  y: number,
  cx: number,
  cy: number,
  x2: number,
  y2: number,
): void {
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.beginPath();
  ctx.moveTo(x, y);
  ctx.quadraticCurveTo(cx, cy, x2, y2);
  ctx.stroke();
}

export function shadow(ctx: Ctx, dark: boolean, hop = 0): void {
  // Sunlight from the upper left, independent of the direction of the team.
  oval(ctx, dark ? "#09192d4f" : "#5582a540", 6, 1, 12 - hop * 2, 1.6, 0.18);
  oval(ctx, dark ? "#03142488" : "#46799c59", 0, 0, 7 - hop * 2, 1.8);
  rect(ctx, dark ? "#9acdf22e" : "#ffffff73", -4, 2, 6, 0.5);
  rect(ctx, dark ? "#a0daf622" : "#8bbadc61", -2, 3, 5, 1);
  rect(ctx, dark ? "#19365166" : "#94c1e155", -3, 4.5, 3, 0.5);
}
