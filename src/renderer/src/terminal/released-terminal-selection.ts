import type { IBuffer, IBufferRange, IMarker, Terminal } from "@xterm/xterm";
import { resolveCopiedWebLink } from "./WrappedWebLinkProvider";

interface MouseSelection {
  range: IBufferRange;
  matchRange: IBufferRange;
  restoredRange?: IBufferRange;
  columns: number;
  buffer: IBuffer["type"];
  marker?: IMarker;
  screenRow: number;
  anchorLine: string;
  rawText: string;
  matchText: string;
  copy: string;
}

/** xterm 5 clears even a local mouse selection when a TUI re-enables mouse reporting or
 * repaints through a buffer reset. Restore it only over the same text in the same buffer. */
export class ReleasedTerminalSelection {
  private saved?: MouseSelection;

  constructor(private readonly terminal: Terminal) {}

  clear(): void {
    this.saved?.marker?.dispose();
    this.saved = undefined;
  }

  remember(): void {
    this.clear();
    const terminal = this.terminal;
    const rawRange = terminal.getSelectionPosition();
    if (!rawRange) return;
    const rawText = terminal.getSelection();
    if (!rawText) return;
    const buffer = terminal.buffer.active;
    // xterm's select(col, row, length) maps an end at column 0 of the next line to
    // column `cols` of the previous line. Keep the original range/text for resize and
    // native-selection comparisons, and normalize only the range/text used for restore().
    const endsAtLineStart = rawRange.end.x === 0 && rawRange.end.y > rawRange.start.y &&
      (rawRange.end.y - 1 > rawRange.start.y || rawRange.start.x < terminal.cols);
    const matchRange: IBufferRange = endsAtLineStart
      ? { start: rawRange.start, end: { x: terminal.cols, y: rawRange.end.y - 1 } }
      : rawRange;
    // Only remove a trailing newline when the endpoint row itself was unwrapped and
    // therefore contributed that newline in xterm's SelectionService.selectionText.
    const endRowAddedNewline = endsAtLineStart && !buffer.getLine(rawRange.end.y)?.isWrapped;
    const matchText = endRowAddedNewline && rawText.endsWith("\n") ? rawText.slice(0, -1) : rawText;
    this.saved = {
      range: rawRange, matchRange, columns: terminal.cols, buffer: buffer.type,
      screenRow: matchRange.start.y - buffer.baseY,
      anchorLine: buffer.getLine(matchRange.start.y)?.translateToString(true, 0, terminal.cols) ?? "",
      marker: buffer.type === "normal" ? terminal.registerMarker(matchRange.start.y - buffer.baseY - buffer.cursorY) : undefined,
      rawText, matchText, copy: resolveCopiedWebLink(terminal, rawText) ?? rawText,
    };
  }

  /** Clears a remembered mouse selection once another native selection (e.g. Select All or Find) replaces it. */
  syncNativeSelection(): void {
    const saved = this.saved;
    if (!saved) return;
    const range = this.terminal.getSelectionPosition();
    if (range && !matchesSavedRange(range, saved)) this.clear();
  }

  get copyText(): string | undefined {
    const saved = this.saved;
    if (!saved || saved.buffer !== this.terminal.buffer.active.type) return;
    // An explicit Select All or a search may have supplied a different native range.
    const range = this.terminal.getSelectionPosition();
    if (range && !matchesSavedRange(range, saved)) return;
    return saved.copy;
  }

  private startRow(saved: MouseSelection): number {
    return saved.marker && !saved.marker.isDisposed ? saved.marker.line : this.terminal.buffer.active.baseY + saved.screenRow;
  }

  restore(): void {
    const saved = this.saved;
    const terminal = this.terminal;
    const buffer = terminal.buffer.active;
    if (!saved || buffer.type !== saved.buffer) return;
    const { start, end } = saved.matchRange;
    const range = terminal.getSelectionPosition();
    if (terminal.cols !== saved.columns) {
      // Let xterm reflow a selection it still recognizes. Never repaint old column
      // coordinates onto a new grid.
      if (range && terminal.getSelection() !== saved.rawText) terminal.clearSelection();
      return;
    }
    const height = end.y - start.y;
    let row = this.startRow(saved);
    if (range && !matchesSavedRange(range, saved)) { this.clear(); return; }
    if (buffer.type === "normal" && (row + height < buffer.viewportY || row >= buffer.viewportY + terminal.rows)) {
      // xterm's DOM renderer may paint an entirely offscreen selection on row zero.
      if (range) terminal.clearSelection();
      return;
    }
    // The normal buffer already tracks scrolling and trimming for an existing selection.
    // Avoid reading thousands of scrollback rows on every write.
    if (buffer.type === "normal" && range && height >= terminal.rows) return;
    if (!this.matches(saved, row)) {
      // Full-screen applications scroll by rewriting rows at fixed coordinates. Locate
      // the original line in the visible page, only when it identifies one exact range.
      let match: number | undefined;
      for (let candidate = buffer.viewportY; candidate < buffer.viewportY + terminal.rows; candidate++) {
        if (buffer.getLine(candidate)?.translateToString(true, 0, terminal.cols) !== saved.anchorLine || !this.matches(saved, candidate)) continue;
        if (match !== undefined) { match = undefined; break; }
        match = candidate;
      }
      if (match === undefined) {
        if (range) terminal.clearSelection();
        return;
      }
      row = match;
      saved.screenRow = row - buffer.baseY;
      if (buffer.type === "normal") {
        saved.marker?.dispose();
        saved.marker = terminal.registerMarker(row - buffer.baseY - buffer.cursorY);
      }
    }
    const expectedOriginal: IBufferRange = {
      start: { x: saved.range.start.x, y: row },
      end: { x: saved.range.end.x, y: row + (saved.range.end.y - saved.range.start.y) },
    };
    const expectedRestored: IBufferRange = {
      start: { x: start.x, y: row },
      end: { x: end.x, y: row + height },
    };
    if (!range || (!sameRange(range, expectedOriginal) && !sameRange(range, expectedRestored))) {
      saved.restoredRange = expectedRestored;
      terminal.select(start.x, row, height * terminal.cols + end.x - start.x);
    }
  }

  private matches(saved: MouseSelection, row: number): boolean {
    const buffer = this.terminal.buffer.active;
    const { start, end } = saved.matchRange;
    const last = row + end.y - start.y;
    if (row < 0 || last >= buffer.length) return false;
    let offset = 0;
    for (let index = row; index <= last; index++) {
      const line = buffer.getLine(index);
      if (!line) return false;
      const part = (index !== row && !line.isWrapped ? "\n" : "") +
        line.translateToString(true, index === row ? start.x : 0, index === last ? Math.min(end.x, this.terminal.cols) : this.terminal.cols).replace(/\u00a0/g, " ");
      if (!saved.matchText.startsWith(part, offset)) return false;
      offset += part.length;
    }
    return offset === saved.matchText.length;
  }
}

function sameRange(a: IBufferRange, b: IBufferRange): boolean {
  return a.start.x === b.start.x && a.start.y === b.start.y && a.end.x === b.end.x && a.end.y === b.end.y;
}

function sameShape(a: IBufferRange, b: IBufferRange): boolean {
  return a.start.x === b.start.x && a.end.x === b.end.x && a.end.y - a.start.y === b.end.y - b.start.y;
}

function matchesSavedRange(range: IBufferRange, saved: MouseSelection): boolean {
  return sameShape(range, saved.range) || (saved.restoredRange !== undefined && sameRange(range, saved.restoredRange));
}
