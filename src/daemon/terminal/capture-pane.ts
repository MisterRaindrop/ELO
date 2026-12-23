// Screen capture in the shape of `tmux capture-pane -p -J [-e] [-S -N]`, read from the daemon's
// headless xterm. Moshi's screen readers (AgentTerminal.ts: prompts, menus, the dim placeholder
// in pendingInput) were tuned against tmux's output, so this follows tmux 3.6 grid.c /
// cmd-capture-pane.c rather than the serialize addon:
// - one output line per logical line: a row that wraps into the next is joined to it (-J);
// - a row ends at its last written cell; empty rows are kept as empty lines;
// - -S -N starts N rows above the top of the screen; the screen's rows are always included;
// - -e adds SGR only, computed against the previous cell (carried across lines) the way
//   grid_string_cells_code does: removing any attribute emits 0 first, then new attributes,
//   then a colour that changed (default colours only when they changed without a reset).
import type { IBufferCell, IBufferLine, Terminal } from '../emulation/xterm'

export type CaptureOptions = {
  /** Rows of scrollback above the screen to include, like `-S -N`. 0 or absent: screen only. */
  historyLines?: number
  /** Include SGR escapes, like `-e`. */
  escapes?: boolean
}

type Pen = {
  attrs: number
  fg: string
  bg: string
}

// Attribute bits in tmux's grid_string_cells_code order, with their SGR codes.
const ATTRIBUTES: readonly { bit: number; code: number; read: (cell: IBufferCell) => boolean }[] = [
  { bit: 1 << 0, code: 1, read: (cell) => cell.isBold() !== 0 },
  { bit: 1 << 1, code: 2, read: (cell) => cell.isDim() !== 0 },
  { bit: 1 << 2, code: 3, read: (cell) => cell.isItalic() !== 0 },
  { bit: 1 << 3, code: 4, read: (cell) => cell.isUnderline() !== 0 },
  { bit: 1 << 4, code: 5, read: (cell) => cell.isBlink() !== 0 },
  { bit: 1 << 5, code: 7, read: (cell) => cell.isInverse() !== 0 },
  { bit: 1 << 6, code: 8, read: (cell) => cell.isInvisible() !== 0 },
  { bit: 1 << 7, code: 9, read: (cell) => cell.isStrikethrough() !== 0 },
  { bit: 1 << 8, code: 53, read: (cell) => cell.isOverline() !== 0 }
]

const DEFAULT_PEN: Pen = { attrs: 0, fg: '39', bg: '49' }

function colourCode(cell: IBufferCell, layer: 'fg' | 'bg'): string {
  const base = layer === 'fg' ? 30 : 40
  if (layer === 'fg' ? cell.isFgDefault() : cell.isBgDefault()) {
    return String(base + 9)
  }
  const value = layer === 'fg' ? cell.getFgColor() : cell.getBgColor()
  if (layer === 'fg' ? cell.isFgRGB() : cell.isBgRGB()) {
    return `${base + 8};2;${(value >> 16) & 0xff};${(value >> 8) & 0xff};${value & 0xff}`
  }
  // xterm keeps how the colour was chosen: 30–37 / 90–97 are the 16-colour mode, 38;5;n the
  // 256-colour mode, the same split tmux keeps (COLOUR_FLAG_256).
  const mode = layer === 'fg' ? cell.getFgColorMode() : cell.getBgColorMode()
  const isP16 = mode === 0x1000000
  if (isP16 && value < 8) {
    return String(base + value)
  }
  if (isP16 && value < 16) {
    return String(base + 60 + value - 8)
  }
  return `${base + 8};5;${value}`
}

function penOf(cell: IBufferCell): Pen {
  let attrs = 0
  for (const attribute of ATTRIBUTES) {
    if (attribute.read(cell)) {
      attrs |= attribute.bit
    }
  }
  return { attrs, fg: colourCode(cell, 'fg'), bg: colourCode(cell, 'bg') }
}

function sgrBetween(last: Pen, next: Pen): string {
  const codes: number[] = []
  let lastAttrs = last.attrs
  if ((~next.attrs & lastAttrs) !== 0) {
    codes.push(0)
    lastAttrs = 0
  }
  for (const attribute of ATTRIBUTES) {
    if (next.attrs & attribute.bit && !(lastAttrs & attribute.bit)) {
      codes.push(attribute.code)
    }
  }
  const reset = codes.length > 0 && codes[0] === 0
  let out = codes.length > 0 ? `\x1b[${codes.join(';')}m` : ''
  // After a reset the terminal is back on default colours, so only a non-default colour is said.
  if (reset ? next.fg !== DEFAULT_PEN.fg : next.fg !== last.fg) {
    out += `\x1b[${next.fg}m`
  }
  if (reset ? next.bg !== DEFAULT_PEN.bg : next.bg !== last.bg) {
    out += `\x1b[${next.bg}m`
  }
  return out
}

/** Columns up to and including the last written cell (tmux's cellused). */
function usedWidth(line: IBufferLine, cols: number, cell: IBufferCell): number {
  for (let col = Math.min(cols, line.length) - 1; col >= 0; col -= 1) {
    const current = line.getCell(col, cell)
    if (current && (current.getChars() !== '' || current.getWidth() === 0)) {
      // A trailing wide character's spacer cell counts with it.
      return current.getWidth() === 0 ? col + 1 : col + Math.max(1, current.getWidth())
    }
  }
  return 0
}

export function capturePane(terminal: Terminal, options: CaptureOptions = {}): string {
  const buffer = terminal.buffer.active
  const cols = terminal.cols
  const screenTop = buffer.baseY
  const historyLines = Math.max(0, Math.floor(options.historyLines ?? 0))
  const first = Math.max(0, screenTop - historyLines)
  const last = Math.min(buffer.length, screenTop + terminal.rows) - 1
  const cell = buffer.getNullCell()
  let pen: Pen = DEFAULT_PEN
  let out = ''
  for (let row = first; row <= last; row += 1) {
    const line = buffer.getLine(row)
    const wrapsIntoNext = row < last && buffer.getLine(row + 1)?.isWrapped === true
    if (line) {
      // A row that wraps was filled to its end, so every column belongs to the logical line.
      const width = wrapsIntoNext ? Math.min(cols, line.length) : usedWidth(line, cols, cell)
      for (let col = 0; col < width; col += 1) {
        const current = line.getCell(col, cell)
        if (!current || current.getWidth() === 0) {
          continue
        }
        if (options.escapes) {
          const next = penOf(current)
          out += sgrBetween(pen, next)
          pen = next
        }
        out += current.getChars() || ' '
      }
    }
    if (!wrapsIntoNext) {
      out += '\n'
    }
  }
  return out
}
