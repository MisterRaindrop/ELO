import { boot, collar, head, INK, OUTFITS, parka, scarfTail, sleeve } from "./winter-people";
import { type Ctx, ease, glint, rect, shadow, snowball } from "./winter-shared";

export type Action = "idle" | "walk" | "pack" | "windup" | "throw" | "dodge" | "hit" | "cheer";

export interface Fighter {
  style: number;
  facing: 1 | -1;
  x: number;
  y: number;
  targetX: number;
  targetY: number;
  state: Action;
  age: number;
  duration: number;
  stride: number;
}

export function drawFighter(ctx: Ctx, f: Fighter, clock: number, dark: boolean, scale: number): void {
  const outfit = OUTFITS[f.style];
  const time = clock + f.style * 1.31;
  const t = f.age / f.duration;
  const walking = f.state === "walk";
  const gait = walking ? ease(f.age * 10) * ease((f.duration - f.age) * 10) : 0;
  const step = gait * Math.sin(f.stride);
  const lift = gait * Math.cos(f.stride);
  const pack = f.state === "pack" ? ease(t * 3) * ease((1 - t) * 4) : 0;
  const duck = f.state === "dodge" ? ease(t * 4) * ease((1 - t) * 3) : 0;
  const hit = f.state === "hit" ? ease(t * 8) * ease((1 - t) * 1.6) : 0;
  const hop = f.state === "cheer" ? 4 * t * (1 - t) : 0;
  const coil = f.state === "windup" ? ease(t * 1.7) * ease((1 - t) * 3.5) : 0;
  const reach = f.state === "windup" ? ease((t - 0.74) / 0.26) : f.state === "throw" ? ease(1 - t) : 0;
  const crouch = pack + duck;
  const shake = hit * Math.sin(t * 31);
  const detail = scale >= 2 ? 2 : 1;
  const lean = Math.round((pack * 2 - duck * 2 - 2 * coil + 2 * reach - 3 * hit + shake * 2 + gait) * detail) / detail;
  const bob = walking ? -Math.abs(lift) * 1.5 : Math.sin(time * 3) * 0.65;
  const drop = Math.round((4 * crouch + reach + bob * (1 - crouch - reach)) * detail) / detail;
  const wind = 1 + Math.round(2 * (gait + duck + reach));
  let handX = -5 + 4 * step;
  let handY = -7 - 2 * Math.abs(step);
  let farX = 6 - step * 2;
  let farY = -8;
  let radius = 0;

  switch (f.state) {
    case "pack": {
      const pat = Math.sin(5 * Math.PI * t) * pack;
      handX += ease(t * 3) * 8 - pat;
      handY += pack * 2 - ease(t * 3) + pat;
      farX += pack + pat;
      farY = handY;
      radius = 3.15 * ease(t * 1.85);
      break;
    }
    case "windup": {
      const swing = ease((t - 0.74) / 0.26);
      handX = 3 - 12 * coil + 7 * swing;
      handY = -8 - 7 * coil - 7 * swing - Math.sin(swing * Math.PI) * 4;
      farX += coil * 2;
      farY -= coil * 3;
      radius = 3.15;
      break;
    }
    case "throw":
      handX += 15 * ease((1 - t) * 1.4);
      handY -= 8 * (1 - t) ** 3;
      farX -= reach * 6;
      break;
    case "dodge":
      handX -= duck * 3;
      farY += duck * 2;
      break;
    case "hit":
    case "cheer":
      handX -= (hit + hop) * 3;
      handY -= hit * 6 + hop * 11;
      farX += (hit + hop) * 2;
      farY = handY + shake * 2;
      break;
  }

  const x = Math.round(f.x * scale) / scale;
  const y = Math.round(f.y * scale) / scale;
  const sole = Math.round(-7 * hop * detail) / detail;
  ctx.save();
  ctx.translate(x, y);
  shadow(ctx, dark, hop);
  ctx.scale(f.facing, 1);
  ctx.translate(0, sole);
  const stride = Math.round(step * 4.5 + crouch + reach * 2 + coil - gait);
  boot(ctx, 2 + stride, -1 - Math.round(Math.max(0, lift) * 2 + hop), lean + 2, drop - 5);
  boot(ctx, -3 - stride, -Math.round(Math.max(0, -lift) * 2 + hop * 2 + reach * 3), lean - 2, drop - 5);

  ctx.translate(lean, drop);
  scarfTail(ctx, outfit, time, wind);
  sleeve(ctx, outfit, 3, Math.round(farX), Math.round(farY));
  parka(ctx, outfit);
  const hx = Math.round(handX * detail) / detail;
  const hy = Math.round(handY * detail) / detail;
  // Let the ball pass behind the hat for the brief overhand swing.
  const behind = f.state === "windup" && hy < -12;
  if (behind) {
    sleeve(ctx, outfit, -3, hx, hy);
    snowball(ctx, hx, hy - 2, radius);
  }
  // The back of the scarf stays tucked under the chin through recoil.
  rect(ctx, INK, -4, -16, 8, 4);
  rect(ctx, outfit.scarf[2], -3, -15.5, 5, 2);
  ctx.save();
  ctx.translate(Math.round(lean * 0.5), Math.round(crouch + duck - hit));
  const expression = f.state === "hit" || f.state === "cheer" || f.state === "dodge" ? f.state : "idle";
  head(ctx, outfit, expression, time, Math.round((lift + shake) * 0.6));
  if (hit) {
    rect(ctx, "#ffffff", -4, -24, 5, 1);
    rect(ctx, "#beefff", -5, -23, 3, 1);
    for (let i = 0; i < 3; i++) {
      const angle = i * 2.094 + t * 7;
      glint(ctx, Math.cos(angle) * 8, -28 + Math.sin(angle) * 2, hit * 2, i === 1 ? "#ffd450" : "#ffffff");
    }
  }
  ctx.restore();
  ctx.translate(0, Math.round(crouch));
  collar(ctx, outfit);
  ctx.translate(0, -Math.round(crouch));
  if (!behind) {
    sleeve(ctx, outfit, -4 + 3 * reach, hx, hy);
    if (radius > 0) snowball(ctx, hx + (f.state === "pack" ? pack : 0), hy - 2, radius);
  }
  if (hit) {
    rect(ctx, "#ffffff", 2, -10, 3, 2);
    rect(ctx, "#ccedff", 1, -9, 2, 2);
    rect(ctx, "#ffffff", -2, -8, 2, 1);
  }
  ctx.restore();
}
