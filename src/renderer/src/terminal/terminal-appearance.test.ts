import { describe, expect, it } from "vitest";
import {
  isTerminalFontAvailable,
  isTerminalThemeId,
  resolveTerminalFontFamily,
  resolveTerminalTheme,
  terminalFontOptions,
  terminalThemeOptions,
} from "./terminal-appearance";

class TestFontFace {
  constructor(
    private readonly _family: string,
    private readonly source: string,
  ) {}

  async load(): Promise<this> {
    if (this.source.includes("MesloLGS NF")) return this;
    throw new Error("Local font not found");
  }
}

describe("terminal appearance", () => {
  it("offers only the generic fallback and commercially redistributable font choices", () => {
    expect(terminalFontOptions.map(({ id }) => id)).toEqual([
      "system-mono",
      "jetbrains-mono",
      "maple-mono",
      "meslo-nerd-font",
    ]);
  });

  it("detects installed local font names without probing the generic fallback", async () => {
    expect(await isTerminalFontAvailable("system-mono", undefined)).toBe(true);
    expect(await isTerminalFontAvailable("meslo-nerd-font", TestFontFace)).toBe(true);
    expect(await isTerminalFontAvailable("jetbrains-mono", TestFontFace)).toBe(false);
  });
  it("keeps explicit monospace and CJK fallbacks, preserving custom stacks", () => {
    for (const { id } of terminalFontOptions) {
      expect(resolveTerminalFontFamily(id)).toContain('"PingFang SC", "Hiragino Sans GB", monospace');
    }
    expect(resolveTerminalFontFamily("system-mono")).toMatch(/^"SF Mono", ui-monospace, Menlo, Monaco/u);
    expect(resolveTerminalFontFamily("system-mono", "Custom Mono")).toBe('"Custom Mono", ui-monospace, Menlo, "PingFang SC", "Hiragino Sans GB", monospace');
    expect(resolveTerminalFontFamily("system-mono", "Custom, monospace")).toBe("Custom, monospace");
  });

  it("includes the Pure Black preset with pure black background and vivid ANSI palette", () => {
    expect(isTerminalThemeId("pure-black")).toBe(true);
    expect(terminalThemeOptions.find((option) => option.id === "pure-black")).toMatchObject({
      labelZh: "纯黑",
      labelEn: "Pure Black",
      mode: "dark",
    });
    const theme = resolveTerminalTheme("pure-black", "dark");
    expect(theme).toMatchObject({
      background: "#000000",
      foreground: "#c7c7c7",
      green: "#00c200",
      blue: "#0225c7",
      yellow: "#c7c400",
      brightWhite: "#ffffff",
    });
  });

});
