// Ghostty, Kitty, Warp, and YAML terminal config/theme importers.
// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { access, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";

export interface ImportedTerminalTheme {
  id: string;
  name: string;
  mode: "dark" | "light";
  colors: Record<string, string>;
}

export interface ImportedTerminalConfig {
  sourcePath: string;
  fontFamily?: string;
  fontSize?: number;
  cursorStyle?: "bar" | "block" | "underline";
  cursorBlink?: boolean;
  backgroundOpacity?: number;
  paddingX?: number;
  paddingY?: number;
  theme?: ImportedTerminalTheme;
  summary: string[];
}

const ANSI_KEYS = [
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
] as const;

function normalizeHex(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^["']|["']$/gu, "").replace(/^0x/iu, "#");
  if (/^#[0-9a-f]{6}$/iu.test(cleaned)) return cleaned.toLowerCase();
  if (/^[0-9a-f]{6}$/iu.test(cleaned)) return `#${cleaned.toLowerCase()}`;
  if (/^#[0-9a-f]{3}$/iu.test(cleaned)) {
    const [, r, g, b] = cleaned;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return undefined;
}

function guessThemeMode(background: string | undefined): "dark" | "light" {
  const hex = normalizeHex(background);
  if (!hex) return "dark";
  const r = Number.parseInt(hex.slice(1, 3), 16);
  const g = Number.parseInt(hex.slice(3, 5), 16);
  const b = Number.parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 >= 0.55 ? "light" : "dark";
}

function slugifyThemeId(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "");
  return `custom-${base || "imported"}`;
}

export function parseGhosttyConfig(content: string, sourcePath: string): ImportedTerminalConfig {
  const colors: Record<string, string> = {};
  const result: ImportedTerminalConfig = { sourcePath, summary: [] };
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/gu, "");
    if (!val) continue;
    if (key === "font-family" && !result.fontFamily) result.fontFamily = val;
    else if (key === "font-size") {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 8 && n <= 36) result.fontSize = Math.round(n);
    } else if (key === "cursor-style") {
      if (val === "bar" || val === "block" || val === "underline") result.cursorStyle = val;
    } else if (key === "cursor-style-blink") {
      if (val === "true" || val === "false") result.cursorBlink = val === "true";
    } else if (key === "background-opacity") {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 0.2 && n <= 1) result.backgroundOpacity = Math.round(n * 20) / 20;
    } else if (key === "window-padding-x") {
      const n = Number(val.split(",")[0]);
      if (Number.isFinite(n) && n >= 0 && n <= 128) result.paddingX = Math.round(n);
    } else if (key === "window-padding-y") {
      const n = Number(val.split(",")[0]);
      if (Number.isFinite(n) && n >= 0 && n <= 128) result.paddingY = Math.round(n);
    } else if (key === "background" || key === "foreground") {
      const hex = normalizeHex(val);
      if (hex) colors[key] = hex;
    } else if (key === "cursor-color") {
      const hex = normalizeHex(val);
      if (hex) colors.cursor = hex;
    } else if (key === "selection-background") {
      const hex = normalizeHex(val);
      if (hex) colors.selectionBackground = hex;
    } else if (key === "palette") {
      const match = /^(\d{1,2})\s*=\s*(.+)$/u.exec(val);
      if (match) {
        const idx = Number(match[1]);
        const hex = normalizeHex(match[2]);
        if (idx >= 0 && idx < ANSI_KEYS.length && hex) colors[ANSI_KEYS[idx]!] = hex;
      }
    }
  }
  if (result.fontFamily) result.summary.push(`Font: ${result.fontFamily}`);
  if (result.fontSize) result.summary.push(`Size: ${result.fontSize}px`);
  if (result.cursorStyle) result.summary.push(`Cursor: ${result.cursorStyle}`);
  if (Object.keys(colors).length >= 2) {
    result.theme = { id: "custom-ghostty", name: "Ghostty Imported", mode: guessThemeMode(colors.background), colors };
    result.summary.push(`Colors: ${Object.keys(colors).length}`);
  }
  return result;
}

export function parseKittyConfig(content: string, sourcePath: string): ImportedTerminalConfig {
  const colors: Record<string, string> = {};
  const result: ImportedTerminalConfig = { sourcePath, summary: [] };
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([A-Za-z0-9_]+)\s+(.+)$/u.exec(line);
    if (!match) continue;
    const key = match[1]!.toLowerCase();
    const val = match[2]!.trim().replace(/^["']|["']$/gu, "");
    if (key === "font_family" && val !== "auto") result.fontFamily = val;
    else if (key === "font_size") {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 8 && n <= 36) result.fontSize = Math.round(n);
    } else if (key === "cursor_shape") {
      if (val === "beam") result.cursorStyle = "bar";
      else if (val === "block" || val === "underline") result.cursorStyle = val;
    } else if (key === "cursor_blink_interval") {
      const n = Number(val);
      if (Number.isFinite(n)) result.cursorBlink = n !== 0;
    } else if (key === "background_opacity") {
      const n = Number(val);
      if (Number.isFinite(n) && n >= 0.2 && n <= 1) result.backgroundOpacity = Math.round(n * 20) / 20;
    } else if (key === "window_padding_width") {
      const parts = val.split(/\s+/u).map(Number).filter(Number.isFinite);
      if (parts.length === 1) {
        result.paddingX = Math.min(128, Math.max(0, Math.round(parts[0]!)));
        result.paddingY = result.paddingX;
      } else if (parts.length >= 2) {
        result.paddingY = Math.min(128, Math.max(0, Math.round(parts[0]!)));
        result.paddingX = Math.min(128, Math.max(0, Math.round(parts[1]!)));
      }
    } else if (key === "background" || key === "foreground" || key === "cursor") {
      const hex = normalizeHex(val);
      if (hex) colors[key] = hex;
    } else if (key === "selection_background") {
      const hex = normalizeHex(val);
      if (hex) colors.selectionBackground = hex;
    } else if (/^color(\d{1,2})$/u.test(key)) {
      const idx = Number(key.slice(5));
      const hex = normalizeHex(val);
      if (idx >= 0 && idx < ANSI_KEYS.length && hex) colors[ANSI_KEYS[idx]!] = hex;
    }
  }
  if (result.fontFamily) result.summary.push(`Font: ${result.fontFamily}`);
  if (result.fontSize) result.summary.push(`Size: ${result.fontSize}px`);
  if (result.cursorStyle) result.summary.push(`Cursor: ${result.cursorStyle}`);
  if (Object.keys(colors).length >= 2) {
    result.theme = { id: "custom-kitty", name: "Kitty Imported", mode: guessThemeMode(colors.background), colors };
    result.summary.push(`Colors: ${Object.keys(colors).length}`);
  }
  return result;
}

export function parseWarpYamlTheme(content: string, fallbackName: string): ImportedTerminalTheme | undefined {
  const colors: Record<string, string> = {};
  let name = fallbackName;
  let details: "dark" | "light" | undefined;
  let section: "" | "normal" | "bright" = "";

  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.search(/\S/u);
    const colon = trimmed.indexOf(":");
    if (colon < 1) continue;
    const key = trimmed.slice(0, colon).trim().toLowerCase();
    const val = trimmed.slice(colon + 1).trim().replace(/\s+#.*$/u, "").replace(/^["']|["']$/gu, "");

    if (indent === 0) section = "";
    if (key === "normal" && !val) { section = "normal"; continue; }
    if (key === "bright" && !val) { section = "bright"; continue; }
    if (!val) continue;

    if (indent === 0) {
      if (key === "name") name = val;
      else if (key === "details" && (val === "darker" || val === "dark")) details = "dark";
      else if (key === "details" && (val === "lighter" || val === "light")) details = "light";
      else if (key === "background" || key === "foreground") {
        const hex = normalizeHex(val);
        if (hex) colors[key] = hex;
      } else if (key === "accent" || key === "cursor") {
        const hex = normalizeHex(val);
        if (hex && !colors.cursor) colors.cursor = hex;
      }
    } else if (section === "normal" || section === "bright") {
      const hex = normalizeHex(val);
      if (!hex) continue;
      const colorMap: Record<string, string> = {
        black: section === "normal" ? "black" : "brightBlack",
        red: section === "normal" ? "red" : "brightRed",
        green: section === "normal" ? "green" : "brightGreen",
        yellow: section === "normal" ? "yellow" : "brightYellow",
        blue: section === "normal" ? "blue" : "brightBlue",
        magenta: section === "normal" ? "magenta" : "brightMagenta",
        cyan: section === "normal" ? "cyan" : "brightCyan",
        white: section === "normal" ? "white" : "brightWhite",
      };
      if (colorMap[key]) colors[colorMap[key]!] = hex;
    }
  }
  if (!colors.background && !colors.foreground && Object.keys(colors).length < 2) return undefined;
  return {
    id: slugifyThemeId(name),
    name,
    mode: details ?? guessThemeMode(colors.background),
    colors,
  };
}

export async function findDefaultConfigPath(format: "ghostty" | "kitty"): Promise<string | undefined> {
  const home = homedir();
  const candidates = format === "ghostty"
    ? [
        join(home, ".config", "ghostty", "config"),
        join(home, "Library", "Application Support", "com.mitchellh.ghostty", "config"),
      ]
    : [
        join(home, ".config", "kitty", "kitty.conf"),
      ];
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return undefined;
}

export async function readWarpThemesFromDefaultDir(): Promise<ImportedTerminalTheme[]> {
  const home = homedir();
  const dirs = [
    join(home, ".warp", "themes"),
    join(home, ".local", "share", "warp-terminal", "themes"),
  ];
  const themes: ImportedTerminalTheme[] = [];
  for (const dir of dirs) {
    const entries = await readdir(dir).catch(() => [] as string[]);
    for (const entry of entries) {
      if (!/\.ya?ml$/iu.test(entry)) continue;
      try {
        const content = await readFile(join(dir, entry), "utf8");
        const parsed = parseWarpYamlTheme(content, basename(entry, extname(entry)));
        if (parsed && !themes.some((t) => t.id === parsed.id)) themes.push(parsed);
      } catch {
        // ignore unreadable theme file
      }
    }
  }
  return themes;
}

export async function listInstalledFontSuggestions(): Promise<{ ui: string[]; mono: string[] }> {
  const ui = [
    "Geist",
    "SF Pro Text",
    "Inter",
    "PingFang SC",
    "Helvetica Neue",
    "IBM Plex Sans",
    "MiSans",
    "Noto Sans SC",
  ];
  const mono = [
    "SF Mono",
    "JetBrains Mono",
    "Maple Mono",
    "Fira Code",
    "MesloLGS NF",
    "Cascadia Code",
    "Geist Mono",
    "Menlo",
    "Monaco",
    "Hack",
    "Iosevka",
    "IBM Plex Mono",
    "Source Code Pro",
  ];
  const fontDirs = [
    join(homedir(), "Library", "Fonts"),
    "/Library/Fonts",
  ];
  const extra = new Set<string>();
  for (const dir of fontDirs) {
    const files = await readdir(dir).catch(() => [] as string[]);
    for (const file of files) {
      if (!/\.(?:ttf|otf|ttc)$/iu.test(file)) continue;
      const base = basename(file, extname(file))
        .replace(/[-_](?:Regular|Bold|Italic|Medium|Light|SemiBold|Thin|Heavy|Black|Mono|NF|NerdFont).*$/iu, "")
        .replace(/([a-z])([A-Z])/gu, "$1 $2")
        .trim();
      if (base.length >= 2 && base.length <= 40) extra.add(base);
    }
  }
  const discovered = [...extra].sort((a, b) => a.localeCompare(b)).slice(0, 60);
  return {
    ui: [...new Set([...ui, ...discovered])],
    mono: [...new Set([...mono, ...discovered.filter((f) => /mono|code|fira|hack|menlo|nerd|meslo|iosevka|consol|courier/iu.test(f))])],
  };
}
