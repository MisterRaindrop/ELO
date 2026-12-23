export interface Petal { x: number; y: number; size: number; speed: number; phase: number; rotation: number; near: boolean }
export const petalCount = (density: number): number => Math.round(20 + Math.max(0, Math.min(100, density)) * 1.2);
export function createPetal(random: () => number, width: number, height: number): Petal {
  return { x: random() * width, y: random() * height, size: 2.5 + random() * 5,
    speed: 13 + random() * 25, phase: random() * Math.PI * 2, rotation: random() * Math.PI * 2, near: random() > .77 };
}
export function stepPetal(p: Petal, elapsed: number, width: number, height: number, wind: number, pointer: { x: number; y: number } | null): void {
  const dt = Math.min(.05, Math.max(0, elapsed));
  p.phase += dt * 1.1; p.rotation += dt * .45;
  p.x += (wind * .48 + Math.sin(p.phase) * 13) * dt; p.y += p.speed * dt * (p.near ? 1.3 : 1);
  if (pointer) {
    const dx = p.x - pointer.x, dy = p.y - pointer.y, distance = Math.hypot(dx, dy);
    if (distance > 1 && distance < 110) { p.x += dx / distance * (110 - distance) * dt * .8; p.y += dy / distance * (110 - distance) * dt * .4; }
  }
  if (p.y > height + 20) p.y = -20;
  if (p.x > width + 30) p.x = -30;
  if (p.x < -30) p.x = width + 30;
}
