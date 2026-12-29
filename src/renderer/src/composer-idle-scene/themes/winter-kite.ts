import { drawChild, INK } from "./winter-people";
import { type ActFrame, winterTheme } from "./winter-renderer";
import {
  arrive,
  type Ctx,
  curve,
  ease,
  facet,
  glint,
  lerp,
  line,
  oval,
  type Point,
  rect,
  rimMargin,
  snap,
  TAU,
} from "./winter-shared";

const INTRO = 4.1;
const REEL = 2.25;
const TURN = 0.38;
const OUTRO = REEL + TURN + 2.05;
const SILKS = [
  ["#a52b46", "#ff544d", "#ffb23d", "#fff0a3"],
  ["#174d79", "#1689a6", "#57ddd1", "#fff0ab"],
  ["#653d83", "#d45688", "#ff8c43", "#fff5b4"],
] as const;

type Silk = (typeof SILKS)[number];

function rim(ctx: Ctx, dark: boolean): void {
  ctx.lineJoin = "round";
  ctx.strokeStyle = dark ? "#fff5dcee" : "#233751e6";
  ctx.lineWidth = 1.25;
  ctx.stroke();
}

function diamond(ctx: Ctx, silk: Silk, dark: boolean): void {
  const [edge, main, accent, light] = silk;
  facet(ctx, edge, 0, -13, 11.5, -3, 0, 13, -11.5, -3, 0, -13);
  rim(ctx, dark);
  facet(ctx, main, 0, -12, 10, -3, 0, 11, -10, -3);
  facet(ctx, accent, 0, -11, -10, -3, 0, -3);
  facet(ctx, accent, 0, -3, 10, -3, 0, 11);
  facet(ctx, light, -9, -3, 0, -11, -2, -6);
  facet(ctx, light, 9, -3, 0, 10, 2, 3);
  facet(ctx, edge, -7, -2, -2, 0, 0, 8);
  facet(ctx, light, 2, -10, 8, -4, 4, -5);
  line(ctx, "#fff8c8", 0.8, 0, -12, 0, 11);
  curve(ctx, "#704051", 0.8, -10, -3, 0, -5, 10, -3);
  facet(ctx, edge, 0, -6, 4, -3, 0, 2, -4, -3);
  glint(ctx, 0, -3, 2.2, "#fff9cd");
  rect(ctx, "#fce5af", -1, 10, 2, 2);
}

function swallow(ctx: Ctx, silk: Silk, dark: boolean): void {
  const [edge, main, accent, light] = silk;
  facet(ctx, edge, 0, -13, 2, -10, 15, -7, 10, 1, 6, 2, 9, 13, 0, 5, -9, 13, -6, 2, -10, 1, -15, -7, -2, -10, 0, -13);
  rim(ctx, dark);
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.scale(side, 1);
    facet(ctx, edge, 0, -11, 15, -7, 10, 1, 6, 2, 9, 13, 0, 5);
    facet(ctx, main, 0, -10, 13, -6, 9, 0, 4, 1, 8, 11, 0, 4);
    facet(ctx, accent, 0, -9, 13, -6, 6, -4, 2, 1);
    facet(ctx, light, 1, -9, 12, -6, 5, -6);
    facet(ctx, light, 2, 3, 4, 2, 7, 10);
    line(ctx, "#ebfcff", 0.8, 1, -1, 11, -4);
    rect(ctx, light, 7, -3, 1.5, 1.5);
    ctx.restore();
  }
  facet(ctx, edge, 0, -13, 3, -5, 0, 6, -3, -5);
  facet(ctx, "#ffa12f", 0, -13, 1.5, -9, -1.5, -9);
  rect(ctx, "#fffbdf", -2, -8, 1, 1);
  rect(ctx, "#fffbdf", 1, -8, 1, 1);
  glint(ctx, 0, -3, 1.8, light);
}

function sled(ctx: Ctx, silk: Silk, dark: boolean): void {
  const [edge, main, accent, light] = silk;
  facet(ctx, edge, -12, -4, -7, -12, 7, -12, 12, -4, 9, 10, 0, 7, -9, 10, -12, -4);
  rim(ctx, dark);
  facet(ctx, main, -6, -11, 6, -11, 5, 8, 0, 6, -5, 8);
  for (const side of [-1, 1]) {
    ctx.save();
    ctx.scale(side, 1);
    facet(ctx, accent, 7, -10, 11, -4, 8, 8, 6, 6);
    facet(ctx, light, 7, -9, 10, -4, 7, 1);
    line(ctx, light, 0.9, 6, -11, 5, 7);
    facet(ctx, edge, 0, 1, 5, -3, 5, 0, 0, 4);
    facet(ctx, accent, 0, -1, 5, -5, 5, -3, 0, 1);
    ctx.restore();
  }
  glint(ctx, 0, -6, 3, light);
  rect(ctx, light, -1, 4, 2, 1);
}

const SAILS = [diamond, swallow, sled];

/** The runner and the free end both stay in their own lane. Reserve the
 * banked wingtips and the full sideways travel of the trailing bows. */
function flight(cell: number, frame: ActFrame, index: number) {
  const { play, exit, height, sky } = frame;
  const clock = play + exit + index * 2.81;
  const coast = Math.min(exit, 0.45);
  const phase = (play + coast * (1 - coast / 0.9)) * 0.78 + index * 2.1;
  const gust = Math.sin(phase * 1.83 + 0.7);
  const drift = Math.min(cell * 0.11, 32);
  const drop = sky ? 39 + 5 * gust : Math.min(height * 0.26, 39);
  const bank = 0.08 + 0.26 * Math.cos(phase) + 0.15 * gust;
  const far = cell - 24 - drift;
  const near = Math.min(cell * 0.56, far - 9);
  const x = lerp(near, far, 0.5 + 0.36 * Math.sin(phase - 0.38) + 0.14 * gust);
  // The single-canvas API still fits a complete flight inside a short rink.
  const high = sky ? 19 - sky.headroom : 18;
  const low = sky ? -25 : Math.min(height * 0.39, height - 21 - drop);
  const y = lerp(high, low, 0.5 + 0.36 * Math.cos(phase * 1.35) + 0.14 * gust);
  return { x, y, clock, phase, bank, drift, drop, scale: 1 };
}

type Kite = ReturnType<typeof flight>;

/** In screen coordinates a hanging line is -a cosh(x/a + offset).
 * Solve the offset from both endpoints so neither end can slide in a gust. */
function twine(ctx: Ctx, hand: Point, kite: Kite, airborne: number, dark: boolean): void {
  const dx = kite.x - hand.x;
  const dy = kite.y - hand.y;
  ctx.beginPath();
  ctx.moveTo(hand.x, hand.y);
  if (Math.abs(dx) > 1 && airborne > 0) {
    // Tighten very long, shallow lines so their lowest point stays at
    // the hand even on an ultrawide composer.
    const slack = 1.15 + 0.24 * Math.cos(kite.clock * 2.6) + 0.42 * (1 - airborne);
    const a = Math.max(Math.hypot(dx, dy) / slack, (dx * dx) / (1.5 * Math.max(1, Math.abs(dy))));
    const span = dx / a;
    const offset = Math.asinh(-dy / (2 * a * Math.sinh(span / 2))) - span / 2;
    const base = hand.y + a * Math.cosh(offset);
    for (let j = 1; j < 16; j++) {
      const t = j / 16;
      ctx.lineTo(hand.x + dx * t, base - a * Math.cosh(offset + span * t));
    }
  }
  ctx.lineTo(kite.x, kite.y);
  // A fine counter-edge keeps the thread legible over chat text and the bright rim.
  ctx.strokeStyle = dark ? "#10203892" : "#ffffffb0";
  ctx.lineWidth = 1.9;
  ctx.stroke();
  ctx.strokeStyle = dark ? "#e0f8ffdf" : "#254669cd";
  ctx.lineWidth = 0.9;
  ctx.stroke();
}

function ribbon(ctx: Ctx, kite: Kite, side: number, silk: Silk, airborne: number, dark: boolean): void {
  const { x, y, clock, bank, drift, drop, scale } = kite;
  const root = silk === SILKS[2] ? 8 : 11;
  const rootX = x + scale * (side * 8 * Math.cos(bank) - root * Math.sin(bank));
  const rootY = y + scale * (side * 8 * Math.sin(bank) + root * Math.cos(bank));
  const bow = ease((airborne - 0.12) / 0.48);
  // Two continuous strokes per streamer. Bows follow the same travelling wave.
  for (let pass = 0; pass <= 1; pass++) {
    if (pass && !bow) break;
    if (!pass) {
      ctx.beginPath();
      ctx.moveTo(rootX, rootY);
    }
    const step = pass ? 6 : 1;
    for (let j = step; j <= 18; j += step) {
      const u = j / 18;
      const wave = clock * 6.1 - u * 9.8 + side;
      const a = rootX + u * (drift * (side < 0 ? 0.52 : 1) + 5 * airborne * Math.sin(wave));
      const b = rootY + u * (drop + 2 * airborne * Math.cos(wave));
      if (!pass) ctx.lineTo(a, b);
      else {
        const tint = j === 12 ? silk[1] : silk[2];
        const tilt = bow * Math.sin(wave);
        facet(ctx, tint, a, b, a - 3 * bow, b - bow - tilt, a - 2.7 * bow, b + 2 * bow - tilt);
        facet(ctx, tint, a, b, a + 2 * bow, b - 2 * bow + tilt, a + 3 * bow, b + bow + tilt);
        rect(ctx, silk[3], a - 0.6, b - 0.6, 1.2 * bow, 1.2 * bow);
      }
    }
    if (!pass) {
      ctx.lineWidth = 1.9;
      ctx.strokeStyle = dark ? "#fff3cdb5" : silk[0];
      ctx.stroke();
      ctx.lineWidth = 1;
      ctx.strokeStyle = silk[side < 0 ? 2 : 1];
      ctx.stroke();
    }
  }
}

function spool(ctx: Ctx, hand: Point, angle: number): void {
  ctx.save();
  ctx.translate(hand.x, hand.y);
  ctx.rotate(-0.45);
  rect(ctx, INK, -1, -5, 2, 9);
  rect(ctx, "#ab663c", -3, -4, 6, 6);
  rect(ctx, "#ffe3a3", -3, -4, 6, 1);
  rect(ctx, "#fff6df", -2, -3, 4, 4);
  rect(ctx, "#b9c0bc", -2, -2, 4, 1);
  rect(ctx, "#e2944e", -3, 1, 6, 1);
  ctx.rotate(angle);
  line(ctx, INK, 1, 0, 0, 2, 1);
  rect(ctx, "#b33f38", 1.4, 0.4, 1.6, 1.6);
  ctx.restore();
}

function kites(ctx: Ctx, frame: ActFrame): void {
  const { time, width, height, dark, play, exit, sky, dpr } = frame;
  const count = width < 210 ? 1 : width < 460 ? 2 : 3;
  const cell = width / count;
  if (exit > OUTRO + 1.6) return;
  for (let i = 0; i < count; i++) {
    const mirror = i > 0 && i === count - 1;
    const origin = snap((mirror ? i + 1 : i) * cell, dpr);
    const edge = -(mirror ? width - origin : origin);
    const delay = i === 1 && count === 3 ? 0.34 : 0;
    const silk = SILKS[i];

    // The runner gathers speed before releasing the bridle. Sample this
    // same path for each planted boot, even after the child has gone.
    function runner(t: number): Point {
      const out = Math.max(0, t - INTRO - play);
      const rim = edge - rimMargin(Math.min(t, OUTRO - out) - delay, 32);
      const slow = Math.min(1, out);
      const lap = t - INTRO - out + slow * (1 - 0.5 * slow);
      const phase = lap * 0.86 + 0.25 + i * 0.65;
      const launch = ease((t - 1.25 - delay) / (INTRO - 1.25 - delay));
      const run = lerp(Math.max(22, cell * 0.09), Math.max(22, cell * 0.35), 0.5 + 0.5 * Math.sin(phase));
      const enter = arrive((t - delay) / 1.55);
      const stay = arrive((OUTRO - out - delay) / (OUTRO - REEL - TURN - delay));
      const x = lerp(lerp(rim, 18, enter), run, launch);
      return {
        x: lerp(rim, x, stay),
        y: height * (0.78 + 0.08 * Math.cos(phase * 1.6 + i) - 0.12 * (delay ? 1 : 0)),
      };
    }
    const pos = runner(time);
    const stride = (time + i * 1.73) * TAU * 1.9;
    ctx.save();
    ctx.translate(origin, 0);
    ctx.scale(mirror ? -1 : 1, 1);
    const footfall = stride / Math.PI;
    const opacity = ctx.globalAlpha;
    for (let j = 0; j < 6; j++) {
      const age = footfall - Math.floor(footfall) + j;
      const p = runner(time - age / 3.8);
      if (p.x < edge + 2) continue;
      ctx.globalAlpha = opacity * (1 - age / 6);
      oval(ctx, dark ? "#102c4588" : "#628fb770", p.x, p.y + ((Math.floor(footfall) - j) % 2 ? -1 : 1), 1.9, 0.8, 0.18);
    }
    ctx.globalAlpha = opacity;
    if (frame.phase === "done") {
      ctx.restore();
      continue;
    }

    const speed = Math.min(1, Math.abs(pos.x - runner(time - 0.05).x) / 1.5);
    const step = Math.sin(stride) * speed;
    const bob = Math.abs(Math.cos(stride) * speed);
    const launch = ease((time - 1.32 - delay) / (INTRO - 1.32 - delay));
    const reel = ease(exit / REEL);
    const airborne = launch * (1 - reel);
    const winding = Math.sin(Math.PI * reel);
    const turn = 1 - 2 * ease((exit - REEL) / TURN);
    const facing = turn < 0 ? -1 : 1;
    const kite = flight(cell, frame, i);
    const { phase } = kite;
    const crank = (launch - reel) * TAU * 4 + airborne * Math.sin(phase * 2);
    const hand = {
      x: snap(pos.x + (9 - winding) * turn, dpr),
      y: snap(pos.y - 11 - bob * 2 - (4 - 2 * Math.cos(phase * 2)) * airborne, dpr),
    };
    // Shorten the tails as they gather around the spars. The last few
    // inches of string always terminate at the mitten during the turn.
    kite.x = lerp(hand.x + 7 * turn, kite.x, airborne);
    kite.y = lerp(hand.y - 4, kite.y, airborne);
    kite.bank = lerp(turn * 0.12, kite.bank, airborne) + 0.28 * Math.sin(Math.PI * airborne);
    kite.drift *= airborne;
    kite.drop = lerp(2.5, kite.drop, airborne);
    kite.scale = lerp(0.64, 1, ease(airborne / 0.45));
    const { x, y, bank } = kite;
    drawChild(ctx, frame, {
      x: pos.x,
      y: pos.y,
      facing,
      style: [3, 0, 4][i],
      near: [
        lerp(-5 - step * 3, 6 + 2 * Math.cos(crank), winding),
        lerp(-9 + 2 * step, hand.y - pos.y + 2 * Math.sin(crank), winding),
      ],
      far: [Math.abs(hand.x - pos.x), hand.y - pos.y],
      stride: 4 * step,
      lift: Math.cos(stride) * speed * 2.5,
      drop: -bob * 1.7,
      lean: speed * 2 - airborne - winding,
      smile: Math.sin(phase) > 0.68,
      wind: 2 + Math.sin(phase * 3),
    });
    // Keep the carried bundle clipped with its runner. Once released,
    // the entire line and sail share one transform across the top rim.
    const air = airborne && sky ? sky.ctx : ctx;
    air.save();
    if (air !== ctx) {
      air.translate(origin, 0);
      air.scale(mirror ? -1 : 1, 1);
    }
    air.lineJoin = "round";
    air.lineCap = "round";
    twine(air, hand, kite, airborne, dark);
    if (i > 0) ribbon(air, kite, -1, silk, airborne, dark);
    ribbon(air, kite, i > 0 ? 1 : 0, silk, airborne, dark);
    air.translate(x, y);
    air.rotate(bank);
    air.scale(kite.scale, kite.scale);
    SAILS[i](air, silk, dark);
    air.restore();
    spool(ctx, hand, crank);
    ctx.restore();
  }
}

export const winterKiteTheme = winterTheme(
  "winter-kite",
  { "zh-CN": "雪地放风筝", en: "Winter Kites" },
  {
    "zh-CN": "孩子们迎风小跑，把彩色风筝放到输入栏上方，长长的飘带随风起伏。",
    en: "Children run into the wind, flying colorful kites and streaming ribbons above the composer.",
  },
  { enter: INTRO, exit: OUTRO, skyHeadroom: 88 },
  kites,
);
