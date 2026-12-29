import type { IdleSceneSurfaceSize } from "../types";
import { type Action, drawFighter, type Fighter } from "./snowball-fighters";
import { drawForts } from "./snowball-scenery";
import { drawChild } from "./winter-people";
import { type ActFrame, WinterAct, WinterRenderer, type WinterTheme } from "./winter-renderer";
import {
  arrive,
  clamp,
  createRng,
  type Ctx,
  ease,
  edge,
  glint,
  lerp,
  oval,
  rect,
  rimMargin,
  snowball,
} from "./winter-shared";

interface Snowball {
  source: Fighter;
  target: Fighter;
  startX: number;
  startY: number;
  dx: number;
  dy: number;
  rise: number;
  duration: number;
  elapsed: number;
}

interface Effect {
  kind: "print" | "splat" | "mist" | "powder" | "chip";
  x: number;
  y: number;
  vx: number;
  vy: number;
  size: number;
  life: number;
  duration: number;
}

const INTRO = 4.2;
const OUTRO = 4.75;
const MAX_BALLS = 7;
const MAX_EFFECTS = 144;
const RELEASE_HEIGHT = 16;
const IMPACT_HEIGHT = 10;

function teamCountFor(width: number): number {
  if (width >= 430) return 3;
  if (width >= 260) return 2;
  return 1;
}

// Radial distances from centre. Keeping a gutter between lanes means the
// fighters can pass one another in depth without obscuring another face.
interface Lane {
  near: number;
  far: number;
}

function layoutLanes(count: number, fortOffset: number): Lane[] {
  const outer = fortOffset - 26;
  const room = Math.max(0, outer - 17 - (count - 1) * 22);
  const guardRange = Math.min(18, room * (count === 1 ? 1 : 0.35));
  const roam = (room - guardRange) / Math.max(1, count - 1);
  const lanes = [{ near: outer - guardRange, far: outer }];
  for (let i = 1; i < count; i++) {
    const near = 17 + (count - 1 - i) * (roam + 22);
    lanes.push({ near, far: near + roam });
  }
  return lanes;
}

// The ball reaches the target's coat at t = 1. A miss continues along the
// same parabola until it intersects the ice. Depth (ground y) is independent.
function altitude(ball: Snowball, t: number): number {
  return RELEASE_HEIGHT + (IMPACT_HEIGHT - RELEASE_HEIGHT) * t + 4 * ball.rise * t * (1 - t);
}

function enter(f: Fighter, state: Action, duration: number): void {
  f.state = state;
  f.age = 0;
  f.duration = duration;
}

class SnowballFight extends WinterAct {
  private width = 0;
  private height = 0;
  private fortOffset = 0;
  private lanes: Lane[] = [];
  private readonly rand: () => number;
  private readonly fighters: Fighter[] = [];
  private readonly snowballs: Snowball[] = [];
  private readonly effects: Effect[] = [];
  private settle = 0.64;

  protected override get exitDuration(): number {
    return this.settle + OUTRO;
  }

  constructor(seed: number) {
    super({ enter: INTRO, exit: OUTRO });
    this.rand = createRng(seed);
  }

  resize(width: number, height: number): void {
    const w = Math.max(0, width);
    const h = Math.max(0, height);
    if (w === this.width && h === this.height) return;
    const oldW = this.width;
    const oldH = this.height;
    const oldOffset = this.fortOffset;
    this.width = w;
    this.height = h;
    if (!w || !h) return;

    // Leave quiet ice over the composer's controls, even on wide screens.
    this.fortOffset = Math.max(47, Math.min(w * 0.5 - 28, w * 0.24 + 26, w * 0.15 + 55, 235));
    const perTeam = teamCountFor(w);
    this.lanes = layoutLanes(perTeam, this.fortOffset);
    if (!oldW || !oldH || this.fighters.length !== perTeam * 2) {
      this.fighters.length = this.snowballs.length = this.effects.length = 0;
      for (let i = 0; i < perTeam * 2; i++) {
        const left = i < perTeam;
        const style = (left ? 0 : 3) + (i % perTeam);
        const fighter: Fighter = {
          style,
          facing: left ? 1 : -1,
          x: 0,
          y: 0,
          targetX: 0,
          targetY: 0,
          state: "idle",
          age: 0,
          duration: 0.3 + this.rand(),
          stride: 0,
        };
        this.pickWaypoint(fighter);
        fighter.x = fighter.targetX;
        fighter.y = fighter.targetY;
        // The first volley starts only after everyone has reached their lane.
        if (style === 0) fighter.duration = 0.05;
        this.fighters.push(fighter);
      }
    } else {
      // Reproject the whole playfield, including in-flight snowballs.
      const scaleX = this.fortOffset / oldOffset;
      const scaleY = h / oldH;
      const projectX = (x: number): number => w / 2 + (x - oldW / 2) * scaleX;
      for (const f of this.fighters) {
        f.x = this.inLane(f, projectX(f.x));
        f.targetX = this.inLane(f, projectX(f.targetX));
        f.y = this.ground(f.y * scaleY);
        f.targetY = this.ground(f.targetY * scaleY);
      }
      for (const ball of this.snowballs) {
        const targetY = this.ground((ball.startY + ball.dy) * scaleY);
        ball.startX = projectX(ball.startX);
        ball.startY = this.ground(ball.startY * scaleY);
        ball.dx *= scaleX;
        ball.dy = targetY - ball.startY;
        ball.rise = Math.max(4, Math.min(ball.rise, ball.startY - 21, targetY - 17));
      }
      for (const effect of this.effects) {
        effect.x = projectX(effect.x);
        effect.y *= scaleY;
      }
    }
  }

  private ground(y: number): number {
    const front = Math.min(38, Math.max(0, this.height - 4));
    return clamp(y, front, Math.max(front, this.height - 8));
  }

  private inLane(f: Fighter, x: number): number {
    const { near, far } = this.lanes[f.style % 3];
    const center = this.width / 2;
    return center - f.facing * clamp((center - x) * f.facing, near, far);
  }

  private pickWaypoint(f: Fighter): void {
    // Reverse the depth order between teams for diagonal shots.
    const index = f.style % 3;
    const { near, far } = this.lanes[index];
    const distance = near + this.rand() * (far - near);
    const lane = index === 0 ? 0.62 : 0.62 + (index === 1 ? -1 : 1) * f.facing * 0.17;
    f.targetX = this.width / 2 - f.facing * distance;
    f.targetY = this.ground((lane + (this.rand() - 0.5) * 0.28) * this.height);
  }

  private walk(f: Fighter): void {
    this.pickWaypoint(f);
    const distance = Math.hypot(f.targetX - f.x, f.targetY - f.y);
    if (distance < 4) enter(f, "idle", 0.6 + this.rand());
    else enter(f, "walk", distance / (23 + this.rand() * 11));
  }

  override step(rawDt: number): void {
    if (!this.width || !this.height || !(rawDt > 0) || !Number.isFinite(rawDt)) return;
    for (let remaining = Math.min(rawDt, 60); remaining > 0 && !this.isFinished(); ) {
      const dt = Math.min(remaining, 0.05);
      remaining -= dt;
      // Wait for real landings, including misses beyond the target.
      // A short recovery beat lets the last hit or cheer finish.
      if (this.phase === "exit" && this.snowballs.length) this.settle += dt;
      super.step(dt);
      if (this.phase === "enter") continue;
      this.stepEffects(dt);
      this.stepSnowballs(dt);
      for (const fighter of this.fighters) this.stepFighter(fighter, dt);
    }
  }

  private stepFighter(f: Fighter, dt: number): void {
    if (this.phase === "exit" && (f.state === "pack" || f.state === "windup")) {
      // Lower an unthrown ball back to the mound through the same poses.
      f.age -= 2.5 * dt;
      if (f.age <= 0) {
        if (f.state === "windup") {
          enter(f, "pack", 0.64);
          f.age = f.duration;
        } else enter(f, "idle", this.exitDuration);
      }
      return;
    }
    const previous = f.age;
    f.age += dt;
    if (f.state === "walk" || f.state === "dodge") {
      const dodge = f.state === "dodge";
      const travel = f.duration * (dodge ? 0.42 : 1);
      const blend = previous < travel ? Math.min(1, dt / (travel - previous)) : 1;
      const dx = (f.targetX - f.x) * blend;
      const dy = (f.targetY - f.y) * blend;
      f.x += dx;
      f.y += dy;
      const stride = f.stride;
      f.stride += (Math.hypot(dx, dy) * Math.PI) / 8;
      if (Math.floor(stride / Math.PI) !== Math.floor(f.stride / Math.PI)) {
        this.mark("print", f.x + (Math.cos(f.stride) > 0 ? -3 : 3), f.y, f.facing);
      }
    } else if (f.state === "pack" || f.state === "hit") {
      const packing = f.state === "pack";
      const t = f.age / f.duration;
      if (t > 0.27 && t < 0.8 && Math.floor(previous * 10) !== Math.floor(f.age * 10)) {
        this.spray(f.x + f.facing * (packing ? 6 : -3), f.y - (packing ? 1 : 19), 2);
      }
    }
    if (f.age < f.duration) return;
    if (this.phase !== "play") {
      enter(f, "idle", this.exitDuration);
      return;
    }
    switch (f.state) {
      case "walk":
      case "dodge":
        enter(f, "idle", 0.38 + this.rand() * 1.15);
        break;
      case "idle":
        enter(f, "pack", 0.64 + this.rand() * 0.32);
        break;
      case "pack":
        enter(f, "windup", 0.48 + this.rand() * 0.19);
        break;
      case "windup":
        this.launch(f);
        enter(f, "throw", 0.36);
        break;
      case "throw":
      case "hit":
      case "cheer":
        this.walk(f);
        break;
    }
  }

  private launch(source: Fighter): void {
    if (this.snowballs.length >= MAX_BALLS) return;
    const count = this.fighters.length / 2;
    const target = this.fighters[(source.facing === 1 ? count : 0) + Math.floor(this.rand() * count)];
    const startX = source.x + source.facing * 12;
    const startY = source.y;
    const dx = target.x + (this.rand() - 0.5) * 18 - startX;
    const dy = this.ground(target.y + (this.rand() - 0.5) * 12) - startY;
    const distance = Math.hypot(dx, dy);
    // Alternate quick flat throws and looping shots. Bound the whole arc
    // by both depths so even a lob clears the rim on a short composer.
    const lob = source.style % 3 === 0 || dy > 4;
    const rise = (lob ? 14 : 8) + distance * (lob ? 0.105 : 0.074);
    this.snowballs.push({
      source,
      target,
      startX,
      startY,
      dx,
      dy,
      elapsed: 0,
      rise: Math.max(4, Math.min(rise, 42, startY - 21, startY + dy - 17)),
      duration: clamp((lob ? 0.41 : 0.31) + distance / 415, 0.38, 1.24),
    });
  }

  private stepSnowballs(dt: number): void {
    for (let i = this.snowballs.length - 1; i >= 0; i--) {
      const ball = this.snowballs[i];
      const { target, source, startX, startY, dx, dy, duration } = ball;
      const remaining = duration - ball.elapsed;
      ball.elapsed += dt;
      const t = ball.elapsed / duration;
      const offX = startX + dx - target.x;
      const offY = startY + dy - target.y;
      const close = offX * offX + offY * offY < 8 * 8;

      // Roll once as a threat arrives, independent of display refresh rate.
      if (
        remaining > 0.22 &&
        remaining - dt <= 0.22 &&
        close &&
        (target.state === "idle" || target.state === "walk" || target.state === "pack") &&
        this.rand() < 0.42
      ) {
        enter(target, "dodge", 0.47);
        target.targetX = this.inLane(target, target.x - target.facing * 6);
        target.targetY = this.ground(target.y + (offY > 0 ? -13 : 13));
      }

      if (remaining > 0 && t >= 1 && close && target.state !== "hit" && target.state !== "dodge") {
        enter(target, "hit", 0.82);
        this.impact(target.x + target.facing * 2, target.y - IMPACT_HEIGHT, target.y, true);
        if ((source.state === "walk" || source.state === "idle") && this.rand() < 0.55) enter(source, "cheer", 0.52);
      } else {
        const z = altitude(ball, t);
        if (z > 0) continue;
        // Interpolate the crossing within this frame, even after a slow tick.
        const previous = altitude(ball, t - dt / duration);
        const landing = t + ((dt / duration) * z) / (previous - z);
        // A miss continues past the coat. Keep its ground projection
        // (and the full splash) inside the near edge of the rink.
        const groundY = this.ground(startY + dy * landing);
        this.impact(startX + dx * landing, groundY, groundY, false);
      }
      this.snowballs[i] = this.snowballs[this.snowballs.length - 1];
      this.snowballs.pop();
    }
  }

  private mark(kind: "print" | "splat" | "mist", x: number, y: number, size: number): void {
    const duration = kind === "mist" ? 0.25 : kind === "print" ? 4.5 : 6;
    this.effects.push({ kind, x, y, vx: 0, vy: 0, size, life: duration, duration });
  }

  private impact(x: number, y: number, groundY: number, hit: boolean): void {
    this.mark("splat", x, groundY, hit ? 5 : 4);
    this.mark("mist", x, y, hit ? 11 : 8);
    this.spray(x, y, hit ? 15 : 9);
  }

  private spray(x: number, y: number, count: number): void {
    const small = count === 2;
    for (let i = 0; i < count; i++) {
      const angle = Math.PI * (this.rand() * 0.8 + 0.1 + (i % 2));
      const speed = (small ? 10 : 22) + this.rand() * (small ? 12 : 31);
      const duration = (small ? 0.2 : 0.34) + this.rand() * 0.22;
      this.effects.push({
        kind: small || i % 3 ? "powder" : "chip",
        x,
        y,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - (small ? 18 : 26),
        size: (small ? 0.5 : 0.9) + this.rand(),
        life: duration,
        duration,
      });
    }
  }

  private stepEffects(dt: number): void {
    let end = 0;
    // Compact in place. Keep the newest impacts when several volleys coincide.
    for (let i = Math.max(0, this.effects.length - MAX_EFFECTS); i < this.effects.length; i++) {
      const p = this.effects[i];
      p.life -= dt;
      if (p.life <= 0) continue;
      if (p.kind === "chip" || p.kind === "powder") {
        p.x += p.vx * dt;
        p.y += p.vy * dt;
        p.vy += 175 * dt;
        const inset = p.kind === "chip" ? 2.1 * p.size : p.size;
        if (p.y < inset || p.y > this.height - inset || p.x < inset || p.x > this.width - inset) continue;
      }
      this.effects[end++] = p;
    }
    this.effects.length = end;
  }

  private buildOrLeave(ctx: Ctx, frame: ActFrame, f: Fighter, pack: number, built: number): void {
    const { time, width, height } = frame;
    const i = f.style % 3;
    const side = f.facing;
    const workX = width / 2 - side * (this.fortOffset - [24, -24, 10][i]);
    const workY = this.ground(height * 0.62 + [8, 4, -16][i]);
    const approach = arrive((time - 0.19 * i) / 1.4);
    const remaining = OUTRO - pack - 0.16 * i - 0.06;
    const leave = 1 - arrive(remaining / 1.62);
    const work = ease((INTRO - time) / 0.88) + ease(pack / 1.04);
    const travel = 1 - approach + leave;
    const rim = rimMargin(Math.min(time - 0.19 * i, remaining));
    const x = lerp(lerp(f.x, workX, work), edge(width, -side, rim), travel);
    const y = lerp(f.y, workY, work);
    const pat =
      ease((time - 1.42) / 0.4) * ease((3.52 - time) / 0.32) + ease((pack - 0.88) / 0.34) * ease((2.66 - pack) / 0.42);
    const wave = ease((pack - 2.45) / 0.22) * ease((3.17 - pack) / 0.25);
    const facing = leave || (pat && i !== 1) ? -side : side;
    const beat = time * 14 + i * 2;
    const gait = 4 * (travel * (1 - travel) + work * (1 - work));
    const stride = Math.sin(beat) * gait;
    const hand = -4 - (i === 2 ? 6 : 15) * built + Math.sin(beat) * 2;
    drawChild(ctx, frame, {
      x,
      y,
      facing,
      style: f.style,
      lean: 2 * pat + gait,
      drop: pat * (4 - built * 2) - Math.abs(stride),
      stride: 3.5 * stride,
      lift: 2 * Math.cos(beat) * gait,
      wind: 1 + 3 * gait,
      near: [lerp(-5 + 4 * stride, 7, pat) - wave * 3, lerp(-7, hand, pat) - wave * (10 + 3 * Math.sin(beat))],
      far: [6 - 2 * stride + pat * 3, lerp(-8, hand - 2, pat) - wave * 6],
      smile: wave > 0.1,
      jump: 2 * wave,
    });
    if (pat > 0) {
      for (let n = 0; n < 5; n++) {
        const u = (time * 2.4 + n / 5) % 1;
        const px = x + facing * (8 + 9 * u);
        const py = y + hand - (4 + n) * Math.sin(Math.PI * u);
        const r = (1 - u) * 1.8 * pat;
        oval(ctx, "#8fc8e6", px, py + 0.5, r, r);
        oval(ctx, "#ffffff", px, py, r, r);
      }
    }
  }

  protected paint(ctx: Ctx, frame: ActFrame): void {
    const { dark, dpr, time, exit, phase } = frame;
    const opacity = ctx.globalAlpha;
    const pack = Math.max(0, exit - this.settle);
    // Each course has its own easing. Use a steady clock between courses.
    const built = clamp((time - 1.52) / 1.85, 0, 1) * (1 - clamp((pack - 1) / 1.54, 0, 1));
    const powder = ease((pack - 1.5) / 0.8) * (1 - ease((pack - 2.45) / 3.6));
    this.drawEffects(ctx, dark, true, time - this.elapsed);
    // The rear helper packs from behind the wall. Keep the courses visible
    // between the two builders even while the last pennant goes up.
    const working = phase === "enter" || (phase !== "done" && pack > 0);
    if (working) {
      for (const f of this.fighters) if (f.style % 3 === 2) this.buildOrLeave(ctx, frame, f, pack, built);
    }
    drawForts(ctx, this.width, this.height, this.fortOffset, dark, built, powder);
    if (phase === "done") return;
    for (const ball of this.snowballs) {
      const t = ball.elapsed / ball.duration;
      const s = Math.max(0.33, 1 - altitude(ball, t) / 62);
      ctx.globalAlpha = opacity * (0.22 + s * 0.27);
      oval(
        ctx,
        dark ? "#071628" : "#447da7",
        ball.startX + ball.dx * t,
        this.ground(ball.startY + ball.dy * t),
        3.5 * s,
        1.4 * s,
      );
    }
    ctx.globalAlpha = opacity;
    for (const fighter of this.fighters) {
      if (!working) drawFighter(ctx, fighter, this.elapsed, dark, dpr);
      else if (fighter.style % 3 !== 2) this.buildOrLeave(ctx, frame, fighter, pack, built);
    }
    for (const ball of this.snowballs) this.drawBall(ctx, ball);
    this.drawEffects(ctx, dark, false);
  }

  private drawBall(ctx: Ctx, ball: Snowball): void {
    const t = ball.elapsed / ball.duration;
    const opacity = ctx.globalAlpha;
    // Sample the same arc backwards instead of allocating per-frame trail points.
    const spacing = Math.min(0.032, 2.7 / Math.max(1, Math.abs(ball.dx)));
    for (let i = 7; i > 0; i--) {
      const u = t - i * spacing;
      if (u < 0) continue;
      const x = ball.startX + ball.dx * u;
      const y = this.ground(ball.startY + ball.dy * u) - altitude(ball, u);
      ctx.globalAlpha = opacity * (8 - i) * 0.11;
      oval(ctx, "#549aca8a", x, y + 0.55, 1.85 - i * 0.15, 1.65 - i * 0.12);
      oval(ctx, "#ffffff", x, y, 1.7 - i * 0.15, 1.5 - i * 0.12);
      rect(ctx, "#f2fcff", x + 1, y + Math.sin(i * 4) * 2, 1, 1);
    }
    ctx.globalAlpha = opacity;
    snowball(ctx, ball.startX + ball.dx * t, this.ground(ball.startY + ball.dy * t) - altitude(ball, t), 3.15);
  }

  private drawEffects(ctx: Ctx, dark: boolean, ground: boolean, age = 0): void {
    const opacity = ctx.globalAlpha;
    for (const p of this.effects) {
      if ((p.kind === "print" || p.kind === "splat") !== ground) continue;
      if (p.life <= age) continue;
      const alpha = (p.life - age) / p.duration;
      const { x, y, size } = p;
      ctx.globalAlpha = opacity * alpha;
      switch (p.kind) {
        case "print":
          oval(ctx, dark ? "#071d358c" : "#5992bf7d", x, y, 2, 0.85, size * -0.3);
          rect(ctx, "#eefaff99", x - 1, y + 0.5, 2, 0.6);
          break;
        case "splat":
          oval(ctx, "#5592bd77", x, y + 0.8, size, 1.7);
          oval(ctx, "#f8fdffbf", x, y, size, 1.8);
          oval(ctx, "#fbffffc9", x - 1.5, y - 1, 2.1, 1.6);
          rect(ctx, "#ffffffbf", x + 3, y + 1, 3, 1);
          rect(ctx, "#ffffffbf", x - 7, y - 2, 1, 1);
          break;
        case "mist": {
          const r = 2 + size * (1 - alpha);
          ctx.beginPath();
          ctx.ellipse(x, y, r, r * 0.67, 0, 0, Math.PI * 2);
          ctx.lineWidth = 1.4 + 1.8 * alpha;
          ctx.strokeStyle = dark ? "#8cdcff80" : "#518dbb6e";
          ctx.stroke();
          ctx.lineWidth = 0.5 + 1.8 * alpha;
          ctx.strokeStyle = "#faffffed";
          ctx.stroke();
          break;
        }
        case "chip":
          rect(ctx, "#6ab5e6", x, y, size + 0.6, size + 0.6);
          glint(ctx, x + size / 2, y + size / 2, size * 1.25, "#ffffff");
          break;
        case "powder":
          rect(ctx, "#ffffff", x, y, size, size);
          break;
      }
    }
    ctx.globalAlpha = opacity;
  }

  /** Exposed for deterministic unit-test inspection without coupling renderer internals. */
  get debugStats(): { fighterCount: number; snowballCount: number; elapsed: number } {
    return {
      fighterCount: this.fighters.length,
      snowballCount: this.snowballs.length,
      elapsed: this.elapsed,
    };
  }
}

export class SnowballFightRenderer extends WinterRenderer {
  private readonly fight: SnowballFight;

  constructor(initialSize: IdleSceneSurfaceSize, seed = Math.floor(Math.random() * 1_000_000) + 17) {
    const fight = new SnowballFight(seed);
    super(initialSize, fight, seed);
    this.fight = fight;
  }

  get debugStats() {
    return this.fight.debugStats;
  }
}

export const snowballFightTheme: WinterTheme = {
  id: "snowball-fight",
  label: {
    "zh-CN": "冬日打雪仗",
    en: "Winter Snowball Fight",
  },
  description: {
    "zh-CN": "输入框空闲后结上一层薄霜，像素小人在雪地里堆雪堡、打雪仗。",
    en: "Frosted ice settles over an idle composer while tiny pixel snow-fighters toss snowballs.",
  },
  surfaceTone: "winter-frost",
  createActivity: () => new SnowballFight(Math.floor(Math.random() * 1_000_000) + 17),
  createRenderer(initialSize) {
    return new SnowballFightRenderer(initialSize);
  },
};
