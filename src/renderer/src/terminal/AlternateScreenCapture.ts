import type { IDisposable, Terminal } from "@xterm/xterm";
import type { ScreenHistory } from "./ScreenHistory";

// xterm 5.5 emits these parser ranges *before* onWriteParsed. onRender is too late:
// it can combine multiple pages, or never run in a hidden pane.
type DirtyRowsTerminal = Terminal & {
  _core?: {
    _inputHandler?: {
      onRequestRefreshRows?(listener: (start: number, end: number) => void): IDisposable;
    };
  };
};

/** Keep one text row per visible alternate-buffer row. Never debounce page boundaries. */
export class AlternateScreenCapture {
  private readonly changes?: IDisposable;
  private readonly switches?: IDisposable;
  private readonly dirty = new Set<number>();
  private rows: string[] = [];
  private cols = 0;
  private history?: ScreenHistory;

  constructor(private readonly terminal: DirtyRowsTerminal) {
    this.changes = terminal._core?._inputHandler?.onRequestRefreshRows?.((start, end) => {
      if (!this.history) return;
      for (let row = Math.max(0, start); row <= Math.min(end, terminal.rows - 1); row++) this.dirty.add(row);
    });
    this.switches = terminal.buffer.onBufferChange?.(() => this.invalidate());
  }

  invalidate(): void {
    this.history = undefined;
    this.dirty.clear();
  }

  capture(history: ScreenHistory, anchorRow?: number, force = false): number {
    const { buffer: { active }, cols, rows } = this.terminal;
    const full = force || !this.changes || this.history !== history || this.cols !== cols || this.rows.length !== rows;
    let changed = this.history !== history;
    const read = (row: number): void => {
      const text = active.getLine(active.viewportY + row)?.translateToString(true, 0, cols).trimEnd() ?? "";
      if (text === this.rows[row]) return;
      changed = true;
      this.rows[row] = text;
    };
    if (full) {
      changed ||= rows !== this.rows.length;
      this.rows.length = rows;
      for (let row = 0; row < rows; row++) read(row);
    } else {
      for (const row of this.dirty) read(row);
    }
    this.history = history;
    this.cols = cols;
    this.dirty.clear();
    return changed ? history.recordTrimmed(this.rows, undefined, anchorRow, full) : 0;
  }

  dispose(): void {
    this.changes?.dispose();
    this.switches?.dispose();
  }
}
