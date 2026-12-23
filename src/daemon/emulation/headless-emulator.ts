/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/emulation/headless-emulator.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi changes: no ConPTY resize model, DA1 / view-attribute responders or composer cursor context
 * (Windows and Orca UI only); character widths come from Moshi's own table so the daemon measures
 * emoji exactly as the front end draws them, instead of Orca's Unicode11 provider; a few read-only
 * accessors for screen capture and key encoding.
 */
import { SerializeAddon, Terminal } from './xterm'
import { modernUnicodeWidths } from '../../shared/unicode-widths'
import {
  readSavedCursorRegister,
  serializeWithAbsoluteCursor
} from './terminal-serialize-absolute-cursor'
import { advancePartialEscapeTail } from './terminal-partial-escape-tail'
import {
  applyRestoredOscLinksToBuffer,
  collectHeadlessOscLinkRanges
} from './headless-osc-link-ranges'
import { readTerminalModes, trackModifyOtherKeys } from './headless-emulator-modes'
import { buildRehydrateSequences } from './terminal-mode-rehydrate-sequences'
import { TerminalOscCwdTitleScanner } from './terminal-osc-cwd-title-scanner'
import { buildFrameRestoreSnapshotFields } from './terminal-frame-restore-sequences'
import { splitTerminalSnapshotAnsi } from './terminal-snapshot-ansi-buffers'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'
import type { TerminalModes } from '../protocol/terminal-modes'
import {
  isValidTerminalOscLinkRange,
  type TerminalOscLinkRange
} from './terminal-osc-link-ranges'

/** Orca's DESKTOP_TERMINAL_SCROLLBACK_ROWS_DEFAULT is 5000; Moshi's views keep 10000 rows. */
export const DAEMON_SCROLLBACK_ROWS_DEFAULT = 10_000

export type HeadlessEmulatorOptions = {
  cols: number
  rows: number
  scrollback?: number
}

type TerminalWithSynchronousWrite = {
  _core?: {
    writeSync?: (data: string) => void
  }
}

export class HeadlessEmulator {
  protected terminal: Terminal
  protected serializer: SerializeAddon
  private oscText: TerminalOscCwdTitleScanner
  private restoredOscLinks: TerminalOscLinkRange[] = []
  private restoredOscLinksBufferType: 'normal' | 'alternate' = 'normal'
  private disposed = false
  // serialize() omits parser state, so preserve an incomplete escape for the next live chunk.
  private partialEscapeTail = ''

  constructor(opts: HeadlessEmulatorOptions) {
    this.oscText = new TerminalOscCwdTitleScanner()
    this.terminal = new Terminal({
      cols: opts.cols,
      rows: opts.rows,
      scrollback: opts.scrollback ?? DAEMON_SCROLLBACK_ROWS_DEFAULT,
      allowProposedApi: true,
      logLevel: 'off',
      vtExtensions: { kittyKeyboard: true }
    })

    this.serializer = new SerializeAddon()
    this.terminal.loadAddon(this.serializer as never)
    trackModifyOtherKeys(this.terminal)

    // Match renderer cell widths to prevent shifted snapshot rows.
    this.terminal.unicode.register(modernUnicodeWidths)
    this.terminal.unicode.activeVersion = modernUnicodeWidths.version
  }

  /** Restore kitty flags without allowing query replies. */
  applyKittyKeyboardFlags(flags: number): Promise<void> {
    if (!Number.isInteger(flags) || flags <= 0) {
      return Promise.resolve()
    }
    return this.write(`\x1b[=${flags};1u`)
  }

  write(data: string): Promise<void> {
    if (this.disposed) {
      return Promise.resolve()
    }
    if (this.tryWriteSync(data)) {
      return Promise.resolve()
    }
    this.oscText.scan(data)
    return new Promise<void>((resolve) => {
      this.terminal.write(data, () => {
        this.partialEscapeTail = advancePartialEscapeTail(this.partialEscapeTail, data)
        resolve()
      })
    })
  }

  /** Apply cold-restore bytes before snapshotting; return false if the private sync API is unavailable. */
  writeSync(data: string): boolean {
    if (this.disposed) {
      return false
    }
    return this.tryWriteSync(data)
  }

  private tryWriteSync(data: string): boolean {
    const core = (this.terminal as unknown as TerminalWithSynchronousWrite)._core
    const writeSync = core?.writeSync
    if (typeof writeSync !== 'function') {
      return false
    }
    this.oscText.scan(data)
    // Queued PTY writes could leave a snapshot with half-cleared TUI rows.
    writeSync.call(core, data)
    this.partialEscapeTail = advancePartialEscapeTail(this.partialEscapeTail, data)
    return true
  }

  resize(cols: number, rows: number): void {
    // Preserve row-indexed restored links on same-size resizes; only real resizes invalidate them.
    if (this.disposed || (this.terminal.cols === cols && this.terminal.rows === rows)) {
      return
    }
    this.restoredOscLinks = []
    this.terminal.resize(cols, rows)
  }

  // Report applied dimensions so the renderer can detect a dropped resize.
  getAppliedSize(): { cols: number; rows: number } {
    return { cols: this.terminal.cols, rows: this.terminal.rows }
  }

  getSnapshot(opts: { scrollbackRows?: number } = {}): TerminalSnapshot {
    const modes = this.getModes()
    // Absolute cursor restore avoids wrap-pending drift; carry the saved register for DECRC.
    const serializedAnsi = serializeWithAbsoluteCursor(
      this.serializer,
      this.terminal,
      { scrollback: opts.scrollbackRows },
      readSavedCursorRegister(this.terminal)
    )
    const { snapshotAnsi, scrollbackAnsi } = splitTerminalSnapshotAnsi(serializedAnsi, modes)
    const snapshot: TerminalSnapshot = {
      snapshotAnsi,
      scrollbackAnsi,
      oscLinks: collectHeadlessOscLinkRanges(
        this.terminal,
        opts.scrollbackRows,
        this.terminal.buffer.active.type === this.restoredOscLinksBufferType
          ? this.restoredOscLinks
          : []
      ),
      rehydrateSequences: buildRehydrateSequences(modes),
      ...(this.isSynchronizedOutput ? { synchronizedOutputMode: true } : {}),
      ...buildFrameRestoreSnapshotFields(this.serializer, this.terminal, modes),
      cwd: this.oscText.cwd,
      modes,
      cols: this.terminal.cols,
      rows: this.terminal.rows,
      scrollbackLines: this.terminal.buffer.normal.length - this.terminal.rows,
      lastTitle: this.oscText.lastTitle ?? undefined,
      // Restore this last so the next live chunk completes the incomplete escape.
      ...(this.partialEscapeTail.length > 0
        ? { pendingEscapeTailAnsi: this.partialEscapeTail }
        : {})
    }
    return snapshot
  }

  get isAlternateScreen(): boolean {
    return this.terminal.buffer.active.type === 'alternate'
  }

  /** DECCKM: cursor keys send `ESC O A` instead of `ESC [ A` (Moshi: key encoding reads it). */
  get applicationCursorKeys(): boolean {
    return this.terminal.modes.applicationCursorKeysMode
  }

  get bracketedPaste(): boolean {
    return this.terminal.modes.bracketedPasteMode
  }

  get mouseTracking(): boolean {
    return this.terminal.modes.mouseTrackingMode !== 'none'
  }

  /** Carry parser state across handoff so split escape sequences survive. */
  get partialEscapeTailAnsi(): string {
    return this.partialEscapeTail
  }

  get isSynchronizedOutput(): boolean {
    return this.terminal.modes.synchronizedOutputMode
  }

  /** The visible rows as text, trailing blanks trimmed (Orca: headless-terminal-rows.ts). */
  getVisibleLines(): string[] {
    const buffer = this.terminal.buffer.active
    const lines: string[] = []
    for (let row = buffer.viewportY; row < buffer.viewportY + this.terminal.rows; row += 1) {
      lines.push(buffer.getLine(row)?.translateToString(true) ?? '')
    }
    return lines
  }

  /** Read access for screen capture (capture-pane.ts); never write through it. */
  get xterm(): Terminal {
    return this.terminal
  }

  getCwd(): string | null {
    return this.oscText.cwd
  }

  getLastTitle(): string | null {
    return this.oscText.lastTitle
  }

  setCwd(cwd: string | null): void {
    this.oscText.cwd = cwd
  }

  setLastTitle(title: string): void {
    this.oscText.lastTitle = title
  }

  setRestoredOscLinks(links: TerminalOscLinkRange[] | undefined): void {
    const valid = links?.filter(isValidTerminalOscLinkRange) ?? []
    if (valid.length === 0) {
      this.restoredOscLinks = []
      return
    }
    if (applyRestoredOscLinksToBuffer(this.terminal, valid)) {
      this.restoredOscLinks = []
      return
    }
    this.restoredOscLinksBufferType = this.terminal.buffer.active.type
    this.restoredOscLinks = valid
  }

  clearScrollback(): void {
    this.restoredOscLinks = []
    this.terminal.clear()
  }

  dispose(): void {
    this.disposed = true
    this.terminal.dispose()
  }

  private getModes(): TerminalModes {
    return readTerminalModes(this.terminal)
  }
}
