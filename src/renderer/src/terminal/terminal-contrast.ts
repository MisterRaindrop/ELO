// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
// From src/shared/terminal-themes/terminal-minimum-contrast-settings.ts and terminal-contrast-correction.ts.

export const MIN_TERMINAL_CONTRAST_RATIO = 1;
export const MAX_TERMINAL_CONTRAST_RATIO = 21;
export const LIGHT_BG_MIN_CONTRAST = 4.5;
export const DARK_BG_MIN_CONTRAST = 3;
export const TERMINAL_DEFAULT_WORD_SEPARATOR = " ()[]{}',\"`";

export function normalizeTerminalMinimumContrastRatio(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const clamped = Math.min(MAX_TERMINAL_CONTRAST_RATIO, Math.max(MIN_TERMINAL_CONTRAST_RATIO, value));
  return Math.round(clamped * 10) / 10;
}

function parseHexRgb(hex: string | undefined): [number, number, number] | undefined {
  if (!hex) return undefined;
  const cleaned = hex.trim().replace(/^#/u, "");
  if (cleaned.length === 3 || cleaned.length === 4) {
    const r = Number.parseInt(cleaned[0]! + cleaned[0]!, 16);
    const g = Number.parseInt(cleaned[1]! + cleaned[1]!, 16);
    const b = Number.parseInt(cleaned[2]! + cleaned[2]!, 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? undefined : [r, g, b];
  }
  if (cleaned.length === 6 || cleaned.length === 8) {
    const r = Number.parseInt(cleaned.slice(0, 2), 16);
    const g = Number.parseInt(cleaned.slice(2, 4), 16);
    const b = Number.parseInt(cleaned.slice(4, 6), 16);
    return Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b) ? undefined : [r, g, b];
  }
  return undefined;
}

export function isTerminalBackgroundLight(background: string | undefined, appSurface: "dark" | "light"): boolean {
  const rgb = parseHexRgb(background);
  if (!rgb) return appSurface === "light";
  const luminance = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255;
  return luminance >= 0.55;
}

export function resolveTerminalMinimumContrastRatio(
  background: string | undefined,
  appSurface: "dark" | "light",
  override?: unknown,
): number {
  const configured = normalizeTerminalMinimumContrastRatio(override);
  if (configured !== undefined) return configured;
  return isTerminalBackgroundLight(background, appSurface) ? LIGHT_BG_MIN_CONTRAST : DARK_BG_MIN_CONTRAST;
}

const OSC52_MAX_BYTES = 1024 * 1024;

/**
 * Decodes a write-only OSC 52 payload (`<selection>;<base64>`). Returns undefined for clipboard
 * queries (`?`), oversized payloads, or malformed data so TUIs can write but never read clipboard.
 */
export function parseOsc52ClipboardWrite(data: string): string | undefined {
  const separator = data.indexOf(";");
  if (separator < 0) return undefined;
  const encoded = data.slice(separator + 1).trim();
  if (!encoded || encoded === "?" || encoded.length > OSC52_MAX_BYTES * 1.4) return undefined;
  try {
    const binary = atob(encoded);
    if (binary.length > OSC52_MAX_BYTES) return undefined;
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  } catch {
    return undefined;
  }
}
