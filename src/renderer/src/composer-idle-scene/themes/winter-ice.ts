import type { WinterFrame } from "./winter-renderer";
import { type Ctx, glint, lerp, type Point, rect } from "./winter-shared";

/** Sample the actual trajectory backwards in small, fading sections. No
 * history buffers, even on a long idle or after changing the canvas size. */
export function bladeTracks(
  ctx: Ctx,
  path: (t: number) => Point,
  time: number,
  seconds: number,
  { width, dark }: WinterFrame,
): void {
  // The blades can already be offstage when their grooves meet the rim.
  // Intersect the segment there instead of dragging a line up the wall.
  function groove(x: number, y: number, end: number, endY: number): void {
    if (Math.max(x, end) < 0 || Math.min(x, end) > width) return;
    const startX = Math.max(0, Math.min(width, x));
    const endX = Math.max(0, Math.min(width, end));
    ctx.moveTo(startX, startX === x ? y : lerp(y, endY, (startX - x) / (end - x)));
    ctx.lineTo(endX, endX === end ? endY : lerp(y, endY, (endX - x) / (end - x)));
  }

  const opacity = ctx.globalAlpha;
  const bands = 10;
  const step = seconds / (bands * 4);
  let p = path(time);
  let lastX = 0;
  let lastY = 0;
  ctx.lineWidth = 0.8;
  ctx.strokeStyle = dark ? "#c2f2ff" : "#ffffff";
  for (let i = 0; i < bands; i++) {
    ctx.globalAlpha = opacity * (1 - i / bands) * (dark ? 0.55 : 0.91);
    ctx.beginPath();
    for (let j = 1; j <= 4; j++) {
      const next = path(time - (i * 4 + j) * step);
      // Follow the local normal around a turn. A fixed screen offset lets
      // the blades merge into one line on the diagonals of a figure eight.
      const dx = next.x - p.x;
      const dy = next.y - p.y;
      const length = Math.sqrt(dx * dx + dy * dy);
      if (length < 0.001) continue;
      let nx = (-dy * 1.5) / length;
      let ny = (dx * 1.2) / length;
      if (nx * lastX + ny * lastY < 0) {
        nx = -nx;
        ny = -ny;
      }
      if (!lastX && !lastY) {
        lastX = nx;
        lastY = ny;
      }
      groove(p.x + lastX, p.y + lastY, next.x + nx, next.y + ny);
      groove(p.x - lastX, p.y - lastY, next.x - nx, next.y - ny);
      lastX = nx;
      lastY = ny;
      p = next;
    }
    ctx.stroke();
  }
  ctx.globalAlpha = opacity;
}

/** A short fan of ice crystals shed by an edge or goalie pad. */
export function spray(ctx: Ctx, x: number, y: number, age: number, direction: number): void {
  if (age < 0 || age >= 0.65) return;
  const opacity = ctx.globalAlpha;
  for (let i = 0; i < 13; i++) {
    const t = (age - (i % 4) * 0.04) / 0.5;
    if (t < 0 || t > 1) continue;
    const px = x + direction * (4 + ((i * 11) % 16)) * t;
    const py = y - 4 * t * (1 - t) * (2 + ((i * 7) % 9));
    ctx.globalAlpha = opacity * (1 - t * t);
    if (i % 4 === 0) glint(ctx, px, py, 1.6, "#ffffff");
    else {
      rect(ctx, "#75b5de", px, py + 0.5, 1.2, 1);
      rect(ctx, "#ffffff", px, py, 1.2, 1);
    }
  }
  ctx.globalAlpha = opacity;
}
