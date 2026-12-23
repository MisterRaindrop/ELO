import { describe, expect, it } from "vitest";
import { createParticle, particleCount, stepParticle, type AnimatedEffect } from "./atmosphere";
import { seeded } from "./skin-art";

const effects: AnimatedEffect[] = ["sakura", "fireflies", "leaves", "snow"];
describe.each(effects)("%s simulation", (effect) => {
  it("caps particle count, clamps long timesteps, and freezes paused particles", () => {
    expect(particleCount(effect, 200)).toBeLessThanOrEqual(140);
    expect(particleCount(effect, -50)).toBe(particleCount(effect, 0));
    const p = createParticle(effect, seeded(42), 800, 600), snapshot = { ...p };
    stepParticle(effect, p, 0, 800, 600, 80, { x: p.x + 20, y: p.y + 20 });
    expect(p).toEqual(snapshot);
    const clamped = { ...p };
    stepParticle(effect, p, 360, 800, 600, 80, null);
    stepParticle(effect, clamped, .05, 800, 600, 80, null);
    expect(p).toEqual(clamped);
  });
  it("responds to the pointer and opposite winds without non-finite positions", () => {
    const p = createParticle(effect, seeded(11), 800, 600), quiet = { ...p }, windy = { ...p }, touched = { ...p };
    stepParticle(effect, quiet, .03, 800, 600, -100, null);
    stepParticle(effect, windy, .03, 800, 600, 100, null);
    expect(windy.x).toBeGreaterThan(quiet.x);
    stepParticle(effect, touched, .03, 800, 600, -100, { x: p.x - 50, y: p.y });
    expect(touched.x).not.toBe(quiet.x);
    for (let i = 0; i < 300; i++) stepParticle(effect, p, .05, 800, 600, 100, { x: p.x, y: p.y });
    expect([p.x, p.y, p.rotation, p.phase, p.energy].every(Number.isFinite)).toBe(true);
    expect(p.x).toBeGreaterThanOrEqual(-30); expect(p.x).toBeLessThanOrEqual(830);
    expect(p.y).toBeGreaterThanOrEqual(-20); expect(p.y).toBeLessThanOrEqual(620);
  });
});
it("makes fireflies approach and brighten while falling particles disperse", () => {
  const firefly = { ...createParticle("fireflies", seeded(2), 800, 600), x: 300, y: 300 };
  const quiet = { ...firefly }, pointer = { x: 350, y: 300 };
  stepParticle("fireflies", firefly, .05, 800, 600, 0, pointer);
  stepParticle("fireflies", quiet, .05, 800, 600, 0, null);
  expect(firefly.x).toBeGreaterThan(quiet.x); expect(firefly.energy).toBeGreaterThan(quiet.energy);
  const leaf = { ...firefly }, stillLeaf = { ...firefly };
  stepParticle("leaves", leaf, .05, 800, 600, 0, pointer);
  stepParticle("leaves", stillLeaf, .05, 800, 600, 0, null);
  expect(leaf.x).toBeLessThan(stillLeaf.x); expect(leaf.rotation).toBeGreaterThan(stillLeaf.rotation);
});

it("keeps all seasonal effects distributed after a slow pointer sweep", () => {
  for (const effect of effects) {
    const random = seeded(7046);
    const particles = Array.from({ length: particleCount(effect, 48) }, () => createParticle(effect, random, 800, 600));
    let pointer = { x: 400, y: 300 };
    for (let frame = 0; frame < 3000; frame++) {
      pointer = { x: 400 + 260 * Math.sin(frame * .002), y: 300 + 180 * Math.sin(frame * .003) };
      for (const particle of particles) stepParticle(effect, particle, .05, 800, 600, 8, pointer);
    }
    for (let frame = 0; frame < 1200; frame++) {
      for (const particle of particles) stepParticle(effect, particle, .05, 800, 600, 8, pointer);
    }
    const close = particles.filter((particle) => Math.hypot(particle.x - pointer.x, particle.y - pointer.y) < 60);
    expect(close.length, `${effect} accumulated at the pointer`).toBeLessThan(particles.length / 4);
    if (effect === "fireflies") {
      for (let frame = 0; frame < 600; frame++) {
        for (const particle of particles) stepParticle(effect, particle, .05, 800, 600, 8, null);
      }
      const meanDistanceFromHome = particles.reduce((total, particle) => total
        + Math.hypot(particle.x - particle.homeX, particle.y - particle.homeY), 0) / particles.length;
      expect(meanDistanceFromHome).toBeLessThan(40);
    }
  }
});
