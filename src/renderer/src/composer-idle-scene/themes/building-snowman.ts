import { drawChild } from "./winter-people";
import { type ActFrame, winterTheme } from "./winter-renderer";
import { arrive, type Ctx, ease, edge, facet, glint, lerp, line, oval, rect, rimMargin, TAU } from "./winter-shared";

const WALK_IN = 1.85;
const INTRO = 10.65;
const GOODBYE = 0.76;
const WALK_OUT = 2.1;
const MELT = 1.66;
const OUTRO = GOODBYE + WALK_OUT + MELT;
const PARTS = [
  { start: 0, lift: 2.5, end: 3.45, side: -1, radius: 11, y: -10 },
  { start: 1.3, lift: 4.4, end: 5.6, side: 1, radius: 8.5, y: -24 },
  { start: 5.15, lift: 7.55, end: 8.7, side: -1, radius: 6.8, y: -36 },
];

function snow(ctx: Ctx, x: number, y: number, r: number, roll: number): void {
  oval(ctx, "#6197be", x, y, r, r);
  oval(ctx, "#a8d6ee", x, y - 0.3, r - 0.8, r - 0.6);
  oval(ctx, "#e1f6ff", x - r * 0.1, y - r * 0.15, r * 0.83, r * 0.78);
  oval(ctx, "#ffffff", x - r * 0.18, y - r * 0.29, r * 0.67, r * 0.56);
  for (let i = 0; i < 5; i++) {
    const a = roll + (i * TAU) / 5;
    const dx = x + r * 0.64 * Math.cos(a);
    const dy = y + r * 0.64 * Math.sin(a);
    rect(ctx, "#8dc2e296", dx, dy, 1.3, 1);
    rect(ctx, "#ffffff", dx + 0.4, dy - 0.6, 1, 1);
  }
}

function topHat(ctx: Ctx, x: number, y: number, tilt: number): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(tilt);
  rect(ctx, "#17273c", -7, -2, 14, 2);
  rect(ctx, "#8aaac0", -7, -2, 14, 0.6);
  rect(ctx, "#19283d", -5, -9, 10, 8);
  rect(ctx, "#374762", -4, -9, 8, 5);
  rect(ctx, "#6e859b", -3, -8, 1, 4);
  rect(ctx, "#cf3646", -5, -4, 10, 2);
  rect(ctx, "#ff9372", -4, -4, 4, 1);
  rect(ctx, "#f7fdff", -5, -10, 9, 1);
  rect(ctx, "#f7fdff", -4, -11, 5, 1);
  rect(ctx, "#41ae82", 3, -6, 3, 2);
  rect(ctx, "#ffcb49", 4, -5, 1, 2);
  ctx.restore();
}

function decorate(ctx: Ctx, t: number, helper: number, teal: boolean, dark: boolean): void {
  const coal = "#273951";
  for (let i = 0; i < 3; i++) {
    const r = 1.35 * ease((t - 6.1 - i * 0.29) / 0.23);
    if (r > 0) oval(ctx, coal, 1, -27 + i * 4, r, r);
  }
  for (const side of [-1, 1]) {
    const eye = ease((t - 8.96 - side * 0.12) / 0.24);
    if (eye) rect(ctx, coal, side * 2.5, -38.5, 1.6 * eye, 2 * eye);
    const a = ease((t - 9.85 - side * 0.13) / 0.42);
    if (a) {
      const end = side * (7 + 10 * a);
      const bark = dark ? "#e39f67" : "#704636";
      line(ctx, bark, 1.8, side * 7, -24, end, -24 - 5 * a);
      line(ctx, bark, 1.3, end - 3 * side * a, -24 - 3.5 * a, end - 3 * side * a, -24 - 8 * a);
      line(ctx, bark, 1, end, -24 - 5 * a, end + 2 * side * a, -24 - 4 * a);
      line(ctx, "#ffe3b4", 0.6, side * 8, -25, end, -25 - 5 * a);
    }
  }
  const nose = ease((t - 8.88) / 0.38);
  if (nose) {
    const press = ease((t - 9.12) / 0.58);
    ctx.save();
    ctx.translate(8 * (1 - press), -36 + 9 * (1 - press));
    ctx.globalAlpha *= nose;
    facet(ctx, "#bc4421", 0, -1, 10, 0.5, 0, 2);
    facet(ctx, "#ff892f", 0, -1, 10, 0.5, 0, 1);
    rect(ctx, "#ffd275", 0, -1, 4, 0.8);
    ctx.restore();
    for (let i = -1; i <= 1; i++) rect(ctx, coal, i * 2 + 0.5, -33 + (i === 0 ? 1 : 0), press, press);
  }
  const wrap = ease((t - 10.44) / 0.63);
  if (wrap) {
    const bright = teal ? "#26b9b4" : "#f24845";
    const shade = teal ? "#156e80" : "#a52846";
    rect(ctx, shade, -7, -32, 14 * wrap, 4);
    rect(ctx, bright, -7, -32, 13 * wrap, 2.5);
    const tail = ease((t - 10.65) / 0.58);
    rect(ctx, shade, -5, -30, 4, 11 * tail);
    rect(ctx, bright, -5, -30, 3, 10 * tail);
    rect(ctx, "#ffe098", -5, -30 + 6 * tail, 3, 1.5 * tail);
    rect(ctx, "#ffddaa", -6, -32, 2, 1);
  }
  if (t >= 11) {
    const u = ease((t - 11.23) / 1.12);
    const hatY = lerp(-16, -41, u) - 11 * 4 * u * (1 - u) + 1.5 * Math.sin(Math.PI * ease((t - 12.35) / 0.29));
    topHat(ctx, lerp(helper, 0, u), hatY, 0.12 - 0.56 * Math.sin(u * Math.PI));
    const shine = Math.sin(Math.PI * ease((t - 12.2) / 0.83));
    if (shine > 0.01) glint(ctx, -6, -50, 3 * shine, "#ffffff");
  }
}

function build(ctx: Ctx, frame: ActFrame, site: number, compact: boolean): void {
  const { width, height, dark, time, exit, play } = frame;
  const start = WALK_IN + site * 0.38;
  const t = Math.min(13.1, ((time - start) * 12.6) / (INTRO - start));
  const lane = compact ? width / 2 : Math.min(width / 4, 154);
  const x = Math.round(width / 2 + (compact ? 0 : (site ? 1 : -1) * lane));
  const y = Math.round(Math.min(height - 10, Math.max(58, height * (site ? 0.78 : 0.68))));
  const reach = Math.max(26, lane - (compact ? 66 : 44));
  const leave = 1 - arrive((GOODBYE + WALK_OUT - exit) / WALK_OUT);
  const melt = ease((exit - GOODBYE - WALK_OUT) / MELT);
  const drift = ease(melt / 0.75) * (1 - ease((exit - OUTRO + 0.28) / 1.8));
  const clock = time + site * 0.56;
  const wave =
    ease((t - 12.14) / 0.4) * (1 - leave) * lerp(0.55 + 0.45 * Math.cos(Math.max(0, play) * 2.2), 1, ease(exit / 0.28));
  ctx.save();
  ctx.translate(x, y);
  function snowdrift() {
    if (!drift) return;
    const opacity = ctx.globalAlpha;
    ctx.globalAlpha *= drift;
    oval(ctx, "#a7d4eccc", 1, 1, 22, 2.6);
    oval(ctx, "#f5fcffed", 0, 0, 21, 2.7);
    oval(ctx, "#ffffff", -3, -1, 13, 3.3);
    ctx.globalAlpha = opacity;
  }
  if (frame.phase === "done") {
    snowdrift();
    ctx.restore();
    return;
  }
  const parts = PARTS.map((part, i) => {
    const rolling = ease((t - part.start) / (part.lift - part.start));
    const lift = ease((t - part.lift) / (part.end - part.lift));
    const distance = lerp(reach, i === 0 ? 14 : 21, rolling);
    const r = lerp(1, 3, ease((t - part.start) / 0.34)) + (part.radius - 3) * rolling;
    const dx = part.side * distance * (1 - lift);
    const dy = lerp(-r, part.y, lift) - 4 * lift * (1 - lift) * (3 + i * 2);
    return { ...part, rolling, lift, distance, r, dx, dy };
  });

  // The widening groove is carved by the same radius as the rolling ball.
  for (const part of parts) {
    if (t < part.start || t > part.end + 3) continue;
    ctx.save();
    ctx.globalAlpha *= 1 - ease((t - part.end) / 3);
    const start = part.side * reach;
    const to = part.side * part.distance;
    const depth = part.r * 0.42;
    facet(ctx, dark ? "#0d314da8" : "#76aed294", start, -1, to, -depth, to, depth, start, 1);
    line(ctx, "#ffffffab", 1, start, 1.5, to, depth + 0.5);
    line(ctx, "#ecfaff99", 1, start, -1, to, -depth);
    for (let j = 1; j <= 9; j++) {
      const u = j / 10;
      if (u >= part.rolling) break;
      const px = lerp(start, to, u / part.rolling);
      const py = (j % 2 ? 1 : -1) * (1.4 + (part.radius * 0.42 - 1) * u);
      oval(ctx, "#fbffffd6", px, py, 0.6 + u, 0.75);
    }
    ctx.restore();
  }
  const round = ease(Math.max(0, play) / 1.25);
  const angle = Math.max(0, play) * 0.78;
  const helper = lerp(reach + 32, 48, ease((t - 2) / 5));
  const foreground: (() => void)[] = [];
  let hatX = helper - 9;
  const parked = compact ? 0 : ease((t - 4.65) / 0.9) * (1 - ease((t - 10.12) / 0.86));
  const toss = ease((t - 10.45) / 0.55);
  const hatY = lerp(compact ? -5 : lerp(-7, 0, parked), -16, toss);
  for (const side of [-1, 1]) {
    const left = side === -1;
    const part = left ? (t < 5.15 ? parts[0] : parts[2]) : parts[1];
    const walkBack = left ? ease((t - 3.45) / 1.7) * (t < 5.15 ? 1 : 0) : 0;
    const working = ease((t - part.end) / 0.65);
    const finish = ease((t - 11) / 1.22);
    let distance = lerp(part.distance + part.r + 8, 14, part.lift);
    if (left && t < 5.15) distance = lerp(distance, reach + 11, walkBack);
    else distance += working * (3 + 8 * finish);
    const arrival = arrive((time - (left ? 0 : 0.16)) / (start - (left ? 0 : 0.16)));
    const from = edge(width, side, rimMargin(time - (left ? 0 : 0.16))) - x;
    const around = lerp(side * distance, side * 32 * Math.cos(angle), round);
    const depth = side * round * 10 * Math.sin(angle);
    const away = around < 0 ? -1 : 1;
    const dx = lerp(lerp(from, around, arrival), edge(width, away, rimMargin(GOODBYE + WALK_OUT - exit)) - x, leave);
    const dy = lerp(depth, side * 6, leave);
    const steps =
      4 *
        (part.rolling * (1 - part.rolling) +
          walkBack * (1 - walkBack) +
          leave * (1 - leave) +
          arrival * (1 - arrival)) +
      round * (1 - leave) * 0.62;
    const stride = Math.sin(clock * 15) * steps;
    const turn = left && t > 3.53 && t < 5.12;
    const facing = leave ? away : turn ? side : -away;
    const climb = ease((t - (left ? 7.58 : 4.48)) / 0.72) * ease((11.96 - t) / 0.89);
    const rise = (left ? 14 : 8) * climb;
    // Pack a snow step underfoot to reach the upper tiers.
    if (rise > 0) {
      ctx.save();
      ctx.globalAlpha *= ease(climb * 4);
      facet(ctx, "#86b2cd", dx - 12, 1, dx - 7, -rise, dx + 6, -rise, dx + 12, 1);
      facet(ctx, "#d6eefc", dx - 10, 1, dx - 7, -rise, dx + 5, -rise, dx + 11, 1);
      oval(ctx, "#ffffff", dx, -rise + 1, 8, 2);
      oval(ctx, "#eaf8ff", dx - 4, 0, 10, 2);
      ctx.restore();
    }
    const busy = left && t < 5.15 ? 0 : working * (1 - finish);
    const push = turn ? 0 : (1 - working) * ease((t + 0.55) / 0.65);
    const placing = !left ? ease((t - 8.78) / 0.5) * ease((10.15 - t) / 0.45) : 0;
    const handY = lerp(
      lerp(-9, Math.max(-22, part.dy + rise), push) - busy * (6 + 4 * Math.sin(6 * clock)),
      -22,
      placing,
    );
    // Set the hat beside the step when the builder actually reaches it.
    const carrying = !compact && !left ? (1 - parked) * ease((11.75 - t) / 0.52) : 0;
    if (!compact && !left) hatX = lerp(dx + 11, 35, parked);
    const draw = () =>
      drawChild(ctx, frame, {
        style: site ? (left ? 1 : 3) : left ? 0 : 4,
        x: dx,
        y: dy - rise,
        facing,
        stride: stride * 3,
        lift: steps * Math.cos(clock * 15) * 2,
        drop: 3 * push * (1 - part.rolling) - Math.abs(stride),
        lean: 2 * push + busy + steps,
        wind: 1 + steps * 2,
        jump: wave * Math.abs(Math.sin(6 * clock + side)) * 3,
        near: [
          lerp(lerp(-5, 7, push + busy), -9, carrying) - wave * 3,
          lerp(lerp(-8, handY, push + busy), hatY + rise - 1, carrying) - wave * (8 + 3 * Math.sin(15 * clock)),
        ],
        far: [7 + 2 * (push + busy), handY - 2 - wave * 6],
        smile: wave > 0.1,
      });
    if (dy > 0 && round) foreground.push(draw);
    else draw();
  }
  if (compact) {
    const arrival = arrive((time - 0.34) / (WALK_IN - 0.34));
    const away = 1 - arrival + leave;
    const run = Math.sin(14 * clock) * (ease((t - 2) / 0.4) * ease((7 - t) / 0.4) + 4 * away * (1 - away));
    const hx = lerp(helper + round * 5 * Math.sin(angle), width - x + 24, away);
    hatX = hx - 9;
    drawChild(ctx, frame, {
      style: 5,
      x: hx,
      y: 6,
      facing: leave ? 1 : -1,
      near: [-5 + run * 2, -8 - wave * (9 + 3 * Math.sin(clock * 14))],
      far: [9, -10 - 10 * toss * ease((12.1 - t) / 0.58) - wave * 7],
      smile: wave > 0.15,
      jump: 4 * wave * Math.abs(Math.cos(clock * 5.5)),
      stride: 2 * run,
      lift: run * 1.5,
      drop: -Math.abs(run),
    });
  }
  if (t < 11) {
    if (parked) oval(ctx, "#23455e66", hatX, 0, 8 * parked, 1.7 * parked);
    topHat(ctx, hatX, hatY, lerp(-0.15, 0.12, toss));
  }

  ctx.save();
  // The lower tiers settle first. Loose snow blows over the last
  // of the scarf and hat as the foreground drift builds up.
  ctx.translate(4 * melt, 0);
  ctx.scale(1 - 0.4 * melt, 1 - melt);
  for (const part of parts) {
    if (t < part.start) continue;
    const { dx, dy, r, rolling, lift } = part;
    if (part === parts[0] || lift < 1) {
      const shadow = part === parts[0] ? 1 : 1 - lift;
      oval(ctx, dark ? "#0c254698" : "#5b8da95e", dx + 2, 1, (r + 2) * shadow, 2.4 * shadow);
    }
    const settle = melt * (part === parts[0] ? 4 : part === parts[1] ? 2 : 0);
    snow(ctx, dx, dy + settle, r, (-part.side * rolling * (reach - 16)) / (part.radius * 0.72));
    const puff = (t - part.end) / 0.45;
    if (puff > 0 && puff < 1) {
      for (let i = -3; i <= 3; i++) {
        rect(
          ctx,
          "#ffffff",
          i * (r / 3 + 3 * puff),
          dy + r - (i % 2 ? 4 : 7) * Math.sin(puff * Math.PI),
          2 - puff,
          2 - puff,
        );
      }
    }
  }
  decorate(ctx, t, hatX, site === 1, dark);
  ctx.restore();
  snowdrift();
  for (const draw of foreground) draw();
  if (melt) {
    for (let i = 0; i < 24; i++) {
      const gust = Math.sin(melt * Math.PI);
      const swirl = i * 2.4 + site + melt * (3 + (i % 5));
      const r = gust * (0.75 + (i % 4) * 0.5);
      const px = 18 * Math.sin(swirl) + (melt - 0.25) * (24 + i);
      const py = -3 - gust * (5 + ((i * 17) % 38) + 5 * Math.cos(swirl));
      if (i % 6 === 0) glint(ctx, px, py, 1.4 * r, "#ffffff");
      else oval(ctx, "#effaffdd", px, py, r, r);
    }
  }
  ctx.restore();
}

export const buildingSnowmanTheme = winterTheme(
  "building-snowman",
  { "zh-CN": "堆雪人", en: "Building a Snowman" },
  {
    "zh-CN": "孩子们滚起雪球，堆好雪人，再给它围上围巾、戴上礼帽。",
    en: "Kids roll and stack snowballs, then add a scarf and top hat.",
  },
  { enter: INTRO, exit: OUTRO, afterLeave: MELT },
  (ctx, frame) => {
    const compact = frame.width < 420;
    build(ctx, frame, 0, compact);
    if (!compact) build(ctx, frame, 1, false);
  },
);
