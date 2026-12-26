// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// Theme palettes adapted from src/shared/terminal-themes (popular-dark-core.ts, popular-light.ts, terminal-color-overrides.ts).
import type { ITheme } from "@xterm/xterm";
import type { ColorScheme } from "../display-settings";
import { contrast, readableAccent } from "../skins/skin-art";

/** Keep the terminal's ANSI palette intact. HTML previews lack xterm's contrast adjustment. */
export function terminalPreviewColor(color: string, background: string): string {
  const hex = /^#[0-9a-f]{6}$/iu;
  if (!hex.test(color) || !hex.test(background)) return color;
  const light = contrast("#000000", background) >= contrast("#ffffff", background);
  const adjusted = readableAccent(color, background, light);
  return contrast(adjusted, background) >= 4.5 ? adjusted : light ? "#000000" : "#ffffff";
}

export const terminalThemeIds = [
  "follow-window",
  "moshi-dark",
  "moshi-light",
  "pure-black",
  "tokyo-night",
  "catppuccin-mocha",
  "solarized-dark",
  "gruvbox-dark",
  "dracula",
  "one-dark",
  "nord",
  "monokai",
  "github-dark",
  "rose-pine",
  "solarized-light",
  "one-light",
  "catppuccin-latte",
  "github-light",
  "rose-pine-dawn",
  "gruvbox-light",
  "tokyo-night-light",
  "everforest-light",
] as const;

export type BuiltinTerminalThemeId = (typeof terminalThemeIds)[number];
export type TerminalThemeId = BuiltinTerminalThemeId | (string & {});

export interface TerminalCustomTheme {
  id: string;
  name: string;
  mode: "dark" | "light";
  colors: Partial<Record<keyof TerminalColorOverrides, string>>;
}

export interface TerminalColorOverrides {
  background?: string;
  foreground?: string;
  cursor?: string;
  cursorAccent?: string;
  selectionBackground?: string;
  selectionForeground?: string;
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
}

export const terminalFontIds = [
  "system-mono",
  "jetbrains-mono",
  "maple-mono",
  "meslo-nerd-font",
] as const;

export type TerminalFontId = (typeof terminalFontIds)[number];

export const terminalFontSizeRange = {
  min: 10,
  max: 24,
  step: 1,
} as const;

export interface TerminalThemeOption {
  id: BuiltinTerminalThemeId;
  labelZh: string;
  labelEn: string;
  mode: "auto" | "dark" | "light";
  preview: readonly [string, string, string, string];
}

export interface TerminalFontOption {
  id: TerminalFontId;
  labelZh: string;
  labelEn: string;
  fontFamily: string;
  localNames?: readonly string[];
}

interface LocalFontFace {
  load(): Promise<unknown>;
}
type LocalFontFaceConstructor = new (family: string, source: string) => LocalFontFace;

const moshiDark: ITheme = {
  background: "#111113",
  foreground: "#dcdce0",
  cursor: "#30d158",
  cursorAccent: "#111113",
  selectionBackground: "#31583b88",
};

const moshiLight: ITheme = {
  background: "#fbfbfc",
  foreground: "#2a2a30",
  cursor: "#1f9d47",
  cursorAccent: "#fbfbfc",
  selectionBackground: "#a7dcb899",
  black: "#28322b",
  red: "#b4232e",
  green: "#177d42",
  yellow: "#8a6517",
  blue: "#2668b4",
  magenta: "#7a4298",
  cyan: "#18768a",
  white: "#dce3dd",
  brightBlack: "#67736b",
  brightRed: "#d33c47",
  brightGreen: "#239c55",
  brightYellow: "#a97b1c",
  brightBlue: "#3a7fce",
  brightMagenta: "#965bb1",
  brightCyan: "#238fa5",
  brightWhite: "#ffffff",
};

const terminalThemes: Record<Exclude<BuiltinTerminalThemeId, "follow-window">, ITheme> = {
  "moshi-dark": moshiDark,
  "moshi-light": moshiLight,
  "pure-black": {
    background: "#000000", foreground: "#c7c7c7", cursor: "#c7c7c7", cursorAccent: "#000000", selectionBackground: "#3b6ea599",
    black: "#000000", red: "#c91b00", green: "#00c200", yellow: "#c7c400", blue: "#0225c7", magenta: "#ca30c7", cyan: "#00c5c7", white: "#c7c7c7",
    brightBlack: "#686868", brightRed: "#ff6e67", brightGreen: "#5ffa68", brightYellow: "#fffc67", brightBlue: "#6871ff", brightMagenta: "#ff77ff", brightCyan: "#60fdff", brightWhite: "#ffffff",
  },
  "tokyo-night": {
    background: "#1a1b26", foreground: "#c0caf5", cursor: "#c0caf5", cursorAccent: "#1a1b26", selectionBackground: "#33467c99",
    black: "#15161e", red: "#f7768e", green: "#9ece6a", yellow: "#e0af68", blue: "#7aa2f7", magenta: "#bb9af7", cyan: "#7dcfff", white: "#a9b1d6",
    brightBlack: "#414868", brightRed: "#f7768e", brightGreen: "#9ece6a", brightYellow: "#e0af68", brightBlue: "#7aa2f7", brightMagenta: "#bb9af7", brightCyan: "#7dcfff", brightWhite: "#c0caf5",
  },
  "catppuccin-mocha": {
    background: "#1e1e2e", foreground: "#cdd6f4", cursor: "#f5e0dc", cursorAccent: "#1e1e2e", selectionBackground: "#585b7099",
    black: "#45475a", red: "#f38ba8", green: "#a6e3a1", yellow: "#f9e2af", blue: "#89b4fa", magenta: "#f5c2e7", cyan: "#94e2d5", white: "#bac2de",
    brightBlack: "#585b70", brightRed: "#f38ba8", brightGreen: "#a6e3a1", brightYellow: "#f9e2af", brightBlue: "#89b4fa", brightMagenta: "#f5c2e7", brightCyan: "#94e2d5", brightWhite: "#a6adc8",
  },
  "solarized-dark": {
    background: "#002b36", foreground: "#839496", cursor: "#93a1a1", cursorAccent: "#002b36", selectionBackground: "#073642",
    black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900", blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5",
    brightBlack: "#586e75", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83", brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3",
  },
  "gruvbox-dark": {
    background: "#282828", foreground: "#ebdbb2", cursor: "#ebdbb2", cursorAccent: "#282828", selectionBackground: "#504945",
    black: "#282828", red: "#cc241d", green: "#98971a", yellow: "#d79921", blue: "#458588", magenta: "#b16286", cyan: "#689d6a", white: "#a89984",
    brightBlack: "#928374", brightRed: "#fb4934", brightGreen: "#b8bb26", brightYellow: "#fabd2f", brightBlue: "#83a598", brightMagenta: "#d3869b", brightCyan: "#8ec07c", brightWhite: "#ebdbb2",
  },
  dracula: {
    background: "#282a36", foreground: "#f8f8f2", cursor: "#f8f8f2", cursorAccent: "#282a36", selectionBackground: "#44475a",
    black: "#21222c", red: "#ff5555", green: "#50fa7b", yellow: "#f1fa8c", blue: "#bd93f9", magenta: "#ff79c6", cyan: "#8be9fd", white: "#f8f8f2",
    brightBlack: "#6272a4", brightRed: "#ff6e6e", brightGreen: "#69ff94", brightYellow: "#ffffa5", brightBlue: "#d6acff", brightMagenta: "#ff92df", brightCyan: "#a4ffff", brightWhite: "#ffffff",
  },
  "one-dark": {
    background: "#282c34", foreground: "#abb2bf", cursor: "#528bff", cursorAccent: "#282c34", selectionBackground: "#3e4451",
    black: "#282c34", red: "#e06c75", green: "#98c379", yellow: "#e5c07b", blue: "#61afef", magenta: "#c678dd", cyan: "#56b6c2", white: "#abb2bf",
    brightBlack: "#5c6370", brightRed: "#e06c75", brightGreen: "#98c379", brightYellow: "#e5c07b", brightBlue: "#61afef", brightMagenta: "#c678dd", brightCyan: "#56b6c2", brightWhite: "#ffffff",
  },
  nord: {
    background: "#2e3440", foreground: "#d8dee9", cursor: "#d8dee9", cursorAccent: "#2e3440", selectionBackground: "#434c5e",
    black: "#3b4252", red: "#bf616a", green: "#a3be8c", yellow: "#ebcb8b", blue: "#81a1c1", magenta: "#b48ead", cyan: "#88c0d0", white: "#e5e9f0",
    brightBlack: "#4c566a", brightRed: "#bf616a", brightGreen: "#a3be8c", brightYellow: "#ebcb8b", brightBlue: "#81a1c1", brightMagenta: "#b48ead", brightCyan: "#8fbcbb", brightWhite: "#eceff4",
  },
  monokai: {
    background: "#272822", foreground: "#f8f8f2", cursor: "#f8f8f0", cursorAccent: "#272822", selectionBackground: "#49483e",
    black: "#272822", red: "#f92672", green: "#a6e22e", yellow: "#f4bf75", blue: "#66d9ef", magenta: "#ae81ff", cyan: "#a1efe4", white: "#f8f8f2",
    brightBlack: "#75715e", brightRed: "#f92672", brightGreen: "#a6e22e", brightYellow: "#f4bf75", brightBlue: "#66d9ef", brightMagenta: "#ae81ff", brightCyan: "#a1efe4", brightWhite: "#f9f8f5",
  },
  "github-dark": {
    background: "#0d1117", foreground: "#c9d1d9", cursor: "#58a6ff", cursorAccent: "#0d1117", selectionBackground: "#264f78",
    black: "#484f58", red: "#ff7b72", green: "#3fb950", yellow: "#d29922", blue: "#58a6ff", magenta: "#bc8cff", cyan: "#39c5cf", white: "#b1bac4",
    brightBlack: "#6e7681", brightRed: "#ffa198", brightGreen: "#56d364", brightYellow: "#e3b341", brightBlue: "#79c0ff", brightMagenta: "#d2a8ff", brightCyan: "#56d4dd", brightWhite: "#f0f6fc",
  },
  "rose-pine": {
    background: "#191724", foreground: "#e0def4", cursor: "#524f67", cursorAccent: "#e0def4", selectionBackground: "#2a283e",
    black: "#26233a", red: "#eb6f92", green: "#31748f", yellow: "#f6c177", blue: "#9ccfd8", magenta: "#c4a7e7", cyan: "#ebbcba", white: "#e0def4",
    brightBlack: "#6e6a86", brightRed: "#eb6f92", brightGreen: "#31748f", brightYellow: "#f6c177", brightBlue: "#9ccfd8", brightMagenta: "#c4a7e7", brightCyan: "#ebbcba", brightWhite: "#e0def4",
  },
  "solarized-light": {
    background: "#fdf6e3", foreground: "#657b83", cursor: "#657b83", cursorAccent: "#fdf6e3", selectionBackground: "#eee8d5",
    black: "#073642", red: "#dc322f", green: "#859900", yellow: "#b58900", blue: "#268bd2", magenta: "#d33682", cyan: "#2aa198", white: "#eee8d5",
    brightBlack: "#002b36", brightRed: "#cb4b16", brightGreen: "#586e75", brightYellow: "#657b83", brightBlue: "#839496", brightMagenta: "#6c71c4", brightCyan: "#93a1a1", brightWhite: "#fdf6e3",
  },
  "one-light": {
    background: "#fafafa", foreground: "#383a42", cursor: "#526fff", cursorAccent: "#fafafa", selectionBackground: "#e5e5e6",
    black: "#383a42", red: "#e45649", green: "#50a14f", yellow: "#c18401", blue: "#4078f2", magenta: "#a626a4", cyan: "#0184bc", white: "#a0a1a7",
    brightBlack: "#696c77", brightRed: "#e45649", brightGreen: "#50a14f", brightYellow: "#c18401", brightBlue: "#4078f2", brightMagenta: "#a626a4", brightCyan: "#0184bc", brightWhite: "#fafafa",
  },
  "catppuccin-latte": {
    background: "#eff1f5", foreground: "#4c4f69", cursor: "#dc8a78", cursorAccent: "#eff1f5", selectionBackground: "#acb0be",
    black: "#5c5f77", red: "#d20f39", green: "#40a02b", yellow: "#df8e1d", blue: "#1e66f5", magenta: "#ea76cb", cyan: "#179299", white: "#acb0be",
    brightBlack: "#6c6f85", brightRed: "#d20f39", brightGreen: "#40a02b", brightYellow: "#df8e1d", brightBlue: "#1e66f5", brightMagenta: "#ea76cb", brightCyan: "#179299", brightWhite: "#bcc0cc",
  },
  "github-light": {
    background: "#ffffff", foreground: "#24292e", cursor: "#044289", cursorAccent: "#ffffff", selectionBackground: "#c8c8fa",
    black: "#24292e", red: "#d73a49", green: "#28a745", yellow: "#dbab09", blue: "#0366d6", magenta: "#5a32a3", cyan: "#0598bc", white: "#6a737d",
    brightBlack: "#959da5", brightRed: "#cb2431", brightGreen: "#22863a", brightYellow: "#b08800", brightBlue: "#005cc5", brightMagenta: "#5a32a3", brightCyan: "#3192aa", brightWhite: "#d1d5da",
  },
  "rose-pine-dawn": {
    background: "#faf4ed", foreground: "#575279", cursor: "#9893a5", cursorAccent: "#faf4ed", selectionBackground: "#dfdad9",
    black: "#f2e9e1", red: "#b4637a", green: "#286983", yellow: "#ea9d34", blue: "#56949f", magenta: "#907aa9", cyan: "#d7827e", white: "#575279",
    brightBlack: "#9893a5", brightRed: "#b4637a", brightGreen: "#286983", brightYellow: "#ea9d34", brightBlue: "#56949f", brightMagenta: "#907aa9", brightCyan: "#d7827e", brightWhite: "#575279",
  },
  "gruvbox-light": {
    background: "#fbf1c7", foreground: "#3c3836", cursor: "#3c3836", cursorAccent: "#fbf1c7", selectionBackground: "#ebdbb2",
    black: "#fbf1c7", red: "#cc241d", green: "#98971a", yellow: "#d79921", blue: "#458588", magenta: "#b16286", cyan: "#689d6a", white: "#7c6f64",
    brightBlack: "#928374", brightRed: "#9d0006", brightGreen: "#79740e", brightYellow: "#b57614", brightBlue: "#076678", brightMagenta: "#8f3f71", brightCyan: "#427b58", brightWhite: "#3c3836",
  },
  "tokyo-night-light": {
    background: "#d5d6db", foreground: "#343b58", cursor: "#343b58", cursorAccent: "#d5d6db", selectionBackground: "#9699a3",
    black: "#0f0f14", red: "#8c4351", green: "#485e30", yellow: "#8f5e15", blue: "#34548a", magenta: "#5a4a78", cyan: "#0f4b6e", white: "#343b58",
    brightBlack: "#9699a3", brightRed: "#8c4351", brightGreen: "#485e30", brightYellow: "#8f5e15", brightBlue: "#34548a", brightMagenta: "#5a4a78", brightCyan: "#0f4b6e", brightWhite: "#343b58",
  },
  "everforest-light": {
    background: "#fdf6e3", foreground: "#5c6a72", cursor: "#5c6a72", cursorAccent: "#fdf6e3", selectionBackground: "#e6e2cc",
    black: "#5c6a72", red: "#f85552", green: "#8da101", yellow: "#dfa000", blue: "#3a94c5", magenta: "#df69ba", cyan: "#35a77c", white: "#dfd9a8",
    brightBlack: "#939f91", brightRed: "#f85552", brightGreen: "#8da101", brightYellow: "#dfa000", brightBlue: "#3a94c5", brightMagenta: "#df69ba", brightCyan: "#35a77c", brightWhite: "#fdf6e3",
  },
};

export const terminalThemeOptions: readonly TerminalThemeOption[] = [
  { id: "follow-window", labelZh: "跟随窗口", labelEn: "Follow window", mode: "auto", preview: ["#111113", "#30d158", "#fbfbfc", "#1f9d47"] },
  { id: "moshi-dark", labelZh: "ELO 深色", labelEn: "ELO Dark", mode: "dark", preview: ["#111113", "#30d158", "#dcdce0", "#31583b"] },
  { id: "pure-black", labelZh: "纯黑", labelEn: "Pure Black", mode: "dark", preview: ["#000000", "#00c200", "#c7c7c7", "#6871ff"] },
  { id: "tokyo-night", labelZh: "Tokyo Night", labelEn: "Tokyo Night", mode: "dark", preview: ["#1a1b26", "#7aa2f7", "#c0caf5", "#9ece6a"] },
  { id: "catppuccin-mocha", labelZh: "Catppuccin Mocha", labelEn: "Catppuccin Mocha", mode: "dark", preview: ["#1e1e2e", "#89b4fa", "#cdd6f4", "#a6e3a1"] },
  { id: "dracula", labelZh: "Dracula", labelEn: "Dracula", mode: "dark", preview: ["#282a36", "#bd93f9", "#f8f8f2", "#50fa7b"] },
  { id: "one-dark", labelZh: "One Dark", labelEn: "One Dark", mode: "dark", preview: ["#282c34", "#61afef", "#abb2bf", "#98c379"] },
  { id: "nord", labelZh: "Nord", labelEn: "Nord", mode: "dark", preview: ["#2e3440", "#88c0d0", "#d8dee9", "#a3be8c"] },
  { id: "monokai", labelZh: "Monokai", labelEn: "Monokai", mode: "dark", preview: ["#272822", "#f92672", "#f8f8f2", "#a6e22e"] },
  { id: "github-dark", labelZh: "GitHub Dark", labelEn: "GitHub Dark", mode: "dark", preview: ["#0d1117", "#58a6ff", "#c9d1d9", "#3fb950"] },
  { id: "rose-pine", labelZh: "Rose Pine", labelEn: "Rose Pine", mode: "dark", preview: ["#191724", "#c4a7e7", "#e0def4", "#eb6f92"] },
  { id: "solarized-dark", labelZh: "Solarized 深色", labelEn: "Solarized Dark", mode: "dark", preview: ["#002b36", "#268bd2", "#839496", "#2aa198"] },
  { id: "gruvbox-dark", labelZh: "Gruvbox 深色", labelEn: "Gruvbox Dark", mode: "dark", preview: ["#282828", "#d79921", "#ebdbb2", "#98971a"] },
  { id: "moshi-light", labelZh: "ELO 浅色", labelEn: "ELO Light", mode: "light", preview: ["#fbfbfc", "#1f9d47", "#2a2a30", "#a7dcb8"] },
  { id: "github-light", labelZh: "GitHub Light", labelEn: "GitHub Light", mode: "light", preview: ["#ffffff", "#0366d6", "#24292e", "#28a745"] },
  { id: "one-light", labelZh: "One Light", labelEn: "One Light", mode: "light", preview: ["#fafafa", "#4078f2", "#383a42", "#50a14f"] },
  { id: "catppuccin-latte", labelZh: "Catppuccin Latte", labelEn: "Catppuccin Latte", mode: "light", preview: ["#eff1f5", "#1e66f5", "#4c4f69", "#40a02b"] },
  { id: "solarized-light", labelZh: "Solarized 浅色", labelEn: "Solarized Light", mode: "light", preview: ["#fdf6e3", "#268bd2", "#657b83", "#2aa198"] },
  { id: "rose-pine-dawn", labelZh: "Rose Pine Dawn", labelEn: "Rose Pine Dawn", mode: "light", preview: ["#faf4ed", "#907aa9", "#575279", "#286983"] },
  { id: "gruvbox-light", labelZh: "Gruvbox 浅色", labelEn: "Gruvbox Light", mode: "light", preview: ["#fbf1c7", "#458588", "#3c3836", "#98971a"] },
  { id: "tokyo-night-light", labelZh: "Tokyo Night Light", labelEn: "Tokyo Night Light", mode: "light", preview: ["#d5d6db", "#34548a", "#343b58", "#485e30"] },
  { id: "everforest-light", labelZh: "Everforest Light", labelEn: "Everforest Light", mode: "light", preview: ["#fdf6e3", "#3a94c5", "#5c6a72", "#8da101"] },
];

export const terminalFontOptions: readonly TerminalFontOption[] = [
  { id: "system-mono", labelZh: "系统等宽", labelEn: "System monospace", fontFamily: '"SF Mono", ui-monospace, Menlo, Monaco, "PingFang SC", "Hiragino Sans GB", monospace' },
  { id: "jetbrains-mono", labelZh: "JetBrains Mono", labelEn: "JetBrains Mono", fontFamily: '"JetBrains Mono", ui-monospace, Menlo, "PingFang SC", "Hiragino Sans GB", monospace', localNames: ["JetBrains Mono"] },
  { id: "maple-mono", labelZh: "Maple Mono", labelEn: "Maple Mono", fontFamily: '"Maple Mono", ui-monospace, Menlo, "PingFang SC", "Hiragino Sans GB", monospace', localNames: ["Maple Mono"] },
  {
    id: "meslo-nerd-font",
    labelZh: "MesloLGS Nerd Font",
    labelEn: "MesloLGS Nerd Font",
    fontFamily: '"MesloLGS NF", "MesloLGS Nerd Font", ui-monospace, Menlo, "PingFang SC", "Hiragino Sans GB", monospace',
    localNames: ["MesloLGS NF", "MesloLGS NF Regular", "MesloLGS-NF-Regular", "MesloLGS Nerd Font"],
  },
];

export function isTerminalThemeId(value: unknown): value is BuiltinTerminalThemeId {
  return terminalThemeIds.some((id) => id === value);
}

export function isTerminalFontId(value: unknown): value is TerminalFontId {
  return terminalFontIds.some((id) => id === value);
}

export function withTerminalColorOverrides(theme: ITheme, overrides?: TerminalColorOverrides): ITheme {
  if (!overrides) return theme;
  const painted = Object.entries(overrides).filter(([, value]) => typeof value === "string" && value.trim().length > 0);
  return painted.length === 0 ? theme : { ...theme, ...Object.fromEntries(painted) };
}

export function resolveTerminalTheme(
  preference: TerminalThemeId,
  colorScheme: ColorScheme,
  options?: {
    darkTheme?: string;
    lightTheme?: string;
    useSeparateLightTheme?: boolean;
    customThemes?: readonly TerminalCustomTheme[];
    colorOverridesDark?: TerminalColorOverrides;
    colorOverridesLight?: TerminalColorOverrides;
  },
): ITheme {
  const resolveById = (id: string | undefined): ITheme | undefined => {
    if (!id || id === "follow-window") return undefined;
    if (id in terminalThemes) return terminalThemes[id as Exclude<BuiltinTerminalThemeId, "follow-window">];
    const custom = options?.customThemes?.find((theme) => theme.id === id);
    if (custom) {
      const base = custom.mode === "light" ? moshiLight : moshiDark;
      return withTerminalColorOverrides(base, custom.colors);
    }
    return undefined;
  };

  let base: ITheme;
  if (preference === "follow-window") {
    const slotThemeId = colorScheme === "light" && options?.useSeparateLightTheme !== false
      ? options?.lightTheme
      : options?.darkTheme;
    base = resolveById(slotThemeId) ?? (colorScheme === "dark" ? moshiDark : moshiLight);
  } else {
    base = resolveById(preference) ?? (colorScheme === "dark" ? moshiDark : moshiLight);
  }
  const overrides = colorScheme === "light" && options?.useSeparateLightTheme !== false
    ? options?.colorOverridesLight
    : options?.colorOverridesDark;
  return withTerminalColorOverrides(base, overrides);
}

export function resolveTerminalFontFamily(preference: TerminalFontId, customFamily?: string): string {
  const trimmed = customFamily?.trim();
  if (trimmed) {
    return trimmed.includes(",") ? trimmed : `${JSON.stringify(trimmed)}, ui-monospace, Menlo, "PingFang SC", "Hiragino Sans GB", monospace`;
  }
  return terminalFontOptions.find((option) => option.id === preference)?.fontFamily
    ?? terminalFontOptions[0].fontFamily;
}

export async function isTerminalFontAvailable(
  preference: TerminalFontId,
  FontFaceClass: LocalFontFaceConstructor | undefined = globalThis.FontFace,
): Promise<boolean | undefined> {
  const option = terminalFontOptions.find((candidate) => candidate.id === preference);
  if (!option?.localNames) return true;
  if (!FontFaceClass) return undefined;

  for (const [index, localName] of option.localNames.entries()) {
    try {
      const probe = new FontFaceClass(
        `moshi-hub-font-probe-${preference}-${index}`,
        `local(${JSON.stringify(localName)})`,
      );
      await probe.load();
      return true;
    } catch {
      // Try next local family name.
    }
  }
  return false;
}
