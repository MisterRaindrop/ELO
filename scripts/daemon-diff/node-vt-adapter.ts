// This process runs the daemon's actual headless emulator, scanners and history reader/writer.
import { mkdir } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { StringDecoder } from 'node:string_decoder'
import { HeadlessEmulator } from '../../src/daemon/emulation/headless-emulator'
import type { IBuffer, IBufferCell } from '../../src/daemon/emulation/xterm'
import { HistoryReader } from '../../src/daemon/history/history-reader'
import { TerminalHistorySessionWriter } from '../../src/daemon/history/terminal-history-session-writer'
import { readTerminalHistoryCheckpoint } from '../../src/daemon/history/terminal-history-checkpoint-reader'
import { replayTerminalSnapshot } from '../../src/daemon/history/terminal-checkpoint-serializer'
import { type SessionMeta } from '../../src/daemon/history/terminal-history-metadata'
import type { TerminalSnapshot } from '../../src/daemon/protocol/terminal-snapshot'
import type { PendingOutputRecord } from '../../src/daemon/protocol/daemon-protocol'
import { ShellMarks } from '../../src/daemon/terminal/shell-marks'
import { createProgramStatusOscScanner } from '../../src/shared/program-status/osc-scanner'
import { ProgramStatusFeed } from '../../src/shared/program-status/state'
import type { ProgramStatusReport } from '../../src/shared/program-status/protocol'

type Snapshot = TerminalSnapshot & { pendingUtf8Base64?: string }
type Operation =
  | { op: 'feed'; bytesBase64: string }
  | { op: 'resize'; cols: number; rows: number }
  | { op: 'attach'; clientId: string }
  | { op: 'checkpoint'; dir?: string }
  | { op: 'restoreFromDisk'; dir: string }
  | { op: 'exportSnapshot' }
  | { op: 'restoreSnapshot'; snapshot: Snapshot }
  | { op: 'clear' }

type Events = {
  clipboard: { selection: string; data: string }[]
  shellMarks: string[]
  programStatus: ProgramStatusReport[]
  replies: string[]
}

function emptyEvents(): Events {
  return { clipboard: [], shellMarks: [], programStatus: [], replies: [] }
}

type CoreBuffer = { savedX: number; savedY: number }
type PrivateCore = {
  _bufferService: { buffers: { _normal: CoreBuffer; _alt: CoreBuffer } }
  coreService: { decPrivateModes: { wraparound: boolean } }
}

class ReferenceSession {
  private emulator = new HeadlessEmulator({ cols: 80, rows: 24 })
  private decoder = new StringDecoder('utf8')
  private marks = new ShellMarks()
  private scanStatus = createProgramStatusOscScanner()
  private status = new ProgramStatusFeed((reply) => this.events?.replies.push(reply), () => 0)
  private events?: Events
  private journal?: TerminalHistorySessionWriter
  private seq = 0

  constructor() {
    this.bindClipboard()
  }

  private bindClipboard(): void {
    this.emulator.xterm.parser.registerOscHandler(52, (payload) => {
      const split = payload.indexOf(';')
      if (this.events && split >= 0) {
        this.events.clipboard.push({ selection: payload.slice(0, split), data: payload.slice(split + 1) })
      }
      // Consume both reads and writes. The headless adapter has no system clipboard.
      return true
    })
  }

  private pendingUtf8(): string {
    const { lastNeed, lastTotal, lastChar } = this.decoder as StringDecoder & {
      lastNeed: number
      lastTotal: number
      lastChar: Buffer
    }
    return lastNeed ? lastChar.subarray(0, lastTotal - lastNeed).toString('base64') : ''
  }

  private snapshot(): Snapshot {
    const pending = this.pendingUtf8()
    return {
      ...this.emulator.getSnapshot(),
      ...(pending ? { pendingUtf8Base64: pending } : {})
    }
  }

  private state() {
    const terminal = this.emulator.xterm
    const core = (terminal as unknown as { _core: PrivateCore })._core
    const { _normal, _alt } = core._bufferService.buffers
    const snapshot = this.emulator.getSnapshot()
    return {
      cols: terminal.cols,
      rows: terminal.rows,
      normal: screen(terminal.buffer.normal, _normal, terminal.cols, terminal.rows),
      alternate: snapshot.modes.alternateScreen
        ? screen(terminal.buffer.alternate, _alt, terminal.cols, terminal.rows)
        : null,
      modes: snapshot.modes,
      wraparound: core.coreService.decPrivateModes.wraparound,
      cwd: snapshot.cwd,
      lastTitle: snapshot.lastTitle ?? null,
      pendingEscapeTailAnsi: snapshot.pendingEscapeTailAnsi ?? '',
      pendingUtf8Base64: this.pendingUtf8(),
      oscLinks: (snapshot.oscLinks ?? []).slice().sort(compareLinks)
    }
  }

  private async append(record: PendingOutputRecord): Promise<void> {
    if (this.journal) {
      const result = await this.journal.appendIncrements(++this.seq, [record])
      if (result !== 'ok') throw new Error('Node OCKL log requires checkpoint')
    }
  }

  private async restore(snapshot: Snapshot): Promise<void> {
    const restored = await replayTerminalSnapshot(snapshot, { scrollbackRows: 10_000 })
    restored.setRestoredOscLinks(snapshot.oscLinks)
    this.emulator.dispose()
    this.emulator = restored
    this.decoder = new StringDecoder('utf8')
    if (snapshot.pendingUtf8Base64) {
      const decoded = this.decoder.write(Buffer.from(snapshot.pendingUtf8Base64, 'base64'))
      if (decoded !== '') throw new Error('invalid pending UTF-8 prefix')
    }
    this.marks = new ShellMarks()
    this.scanStatus = createProgramStatusOscScanner()
    this.status.end()
    this.status = new ProgramStatusFeed((reply) => this.events?.replies.push(reply), () => 0)
    this.journal = undefined
    this.bindClipboard()
  }

  async step(operation: Operation) {
    switch (operation.op) {
      case 'feed': {
        const text = this.decoder.write(Buffer.from(operation.bytesBase64, 'base64'))
        const events = emptyEvents()
        this.events = events
        try {
          events.shellMarks = this.marks.scan(text, 0, 0)
          for (const event of this.scanStatus(text)) {
            if (event.type === 'report') events.programStatus.push(event.report)
          }
          this.status.process(text)
          await this.emulator.write(text)
          if (text) await this.append({ kind: 'output', data: text })
          return { events }
        } finally {
          this.events = undefined
        }
      }
      case 'resize':
        this.emulator.resize(operation.cols, operation.rows)
        await this.append({ kind: 'resize', cols: operation.cols, rows: operation.rows })
        return {}
      case 'clear':
        this.emulator.clearScrollback()
        await this.append({ kind: 'clear' })
        return {}
      case 'attach':
        return { clientId: operation.clientId, state: this.state() }
      case 'exportSnapshot':
        return { snapshot: this.snapshot(), state: this.state() }
      case 'checkpoint': {
        const snapshot = this.snapshot()
        const dir = operation.dir ?? this.journal?.dir
        if (dir) {
          await mkdir(dir, { recursive: true, mode: 0o700 })
          const journal = new TerminalHistorySessionWriter(dir, false)
          const result = await journal.checkpoint(snapshot)
          if (result.result !== 'committed') throw result.error
          this.journal = journal
          this.seq = 0
        }
        return { snapshot, state: this.state() }
      }
      case 'restoreSnapshot':
        await this.restore(operation.snapshot)
        return { state: this.state() }
      case 'restoreFromDisk': {
        const events = emptyEvents()
        this.events = events
        try {
          const sessionId = decodeURIComponent(basename(operation.dir))
          const reader = new HistoryReader(dirname(operation.dir))
          const read = await readTerminalHistoryCheckpoint(join(operation.dir, 'checkpoint.json'))
          const dimensions = read.status === 'readable' ? read.checkpoint : this.state()
          const restored = await reader.readColdRestore(sessionId, meta(dimensions.cols, dimensions.rows))
          if (!restored) throw new Error('no recoverable Node history')
          await this.restore(restored.snapshot)
          return {
            partial: restored.partial,
            state: this.state(),
            events: Object.values(events).some((items) => items.length > 0) ? [events] : []
          }
        } finally {
          this.events = undefined
        }
      }
      default:
        throw new Error(`unknown operation ${JSON.stringify(operation)}`)
    }
  }
}

function meta(cols: number, rows: number): SessionMeta {
  return {
    cwd: '', cols, rows, startedAt: new Date(0).toISOString(), endedAt: null, exitCode: null,
    name: 'WP-11 fixture', ownerPid: process.pid, ownerNonce: 'vt-diff'
  }
}

function color(cell: IBufferCell, fg: boolean): number | number[] | null {
  const mode = fg ? cell.getFgColorMode() : cell.getBgColorMode()
  const value = fg ? cell.getFgColor() : cell.getBgColor()
  if (mode === 0) return null
  if (mode === 0x3000000) return [(value >>> 16) & 255, (value >>> 8) & 255, value & 255]
  return value
}

function screen(buffer: IBuffer, saved: CoreBuffer, cols: number, rows: number) {
  const scratch = buffer.getNullCell()
  return {
    cursor: [buffer.cursorX, buffer.cursorY],
    savedCursor: [
      Math.max(0, Math.min(saved.savedX, cols - 1)),
      Math.max(0, Math.min(saved.savedY - buffer.baseY, rows - 1))
    ],
    lines: Array.from({ length: buffer.length }, (_, row) => {
      const line = buffer.getLine(row)
      return {
        wrapped: line?.isWrapped ?? false,
        cells: Array.from({ length: cols }, (_, col) => {
          const cell = line?.getCell(col, scratch)
          if (!cell) return { text: '', width: 1, fg: null, bg: null, attrs: 0 }
          const chars = cell.getChars()
          const blank = chars === '' || chars === ' ' || chars === '\t'
          // Same visible blank policy as serialize-grid-cell-descriptors.ts.
          const attrs =
            (cell.isInverse() ? 8 : 0) |
            (chars !== '' && cell.isUnderline() ? 4 : 0) |
            (chars !== '' && cell.isStrikethrough() ? 64 : 0) |
            (blank ? 0 :
              (cell.isBold() ? 1 : 0) | (cell.isItalic() ? 2 : 0) |
              (cell.isDim() ? 16 : 0) | (cell.isInvisible() ? 32 : 0))
          return {
            text: blank ? '' : chars,
            width: cell.getWidth(),
            fg: blank && !cell.isInverse() ? null : color(cell, true),
            bg: color(cell, false),
            attrs
          }
        })
      }
    })
  }
}

function compareLinks(
  a: { row: number; startCol: number; endCol: number; uri: string },
  b: { row: number; startCol: number; endCol: number; uri: string }
): number {
  return a.row - b.row || a.startCol - b.startCol || a.endCol - b.endCol || a.uri.localeCompare(b.uri)
}

async function main(): Promise<void> {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const session = new ReferenceSession()
  for await (const line of input) {
    const result = await session.step(JSON.parse(line))
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(JSON.stringify(result) + '\n', (error) => error ? reject(error) : resolve())
    })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exitCode = 1
  process.stdin.destroy()
})
