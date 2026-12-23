import { describe, expect, it } from "vitest";
import { fontHasKnownLigatures, ligaturesEnabled } from "./terminal-addons";
import { resolveTerminalFontFamily } from "./terminal-appearance";

describe("terminal ligatures", () => {
  it("knows ligature fonts by the first family only, variants included", () => {
    expect(fontHasKnownLigatures('"JetBrains Mono", monospace')).toBe(true);
    expect(fontHasKnownLigatures("JetBrainsMono NF")).toBe(true);
    expect(fontHasKnownLigatures(resolveTerminalFontFamily("maple-mono"))).toBe(true);
    expect(fontHasKnownLigatures('Menlo, "Fira Code"')).toBe(false);
    expect(fontHasKnownLigatures(resolveTerminalFontFamily("system-mono"))).toBe(false);
    expect(fontHasKnownLigatures(undefined)).toBe(false);
  });

  it("follows the font in auto, and on or off hold whatever the font", () => {
    expect(ligaturesEnabled("auto", '"Fira Code"')).toBe(true);
    expect(ligaturesEnabled("auto", "Menlo")).toBe(false);
    expect(ligaturesEnabled("on", "Menlo")).toBe(true);
    expect(ligaturesEnabled("off", '"Fira Code"')).toBe(false);
  });
});
