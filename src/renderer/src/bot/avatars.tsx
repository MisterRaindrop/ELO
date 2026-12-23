/*
 * Bot avatar library, modelled on the macOS "Edit picture" panel: the app's animal pictures,
 * emoji, SF Symbols-style glyphs or a monogram on a system-colour background, or a picture of
 * the user's. Bots saved before avatarKind existed are plain emoji with an automatic tint.
 */

import type { Language } from "../../../shared/contracts";
import { activeLanguage } from "../locale";
import { animalPicture } from "./animal-avatars";

export type AvatarKind = "animal" | "emoji" | "symbol" | "monogram" | "image";

export interface AvatarAppearance {
  avatar: string;
  avatarKind?: AvatarKind;
  avatarColor?: string;
}

export function avatarLabel(entry: { label: string; labelEn?: string }, language?: Language): string {
  return activeLanguage(language) === "en" ? (entry.labelEn ?? entry.label) : entry.label;
}

export const emojiGroups: ReadonlyArray<{ label: string; labelEn: string; items: readonly string[] }> = [
  { label: "工作", labelEn: "Work", items: ["🧭", "🔎", "🧪", "🛠", "🧠", "🚀", "💡", "📋", "📊", "📈", "🗂", "📝", "🧰", "⚙️", "🔒", "📦"] },
  { label: "角色", labelEn: "Roles", items: ["🤖", "👾", "🦾", "🧑‍💻", "👩‍🔬", "🕵️", "🧙", "🦸", "🧑‍🚀", "🧑‍🏫", "👷", "🥷"] },
  {
    label: "动物",
    labelEn: "Animals",
    items: [
      "🐙", "🦊", "🐱", "🐶", "🐼", "🦉", "🐝", "🐢", "🦄", "🐳", "🦋", "🐧",
      "🐻", "🐰", "🐨", "🦁", "🐯", "🐺", "🦝", "🦔", "🦦", "🦥", "🐿️", "🐹",
      "🐮", "🐷", "🐸", "🐵", "🦍", "🐘", "🦒", "🦓", "🦘", "🐴", "🐑", "🐐",
      "🦅", "🦜", "🦚", "🦩", "🦢", "🦆", "🐔", "🐤", "🐬", "🦈", "🐠", "🦀",
      "🐞", "🐌", "🐊", "🦖", "🐉",
    ],
  },
  { label: "自然", labelEn: "Nature", items: ["🌿", "🌵", "🍀", "🌸", "🌻", "🌙", "⭐️", "🔥", "⚡️", "🌊", "❄️", "🌈"] },
];

export const avatarSymbols: Readonly<Record<string, { label: string; labelEn: string; paths: readonly string[] }>> = {
  terminal: { label: "终端", labelEn: "Terminal", paths: ["M4 5.5h16a1.5 1.5 0 0 1 1.5 1.5v10a1.5 1.5 0 0 1-1.5 1.5H4A1.5 1.5 0 0 1 2.5 17V7A1.5 1.5 0 0 1 4 5.5Z", "m6.5 9.5 3 2.5-3 2.5M12 15h5"] },
  cpu: { label: "芯片", labelEn: "CPU", paths: ["M7.5 7.5h9v9h-9z", "M10 10h4v4h-4zM9.5 3.5v4M14.5 3.5v4M9.5 16.5v4M14.5 16.5v4M3.5 9.5h4M3.5 14.5h4M16.5 9.5h4M16.5 14.5h4"] },
  server: { label: "服务器", labelEn: "Server", paths: ["M5 4h14a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 19 11H5a1.5 1.5 0 0 1-1.5-1.5v-4A1.5 1.5 0 0 1 5 4ZM5 13h14a1.5 1.5 0 0 1 1.5 1.5v4A1.5 1.5 0 0 1 19 20H5a1.5 1.5 0 0 1-1.5-1.5v-4A1.5 1.5 0 0 1 5 13Z", "M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"] },
  database: { label: "数据库", labelEn: "Database", paths: ["M12 3.5c4.4 0 8 1.3 8 3s-3.6 3-8 3-8-1.3-8-3 3.6-3 8-3Z", "M4 6.5v11c0 1.7 3.6 3 8 3s8-1.3 8-3v-11M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"] },
  cloud: { label: "云", labelEn: "Cloud", paths: ["M7 18.5a4.5 4.5 0 0 1-.6-9 6 6 0 0 1 11.5 1.6A3.8 3.8 0 0 1 17.5 18.5Z"] },
  globe: { label: "网络", labelEn: "Network", paths: ["M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z", "M3 12h18M12 3c2.5 2.5 3.7 5.5 3.7 9S14.5 18.5 12 21c-2.5-2.5-3.7-5.5-3.7-9S9.5 5.5 12 3Z"] },
  branch: { label: "分支", labelEn: "Branch", paths: ["M6 3.5v11M6 20.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4ZM18 9.5a2 2 0 1 0 0-4 2 2 0 0 0 0 4Z", "M18 9.5c0 5-6 4-11.2 7.4"] },
  bug: { label: "调试", labelEn: "Debug", paths: ["M8 9.5a4 4 0 0 1 8 0v4.5a4 4 0 0 1-8 0Z", "M9.5 6.5 8 4.5M14.5 6.5 16 4.5M12 10v8M4 9.5l4 1.5M20 9.5l-4 1.5M4 15.5h4M20 15.5h-4M5 20l3.4-2.3M19 20l-3.4-2.3"] },
  testtube: { label: "测试", labelEn: "Tests", paths: ["M9 3.5h6M10 3.5v5.5l-4.8 8.8a1.8 1.8 0 0 0 1.6 2.7h10.4a1.8 1.8 0 0 0 1.6-2.7L14 9V3.5", "M7.6 14.5h8.8"] },
  hammer: { label: "构建", labelEn: "Build", paths: ["m13.5 7.5 3 3L8 19a2.1 2.1 0 0 1-3-3Z", "m11.5 5.5 3-2 6 6-2 3-2-.5-1.5 1.5-3-3 1.5-1.5Z"] },
  wrench: { label: "维护", labelEn: "Maintenance", paths: ["M14.7 6.3a4 4 0 0 0 5 5L12 19a2.1 2.1 0 0 1-3-3l7.7-7.7a4 4 0 0 0-5-5l2.5 2.5-.5 2.5-2.5.5Z"] },
  gear: { label: "设置", labelEn: "Settings", paths: ["M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z", "M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.83 2.83-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-4v-.08A1.7 1.7 0 0 0 8.95 19.4a1.7 1.7 0 0 0-1.88.34l-.06.06-2.83-2.83.06-.06A1.7 1.7 0 0 0 4.58 15 1.7 1.7 0 0 0 3 14H3v-4h.08A1.7 1.7 0 0 0 4.6 8.95a1.7 1.7 0 0 0-.34-1.88l-.06-.06 2.83-2.83.06.06A1.7 1.7 0 0 0 8.97 4.6 1.7 1.7 0 0 0 10 3.08V3h4v.08a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 2.83 2.83-.06.06a1.7 1.7 0 0 0-.34 1.88A1.7 1.7 0 0 0 20.92 10H21v4h-.08A1.7 1.7 0 0 0 19.4 15Z"] },
  shield: { label: "安全", labelEn: "Security", paths: ["M12 3 19.5 6v5.5c0 4.6-3.2 8.2-7.5 9.5-4.3-1.3-7.5-4.9-7.5-9.5V6Z", "m8.8 12 2.2 2.2 4.2-4.4"] },
  lock: { label: "权限", labelEn: "Permissions", paths: ["M6 10.5h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Z", "M8 10.5V7.5a4 4 0 0 1 8 0v3M12 14.5v2.5"] },
  key: { label: "密钥", labelEn: "Key", paths: ["M8 14.5a4.5 4.5 0 1 1 3.9-6.8", "M11.5 10.5 20.5 10.5v3M17 10.5v2.5M8 10.5h.01"] },
  chart: { label: "统计", labelEn: "Analytics", paths: ["M4 20h16M6.5 16v-4M11 16V8M15.5 16v-6M20 16V5"] },
  gauge: { label: "性能", labelEn: "Performance", paths: ["M4 17.5a8 8 0 1 1 16 0", "m12 13.5 4-4.5M12 13.5h.01"] },
  doc: { label: "文档", labelEn: "Document", paths: ["M14 3.5H7a1.5 1.5 0 0 0-1.5 1.5v14A1.5 1.5 0 0 0 7 20.5h10a1.5 1.5 0 0 0 1.5-1.5V8Z", "M14 3.5V8h4.5M9 12.5h6M9 16h6"] },
  folder: { label: "文件夹", labelEn: "Folder", paths: ["M3.5 7A1.5 1.5 0 0 1 5 5.5h4.5l2 2H19A1.5 1.5 0 0 1 20.5 9v9a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 18Z"] },
  book: { label: "知识", labelEn: "Knowledge", paths: ["M4 5.5c3-1.2 5.7-1 8 1 2.3-2 5-2.2 8-1v13c-3-1.2-5.7-1-8 1-2.3-2-5-2.2-8-1Z", "M12 6.5v13"] },
  checklist: { label: "清单", labelEn: "Checklist", paths: ["m4 6.5 1.5 1.5L8 5.5M4 12.5 5.5 14 8 11.5M4 18.5 5.5 20 8 17.5M11 7h9M11 13h9M11 19h9"] },
  calendar: { label: "日程", labelEn: "Schedule", paths: ["M5 5.5h14A1.5 1.5 0 0 1 20.5 7v12a1.5 1.5 0 0 1-1.5 1.5H5A1.5 1.5 0 0 1 3.5 19V7A1.5 1.5 0 0 1 5 5.5Z", "M3.5 10h17M8 3.5v4M16 3.5v4"] },
  bell: { label: "提醒", labelEn: "Alerts", paths: ["M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15Z", "M10 20.5a2 2 0 0 0 4 0"] },
  flag: { label: "里程碑", labelEn: "Milestone", paths: ["M5 21V4M5 4.5c4-2 6 2 10 0s4 0 4 0v9c-4 2-6-2-10 0s-4 0-4 0"] },
  paperplane: { label: "发布", labelEn: "Release", paths: ["M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5Z"] },
  bolt: { label: "自动化", labelEn: "Automation", paths: ["M13 2.5 4.5 13.5H12L11 21.5l8.5-11H12Z"] },
  sparkles: { label: "灵感", labelEn: "Ideas", paths: ["M10 3.5 11.6 8.4 16.5 10l-4.9 1.6L10 16.5l-1.6-4.9L3.5 10l4.9-1.6Z", "M18 14.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8Z"] },
  wand: { label: "魔法", labelEn: "Magic", paths: ["m4 20 11-11M14 4.5v2M17.5 8h2M18 4.5 16.8 5.7M10.5 5.5l.8.8M18.2 12.5l-.8-.8"] },
  eye: { label: "监控", labelEn: "Monitor", paths: ["M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"] },
  cube: { label: "组件", labelEn: "Component", paths: ["M12 3 20 7.5v9L12 21l-8-4.5v-9Z", "M4 7.5 12 12l8-4.5M12 12v9"] },
  leaf: { label: "环保", labelEn: "Eco", paths: ["M5 19c0-8 5-13.5 14.5-14.5C18.5 14 13 19 5 19Z", "M5 19c3-4 6-6.5 9.5-8.5"] },
  heart: { label: "健康", labelEn: "Health", paths: ["M12 20s-8-4.7-8-10.3A4.3 4.3 0 0 1 12 7a4.3 4.3 0 0 1 8 2.7C20 15.3 12 20 12 20Z"] },
};

/** macOS system colours; `ink` keeps glyphs legible on light backgrounds. */
export const avatarColors: ReadonlyArray<{ id: string; label: string; labelEn: string; from: string; to: string; ink?: string }> = [
  { id: "blue", label: "蓝色", labelEn: "Blue", from: "#5ea8ff", to: "#0a6cf0" },
  { id: "indigo", label: "靛蓝", labelEn: "Indigo", from: "#8a88ff", to: "#4b49d6" },
  { id: "purple", label: "紫色", labelEn: "Purple", from: "#d48aff", to: "#9b3fd6" },
  { id: "pink", label: "粉色", labelEn: "Pink", from: "#ff7a9c", to: "#e5305a" },
  { id: "red", label: "红色", labelEn: "Red", from: "#ff7b72", to: "#e0352b" },
  { id: "orange", label: "橙色", labelEn: "Orange", from: "#ffbd5c", to: "#f08400" },
  { id: "yellow", label: "黄色", labelEn: "Yellow", from: "#ffe46b", to: "#f2c200", ink: "#4a3800" },
  { id: "green", label: "绿色", labelEn: "Green", from: "#6fe08d", to: "#28a745" },
  { id: "mint", label: "薄荷", labelEn: "Mint", from: "#8ff0ea", to: "#2fc4bd", ink: "#063f3c" },
  { id: "teal", label: "青色", labelEn: "Teal", from: "#73d6ec", to: "#1a9cbf" },
  { id: "brown", label: "棕色", labelEn: "Brown", from: "#cbb08c", to: "#957652" },
  { id: "graphite", label: "石墨", labelEn: "Graphite", from: "#a5a5ab", to: "#6c6c72" },
];

const autoTintIds = ["blue", "green", "orange", "purple", "pink", "teal"];

export function avatarStyle(seed: string, colorId?: string): React.CSSProperties {
  let color = avatarColors.find((candidate) => candidate.id === colorId);
  if (!color) {
    let hash = 0;
    for (const char of seed) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    color = avatarColors.find((candidate) => candidate.id === autoTintIds[hash % autoTintIds.length])!;
  }
  return {
    "--bot-avatar-from": color.from,
    "--bot-avatar-to": color.to,
    "--bot-avatar-ink": color.ink ?? "#ffffff",
  } as React.CSSProperties;
}

/** Initials for a monogram: first letters of up to two Latin words, else the first character. */
export function monogram(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const words = trimmed.split(/\s+/).filter((word) => /^[A-Za-z0-9]/.test(word));
  if (words.length > 1) return (words[0][0] + words[1][0]).toUpperCase();
  return [...trimmed][0].toUpperCase();
}

export function AvatarSymbol({ id, size = 20 }: { id: string; size?: number }): React.JSX.Element | null {
  const symbol = avatarSymbols[id];
  if (!symbol) return null;
  return (
    <svg className="bot-symbol" aria-hidden="true" viewBox="0 0 24 24" width={size} height={size}>
      {symbol.paths.map((path) => <path key={path} d={path} />)}
    </svg>
  );
}

/** Renders what goes inside the avatar circle for any avatar kind. */
export function AvatarContent({ appearance, name }: { appearance: AvatarAppearance; name: string }): React.JSX.Element {
  if (appearance.avatarKind === "symbol") return <AvatarSymbol id={appearance.avatar} />;
  if (appearance.avatarKind === "monogram") return <span className="bot-avatar__monogram">{monogram(name)}</span>;
  if (appearance.avatarKind === "image") return <img className="bot-avatar__image" src={appearance.avatar} alt="" draggable={false} />;
  if (appearance.avatarKind === "animal") {
    const picture = animalPicture(appearance.avatar);
    return picture ? <img className="bot-avatar__image" src={picture} alt="" draggable={false} /> : <span className="bot-avatar__monogram">{monogram(name)}</span>;
  }
  return <>{appearance.avatar}</>;
}

/** Longest side, in pixels, of a picture kept as an avatar. */
export const AVATAR_IMAGE_SIZE = 256;
/** Main refuses a longer data URL; leave room so a picture that fits here is never refused. */
const AVATAR_IMAGE_BUDGET = 280_000;

/**
 * Turns a picture the user chose into a square avatar: the middle of the picture, shrunk to
 * 256px, as WebP (JPEG when WebP comes out too large). An animated GIF keeps its first frame.
 */
export async function avatarFromFile(file: Blob, language?: Language): Promise<string> {
  const en = activeLanguage(language) === "en";
  if (!/^image\/(?:png|jpeg|gif|webp)$/u.test(file.type)) throw new Error(en ? "Choose a PNG, JPG, GIF, or WebP image" : "请选择 PNG、JPG、GIF 或 WebP 图片");
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(en ? "Could not open this image. Try another one." : "这张图片打不开，请换一张");
  });
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    if (!side) throw new Error(en ? "Could not open this image. Try another one." : "这张图片打不开，请换一张");
    const size = Math.min(AVATAR_IMAGE_SIZE, side);
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const context = canvas.getContext("2d");
    if (!context) throw new Error(en ? "Could not open this image. Try another one." : "这张图片打不开，请换一张");
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, size, size);
    for (const [type, quality] of [["image/webp", 0.9], ["image/webp", 0.75], ["image/jpeg", 0.8]] as const) {
      const url = canvas.toDataURL(type, quality);
      // A browser that cannot write WebP hands back PNG; that is still a valid avatar.
      if (url.length <= AVATAR_IMAGE_BUDGET && /^data:image\/(?:png|jpeg|webp);base64,/u.test(url)) return url;
    }
    throw new Error(en ? "Image is still too large after compression. Try another one." : "图片压缩后仍然太大，请换一张");
  } finally {
    bitmap.close();
  }
}

const RECENT_IMAGES_KEY = "moshi-hub.bot-avatar-images";
/**
 * Pictures on Bots are offered from the Bots themselves; these few cover pictures chosen but not
 * kept on any Bot. Each is up to ~300k characters, so the list stays short in localStorage.
 */
const RECENT_IMAGES = 3;

/** Pictures used recently, newest first, so one can go on another Bot without choosing it again. */
export function recentAvatarImages(): string[] {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(RECENT_IMAGES_KEY) ?? "[]");
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.startsWith("data:image/")).slice(0, RECENT_IMAGES) : [];
  } catch {
    return [];
  }
}

export function rememberAvatarImage(url: string): void {
  const images = [url, ...recentAvatarImages().filter((item) => item !== url)].slice(0, RECENT_IMAGES);
  // When storage is full, older pictures give way rather than this one being lost.
  for (let count = images.length; count > 0; count -= 1) {
    try {
      window.localStorage.setItem(RECENT_IMAGES_KEY, JSON.stringify(images.slice(0, count)));
      return;
    } catch {
      // Try again with fewer.
    }
  }
  try {
    // Only a convenience: the picture is still saved on the Bot, and other settings need the room.
    window.localStorage.removeItem(RECENT_IMAGES_KEY);
  } catch {
    // Storage is unavailable.
  }
}
