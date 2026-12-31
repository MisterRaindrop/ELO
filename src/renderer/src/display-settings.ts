import { defaultTerminalPreferences, normalizeTerminalPreferences, type TerminalPreferences } from "./terminal/terminal-preferences";
import type { AppearancePreference, ColorScheme } from "../../shared/contracts";
import {
  isTerminalFontId,
  isTerminalThemeId,
  terminalFontSizeRange,
  type TerminalColorOverrides,
  type TerminalCustomTheme,
  type TerminalFontId,
  type TerminalThemeId,
} from "./terminal/terminal-appearance";

export type { AppearancePreference, ColorScheme } from "../../shared/contracts";
export type TerminalGpuMode = "auto" | "on" | "off";
export type TerminalLigaturesMode = "auto" | "on" | "off";
export type AppThemeSlotMode = "built-in" | "match-terminal";
export type EditorThemeSlotMode = "same-as-app" | "github-light" | "one-light" | "solarized-light" | "one-dark" | "tokyo-night" | "dracula" | "catppuccin-mocha";
export type LeftSidebarAppearanceMode = "default" | "tinted";
export type StatusBarUsagePercentageDisplay = "used" | "remaining";

export interface StatusBarVisibilitySettings {
  claude: boolean;
  codex: boolean;
  otherAgents: boolean;
  remoteHosts: boolean;
  core: boolean;
  terminals: boolean;
  knowledge: boolean;
}

export const defaultStatusBarVisibility: StatusBarVisibilitySettings = {
  claude: true,
  codex: true,
  otherAgents: true,
  remoteHosts: true,
  core: true,
  terminals: true,
  knowledge: true,
};

export interface DisplaySettings extends TerminalPreferences {
  appearance: AppearancePreference;
  appThemeLight: AppThemeSlotMode;
  appThemeDark: AppThemeSlotMode;
  editorThemeLight: EditorThemeSlotMode;
  editorThemeDark: EditorThemeSlotMode;
  uiZoomPercent: number;
  appFontFamily: string;
  showTitlebarAppName: boolean;
  reduceVisualEffects: boolean;
  /** Opaque window (no macOS vibrancy/blur), no particle effects, tighter WebGL & parking budgets. */
  performanceMode: boolean;
  terminalTheme: TerminalThemeId;
  terminalThemeDark: string;
  terminalThemeLight: string;
  terminalUseSeparateLightTheme: boolean;
  terminalCustomThemes: TerminalCustomTheme[];
  terminalColorOverrides?: TerminalColorOverrides;
  terminalColorOverridesLight?: TerminalColorOverrides;
  claudeCodeThemeSync: boolean;
  terminalFont: TerminalFontId;
  terminalFontFamily: string;
  terminalFontSize: number;
  terminalFollowSkin: boolean;
  terminalGpu: TerminalGpuMode;
  terminalLigatures: TerminalLigaturesMode;
  terminalInlineImages: boolean;
  terminalCommandNotifySeconds: number;
  terminalBellNotify: boolean;
  sessionDoneNotify: boolean;
  agentSessionNotify: boolean;
  dockBadge: boolean;
  revealSessions: boolean;
  revealBots: boolean;
  surfaceDockingEnabled: boolean;
  trackpadSwipeNavigation: boolean;
  worktreeDrivenMode: boolean;
  confirmDeleteSession: boolean;
  confirmDeleteWorktree: boolean;
  /** Show Bots on this Mac (sidebar, settings shortcuts); turning off hides them while keeping data. */
  botsEnabled: boolean;
  leftSidebarAppearanceMode: LeftSidebarAppearanceMode;
  leftSidebarTintColor: string;
  leftSidebarTintOpacity: number;
  statusBarUsageDisplay: StatusBarUsagePercentageDisplay;
  statusBarUsageFormat: string;
  statusBarVisibility: StatusBarVisibilitySettings;
  /** Whether to render the classic full-width bottom StatusBar (off by default in v6 redesign). */
  showClassicStatusBar: boolean;
  showGitIgnoredFiles: boolean;
  /** How Bot conversations set their text: size in px, line height, and the widest a reply runs in px. */
  messageFontSize: number;
  messageLineHeight: number;
  messageWidth: number;
  /** Local user profile display name (shown in sidebar footer & account popover; customizable without sign-in). */
  profileDisplayName: string;
  /** Optional custom square avatar image data URL stored locally. */
  profileAvatarDataUrl: string;
  /** Optional monogram avatar accent hex color (empty = default warm gold). */
  profileAvatarColor: string;
}

export const PROFILE_AVATAR_COLORS = [
  { hex: "#b08d44", labelZh: "暖金", labelEn: "Warm Gold" },
  { hex: "#d97757", labelZh: "陶土橙", labelEn: "Terracotta" },
  { hex: "#4a7c59", labelZh: "松林绿", labelEn: "Pine" },
  { hex: "#3b82f6", labelZh: "晴空蓝", labelEn: "Sky Blue" },
  { hex: "#7c63c9", labelZh: "暮云紫", labelEn: "Violet" },
  { hex: "#c45c6c", labelZh: "蔷薇红", labelEn: "Rose" },
  { hex: "#2f7d87", labelZh: "静海青", labelEn: "Teal" },
  { hex: "#52525b", labelZh: "石墨灰", labelEn: "Graphite" },
] as const;

export function resolveProfileDisplayName(profileDisplayName: string | undefined, language: "zh-CN" | "en"): string {
  const custom = profileDisplayName?.trim();
  if (custom) return custom;
  return language === "zh-CN" ? "本地用户" : "Local user";
}

export const messageTextRanges = {
  fontSize: { min: 12, max: 16, step: 1 },
  lineHeight: { min: 1.4, max: 2, step: 0.05 },
  width: { min: 480, max: 1200, step: 20 },
} as const;

export const uiZoomRange = { min: 75, max: 150, step: 5 } as const;

export const DISPLAY_SETTINGS_STORAGE_KEY = "moshi-hub.display-settings";

// Both font pickers accept free-form CSS stacks. Keep their stored values usable as CSS.
export const fontPresets = {
  "google-sans": '"ELO Sans", "ELO CJK", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif',
  inter: '"Inter Variable", "Inter", "PingFang SC", -apple-system, BlinkMacSystemFont, sans-serif',
  system: '-apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif',
} as const;

export function normalizeFontFamily(value: unknown): string {
  const family = typeof value === "string" ? value.trim().slice(0, 200) : "";
  if (!family || family === "google-sans") return fontPresets["google-sans"];
  if (family === "inter" || family === "system") return fontPresets[family];
  return family;
}

export const defaultDisplaySettings: DisplaySettings = {
  ...defaultTerminalPreferences,
  appearance: "system",
  appThemeLight: "built-in",
  appThemeDark: "built-in",
  editorThemeLight: "same-as-app",
  editorThemeDark: "same-as-app",
  uiZoomPercent: 100,
  appFontFamily: fontPresets["google-sans"],
  showTitlebarAppName: true,
  reduceVisualEffects: false,
  performanceMode: false,
  terminalTheme: "follow-window",
  terminalThemeDark: "moshi-dark",
  terminalThemeLight: "moshi-light",
  terminalUseSeparateLightTheme: true,
  terminalCustomThemes: [],
  terminalColorOverrides: undefined,
  terminalColorOverridesLight: undefined,
  claudeCodeThemeSync: false,
  terminalFont: "system-mono",
  terminalFontFamily: "",
  terminalFontSize: 13,
  terminalFollowSkin: false,
  terminalGpu: "auto",
  terminalLigatures: "auto",
  terminalInlineImages: true,
  terminalCommandNotifySeconds: 10,
  terminalBellNotify: false,
  sessionDoneNotify: true,
  agentSessionNotify: true,
  dockBadge: false,
  revealSessions: true,
  revealBots: true,
  surfaceDockingEnabled: false,
  trackpadSwipeNavigation: true,
  worktreeDrivenMode: false,
  confirmDeleteSession: true,
  confirmDeleteWorktree: true,
  botsEnabled: true,
  leftSidebarAppearanceMode: "default",
  leftSidebarTintColor: "#30d158",
  leftSidebarTintOpacity: 0.12,
  statusBarUsageDisplay: "used",
  statusBarUsageFormat: "",
  statusBarVisibility: { ...defaultStatusBarVisibility },
  showClassicStatusBar: false,
  showGitIgnoredFiles: true,
  messageFontSize: 14,
  messageLineHeight: 1.58,
  messageWidth: 640,
  profileDisplayName: "",
  profileAvatarDataUrl: "",
  profileAvatarColor: "",
};

type SettingsStorage = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): SettingsStorage | undefined {
  try {
    return globalThis.window?.localStorage;
  } catch {
    return undefined;
  }
}

function isAppearancePreference(value: unknown): value is AppearancePreference {
  return value === "system" || value === "dark" || value === "light";
}

function normalizeTerminalFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return defaultDisplaySettings.terminalFontSize;
  }
  const rounded = Math.round(value);
  if (rounded < terminalFontSizeRange.min || rounded > terminalFontSizeRange.max) {
    return defaultDisplaySettings.terminalFontSize;
  }
  return rounded;
}

function inRange(value: unknown, range: { min: number; max: number; step: number }, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value === fallback) return fallback;
  const snapped = Math.round((value - range.min) / range.step) * range.step + range.min;
  const rounded = Math.round(snapped * 100) / 100;
  return rounded < range.min || rounded > range.max ? fallback : rounded;
}

function messageText(value: Partial<DisplaySettings>): Pick<DisplaySettings, "messageFontSize" | "messageLineHeight" | "messageWidth"> {
  return {
    messageFontSize: inRange(value.messageFontSize, messageTextRanges.fontSize, defaultDisplaySettings.messageFontSize),
    messageLineHeight: inRange(value.messageLineHeight, messageTextRanges.lineHeight, defaultDisplaySettings.messageLineHeight),
    messageWidth: inRange(value.messageWidth, messageTextRanges.width, defaultDisplaySettings.messageWidth),
  };
}

function normalizeCustomThemes(value: unknown): TerminalCustomTheme[] {
  if (!Array.isArray(value)) return [];
  const result: TerminalCustomTheme[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const raw = item as Partial<TerminalCustomTheme>;
    if (typeof raw.id !== "string" || !raw.id || typeof raw.name !== "string" || !raw.name) continue;
    const mode = raw.mode === "light" ? "light" : "dark";
    const colors: TerminalColorOverrides = {};
    if (raw.colors && typeof raw.colors === "object") {
      for (const [k, v] of Object.entries(raw.colors)) {
        if (typeof v === "string" && v.trim()) colors[k as keyof TerminalColorOverrides] = v.trim();
      }
    }
    result.push({ id: raw.id.slice(0, 100), name: raw.name.slice(0, 100), mode, colors });
  }
  return result.slice(0, 64);
}

function normalizeColorOverrides(value: unknown): TerminalColorOverrides | undefined {
  if (!value || typeof value !== "object") return undefined;
  const entries = Object.entries(value as Record<string, unknown>).filter(
    ([, v]) => typeof v === "string" && v.trim().length > 0 && v.trim().length <= 32,
  ) as Array<[keyof TerminalColorOverrides, string]>;
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function normalizeStatusBarVisibility(value: unknown): StatusBarVisibilitySettings {
  const input = value && typeof value === "object" ? value as Partial<StatusBarVisibilitySettings> : {};
  return {
    claude: input.claude !== false,
    codex: input.codex !== false,
    otherAgents: input.otherAgents !== false,
    remoteHosts: input.remoteHosts !== false,
    core: input.core !== false,
    terminals: input.terminals !== false,
    knowledge: input.knowledge !== false,
  };
}

export const commandNotifyChoices = [0, 5, 10, 30, 60, 300] as const;

const editorThemes = new Set<string>([
  "same-as-app", "github-light", "one-light", "solarized-light", "one-dark", "tokyo-night", "dracula", "catppuccin-mocha",
]);

function terminalRendering(value: Partial<DisplaySettings>): Pick<DisplaySettings,
  "terminalGpu" | "terminalLigatures" | "terminalInlineImages" | "terminalCommandNotifySeconds" | "terminalBellNotify" | "sessionDoneNotify" | "agentSessionNotify" | "dockBadge"> {
  return {
    sessionDoneNotify: value.sessionDoneNotify !== false,
    agentSessionNotify: value.agentSessionNotify !== false,
    dockBadge: value.dockBadge === true,
    terminalCommandNotifySeconds: (commandNotifyChoices as readonly number[]).includes(value.terminalCommandNotifySeconds as number)
      ? value.terminalCommandNotifySeconds as number : defaultDisplaySettings.terminalCommandNotifySeconds,
    terminalBellNotify: value.terminalBellNotify === true,
    terminalGpu: value.terminalGpu === "off" || value.terminalGpu === "on" ? value.terminalGpu : "auto",
    terminalLigatures: value.terminalLigatures === "on" || value.terminalLigatures === "off" ? value.terminalLigatures : "auto",
    terminalInlineImages: value.terminalInlineImages !== false,
  };
}

function normalizeDisplaySettings(parsed: Partial<DisplaySettings>): DisplaySettings {
  const customThemes = normalizeCustomThemes(parsed.terminalCustomThemes);
  const validTheme = (id: unknown, fallback: string): string =>
    typeof id === "string" && (isTerminalThemeId(id) || customThemes.some((t) => t.id === id)) ? id : fallback;
  return {
    appearance: isAppearancePreference(parsed.appearance) ? parsed.appearance : defaultDisplaySettings.appearance,
    appThemeLight: parsed.appThemeLight === "match-terminal" ? "match-terminal" : "built-in",
    appThemeDark: parsed.appThemeDark === "match-terminal" ? "match-terminal" : "built-in",
    editorThemeLight: typeof parsed.editorThemeLight === "string" && editorThemes.has(parsed.editorThemeLight)
      ? parsed.editorThemeLight as EditorThemeSlotMode : "same-as-app",
    editorThemeDark: typeof parsed.editorThemeDark === "string" && editorThemes.has(parsed.editorThemeDark)
      ? parsed.editorThemeDark as EditorThemeSlotMode : "same-as-app",
    uiZoomPercent: inRange(parsed.uiZoomPercent, uiZoomRange, defaultDisplaySettings.uiZoomPercent),
    appFontFamily: normalizeFontFamily(parsed.appFontFamily),
    showTitlebarAppName: parsed.showTitlebarAppName !== false,
    reduceVisualEffects: parsed.reduceVisualEffects === true,
    performanceMode: parsed.performanceMode === true,
    terminalTheme: validTheme(parsed.terminalTheme, defaultDisplaySettings.terminalTheme),
    terminalThemeDark: validTheme(parsed.terminalThemeDark, defaultDisplaySettings.terminalThemeDark),
    terminalThemeLight: validTheme(parsed.terminalThemeLight, defaultDisplaySettings.terminalThemeLight),
    terminalUseSeparateLightTheme: parsed.terminalUseSeparateLightTheme !== false,
    terminalCustomThemes: customThemes,
    terminalColorOverrides: normalizeColorOverrides(parsed.terminalColorOverrides),
    terminalColorOverridesLight: normalizeColorOverrides(parsed.terminalColorOverridesLight),
    claudeCodeThemeSync: parsed.claudeCodeThemeSync === true,
    terminalFont: isTerminalFontId(parsed.terminalFont) ? parsed.terminalFont : defaultDisplaySettings.terminalFont,
    terminalFontFamily: typeof parsed.terminalFontFamily === "string" ? parsed.terminalFontFamily.trim().slice(0, 200) : "",
    terminalFontSize: normalizeTerminalFontSize(parsed.terminalFontSize),
    terminalFollowSkin: parsed.terminalFollowSkin === true,
    ...terminalRendering(parsed),
    ...normalizeTerminalPreferences(parsed),
    revealSessions: parsed.revealSessions !== false,
    revealBots: parsed.revealBots !== false,
    surfaceDockingEnabled: parsed.surfaceDockingEnabled === true,
    trackpadSwipeNavigation: parsed.trackpadSwipeNavigation !== false,
    worktreeDrivenMode: parsed.worktreeDrivenMode === true,
    confirmDeleteSession: parsed.confirmDeleteSession !== false,
    confirmDeleteWorktree: parsed.confirmDeleteWorktree !== false,
    botsEnabled: parsed.botsEnabled !== false,
    leftSidebarAppearanceMode: parsed.leftSidebarAppearanceMode === "tinted" ? "tinted" : "default",
    leftSidebarTintColor: typeof parsed.leftSidebarTintColor === "string" && /^#[0-9a-f]{6}$/iu.test(parsed.leftSidebarTintColor.trim())
      ? parsed.leftSidebarTintColor.trim() : defaultDisplaySettings.leftSidebarTintColor,
    leftSidebarTintOpacity: inRange(parsed.leftSidebarTintOpacity, { min: 0, max: 0.4, step: 0.01 }, defaultDisplaySettings.leftSidebarTintOpacity),
    statusBarUsageDisplay: parsed.statusBarUsageDisplay === "remaining" ? "remaining" : "used",
    statusBarUsageFormat: typeof parsed.statusBarUsageFormat === "string" ? parsed.statusBarUsageFormat.slice(0, 300) : "",
    statusBarVisibility: normalizeStatusBarVisibility(parsed.statusBarVisibility),
    showClassicStatusBar: parsed.showClassicStatusBar === true,
    showGitIgnoredFiles: parsed.showGitIgnoredFiles !== false,
    ...messageText(parsed),
    profileDisplayName: typeof parsed.profileDisplayName === "string" ? parsed.profileDisplayName.slice(0, 64) : "",
    profileAvatarDataUrl: typeof parsed.profileAvatarDataUrl === "string"
      && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/u.test(parsed.profileAvatarDataUrl)
      && parsed.profileAvatarDataUrl.length <= 350_000
      ? parsed.profileAvatarDataUrl : "",
    profileAvatarColor: typeof parsed.profileAvatarColor === "string" && /^#[0-9a-f]{6}$/iu.test(parsed.profileAvatarColor.trim())
      ? parsed.profileAvatarColor.trim().toLowerCase() : "",
  };
}

export function loadDisplaySettings(
  storage: SettingsStorage | undefined = browserStorage(),
): DisplaySettings {
  if (!storage) return { ...defaultDisplaySettings, statusBarVisibility: { ...defaultStatusBarVisibility }, terminalCustomThemes: [] };
  try {
    const raw = storage.getItem(DISPLAY_SETTINGS_STORAGE_KEY);
    if (!raw) return { ...defaultDisplaySettings, statusBarVisibility: { ...defaultStatusBarVisibility }, terminalCustomThemes: [] };
    return normalizeDisplaySettings(JSON.parse(raw) as Partial<DisplaySettings>);
  } catch {
    return { ...defaultDisplaySettings, statusBarVisibility: { ...defaultStatusBarVisibility }, terminalCustomThemes: [] };
  }
}

export function saveDisplaySettings(
  settings: DisplaySettings,
  storage: SettingsStorage | undefined = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(DISPLAY_SETTINGS_STORAGE_KEY, JSON.stringify(normalizeDisplaySettings(settings)));
  } catch {
    // Display settings remain usable for this run when storage is unavailable.
  }
}

export function resolveColorScheme(
  preference: AppearancePreference,
  systemPrefersDark: boolean,
): ColorScheme {
  if (preference === "system") return systemPrefersDark ? "dark" : "light";
  return preference;
}
