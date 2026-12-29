import { drawChild } from "./winter-people";
import { type ActFrame, winterTheme } from "./winter-renderer";
import {
  arrive,
  clamp,
  type Ctx,
  curve,
  ease,
  edge,
  facet,
  glint,
  lerp,
  line,
  oval,
  rect,
  rimMargin,
  snap,
  TAU,
} from "./winter-shared";

const INTRO = 8.5;
const OUTRO = 7.65;

function stool(ctx: Ctx, dark: boolean, down: number): void {
  if (down) oval(ctx, dark ? "#05193499" : "#5286aa5e", 1, 1, 10 * down, 2 * down);
  for (const side of [-1, 1]) {
    line(ctx, "#573942", 2.5, side * 4, -6, side * 6, 1);
    line(ctx, "#e29459", 1, side * 4, -6, side * 6, 0);
  }
  rect(ctx, "#664039", -7, -7, 15, 3);
  rect(ctx, "#bd7146", -6, -6, 13, 1);
  rect(ctx, "#ffca80", -7, -8, 14, 1);
  // Enamel flask with a metal cap and a small carry handle.
  if (down) oval(ctx, "#35597855", -13, 3, 5 * down, 1.4 * down);
  rect(ctx, "#344259", -16, -6, 6, 10);
  rect(ctx, "#344259", -18, -5, 3, 5);
  rect(ctx, "#ff604a", -15, -5, 4, 7);
  rect(ctx, "#ffb573", -14, -5, 1, 6);
  rect(ctx, "#b33242", -12, -5, 1, 7);
  rect(ctx, "#37475a", -15, -8, 4, 2);
  rect(ctx, "#e9f8ff", -15, -7, 3, 1);
  rect(ctx, "#d8e9ea", -15, -4, 4, 1);
  rect(ctx, "#aecddd", -15, 2, 4, 1);
}

function hole(ctx: Ctx, time: number, dark: boolean): void {
  oval(ctx, dark ? "#091c3596" : "#5487b979", 35, 1, 15, 5.5);
  oval(ctx, "#82b7dc", 34, 0, 14, 5.5);
  oval(ctx, "#eefbff", 34, -1, 14, 5.3);
  oval(ctx, "#4d88ad", 34, -1, 11, 4.2);
  oval(ctx, "#1c4b72", 34, 0, 10.5, 3.5);
  oval(ctx, "#237aa2", 34, 0.6, 10, 2.8);
  oval(ctx, "#56b8d7", 34, 1.5, 8.5, 1.5);
  for (let i = 0; i < 2; i++) {
    const t = (time * 0.85 + i / 2) % 1;
    ctx.lineWidth = 0.6;
    ctx.strokeStyle = "#b8faffbb";
    ctx.beginPath();
    ctx.ellipse(34, 0, 2 + 7 * t, 0.5 + 2 * t, 0, t * 3, t * 3 + 4.7);
    ctx.stroke();
  }
  for (let i = 0; i < 12; i++) {
    const a = (i * TAU) / 12;
    oval(ctx, i % 3 ? "#ffffff" : "#cbecfc", 34 + 12.5 * Math.cos(a), 4.7 * Math.sin(a) - 0.5, 1.7 + (i % 2), 1.2);
  }
  rect(ctx, "#ffffff", 28 + Math.sin(time * 3), -1, 2, 0.7);
  rect(ctx, "#d1faff", 38 + Math.cos(time * 4), 1, 2, 0.65);
}

function bucket(ctx: Ctx, filled: boolean, wiggle: number): void {
  curve(ctx, "#455770", 1, -4, 0, 0, -12, 4, 0);
  facet(ctx, "#31556e", -5, -2, 5, -2, 4, 6, -4, 6);
  facet(ctx, "#86b8cc", -4, -1, 4, -1, 3, 5, -3, 5);
  rect(ctx, "#daeff6", -2, -1, 1.5, 6);
  rect(ctx, "#4d8099", 2, 0, 1, 5);
  oval(ctx, "#f7fcff", 0, -2, 5.5, 1.8);
  oval(ctx, "#30516d", 0, -2, 4, 1.1);
  rect(ctx, "#ffffff", -4, 1, 1, 1);
  if (filled) {
    ctx.save();
    ctx.translate(wiggle, 0);
    facet(ctx, "#31566c", -2, -2, 1, -5, 1, -9, 3, -7, 6, -8, 4, -4, 1, -2);
    facet(ctx, "#9be0eb", -1, -2, 2, -6, 2, -7, 3, -6, 5, -7, 2, -3);
    rect(ctx, "#fbfff8", 0, -4, 2, 1);
    ctx.restore();
  }
}

function trout(ctx: Ctx, x: number, y: number, t: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(1.16 - t * 2.32 + Math.sin(t * 17) * 0.21);
  facet(ctx, "#365b76", 2, 0, 7, -3.4, 6, 0, 7, 3, 2, 1);
  facet(ctx, "#8bd3e3", 3, 0, 6, -2, 5, 0, 6, 2);
  facet(ctx, "#376b87", -2, -1, 2, -4, 3, 0);
  oval(ctx, "#234a68", 0, 0, 5, 2.9);
  oval(ctx, "#86bccd", 0, 0, 4.4, 2.2);
  oval(ctx, "#fffcec", -0.5, 0.75, 4, 1.4);
  rect(ctx, "#ff9983", -1.5, 0, 4, 0.75);
  rect(ctx, "#142e44", -3.5, -1, 1.2, 1.2);
  rect(ctx, "#ffffff", -1, -1.5, 2, 1);
  glint(ctx, 1, -2, Math.sin(t * Math.PI) * 2.6, "#ffffff");
  ctx.restore();
}

function splash(ctx: Ctx, x: number, y: number, age: number): void {
  if (age < 0 || age > 0.58) return;
  const t = age / 0.58;
  for (let i = 0; i < 8; i++) {
    const dx = (i - 3.5) * 3.4 * t;
    const dy = -4 * t * (1 - t) * (4 + ((i * 5) % 9));
    oval(ctx, "#469aca", x + dx, y + dy, 0.95 * (1 - t), 1.7 * (1 - t), dx * 0.08);
    rect(ctx, "#ffffff", x + dx, y + dy - 1, 1 - t, 1.4 * (1 - t));
  }
}

/** The bundled canvas spreads along the ground before the ridge rises.
 * The feet of both poles, the door and the guy ropes share those anchors. */
function tent(ctx: Ctx, x: number, y: number, open: number, time: number): void {
  const spread = ease(open / 0.56);
  const peak = ease((open - 0.18) / 0.72);
  const w = 8 + 15 * spread;
  const h = 5 + 21 * peak;
  const ridge = -4 * peak;
  ctx.save();
  ctx.translate(x, y);
  if (spread) oval(ctx, "#3059764d", 3, 1, w + 4, 3 * spread);
  if (peak) {
    ctx.save();
    ctx.globalAlpha *= ease(peak / 0.38);
    for (const side of [-1, 1]) {
      const peg = side * (w + 8 * peak);
      line(ctx, "#503945", 1.5, ridge, -h + 3, peg, 1);
      line(ctx, "#ffedc8", 0.7, ridge, -h + 2.7, peg, 0.7);
      line(ctx, "#665264", 2, peg, 2, peg + 2 * side, 1 - 5 * peak);
      rect(ctx, "#fff2b3", peg + 2 * side - 1, 1 - 5 * peak, 2, 1);
    }
    ctx.restore();
  }
  facet(ctx, "#673948", -w, 1, -w + 3, -h * 0.76, ridge, -h, w - 6, -h * 0.78, w, 1);
  facet(ctx, "#da5336", -w + 1, 0, -w + 4, -h * 0.73, ridge, -h + 1, w - 7, -h * 0.74, w - 1, 0);
  facet(ctx, "#ffae4b", -w + 1, -1, -w + 4, -h * 0.73, ridge, -h + 1, 5, -1);
  facet(ctx, "#ffda84", -w + 4, -h * 0.73, ridge, -h + 1, ridge - 3, -h * 0.74);
  line(ctx, "#fff2b8", 1, -w + 1, -2, w - 1, -2);
  for (const side of [-1, 1]) {
    const foot = side * w * 0.7;
    line(ctx, "#653947", 1.6, foot, 0, foot * (1 - peak) + ridge * peak, -h);
    line(ctx, "#ffebb0", 0.55, foot + 1, 0, foot * (1 - peak) + ridge * peak + 1, -h);
  }
  if (peak) {
    ctx.globalAlpha *= ease(peak / 0.55);
    facet(ctx, "#a53835", -15, 0, -6, -h * 0.78, 3, 0);
    facet(ctx, "#392f49", -13, 0, -6, -h * 0.7, 1, 0);
    facet(ctx, "#fa7b40", -9, -1, -6, -h * 0.53, 0, -1);
    rect(ctx, "#6e3749", 6, -h * 0.63, 8, 7 * peak);
    rect(ctx, "#ffdf76", 7, -h * 0.63 + 1, 6, 5 * peak);
    rect(ctx, "#a65c42", 9.5, -h * 0.63, 1, 7 * peak);
    rect(ctx, "#a65c42", 6, -h * 0.63 + 3 * peak, 8, 1);
    line(ctx, "#39435a", 1, ridge, -h, ridge, -h - peak * 7);
    facet(
      ctx,
      "#299fa9",
      ridge,
      -h - 7 * peak,
      ridge + 10 * peak,
      -h - (5 + Math.sin(time * 6)) * peak,
      ridge,
      -h - peak,
    );
    line(ctx, "#fff8e5", 1.6 * peak, -w + 4, -h * 0.74, ridge, -h + 0.4);
  }
  if (spread < 1) {
    ctx.globalAlpha = 1 - spread;
    for (const side of [-1, 1]) {
      rect(ctx, "#543148", side * 4 - 1, -5, 2, 6);
      rect(ctx, "#ffe5a3", side * 4 - 1, -3, 2, 1.5);
    }
  }
  ctx.restore();
}

function auger(ctx: Ctx, time: number, drill: number, bore: number): void {
  if (!drill) return;
  ctx.save();
  ctx.translate(34 - 9 * (1 - drill), -10 * (1 - drill) - 3 * drill * (1 - bore));
  ctx.scale(drill, drill);
  const spin = time * 15;
  const crank = 5 * Math.cos(spin);
  line(ctx, "#142f46", 3.2, 0, -20, 0, 0);
  line(ctx, "#ffcb65", 1.6, 0.5, -19, 0.5, -3);
  line(ctx, "#293751", 2.6, -5, -19, Math.max(0, crank), -19);
  line(ctx, "#efeff4", 0.85, -5, -19.5, Math.max(0, crank), -19.5);
  rect(ctx, "#852e40", crank - 1.8, -24, 3.6, 5);
  rect(ctx, "#ff7050", crank - 1.5, -23.5, 3, 3.5);
  rect(ctx, "#fff1b8", crank - 1, -23.5, 1, 2);
  for (let j = 0; j < 4; j++) {
    const ty = -13 + 3 * j + ((spin / TAU) % 1) * 3;
    curve(ctx, "#173955", 2.8, -3.6, ty - 1, 0, ty - 2, 3.6, ty + 1);
    curve(ctx, "#d3faff", 1.3, -3.6, ty - 1, 0, ty - 2, 3.6, ty + 1);
  }
  ctx.restore();
  // Chips keep their own flight after the bit comes back out of the ice.
  if (time > 4.85 && time < 6.64) {
    for (let j = 0; j < 12; j++) {
      const a = ((time - 4.85) / 0.44 + j / 12) % 1;
      const birth = time - 0.44 * a;
      if (birth < 4.85 || birth > 6.2) continue;
      const dx = 34 + (j % 2 ? -1 : 1) * (2 + a * (9 + j));
      const dy = -4 * a * (1 - a) * (5 + (j % 6)) + (j % 3);
      const r = 1.8 * (1 - a * a);
      if (j % 4 === 0) glint(ctx, dx, dy, r * 1.45, "#ffffff");
      else {
        facet(ctx, "#5eabd6", dx - r, dy, dx + r, dy - r, dx + 0.4, dy + r);
        facet(ctx, "#ffffff", dx - r, dy - r, dx + r, dy - r, dx, dy + r * 0.7);
      }
    }
  }
}

function fishing(ctx: Ctx, frame: ActFrame): void {
  const { width, height, dark, time, play, exit, dpr } = frame;
  const count = width < 420 ? 2 : 3;
  const span = Math.min(width - 18, width * 0.68 + 68, 610);
  const base = Math.max(39, Math.round(height * 0.43));
  const pitch = clamp((time - 2.08) / 1.52, 0, 1) * (1 - clamp((exit - 4.08) / 1.22, 0, 1));
  const placed = ease((time - 1.74) / 0.34) * (1 - ease((exit - 5.3) / 0.44));
  const freeze = ease((exit - 2.15) / 2.95);
  const thinIce = freeze * (1 - ease((exit - 5.1) / 3.5));
  const drill = ease((time - 4.48) / 0.37) * (1 - ease((time - 6.2) / 0.47));
  const bore = ease((time - 4.85) / 1.35);
  const seated = ease((time - 7.02) / 0.44) * (1 - ease((exit - 1.93) / 0.52));
  const down = ease((time - 6.52) / 0.66) * (1 - ease((exit - 2.35) / 0.65));
  const turn = 1 - 2 * ease((exit - 5.48) / 0.46);

  for (let i = 0; i < count; i++) {
    const side = i === count - 1 ? -1 : 1;
    const spotX = Math.round(width / 2 + ((i + 0.5) / count - 0.5) * span - 15 * side);
    const spotY = Math.round(Math.max(49, height * (i === 1 ? 0.77 : i === 0 ? 0.59 : 0.62)));
    const delay = i === 1 && count === 3 ? 0.34 : 0;
    const walk = arrive((time - delay) / 1.85);
    const leave = 1 - arrive((OUTRO - exit - delay) / 1.92);
    const campX = delay ? width / 2 - 4 : width / 2 - side * 26;
    const campY = base + (delay ? 22 : 9);
    const toHole = ease((time - 3.54) / 1.15);
    const toSeat = ease((time - 6.53) / 0.67);
    const returnTrip = ease((exit - 2.93) / 1.18);
    const travel = toHole * (1 - returnTrip);
    const rim = edge(width, -side, rimMargin(Math.min(time, OUTRO - exit) - delay, 31));
    const x = snap(lerp(rim, lerp(campX, spotX + side * 20 * (1 - toSeat), travel), walk - leave), dpr);
    const y = snap(lerp(campY, spotY, travel), dpr);
    const gait = Math.min(
      1,
      4 * (walk * (1 - walk) + leave * (1 - leave) + travel * (1 - travel) + toSeat * (1 - toSeat)),
    );
    const stride = Math.sin(time * 13 + i) * gait;
    const bob = Math.abs(stride) * 1.5;

    // Finish a catch already in flight before winding back the line.
    const fishingTime = Math.max(0, play);
    const firstCatch = 1.65 + i * (8 / count);
    const sinceFirst = fishingTime - firstCatch;
    const ageAtCue = sinceFirst < 0 ? sinceFirst : ((sinceFirst + 2) % 8) - 2;
    const catching = ageAtCue >= 0 && ageAtCue < 1.92;
    const age = ageAtCue + (catching ? exit : 0);
    const reelDelay = catching ? Math.max(0, 1.1 - ageAtCue) : 0;
    const cast = ease((time - 7.39) / 1.11) * (1 - ease((exit - reelDelay) / 0.92));
    const tick = time + i * 2.3;
    const filled = fishingTime + (catching ? exit : 0) >= firstCatch + 1.08;

    ctx.save();
    ctx.translate(spotX, spotY);
    ctx.scale(side, 1);
    const water = bore * (1 - freeze);
    if (thinIce) {
      const alpha = ctx.globalAlpha;
      ctx.globalAlpha *= thinIce;
      oval(ctx, "#bce6fb9a", 34, 0, 14, 5);
      oval(ctx, "#e5f9ffc9", 34, -0.7, 13, 3.7);
      for (let j = 0; j < 6; j++) {
        const a = (j * TAU) / 6 + 0.4;
        const dx = 13 * Math.cos(a);
        const dy = 4.2 * Math.sin(a);
        line(ctx, j % 2 ? "#76b9da" : "#ffffff", 0.9, 34 + dx, dy, 34 + dx * (1 - freeze), dy * (1 - freeze));
      }
      const shine = Math.sin(Math.PI * ease((freeze - 0.65) / 0.35));
      glint(ctx, 29 + 9 * freeze, -2, 3 * shine, "#ffffff");
      ctx.globalAlpha = alpha;
    }
    if (water) {
      ctx.save();
      ctx.translate(34 * (1 - water), 0);
      ctx.scale(water, water);
      hole(ctx, tick, dark);
      ctx.restore();
    }
    auger(ctx, time, drill, bore);
    ctx.restore();
    if (frame.phase === "done") continue;

    if (i === 0) {
      tent(ctx, lerp(x + 11 * turn, width / 2, placed), lerp(y - 16 - bob, base, placed), pitch, time);
    }
    const tug = ease((age + 1.2) / 0.3) * ease(-age / 0.24) * cast;
    const pull = ease((age + 0.24) / 0.5) * ease((1.92 - age) / 0.98) * cast;
    const hop = 3 * Math.sin(Math.PI * ease((age - 0.94) / 0.56));
    const lean = 1 + 2 * tug - 3 * pull + drill + gait;
    const work = Math.sin(time * 11) * pitch * (1 - travel);
    const handY = -9 - hop - 5 * pull - bob - drill * (10 + 3 * (1 - bore)) - work * 4;
    const handX = 8 + lean + 2 * drill;
    const facing = turn < 0 ? -side : side;
    const bundle = 1 - down;
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(side, 1);
    ctx.translate(-8 * bundle * turn, -bundle * (11 + bob));
    if (bundle) {
      // Lash the folded stool and flask to the same shoulder straps.
      rect(ctx, "#5d423e", -7 * turn * bundle, -5, 10 * turn * bundle, 4 * bundle);
      rect(ctx, "#e9b272", -8 * turn * bundle, -4, 10 * turn * bundle, 1.4 * bundle);
    }
    ctx.scale((1 - 0.45 * bundle) * turn, 1 - 0.32 * bundle);
    stool(ctx, dark, down);
    ctx.restore();
    drawChild(ctx, frame, {
      x,
      y,
      style: [4, 0, 3][i],
      facing,
      lean,
      seated,
      drop: -seated - bob + 3 * Math.sin(down * Math.PI),
      stride: stride * 3,
      lift: 2 * Math.cos(time * 13 + i) * gait,
      jump: hop,
      wind: 1 + gait * 2,
      smile: age > 0.25 && age < 1.6,
      near: [lerp(4 - 11 * bundle, 12, drill), lerp(handY + hop + 2 - 4 * bundle, -11, drill)],
      far: [lerp(handX, 14 + 5 * Math.cos(time * 15), drill), handY + hop - 2 * drill],
    });

    ctx.save();
    ctx.translate(x, y);
    ctx.scale(side, 1);
    const stow = 1 - ease((time - 6.64) / 0.7) + ease((exit - 2.32) / 0.67);
    const rodX = lerp((10 - 25 * stow) * turn, 33 + 2 * tug - 12 * pull, cast);
    const rodY = lerp(
      -28 - bob + stow * 3,
      -26 + tug * (7 + 2 * Math.sin(age * 26)) - pull * 10 + Math.sin(tick * 2),
      cast,
    );
    const bend = lerp(-22, rodY - 5 - 9 * tug + 6 * pull, cast);
    const float = cast * (1 - ease((age + 0.1) / 0.3) + ease((age - 0.94) / 0.96));
    const floatY = lerp(rodY + cast * 6, Math.sin(tick * 4) * 0.65 + tug * (1 + Math.sin(age * 24)), float);
    const floatX = lerp(rodX, 34, float);
    const gripX = lerp(handX, -9, stow) * turn;
    const gripY = lerp(handY, -10 - bob, stow);
    curve(ctx, "#483542", 1.7, gripX - 2, gripY + 2, lerp(gripX, 18, cast), bend, rodX, rodY);
    curve(ctx, "#ffb15d", 0.75, gripX - 2, gripY + 1, lerp(gripX, 18, cast), bend - 0.3, rodX, rodY);
    oval(ctx, "#23384e", gripX, gripY + 1, 2.2, 2.2);
    oval(ctx, "#ffcc76", gripX, gripY + 1, 1.3, 1.3);
    line(ctx, dark ? "#daf6ffcf" : "#305579cf", 0.7, rodX, rodY, floatX, floatY);
    rect(ctx, "#253a52", floatX - 0.5, floatY - 5, 1, 4);
    oval(ctx, "#ff5444", floatX, floatY - 1.8, 1.6, 2.1);
    rect(ctx, "#fff8cf", floatX - 1.5, floatY - 2, 3, 1);
    if (age >= 0 && age < 1.08) {
      const flight = age / 1.08;
      const fishX = lerp(34, 15, flight);
      const fishY = -2 * flight - 4 * flight * (1 - flight) * 24;
      if (flight < 0.48) line(ctx, "#719bb2", 0.6, floatX, floatY, fishX, fishY);
      trout(ctx, fishX, fishY, flight);
    }
    if (down) oval(ctx, "#3e6d964f", 16, 6, 7 * down, 1.8 * down);
    const bounce = 1.6 * Math.sin(Math.PI * ease((age - 1.02) / 0.3));
    ctx.save();
    ctx.translate(lerp(-8 * turn, 15, down), -bundle * (7 + bob) - bounce);
    bucket(ctx, filled, Math.sin(age * 32) * ease((age - 1.05) / 0.08) * ease((1.87 - age) / 0.74));
    ctx.restore();
    splash(ctx, 34, 0, age);
    splash(ctx, 15, -2, age - 1.07);
    ctx.restore();
  }
}

export const iceFishingTheme = winterTheme(
  "ice-fishing",
  { "zh-CN": "冬日冰钓", en: "Ice Fishing" },
  {
    "zh-CN": "浮漂轻轻一点，银色小鱼跃出冰洞，落进水桶。",
    en: "Watch for a dip of the float and a silver fish leaping into the pail.",
  },
  { enter: INTRO, exit: OUTRO },
  fishing,
);
