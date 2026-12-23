import type { SkinEffect } from "../../../shared/skins";
import { createPetal, stepPetal, type Petal } from "./sakura";

export type AnimatedEffect = Exclude<SkinEffect, "none">;
export interface AtmosphereParticle extends Petal { tone: number; energy: number; homeX: number; homeY: number }
type Pointer = { x: number; y: number } | null;
const counts: Record<AnimatedEffect, [number, number]> = {
  sakura: [20, 140], fireflies: [14, 78], leaves: [14, 90], snow: [28, 140],
};
export function particleCount(effect: AnimatedEffect, density: number): number {
  const [min, max] = counts[effect];
  return Math.round(min + Math.max(0, Math.min(100, density)) / 100 * (max - min));
}
export function createParticle(effect: AnimatedEffect, random: () => number, width: number, height: number): AtmosphereParticle {
  const petal = createPetal(random, width, height);
  const particle = { ...petal, tone: random(), energy: 0, homeX: petal.x, homeY: petal.y };
  if (effect === "fireflies") { particle.size = 1.1 + random() * 1.4; particle.speed = 4 + random() * 8; }
  if (effect === "leaves") { particle.size = 5 + random() * 5; particle.speed = 20 + random() * 23; }
  if (effect === "snow") { particle.size = .9 + random() * 2.7; particle.speed = 9 + random() * 19; }
  return particle;
}
export function stepParticle(effect: AnimatedEffect, p: AtmosphereParticle, elapsed: number, width: number, height: number, wind: number, pointer: Pointer): void {
  const dt = Math.min(.05, Math.max(0, elapsed));
  if (effect === "sakura") { stepPetal(p, dt, width, height, wind, pointer); return; }
  p.phase += dt * (effect === "fireflies" ? .85 : effect === "leaves" ? 1.7 : .7);
  p.rotation += dt * (effect === "leaves" ? 1.1 + Math.sin(p.phase) : .2);
  p.energy = Math.max(0, p.energy - dt * .7);
  if (effect === "fireflies") {
    // Each light wanders around its own part of the scene. A cursor can draw
    // it closer briefly, but cannot collect the whole swarm over time.
    p.x += (wind * .16 + Math.cos(p.phase + p.tone * 6) * p.speed + (p.homeX - p.x) * .5) * dt;
    p.y += (Math.sin(p.phase * .7 + p.tone * 9) * p.speed - 2 + (p.homeY - p.y) * .5) * dt;
  } else {
    p.x += (wind * (effect === "snow" ? .32 : .55) + Math.sin(p.phase) * (effect === "snow" ? 7 : 24)) * dt;
    p.y += p.speed * (p.near ? 1.3 : 1) * dt;
  }
  if (pointer) {
    const dx = p.x - pointer.x, dy = p.y - pointer.y, distance = Math.hypot(dx, dy);
    const radius = effect === "fireflies" ? 160 : 120;
    if (distance < radius) {
      p.energy = Math.min(1, p.energy + dt * 2);
      if (distance > 1) {
        const force = (radius - distance) * dt;
        if (effect === "fireflies") {
          const approach = Math.max(0, distance - 32) * dt * .45;
          p.x -= dx / distance * approach; p.y -= dy / distance * approach;
        } else if (effect === "snow") {
          p.x += (dx - dy) / distance * force * .45;
          p.y += (dy + dx) / distance * force * .25;
        } else {
          p.x += dx / distance * force * .95; p.y += dy / distance * force * .5;
          p.rotation += force * .015;
        }
      }
    }
  }
  if (p.y > height + 20) { p.y = -20; if (effect === "fireflies") p.homeY = p.y; }
  if (p.y < -20) { p.y = height + 20; if (effect === "fireflies") p.homeY = p.y; }
  if (p.x > width + 30) { p.x = -30; if (effect === "fireflies") p.homeX = p.x; }
  if (p.x < -30) { p.x = width + 30; if (effect === "fireflies") p.homeX = p.x; }
}

export function drawParticle(ctx: CanvasRenderingContext2D, effect: AnimatedEffect, p: AtmosphereParticle): void {
  ctx.save(); ctx.translate(p.x, p.y); ctx.rotate(p.rotation);
  const size = p.size;
  ctx.globalAlpha = p.near ? .38 : .7;
  if (effect === "fireflies") {
    const pulse = .4 + Math.sin(p.phase) ** 2 * .45 + p.energy * .15;
    ctx.globalAlpha = pulse * (p.near ? .65 : .9);
    const radius = size * (5 + p.energy * 2);
    const glow = ctx.createRadialGradient(0, 0, 0, 0, 0, radius);
    glow.addColorStop(0, "#f3ffb5d9"); glow.addColorStop(.2, "#d6f79070"); glow.addColorStop(1, "#b4ed7900");
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(0, 0, radius, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#f5ffd1"; ctx.beginPath(); ctx.arc(0, 0, size * .6, 0, Math.PI * 2); ctx.fill();
  } else if (effect === "snow") {
    ctx.fillStyle = "#e7f5ff"; ctx.beginPath(); ctx.arc(0, 0, size, 0, Math.PI * 2); ctx.fill();
    if (p.near && p.tone > .6) {
      ctx.strokeStyle = "#f1f8ff"; ctx.lineWidth = .7; ctx.beginPath();
      for (let arm = 0; arm < 3; arm++) {
        const angle = arm * Math.PI / 3, x = Math.cos(angle) * size * 2, y = Math.sin(angle) * size * 2;
        ctx.moveTo(-x, -y); ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  } else if (effect === "leaves") {
    ctx.scale(.45 + Math.abs(Math.sin(p.phase)) * .55, 1);
    ctx.fillStyle = ["#f0b868", "#dc8658", "#c96952"][Math.min(2, Math.floor(p.tone * 3))];
    ctx.beginPath(); ctx.moveTo(0, -size);
    const points = [[.25, -.4], [.7, -.64], [.6, -.12], [1, .06], [.42, .46], [.12, .56], [0, .9], [-.12, .56], [-.42, .46], [-1, .06], [-.6, -.12], [-.7, -.64], [-.25, -.4]];
    points.forEach(([x, y]) => ctx.lineTo(x * size, y * size)); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = "#713f3066"; ctx.lineWidth = .6; ctx.beginPath(); ctx.moveTo(0, size); ctx.lineTo(0, -size * .7); ctx.stroke();
  } else {
    ctx.scale(1, .35 + Math.abs(Math.sin(p.phase)) * .65);
    ctx.fillStyle = p.near ? "#ffe0ef" : "#edb8d6";
    ctx.beginPath(); ctx.moveTo(0, -size);
    ctx.bezierCurveTo(size * 1.5, -size * .4, size, size, 0, size * .8);
    ctx.bezierCurveTo(-size, size * .1, -size * .5, -size, 0, -size); ctx.fill();
  }
  ctx.restore();
}
