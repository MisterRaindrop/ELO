import type { WinterFrame } from "./winter-renderer";
import { type Ctx, rect, shadow, snap } from "./winter-shared";

export const INK = "#1e2e40";
const CREAM = "#fff7df";
const WOOL = "#d5d8d3";
const BOOT = "#37475e";
const LEATHER = "#93604c";

export interface Outfit {
  hat: "pom" | "stripe" | "muffs";
  // Sunlit edge, local colour, quilt shadow and deep fold.
  coat: [string, string, string, string];
  scarf: [string, string, string];
  skin: [string, string, string];
  hair: string;
}

const PEACH: Outfit["skin"] = ["#ffebcb", "#ffc69f", "#e68376"];
const HONEY: Outfit["skin"] = ["#ffd69f", "#eaa077", "#c45750"];
const CHESTNUT: Outfit["skin"] = ["#efb58b", "#bf7557", "#a34243"];

export const OUTFITS: Outfit[] = [
  {
    hat: "pom",
    coat: ["#ff9980", "#ed4e4a", "#ba3042", "#77243e"],
    scarf: ["#fff6bb", "#ffbf4e", "#c46a2b"],
    skin: PEACH,
    hair: "#773e36",
  },
  {
    hat: "muffs",
    coat: ["#ffad74", "#f16c44", "#bd3e35", "#7e3038"],
    scarf: ["#fff9e0", "#ffdfae", "#c27765"],
    skin: CHESTNUT,
    hair: "#422f3d",
  },
  {
    hat: "stripe",
    coat: ["#ff91a3", "#dc456b", "#a42654", "#662540"],
    scarf: ["#fff7db", "#f6d49b", "#d56d47"],
    skin: HONEY,
    hair: "#4a3037",
  },
  {
    hat: "stripe",
    coat: ["#79e3d7", "#1d9f9e", "#136378", "#203f5a"],
    scarf: ["#ffb486", "#ff6650", "#b03242"],
    skin: HONEY,
    hair: "#412e39",
  },
  {
    hat: "pom",
    coat: ["#92caff", "#467edd", "#31539d", "#27396b"],
    scarf: ["#fff5ac", "#ffb638", "#c25b2f"],
    skin: PEACH,
    hair: "#995034",
  },
  {
    hat: "muffs",
    coat: ["#83dbc4", "#32977b", "#18625c", "#1b424c"],
    scarf: ["#ffbfad", "#ff7661", "#ba4050"],
    skin: CHESTNUT,
    hair: "#40323a",
  },
];

// All coordinates are in CSS pixels, facing right, with the soles at y = 0.
// The independently moving parts share a one-pixel keyline.
export function boot(ctx: Ctx, x: number, y: number, hip: number, hem: number): void {
  rect(ctx, INK, Math.min(x, hip) - 2, hem - 2, 4 + Math.abs(hip - x), Math.max(2, y - hem));
  rect(ctx, BOOT, x - 1, y - 6, 2, 4);
  rect(ctx, INK, x - 2, y - 4, 4, 4);
  rect(ctx, INK, x + 2, y - 2.5, 1.5, 2.5);
  rect(ctx, LEATHER, x - 1, y - 3, 2.5, 2);
  rect(ctx, WOOL, x - 1, y - 4, 2.5, 1);
  rect(ctx, "#e4a978", x + 1, y - 2, 1.5, 1);
  rect(ctx, "#adc4cb", x - 1.5, y - 1, 4.5, 0.5);
}

export function parka(ctx: Ctx, outfit: Outfit): void {
  const [light, mid, shade, deep] = outfit.coat;
  rect(ctx, INK, -5, -12, 10, 7);
  rect(ctx, INK, -4, -6, 8, 2);
  rect(ctx, INK, -5.5, -9, 11, 3.5);
  rect(ctx, deep, -5, -9, 10, 3);
  rect(ctx, shade, -4, -6, 8, 1);
  rect(ctx, shade, -4, -11, 8, 6);
  rect(ctx, mid, -2, -11, 6, 5);
  // Two rows of quilting, a turned-up hem and a little brass toggle.
  rect(ctx, shade, -2, -9, 6, 1);
  rect(ctx, light, -1, -8, 3, 1);
  rect(ctx, light, 3, -10, 1, 2);
  rect(ctx, deep, -4, -6, 8, 1);
  rect(ctx, mid, -2, -6, 5, 1);
  rect(ctx, deep, 1, -11, 1, 6);
  rect(ctx, "#ffda83", 1, -10, 1, 1);
  rect(ctx, CREAM, 1, -7, 1, 1);
  rect(ctx, deep, -3, -8, 2, 1);
  rect(ctx, light, -1.5, -5.5, 4, 0.5);
  rect(ctx, mid, 4, -9, 0.5, 2);
  rect(ctx, light, 2, -10, 0.5, 3);
  rect(ctx, CREAM, 0.5, -10, 1.5, 0.5);
}

export function scarfTail(ctx: Ctx, outfit: Outfit, time: number, wind: number, striped = false): void {
  const [light, mid, shade] = outfit.scarf;
  const length = 7 + Math.round(wind);
  for (let i = 0; i <= length; i++) {
    const t = i / length;
    const wave =
      Math.sin(time * 5 - t * 4) * 1.5 + Math.sin(time * 3 - t * 6) + t * wind * 0.18 * Math.sin(time * 8 - t * 7);
    const y = -14 + Math.round(t * (2 - wind + wave) * 2) / 2;
    const x = -4 - i;
    rect(ctx, INK, x, y, 1, 4);
    rect(ctx, light, x, y + 0.5, 1, 1);
    const stripe = i === length - 2 || (striped && i % 4 < 2);
    rect(ctx, stripe ? CREAM : mid, x, y + 1, 1, 1.5);
    rect(ctx, stripe ? light : shade, x, y + 2.5, 1, 1);
    if (i === length) {
      rect(ctx, mid, x - 2, y + 1, 2, 1);
      rect(ctx, shade, x - 1, y + 3, 1, 1);
    }
  }
}

export function collar(ctx: Ctx, outfit: Outfit): void {
  const [light, mid, shade] = outfit.scarf;
  rect(ctx, INK, -6, -14, 12, 3);
  rect(ctx, INK, -3, -12, 7, 1.5);
  rect(ctx, shade, -5, -14, 10, 2);
  rect(ctx, mid, -3, -13.5, 7, 2.5);
  rect(ctx, light, -4, -14, 3, 1);
  rect(ctx, light, 1, -13.5, 4, 1);
  rect(ctx, shade, -3, -13, 1, 1);
  rect(ctx, light, -1.5, -12.5, 3, 0.5);
  rect(ctx, CREAM, -4.5, -14, 1, 2);
}

function hat(ctx: Ctx, outfit: Outfit, bob: number): void {
  const [light, mid, shade, deep] = outfit.coat;
  const muffs = outfit.hat === "muffs";
  const stripe = outfit.hat === "stripe";
  const wool = muffs ? outfit.hair : mid;

  // Stepped crown, rim light, alternating knit stitches and a ribbed fold.
  rect(ctx, INK, -6, -23, 12, 5);
  rect(ctx, INK, -5, -24, 10, 2);
  rect(ctx, INK, -3, -25, 6, 1);
  rect(ctx, muffs ? mid : wool, -3, -24, 6, 2);
  rect(ctx, wool, -4, -23, 8, 3);
  rect(ctx, wool, -5, -22, 10, 3);
  rect(ctx, muffs ? shade : light, -3, -24, 5, 1);
  rect(ctx, muffs ? shade : light, -4, -23, 2, 1);

  if (muffs) {
    rect(ctx, mid, -4, -23, 1, 4);
    rect(ctx, light, -3, -24, 1, 3);
    rect(ctx, "#935447", 0, -22, 3, 1);
    rect(ctx, outfit.hair, -1, -20, 2, 2);
    rect(ctx, outfit.hair, 3, -20, 2, 1);
    rect(ctx, INK, -7, -20, 5, 5);
    rect(ctx, shade, -6, -19, 4, 3);
    rect(ctx, mid, -6, -20, 3, 4);
    rect(ctx, CREAM, -5, -20, 2, 3);
    rect(ctx, WOOL, -6, -19, 1, 2);
    rect(ctx, light, -6, -19, 0.5, 1.5);
    rect(ctx, "#ffffff", -5, -19.5, 1.5, 1);
    rect(ctx, outfit.hair, 1, -20, 3, 1);
    rect(ctx, "#bb7961", -2, -22, 1.5, 0.5);
    return;
  }

  rect(ctx, shade, -5, -22, 2, 3);
  rect(ctx, shade, 4, -22, 1, 3);
  for (let x = -3; x <= 3; x += 3) {
    rect(ctx, stripe ? CREAM : light, x, -22, 2, 1);
    rect(ctx, stripe ? WOOL : shade, x + 1, -21, 1, 1);
  }
  rect(ctx, deep, -6, -21, 12, 2);
  rect(ctx, INK, -7, -20.5, 13, 2);
  rect(ctx, stripe ? shade : WOOL, -6, -20.5, 11, 2);
  rect(ctx, stripe ? mid : CREAM, -4, -20.5, 9, 2);
  rect(ctx, stripe ? light : "#ffffff", -4.5, -21, 8, 0.5);
  rect(ctx, shade, 4, -22, 1, 1.5);
  for (let x = -5; x < 5; x += 2) {
    rect(ctx, stripe ? deep : "#dba987", x, -20, 0.5, 1.5);
  }
  if (stripe) {
    rect(ctx, CREAM, 2, -20, 2, 2);
    rect(ctx, outfit.scarf[1], 2, -19, 1, 1);
  } else {
    rect(ctx, INK, -3, -25.5 + bob, 2, 2);
    rect(ctx, INK, -3.5, -28 + bob, 3, 4);
    rect(ctx, INK, -4.5, -27 + bob, 5, 2);
    rect(ctx, WOOL, -4, -27 + bob, 4, 2);
    rect(ctx, CREAM, -3, -27.5 + bob, 2, 3);
    rect(ctx, "#ffffff", -3.5, -27 + bob, 2, 1);
  }
}

export function head(
  ctx: Ctx,
  outfit: Outfit,
  action: "idle" | "cheer" | "hit" | "dodge",
  time: number,
  bob?: number,
): void {
  const [light, mid, blush] = outfit.skin;
  rect(ctx, INK, -6, -21, 12, 6);
  rect(ctx, INK, -5, -15, 10, 1);
  rect(ctx, INK, 5, -17.5, 1.5, 2);
  rect(ctx, outfit.hair, -5, -20, 5, 5);
  rect(ctx, mid, -3, -20, 8, 5);
  rect(ctx, light, -1.5, -18.5, 6.5, 3.5);
  rect(ctx, mid, 5, -17, 0.5, 1.5);
  rect(ctx, mid, -1, -15.5, 5, 1);
  rect(ctx, outfit.hair, -3, -19, 1, 3);
  rect(ctx, outfit.hair, -2, -19, 1, 1.5);
  rect(ctx, blush, -2, -16.5, 2, 1);
  rect(ctx, blush, 4, -16.5, 1.5, 1);
  rect(ctx, mid, 2, -16.5, 1, 1);
  rect(ctx, "#ffdfbd", -1.5, -16.5, 0.5, 0.5);
  if (bob !== undefined) hat(ctx, outfit, bob);

  const smile = action === "cheer";
  const blink = action === "dodge" || time % 3.7 < 0.1;
  for (let x = 0; x <= 4; x += 4) {
    if (smile || blink) {
      rect(ctx, INK, x - 1, -17, 2, 1);
      if (smile) rect(ctx, INK, x, -18, 1, 1);
    } else {
      rect(ctx, INK, x, -18, 1, 2);
      rect(ctx, "#ffffff", x, -18, 0.5, 0.5);
    }
  }
  if (action === "hit" || smile) {
    rect(ctx, "#812f3e", 1, -15.5, 2, 1.5);
    if (smile) rect(ctx, "#ff9990", 1.5, -15, 1.5, 1);
  } else {
    rect(ctx, "#a04a44", 1.5, -15, 1.5, 0.5);
  }
}

export function sleeve(ctx: Ctx, outfit: Outfit, fromX: number, x: number, y: number): void {
  const [light, mid, shade, deep] = outfit.coat;
  // Sample the elbow bend in small overlapping steps to keep a solid outline
  // even while the arm sweeps over the shoulder during release.
  const reach = Math.max(Math.abs(x - fromX), Math.abs(y + 10));
  const steps = Math.max(2, Math.ceil(reach / 2));
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < steps; i++) {
      const t = i / steps;
      const ax = Math.round(fromX + (x - fromX) * t);
      const ay = Math.round(-10 + (y + 10) * t + 5 * t * (1 - t));
      if (!pass) {
        rect(ctx, INK, ax - 2, ay - 2, 4, 5);
        rect(ctx, INK, ax - 3, ay - 1, 6, 3);
      } else {
        rect(ctx, shade, ax - 2, ay - 1, 4, 3);
        rect(ctx, mid, ax - 1, ay - 1, 3, 2);
        rect(ctx, i === 0 ? light : mid, ax - 1, ay - 2, 2, 1);
      }
    }
  }
  // Fleece cuff and mitten with a turned-in thumb.
  rect(ctx, deep, x - 2, y - 2, 4, 4);
  rect(ctx, WOOL, x - 2, y - 2, 3, 2);
  rect(ctx, INK, x - 2, y - 1, 4.5, 3);
  rect(ctx, INK, x + 1, y - 2, 1, 1);
  rect(ctx, BOOT, x - 1, y - 1, 3, 2);
  rect(ctx, "#98b1c3", x - 1, y - 1, 2, 0.5);
  rect(ctx, "#66819e", x + 1, y - 1.5, 0.5, 1.5);
}

// Steel runners, heel supports, laces and a turned-up toe over the winter boots.
export function skate(ctx: Ctx, x: number, y: number, hip: number, hem: number): void {
  boot(ctx, x, y - 1, hip, hem);
  rect(ctx, INK, x - 2, y - 4, 5, 3);
  rect(ctx, "#697f99", x - 1, y - 4, 2, 1);
  rect(ctx, "#eefaff", x + 1, y - 3, 2, 1);
  rect(ctx, "#4e6983", x - 2, y - 1, 1, 1);
  rect(ctx, "#4e6983", x + 2, y - 1, 1, 1);
  rect(ctx, "#284663", x - 3, y, 7, 1);
  rect(ctx, "#e1faff", x - 2, y, 5, 0.5);
  rect(ctx, "#446480", x + 4, y - 1, 1, 1);
}

interface ChildPose {
  style: number;
  x: number;
  y: number;
  facing: number;
  /** Mittens relative to the feet, before mirroring. */
  near: [number, number];
  far: [number, number];
  lean?: number;
  drop?: number;
  stride?: number;
  lift?: number;
  jump?: number;
  smile?: boolean;
  seated?: number;
  skating?: boolean;
  back?: boolean;
  wind?: number;
}

/** Shared articulated figure. Keeping the hands in foot coordinates lets
 * the same pose grip a reel, push a growing snowball or hold a kite spool. */
export function drawChild(ctx: Ctx, frame: WinterFrame, pose: ChildPose): void {
  const { style, x, y, facing, near, far, skating, seated = 0, jump = 0, lift = 0 } = pose;
  const { dpr, dark } = frame;
  const time = frame.time + style * 1.31;
  const outfit = OUTFITS[style];
  const lean = snap(pose.lean ?? 0, dpr);
  const drop = snap(pose.drop ?? 0, dpr);
  const stride = Math.round(pose.stride ?? 0);
  ctx.save();
  ctx.translate(snap(x, dpr), snap(y, dpr));
  shadow(ctx, dark, jump / 7);
  ctx.scale(facing, 1);
  ctx.translate(0, -snap(jump, dpr));
  const foot = skating ? skate : boot;
  foot(ctx, 2 + Math.round(seated * 6) + stride, -1 - Math.round(Math.max(lift, 0)), lean + 2, drop - 5);
  foot(ctx, -3 + Math.round(seated * 7) - stride, -Math.round(Math.max(-lift, 0)), lean - 2, drop - 5);

  ctx.translate(lean, drop);
  scarfTail(ctx, outfit, time, pose.wind ?? 1, true);
  sleeve(ctx, outfit, 3, Math.round(far[0] - lean), Math.round(far[1] - drop));
  parka(ctx, outfit);
  ctx.save();
  ctx.translate(Math.round(lean * 0.45), 0);
  if (pose.back) {
    rect(ctx, INK, -6, -20, 12, 7);
    rect(ctx, outfit.hair, -5, -19, 10, 5);
    rect(ctx, "#ffffff36", -3, -19, 1, 3);
    hat(ctx, outfit, Math.round(lift / 4));
  } else {
    head(ctx, outfit, pose.smile ? "cheer" : "idle", time, Math.round(lift / 4));
  }
  ctx.restore();
  collar(ctx, outfit);
  sleeve(ctx, outfit, -4, Math.round(near[0] - lean), Math.round(near[1] - drop));
  ctx.restore();
}
