import { describe, expect, it } from "vitest";
import { builtinSkins } from "../../../shared/skins";
import { contrast } from "../skins/skin-art";
import { resolveTerminalTheme } from "./terminal-appearance";
import { applyTerminalSkin, resolveTerminalSkin } from "./terminal-skin";

describe("opt-in terminal skin", () => {
  it.each(builtinSkins)("keeps $id legible in both window appearances", (skin) => {
    for (const light of [false, true]) {
      const appearance = resolveTerminalSkin(skin, skin.tuning, light);
      expect(contrast(appearance.foreground, appearance.base)).toBeGreaterThanOrEqual(4.5);
      expect(contrast(appearance.accent, appearance.base)).toBeGreaterThanOrEqual(4.5);
      expect(appearance.base).toMatch(/^#[a-f\d]{6}$/i);
      expect(appearance.surface).toMatch(/^rgba\(\d+,\d+,\d+,0\.\d+\)$/);
    }
  });

  it("preserves every ANSI color, never mutates the fallback theme, and restores it when off", () => {
    const theme = resolveTerminalTheme("tokyo-night", "dark");
    const before = { ...theme };
    const skin = builtinSkins.find((item) => item.id === "spring")!;
    const appearance = resolveTerminalSkin(skin, skin.tuning, false);
    const themed = applyTerminalSkin(theme, appearance);
    const changed = new Set(["background", "foreground", "cursor", "cursorAccent", "selectionForeground", "selectionBackground", "selectionInactiveBackground"]);
    for (const [key, value] of Object.entries(theme)) {
      if (!changed.has(key)) expect(themed[key as keyof typeof theme]).toEqual(value);
    }
    expect(themed.background).toBe(`${appearance.base}00`);
    expect(themed.foreground).toBe(appearance.foreground);
    expect(theme).toEqual(before);
    expect(applyTerminalSkin(theme)).toBe(theme);
  });
});
