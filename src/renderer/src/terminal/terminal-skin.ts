import type { ITheme } from "@xterm/xterm";
import type { SkinResource, SkinTuning } from "../../../shared/skins";
import { blend, readableAccent, rgb } from "../skins/skin-art";

export interface TerminalSkinAppearance {
  base: string;
  foreground: string;
  accent: string;
  surface: string;
}

export function resolveTerminalSkin(skin: SkinResource, tuning: SkinTuning, light: boolean): TerminalSkinAppearance {
  const base = blend(skin.base, light ? "#ffffff" : "#000000", light ? .94 : .45);
  return {
    base,
    foreground: light ? "#20232a" : "#f6f4fa",
    accent: readableAccent(skin.palette[tuning.accentIndex], base, light),
    // Tint once, on the terminal shell. Tinting xterm's container and viewport
    // again would compound the opacity and hide the landscape.
    surface: `rgba(${rgb(base).join(",")},${.78 - tuning.glass * .003})`,
  };
}

export function applyTerminalSkin(theme: ITheme, skin?: TerminalSkinAppearance): ITheme {
  if (!skin) return theme;
  return {
    ...theme, // Preserve ANSI palette entries; dark cell backgrounds are handled in the DOM only.
    background: `${skin.base}00`,
    foreground: skin.foreground,
    cursor: skin.accent,
    cursorAccent: skin.base,
    selectionForeground: skin.foreground,
    selectionBackground: `${skin.accent}55`,
    selectionInactiveBackground: `${skin.accent}33`,
  };
}
