import type { CSSProperties } from "react";
import { builtinSkins, type SeasonArt, type SkinArt, type SkinResource, type SkinTuning } from "../../../shared/skins";
import { drawSeasonArtwork } from "./season-art";

export const rgb = (hex: string): number[] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
export const hex = (values: number[]): string => `#${values.map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;
export const blend = (a: string, b: string, t: number): string => hex(rgb(a).map((v, i) => v + (rgb(b)[i] - v) * t));
export function seeded(seed: number): () => number {
  let state = seed;
  return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 4294967296; };
}
export function contrast(a: string, b: string): number {
  const luminance = (color: string): number => rgb(color).map((v) => {
    const c = v / 255;
    return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4;
  }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0);
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
}
export function readableAccent(accent: string, background: string, light: boolean): string {
  let result = accent;
  for (let i = 0; i < 20 && contrast(result, background) < 4.5; i++) result = blend(result, light ? "#111111" : "#ffffff", .12);
  return result;
}
export function skinVariables(skin: SkinResource, tuning: SkinTuning, light: boolean): CSSProperties {
  const base = blend(skin.base, light ? "#ffffff" : "#000000", light ? .94 : .45);
  const accent = readableAccent(skin.palette[tuning.accentIndex], base, light);
  return {
    "--skin-base": base,
    "--skin-text": light ? "#20232a" : "#f6f4fa",
    "--skin-muted": light ? "#484450" : "#c0bbcd",
    "--skin-accent": accent,
    "--skin-on-accent": contrast(accent, "#15141a") >= 4.5 ? "#15141a" : "#ffffff",
    "--skin-border": light ? "#36324b26" : "#eee5ff26",
    "--skin-panel": `rgba(${rgb(base).join(",")},${.96 - tuning.glass * .003})`,
    "--skin-card": `rgba(${rgb(blend(base, light ? "#ffffff" : "#ffffff", light ? .6 : .04)).join(",")},.92)`,
    "--skin-veil": `rgba(${rgb(base).join(",")},${.84 - tuning.clarity * .007})`,
    "--skin-blur": `${Math.round(tuning.glass * .5)}px`,
    "--skin-position": `${tuning.imageX}% ${tuning.imageY}%`,
  } as CSSProperties;
}

const cache = new Map<SkinArt, string>();
const scenes: Record<Exclude<SkinArt, SeasonArt>, [string, string, string]> = {
  classic: ["#101513", "#182c26", "#356854"],
  aurora: ["#04141e", "#0a3743", "#24505b"],
  dusk: ["#321b37", "#b96563", "#eebd94"],
  abyss: ["#070d29", "#122a62", "#235e82"],
  rose: ["#1b1737", "#634669", "#bb889f"],
};
// Original procedural artwork: packaged with the app, no remote assets or licenses.
export function skinArtwork(skin: SkinResource): string {
  if (skin.source.kind === "animation") return skin.source.posterUrl;
  if (skin.source.kind === "image") return skin.source.dataUrl;
  const kind = skin.source.art;
  if (cache.has(kind)) return cache.get(kind)!;
  const canvas = document.createElement("canvas");
  canvas.width = 1440; canvas.height = 900;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";
  if (kind === "spring" || kind === "summer" || kind === "autumn" || kind === "winter") {
    drawSeasonArtwork(ctx, kind, canvas.width, canvas.height, seeded(8100 + ["spring", "summer", "autumn", "winter"].indexOf(kind) * 91));
    const image = canvas.toDataURL("image/jpeg", .9); cache.set(kind, image); return image;
  }
  const w = canvas.width, h = canvas.height, random = seeded(9204 + Object.keys(scenes).indexOf(kind) * 91);
  const colors = scenes[kind], glow = builtinSkins.find((item) => item.id === kind)!.palette[0];
  if (kind === "classic") {
    ctx.fillStyle = "#101513"; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = "#1b241f"; ctx.fillRect(0, 0, w * .2, h);
    ctx.fillStyle = "#253029";
    for (let i = 0; i < 3; i++) ctx.fillRect(w * (.24 + i * .24), h * .22, w * .21, h * .66);
    ctx.fillStyle = "#a7f2d1"; ctx.fillRect(w * .24, h * .11, w * .14, h * .025);
    const image = canvas.toDataURL("image/jpeg", .88); cache.set(kind, image); return image;
  }
  const sky = ctx.createLinearGradient(0, 0, w * .2, h);
  colors.forEach((color, i) => sky.addColorStop(i / 2, color));
  ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h);
  const halo = ctx.createRadialGradient(w * .66, h * .3, 0, w * .66, h * .3, w * .56);
  halo.addColorStop(0, `${glow}65`); halo.addColorStop(.48, `${glow}12`); halo.addColorStop(1, `${glow}00`);
  ctx.fillStyle = halo; ctx.fillRect(0, 0, w, h);
  if (kind === "aurora") {
    ctx.save(); ctx.globalCompositeOperation = "screen";
    for (let j = 0; j < 6; j++) {
      const line = ctx.createLinearGradient(0, 0, w, h * .75);
      line.addColorStop(0, "#48ffd500"); line.addColorStop(.3, "#64ffdf30"); line.addColorStop(.67, "#c2acff24"); line.addColorStop(1, "#7ffff000");
      ctx.strokeStyle = line; ctx.lineWidth = 22 + j * 19; ctx.filter = `blur(${13 + j * 4}px)`;
      ctx.beginPath(); ctx.moveTo(-80, h * .66 + j * 12);
      ctx.bezierCurveTo(w * .14, -h * .13 + j * 17, w * .59, h * .79 - j * 34, w * 1.12, -h * .21 + j * 24); ctx.stroke();
    }
    ctx.restore();
  }
  if (kind === "abyss") {
    ctx.save(); ctx.globalCompositeOperation = "screen"; ctx.translate(w * .5, h * .29); ctx.rotate(-.4); ctx.scale(1, .34);
    for (let i = 0; i < 32; i++) {
      ctx.strokeStyle = i % 3 === 0 ? "#80d5ff58" : "#8dbef027";
      ctx.lineWidth = i % 3 === 0 ? 3 : 1; ctx.beginPath(); ctx.arc(0, 0, w * .2 + i * 5, 0, Math.PI * 2); ctx.stroke();
    }
    ctx.restore();
  }
  if (kind === "dusk" || kind === "rose") {
    const x = w * .77, y = h * .27, r = kind === "dusk" ? 70 : 54;
    const shine = ctx.createRadialGradient(x, y, r * .3, x, y, r * 3.2);
    shine.addColorStop(0, "#ffe8cd75"); shine.addColorStop(.4, "#ffd3b22a"); shine.addColorStop(1, "#fff0d500");
    ctx.fillStyle = shine; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = kind === "dusk" ? "#ffe1b9" : "#f6e2f3";
    ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
  }
  if (kind !== "dusk") {
    for (let i = 0; i < 150; i++) {
      ctx.globalAlpha = random() * .58 + .12; ctx.fillStyle = "#eef6ff";
      ctx.beginPath(); ctx.arc(random() * w, random() * h * .65, random() * .9 + .25, 0, Math.PI * 2); ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
  for (let layer = 0; layer < 5; layer++) {
    ctx.beginPath(); ctx.moveTo(-30, h + 20);
    for (let x = -30; x <= w + 30; x += 12) {
      const y = h * (.52 + layer * .09) + Math.sin(x / w * (kind === "dusk" ? 5 : 7) + layer * .9) * h * .09
        + Math.sin(x / w * 17 + layer * 1.4) * h * .019;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(w + 30, h + 30); ctx.closePath();
    ctx.fillStyle = blend(colors[1], colors[0], .42 + layer * .12); ctx.fill();
  }
  if (kind === "rose") {
    ctx.save(); ctx.translate(w * .05, h * .88); ctx.strokeStyle = "#18182bec"; ctx.lineCap = "round";
    [[0, 0, 190, -180, 260, -280, 310, -570], [95, -160, 190, -160, 370, -210, 550, -350], [55, -99, -20, -170, 35, -240, 5, -400]].forEach((p, i) => {
      ctx.lineWidth = 11 - i * 3; ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.bezierCurveTo(p[2], p[3], p[4], p[5], p[6], p[7]); ctx.stroke();
    });
    for (let i = 0; i < 90; i++) {
      ctx.fillStyle = i % 2 ? "#f6c6e479" : "#e59ecbaa"; ctx.beginPath();
      ctx.ellipse(50 + random() * 510, -100 - random() * 470, random() * 7 + 2, random() * 3 + 2, random() * 3, 0, Math.PI * 2); ctx.fill();
    }
    ctx.restore();
  }
  const image = canvas.toDataURL("image/jpeg", .88);
  cache.set(kind, image);
  return image;
}
