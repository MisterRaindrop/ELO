// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
import { normalizeTerminalMinimumContrastRatio, TERMINAL_DEFAULT_WORD_SEPARATOR } from "./terminal-contrast";

/** Moshi defaults preserve xterm's existing options and the split-pane CSS. */
export const defaultTerminalPreferences = {
  terminalDefaultShell: "",
  terminalDefaultShellArgs: undefined as string[] | undefined,
  terminalFontWeight: 400,
  terminalFontWeightBold: 700,
  terminalLineHeight: 1,
  terminalCursorStyle: "block" as "bar" | "block" | "underline",
  terminalCursorBlink: true,
  terminalCursorOpacity: 1,
  terminalPadding: 12,
  terminalPaddingX: 12,
  terminalPaddingY: 12,
  terminalBackgroundOpacity: 1,
  terminalMouseHideWhileTyping: false,
  terminalInactivePaneDim: 0.1,
  terminalDividerThickness: 3,
  terminalMinimumContrastRatio: undefined as number | undefined,
  terminalDroppedImagesPreview: true,
  terminalScrollSensitivity: 1,
  terminalFastScrollSensitivity: 5,
  terminalTuiScrollSensitivity: 1,
  terminalScrollOnInput: true,
  terminalCopyOnSelect: false,
  terminalRightClickPaste: false,
  terminalFocusFollowsMouse: false,
  terminalTrimGutter: false,
  terminalAllowOsc52Clipboard: true,
  terminalScrollback: 2_000,
  terminalWordSeparator: undefined as string | undefined,
  terminalMacOptionAsAlt: "off" as "auto" | "both" | "left" | "right" | "off",
  terminalJisYenToBackslash: false,
};
export type TerminalPreferences = typeof defaultTerminalPreferences;
export const terminalPreferenceRanges = {
  terminalFontWeight: [100, 900, 100],
  terminalFontWeightBold: [100, 900, 100],
  terminalLineHeight: [1, 3, 0.1],
  terminalCursorOpacity: [0, 1, 0.05],
  terminalPadding: [0, 32, 1],
  terminalPaddingX: [0, 128, 1],
  terminalPaddingY: [0, 128, 1],
  terminalBackgroundOpacity: [0.2, 1, 0.05],
  terminalInactivePaneDim: [0, 0.8, 0.05],
  terminalDividerThickness: [1, 32, 1],
  terminalScrollSensitivity: [0.5, 3, 0.05],
  terminalFastScrollSensitivity: [1, 10, 0.5],
  terminalTuiScrollSensitivity: [1, 10, 1],
  terminalScrollback: [1_000, 50_000, 1],
} as const;

export function normalizeTerminalPreferences(value: Partial<TerminalPreferences>): TerminalPreferences {
  const result: TerminalPreferences = { ...defaultTerminalPreferences };
  for (const key of Object.keys(terminalPreferenceRanges) as (keyof typeof terminalPreferenceRanges)[]) {
    const number = value[key];
    const [min, max, step] = terminalPreferenceRanges[key];
    if (typeof number !== "number" || !Number.isFinite(number) || number < min || number > max) continue;
    result[key] = Math.round((min + Math.round((number - min) / step) * step) * 100) / 100;
  }
  // Keep legacy single `terminalPadding` in sync when only one side was saved.
  if (typeof value.terminalPadding === "number" && value.terminalPaddingX === undefined) {
    result.terminalPaddingX = result.terminalPadding;
  }
  if (typeof value.terminalPadding === "number" && value.terminalPaddingY === undefined) {
    result.terminalPaddingY = result.terminalPadding;
  }
  for (const key of [
    "terminalCursorBlink",
    "terminalMouseHideWhileTyping",
    "terminalDroppedImagesPreview",
    "terminalScrollOnInput",
    "terminalCopyOnSelect",
    "terminalRightClickPaste",
    "terminalFocusFollowsMouse",
    "terminalTrimGutter",
    "terminalAllowOsc52Clipboard",
    "terminalJisYenToBackslash",
  ] as const) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  if (["bar", "block", "underline"].includes(value.terminalCursorStyle as string)) {
    result.terminalCursorStyle = value.terminalCursorStyle!;
  }
  if (["auto", "both", "left", "right", "off"].includes(value.terminalMacOptionAsAlt as string)) {
    result.terminalMacOptionAsAlt = value.terminalMacOptionAsAlt!;
  }
  if (typeof value.terminalDefaultShell === "string") {
    result.terminalDefaultShell = value.terminalDefaultShell.trim().slice(0, 1024);
  }
  if (Array.isArray(value.terminalDefaultShellArgs)) {
    result.terminalDefaultShellArgs = value.terminalDefaultShellArgs
      .filter((item): item is string => typeof item === "string" && item.length > 0 && item.length <= 1024)
      .slice(0, 64);
  }
  result.terminalMinimumContrastRatio = normalizeTerminalMinimumContrastRatio(value.terminalMinimumContrastRatio);
  if (typeof value.terminalWordSeparator === "string" && value.terminalWordSeparator.length > 0 && value.terminalWordSeparator !== TERMINAL_DEFAULT_WORD_SEPARATOR) {
    result.terminalWordSeparator = value.terminalWordSeparator.slice(0, 128);
  }
  return result;
}
