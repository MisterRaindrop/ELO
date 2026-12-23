import type { IBufferCell, IBufferLine, Terminal } from "@xterm/xterm";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";

/** One entry per display cell; only a wide glyph's continuation is empty. */
export function textCells(text: string): string[] {
  const cells: string[] = [];
  let preceding = 0;
  let start = 0;
  for (const character of text) {
    const properties = modernUnicodeWidths.charProperties(character.codePointAt(0)!, preceding);
    const width = (properties >> 1) & 3;
    if (properties & 1) {
      cells[start] += character;
      cells.length = start + width;
      for (let column = start + 1; column < cells.length; column += 1) cells[column] = "";
    } else if (width > 0) {
      start = cells.length;
      cells.push(character);
      if (width === 2) cells.push("");
    }
    preceding = properties;
  }
  return cells;
}

export function captureLineCells(line: IBufferLine | undefined, columns: number): string[] {
  const cells: string[] = [];
  let reusable: IBufferCell | undefined;
  for (let column = 0; column < columns; column += 1) {
    reusable = line?.getCell(column, reusable);
    cells.push(!reusable ? " " : reusable.getWidth() === 0 ? "" : reusable.getChars() || " ");
  }
  return cells;
}

export function snapCellBoundary(line: IBufferLine | undefined, position: number, columns: number, edge: "nearest" | "start" | "end" = "nearest"): number {
  const column = Math.max(0, Math.min(columns, Math.round(position)));
  if (column === columns || line?.getCell(column)?.getWidth() !== 0) return column;
  return edge === "end" || (edge === "nearest" && position > column) ? column + 1 : column - 1;
}

export function terminalCellSize(terminal: Terminal, bounds: { width: number; height: number }): { width: number; height: number } {
  const measured = (terminal as Terminal & {
    _core?: { _renderService?: { dimensions?: { css?: { cell?: { width: number; height: number } } } } };
  })._core?._renderService?.dimensions?.css?.cell;
  return {
    width: measured && Number.isFinite(measured.width) && measured.width > 0 ? measured.width : bounds.width / terminal.cols,
    height: measured && Number.isFinite(measured.height) && measured.height > 0 ? measured.height : bounds.height / terminal.rows,
  };
}
