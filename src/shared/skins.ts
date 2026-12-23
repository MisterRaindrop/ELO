// A versioned, data-only resource format. No CSS, scripts, URLs or permissions.
import { animationBytes, MAX_ANIMATION_URL_LENGTH, MAX_LIBRARY_ANIMATION_BYTES } from "./skin-media";
export const SKIN_FORMAT = "moshi-theme";
export const MAX_SKINS = 12;
export const MAX_IMAGE_URL_LENGTH = 3_000_000;
export const MAX_PACK_BYTES = MAX_ANIMATION_URL_LENGTH + MAX_IMAGE_URL_LENGTH + 8_192;
export const seasonArtIds = ["spring", "summer", "autumn", "winter"] as const;
export type SeasonArt = (typeof seasonArtIds)[number];
export const artIds = ["classic", "aurora", "dusk", "abyss", "rose", ...seasonArtIds] as const;
export type SkinArt = (typeof artIds)[number];
export const skinEffects = ["none", "sakura", "fireflies", "leaves", "snow"] as const;
export type SkinEffect = (typeof skinEffects)[number];
export interface SkinTuning {
  presentation: "immersive" | "soft" | "focus";
  clarity: number;
  glass: number;
  accentIndex: number;
  imageX: number;
  imageY: number;
  pointerMotion: boolean;
  effect: SkinEffect;
  playing: boolean;
  backgroundPlaying: boolean;
  density: number;
  wind: number;
}
export interface SkinSettings extends SkinTuning { id: string }
export type AnimatedSkinSource = { kind: "animation"; dataUrl: string; posterUrl: string };
export type SkinSource = { kind: "builtin"; art: SkinArt } | { kind: "image"; dataUrl: string } | AnimatedSkinSource;
export interface SkinPack {
  format: typeof SKIN_FORMAT;
  version: 1 | 2;
  name: string;
  base: string;
  palette: string[];
  source: SkinSource;
  tuning: SkinTuning;
}
export interface SkinResource extends SkinPack { id: string; nameEn?: string }
export interface SkinLibrary { version: 1; settings: SkinSettings; custom: SkinResource[] }

export const defaultTuning: SkinTuning = {
  presentation: "immersive", clarity: 95, glass: 23, accentIndex: 0,
  imageX: 50, imageY: 50, pointerMotion: true,
  effect: "none", playing: true, backgroundPlaying: true, density: 61, wind: 23,
};
export const defaultSkinSettings: SkinSettings = { id: "classic", ...defaultTuning };
type BuiltinDefinition = [SkinArt, string, string, string, string[], Partial<SkinTuning>?];
const builtinDefinitions: BuiltinDefinition[] = [
  ["classic", "原生外观", "Original", "#101513", ["#a7f2d1", "#b5c8fa", "#f4d9ad", "#b8e6ee", "#e9ecf1"]],
  ["aurora", "极光之境", "Aurora", "#0e2227", ["#a7f2d1", "#b5c8fa", "#f4d9ad", "#b8e6ee", "#e9ecf1"]],
  ["dusk", "暮色沙丘", "Dune", "#332225", ["#f8c9a6", "#f8dfb8", "#ddbee7", "#f9baad", "#e6e9ed"]],
  ["abyss", "深海微光", "Abyss", "#101f3b", ["#9fd7ff", "#9ef0e0", "#c4c0ff", "#dfd4af", "#e5edf6"]],
  ["rose", "月下花影", "Lunar blossom", "#2b213a", ["#eac8f8", "#ffcccf", "#cbbdfc", "#aedede", "#eee6d8"], { effect: "sakura" }],
  ["spring", "春 · 樱花庭", "Spring · Blossom", "#342538", ["#f5bdcf", "#f3d7b9", "#b9d8bb", "#c6c1ec", "#f6ece4"], { effect: "sakura", density: 56, wind: 18 }],
  ["summer", "夏 · 流萤夜", "Summer · Fireflies", "#102e30", ["#d9ee9f", "#97ddc6", "#9ad9e5", "#e7cf99", "#e3f1df"], { effect: "fireflies", density: 48, wind: 8 }],
  ["autumn", "秋 · 枫叶林", "Autumn · Maple", "#38291f", ["#f3bd79", "#eaa68a", "#e3d49e", "#c4bbac", "#f4e5d3"], { effect: "leaves", density: 48, wind: 32 }],
  ["winter", "冬 · 初雪境", "Winter · Snowfall", "#202f42", ["#b8dfff", "#c7d5f2", "#a8dfde", "#e7d5eb", "#f0f4fa"], { effect: "snow", density: 70, wind: 12 }],
];
export const builtinSkins: SkinResource[] = builtinDefinitions.map(([id, name, nameEn, base, palette, tuning]) => ({
  id, name, nameEn, base, palette,
  source: { kind: "builtin", art: id }, format: SKIN_FORMAT, version: 1,
  tuning: { ...defaultTuning, ...tuning },
}));
export const seasonalSkins = builtinSkins.filter((skin) => seasonArtIds.includes(skin.id as SeasonArt));
export function emptySkinLibrary(): SkinLibrary {
  return { version: 1, settings: { ...defaultSkinSettings }, custom: [] };
}
export function findSkin(library: SkinLibrary, id = library.settings.id): SkinResource {
  return [...builtinSkins, ...library.custom].find((skin) => skin.id === id) ?? builtinSkins[0];
}
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid theme object");
  const obj = value as Record<string, unknown>;
  if (Object.keys(obj).some((key) => !keys.includes(key))) throw new Error("Unsupported theme field");
  return obj;
}
function number(value: unknown, min: number, max: number, integer = false): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new Error("Invalid theme setting");
  }
  return value;
}
function boolean(value: unknown): boolean {
  if (typeof value !== "boolean") throw new Error("Invalid theme switch");
  return value;
}
function color(value: unknown): string {
  if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error("Invalid theme color");
  return value.toLowerCase();
}
export function parseSkinTuning(value: unknown): SkinTuning {
  const o = record(value, Object.keys(defaultTuning));
  if (o.presentation !== "immersive" && o.presentation !== "soft" && o.presentation !== "focus") throw new Error("Invalid presentation");
  if (!skinEffects.includes(o.effect as SkinEffect)) throw new Error("Unsupported theme effect");
  return {
    presentation: o.presentation, effect: o.effect as SkinEffect,
    clarity: number(o.clarity, 0, 100), glass: number(o.glass, 0, 60),
    accentIndex: number(o.accentIndex, 0, 4, true),
    imageX: number(o.imageX, 0, 100), imageY: number(o.imageY, 0, 100),
    pointerMotion: boolean(o.pointerMotion), playing: boolean(o.playing),
    // V1 libraries/packages predate the independent background player.
    backgroundPlaying: o.backgroundPlaying === undefined ? true : boolean(o.backgroundPlaying),
    density: number(o.density, 0, 100), wind: number(o.wind, -100, 100),
  };
}
export function parseSkinSettings(value: unknown): SkinSettings {
  const o = record(value, ["id", ...Object.keys(defaultTuning)]);
  if (typeof o.id !== "string" || o.id.length > 100) throw new Error("Invalid theme id");
  const { id, ...tuning } = o;
  return { id: id as string, ...parseSkinTuning(tuning) };
}
export function parseSkinPack(value: unknown): SkinPack {
  const o = record(value, ["format", "version", "name", "base", "palette", "source", "tuning"]);
  if (o.format !== SKIN_FORMAT || (o.version !== 1 && o.version !== 2)) throw new Error("Unsupported theme package version");
  if (typeof o.name !== "string" || !o.name.trim() || o.name.length > 60 || /[\x00-\x1f]/.test(o.name)) throw new Error("Invalid theme name");
  if (!Array.isArray(o.palette) || o.palette.length !== 5) throw new Error("A theme needs five colors");
  const source = record(o.source, ["kind", "art", "dataUrl", "posterUrl"]);
  let parsedSource: SkinSource;
  if (source.kind === "builtin" && Object.keys(source).length === 2 && artIds.includes(source.art as SkinArt)) {
    parsedSource = { kind: "builtin", art: source.art as SkinArt };
  } else if (source.kind === "image" && Object.keys(source).length === 2 && typeof source.dataUrl === "string"
    && source.dataUrl.length <= MAX_IMAGE_URL_LENGTH
    && /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(source.dataUrl)) {
    parsedSource = { kind: "image", dataUrl: source.dataUrl };
  } else if (o.version === 2 && source.kind === "animation" && Object.keys(source).length === 3
    && typeof source.dataUrl === "string" && typeof source.posterUrl === "string"
    && source.posterUrl.length <= MAX_IMAGE_URL_LENGTH
    // JPEG posters cannot animate: the gallery never starts hidden decoders.
    && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(source.posterUrl)) {
    animationBytes(source.dataUrl);
    parsedSource = { kind: "animation", dataUrl: source.dataUrl, posterUrl: source.posterUrl };
  } else throw new Error("Only embedded raster images, V2 animations or built-in artwork are supported");
  return {
    format: SKIN_FORMAT, version: o.version, name: o.name.trim(), base: color(o.base),
    palette: o.palette.map(color), source: parsedSource, tuning: parseSkinTuning(o.tuning),
  };
}
export function packSkin(skin: SkinResource, tuning: SkinTuning): SkinPack {
  return parseSkinPack({ format: SKIN_FORMAT, version: skin.source.kind === "animation" ? 2 : 1, name: skin.name,
    base: skin.base, palette: skin.palette, source: skin.source, tuning });
}
export function parseSkinLibrary(value: unknown): SkinLibrary {
  const o = record(value, ["version", "settings", "custom"]);
  if (o.version !== 1 || !Array.isArray(o.custom) || o.custom.length > MAX_SKINS) throw new Error("Invalid theme library");
  const custom = o.custom.map((item) => {
    if (!item || typeof item !== "object") throw new Error("Invalid theme resource");
    const { id, ...pack } = item;
    if (typeof id !== "string" || !/^custom-[a-z0-9-]{1,80}$/.test(id)) throw new Error("Invalid resource id");
    return { ...parseSkinPack(pack), id };
  });
  if (new Set(custom.map((skin) => skin.id)).size !== custom.length) throw new Error("Duplicate theme id");
  const animationSize = custom.reduce((total, skin) => {
    if (skin.source.kind !== "animation") return total;
    const encoded = skin.source.dataUrl.slice(skin.source.dataUrl.indexOf(",") + 1);
    return total + encoded.length * 3 / 4 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
  }, 0);
  if (animationSize > MAX_LIBRARY_ANIMATION_BYTES) throw new Error("动图库总量达到 16 MB，请先删除不需要的动图 / Animation library exceeds 16 MB");
  const settings = parseSkinSettings(o.settings);
  if (![...builtinSkins, ...custom].some((skin) => skin.id === settings.id)) throw new Error("Missing active theme");
  return { version: 1, settings, custom };
}
