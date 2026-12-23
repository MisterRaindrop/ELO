import headless from "@xterm/headless";
import type { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";
import { captureLineCells, snapCellBoundary, terminalCellSize, textCells } from "./terminal-cells";

async function line() {
  const terminal = new headless.Terminal({ cols: 12, rows: 2, allowProposedApi: true });
  terminal.unicode.register(modernUnicodeWidths);
  terminal.unicode.activeVersion = modernUnicodeWidths.version;
  await new Promise<void>((accept) => terminal.write("甲 B", accept));
  return { terminal, line: terminal.buffer.active.getLine(0)! };
}

describe("terminal display cells", () => {
  it("distinguishes untouched blanks from wide continuations", async () => {
    const { terminal, line: row } = await line();
    expect(captureLineCells(row, 7)).toEqual(["甲", "", " ", "B", " ", " ", " "]);
    expect(captureLineCells(undefined, 2)).toEqual([" ", " "]);
    terminal.dispose();
  });
  it("snaps to either edge of a wide glyph and clamps screen edges", async () => {
    const { terminal, line: row } = await line();
    expect([0.6, 1, 1.1, 1.6, 2.4].map((position) => snapCellBoundary(row, position, 12))).toEqual([0, 0, 2, 2, 2]);
    expect(snapCellBoundary(row, -3, 12)).toBe(0);
    expect(snapCellBoundary(row, 15, 12)).toBe(12);
    terminal.dispose();
  });
  it("uses measured cell metrics even when the DOM bounds are rounded", () => {
    const terminal = { cols: 80, rows: 24, _core: { _renderService: { dimensions: { css: { cell: { width: 8.25, height: 17.5 } } } } } } as unknown as Terminal;
    expect(terminalCellSize(terminal, { width: 665, height: 430 })).toEqual({ width: 8.25, height: 17.5 });
    expect(terminalCellSize({ cols: 80, rows: 24 } as Terminal, { width: 640, height: 432 })).toEqual({ width: 8, height: 18 });
  });
  it("maps combining and emoji clusters with the active Unicode width provider", () => {
    expect(textCells("甲 e\u0301 👩‍💻B")).toEqual(["甲", "", " ", "é", " ", "👩‍💻", "", "B"]);
  });
});
