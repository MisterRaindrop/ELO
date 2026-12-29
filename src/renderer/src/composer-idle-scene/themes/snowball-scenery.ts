import { createRng, ease, facet, glint, oval, rect, snowball, type Ctx } from "./winter-shared";

export { createRng, glint, oval, rect, snowball } from "./winter-shared";

function brick(ctx: Ctx, x: number, y: number, w: number, dark: boolean, cap: boolean): void {
  const h = 5;
  const slope = w / 4;
  ctx.save();
  ctx.translate(x, y);
  const mortar = dark ? "#39668e" : "#6ba4c9";
  const ice = dark ? "#9accf0" : "#d2edfc";
  const side = dark ? "#699fcb" : "#a3d0ea";
  // Three faces of each individual block. The extra half pixel seals
  // antialiased seams where adjacent courses meet.
  facet(ctx, mortar, -0.5, 0, 6, -4, w + 6, slope - 4, w + 6, slope + 1, w, h + slope + 0.5, -0.5, h);
  facet(ctx, ice, 0, 0, w - 0.6, slope, w - 0.6, slope + 4.4, 0, 4);
  facet(ctx, side, w, slope, w + 5.5, slope - 3.5, w + 5.5, slope + 1, w, slope + 4.3);
  facet(ctx, "#ffffff99", 0, 0, w, slope, w, slope + 1, 0, 1.5);
  facet(ctx, dark ? "#ccecff" : "#effaff", 0, 0, 6, -3.7, w + 5.4, slope - 3.7, w, slope);
  const chip = Math.abs(x + y) % 3;
  rect(ctx, side, 1 + chip, 2.5 + chip / 2, 1.5, 0.75);
  rect(ctx, "#ffffff8a", 2 + chip, 2 + chip / 2, 1, 0.5);
  facet(ctx, "#f4fdff59", w, slope, w + 5, slope - 3, w + 3, slope, w, slope + 1);
  if (w > 5 && chip !== 1) rect(ctx, side, w - 2, slope + 3, 0.75, 0.75);
  if (cap) {
    const snow = dark ? "#eafaff" : "#ffffff";
    facet(ctx, snow, -0.5, -1, 5, -4.5, w + 5.5, slope - 4, w, slope + 0.5, 0, 1);
    oval(ctx, snow, 3, -0.2, 4, 2);
    oval(ctx, snow, w - 2, slope - 0.5, 2.5, 1.5);
    oval(ctx, snow, 6, -3.5, 2.7, 1.6);
    facet(ctx, snow, w - 0.5, slope, w + 6, slope - 4, w + 5, slope - 2, w, slope + 2);
    rect(ctx, snow, 1 + chip, 0, 1, 2.5);
    rect(ctx, snow, w - 2, slope, 1, 1.5);
    rect(ctx, ice, w + 1, slope - 0.5, 1, 1.5);
  }
  ctx.restore();
}

function fort(ctx: Ctx, x: number, y: number, dir: number, dark: boolean, pennant: boolean, built: number): void {
  if (built <= 0) return;
  ctx.save();
  ctx.translate(Math.round(x), Math.round(y));
  const spread = ease(built / 0.35);
  ctx.scale(0.3 + spread * 0.7, spread);
  oval(ctx, dark ? "#071f3980" : "#548ab349", 5, 1, 22, 3.5, 0.16 * dir);
  ctx.scale(dir, 1);
  oval(ctx, dark ? "#0d345382" : "#6e9ec859", -2, 0, 17, 3.2, 0.18);
  oval(ctx, dark ? "#a6d7f752" : "#ffffff88", -9, 0, 15, 1.5, 0.2);
  // A mound first, then four courses packed from the bottom up.
  oval(ctx, "#a9d2ec", -1, -1, 17, 4);
  oval(ctx, "#f6fcff", -2, -2, 16, 3.7);
  const flag = ease((built - 0.82) / 0.18);
  if (pennant && flag) {
    ctx.save();
    ctx.translate(0, 16 * (1 - flag));
    rect(ctx, dark ? "#d3ecff" : "#48576b", -7, -32, 1, 18);
    rect(ctx, "#eac579", -7.5, -33, 2, 2);
    const red = dir === 1;
    facet(ctx, red ? "#ae3448" : "#18647d", -7, -31, -17, -29, -7, -24);
    facet(ctx, red ? "#ff655a" : "#2db8c1", -7, -31, -17, -29, -7, -26);
    glint(ctx, -10, -28.5, 1.4, "#fff2bf");
    ctx.restore();
  }
  // Stagger the joints and step down to a firing notch in the middle.
  for (let row = 0; row < 4; row++) {
    const height = ease((built - 0.09 - row * 0.18) / 0.23);
    if (!height) break;
    ctx.save();
    ctx.translate(0, (-3 - row * 5) * (1 - height));
    ctx.scale(1, height);
    let offset = 0;
    const widths = row === 1 ? [4, 8, 8, 4] : [8, 8, 8];
    for (const width of widths) {
      if (row !== 3 || offset !== 8) brick(ctx, -14 + offset, -8 + offset / 4 - row * 5, width, dark, row >= 2);
      offset += width;
    }
    ctx.restore();
  }

  const snow = dark ? "#b7def8" : "#f5fdff";
  oval(ctx, snow, 7, 3, 4, 1.25);
  oval(ctx, snow, 3, 2, 4, 1.7);
  oval(ctx, snow, 11, 2, 2, 1);
  rect(ctx, "#ffffff", 4, 0, 3, 1);
  oval(ctx, dark ? "#102e4699" : "#6198c475", -14, 3, 9, 1.5);
  let index = 0;
  for (let row = 0; row < 3; row++) {
    for (let i = 0; i < 3 - row; i++) {
      const r = 2.8 * ease((built - 0.45 - index++ * 0.085) / 0.12);
      if (r) snowball(ctx, -19 + i * 5 + row * 2.5, 1 - row * 4, r);
    }
  }
  ctx.restore();
}

// Faceted needles instead of thick strokes keep the ends of the frost translucent.
function frost(ctx: Ctx, w: number, h: number, dark: boolean, rand: () => number): void {
  const blue = dark ? "#a9e4ff" : "#347aaf";
  const white = "#f7feff";
  const scale = Math.min(1.4, h / 98, w / 490);
  ctx.save();
  ctx.translate(w - 2, 2);
  ctx.scale(-scale, scale);
  for (let i = 0; i < 8; i++) {
    const angle = 0.07 + i * 0.199;
    const len = 29 + rand() * 26;
    ctx.save();
    ctx.rotate(angle);
    ctx.globalAlpha = dark ? 0.27 : 0.37;
    facet(ctx, blue, 0, -0.6, len, 0, 0, 0.65);
    facet(ctx, white, 0, 0.5, len * 0.83, 0.2, 0, 1.2);
    for (let j = 0; j < 5; j++) {
      const at = len * (0.22 + j * 0.16);
      const branch = 4 + rand() * 7;
      ctx.globalAlpha = (dark ? 0.22 : 0.34) * (1 - j * 0.09);
      facet(ctx, blue, at, 0, at + branch, branch * 0.72, at + 1.4, 0);
      facet(ctx, blue, at, 0, at + branch * 0.6, -branch, at + 1, 0);
      if (i < 7 && j < 4) {
        facet(ctx, blue, at, 0, at + 3, at * 0.22, at + 0.8, 0);
      }
    }
    ctx.restore();
  }
  ctx.restore();

  function crack(x: number, y: number, dx: number, dy: number, count: number): void {
    for (let i = 0; i < count; i++) {
      const t = 1 - i / count;
      const nextX = x + dx * (0.5 + rand());
      const nextY = y + dy + (rand() - 0.5) * 4;
      ctx.globalAlpha = (dark ? 0.49 : 0.72) * (0.4 + t * 0.6);
      facet(ctx, blue, x, y, nextX, nextY, nextX, nextY + t, x, y + t + 0.5);
      facet(ctx, white, x, y - 0.8, nextX, nextY - 0.35, nextX, nextY + 0.4, x, y + 0.3);
      if (i % 3 === 1) {
        facet(ctx, blue, x - 1, y, x + dx, y + 7 * t, x + 0.5, y);
        rect(ctx, white, x + 2, y - 2, 1, 1);
      }
      x = nextX;
      y = nextY;
    }
    ctx.globalAlpha = 1;
  }
  crack(0, h * 0.58, Math.min(11, w * 0.013), h * 0.016, 10);
  crack(w, h * 0.36, -Math.min(13, w * 0.014), -0.5, 7);
  if (w > 450) {
    crack(w * 0.9, 0, -7, 2.9, 7);
    crack(w * 0.59, 0, 1.9, 4.3, 7);
  }
}

/** Static ice, scored tracks, snowdrifts and trapped air bubbles. */
export function drawIce(ctx: Ctx, w: number, h: number, dark: boolean): void {
  const rand = createRng(9127);
  const sheen = ctx.createLinearGradient(0, h * 0.35, 0, h);
  sheen.addColorStop(0, "#e6fbff00");
  sheen.addColorStop(0.8, dark ? "#bcefff14" : "#ffffff3d");
  sheen.addColorStop(1, "#e6fbff00");
  ctx.fillStyle = sheen;
  ctx.fillRect(0, 0, w, h);

  const white = dark ? "#dbf9ff44" : "#ffffffa8";
  const blue = dark ? "#67b4e647" : "#5895ba4d";
  for (let i = 0; i < Math.min(19, w / 42); i++) {
    const x = w * rand();
    const y = h * (0.35 + rand() * 0.62);
    const span = Math.min(w * 0.15, 24 + rand() * 65);
    const bend = rand() * 16 - 8;
    // A low bank of windblown snow with a pair of fine blade scratches.
    ctx.fillStyle = dark ? "#bde9ff0c" : "#ffffff26";
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + span * 0.4, y + bend - 5, x + span, y + bend);
    ctx.quadraticCurveTo(x + span * 0.45, y + bend + 1, x, y);
    ctx.fill();
    for (let j = 0; j < 2; j++) {
      ctx.strokeStyle = j ? blue : white;
      ctx.lineWidth = j ? 0.42 : 0.7;
      ctx.beginPath();
      ctx.moveTo(x + 4 * j, y + j);
      ctx.quadraticCurveTo(x + span * 0.45, y + bend + j, x + span * (1 - j * 0.25), y + bend * 0.7 + j);
      ctx.stroke();
    }
  }
  for (let i = 0; i < Math.min(16, w / 65); i++) {
    const x = rand() * w;
    const y = rand() * h;
    for (let j = 0; j < 4; j++) {
      const r = 0.5 + rand() * 1.15;
      const bx = x + rand() * 18;
      const by = y + rand() * 9;
      oval(ctx, blue, bx, by, r, r);
      oval(ctx, white, bx, by - 0.2, r * 0.73, r * 0.72);
    }
  }
  frost(ctx, w, h, dark, rand);
}

/** Loose powder stays on the ice after the last course is brushed flat. */
export function drawForts(
  ctx: Ctx,
  w: number,
  h: number,
  fortOffset: number,
  dark: boolean,
  built = 1,
  powder = 0,
): void {
  if (w >= 142 && h >= 40) {
    const y = Math.max(29, h * 0.62);
    const pennant = w >= 295 && h >= 62;
    for (const dir of [-1, 1]) {
      const x = w / 2 - dir * fortOffset;
      if (powder) {
        const alpha = ctx.globalAlpha;
        ctx.globalAlpha *= powder;
        oval(ctx, "#83bada69", x, y + 1, 22, 2.4);
        oval(ctx, "#f5fcffdd", x, y, 21, 2.5);
        oval(ctx, "#ffffff", x - dir * 6, y - 1, 10, 2.7);
        ctx.globalAlpha = alpha;
      }
      fort(ctx, x, y, dir, dark, pennant, built);
    }
  }
}

/** Original standalone snowball scenery entry point. */
export function drawScenery(ctx: Ctx, w: number, h: number, fortOffset: number, dark: boolean): void {
  drawIce(ctx, w, h, dark);
  drawForts(ctx, w, h, fortOffset, dark);
}
