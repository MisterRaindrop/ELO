/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/emulation/testing/terminal-snapshot-osc8-roundtrip.test.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
// OSC 8 metadata used to disappear from hidden-terminal snapshots while its styling survived.
import '../xterm-env-polyfill'
import { describe, expect, it } from 'vitest'
import { Terminal } from '../xterm'
import { SerializeAddon } from '../xterm'
import { HeadlessEmulator } from '../headless-emulator'
import { isTerminalOscLinkRanges } from '../terminal-osc-link-ranges'
import {
  replayTerminalSnapshot,
  serializeTerminalCheckpointWithinLimit
} from '../../history/terminal-checkpoint-serializer'
import type { TerminalSnapshot } from '../../protocol/terminal-snapshot'

type TerminalHarness = { terminal: Terminal; addon: SerializeAddon }
type OscLinkData = { id?: string; uri: string }

function createTerminal(): TerminalHarness {
  const terminal = new Terminal({ cols: 80, rows: 5, scrollback: 100, allowProposedApi: true })
  const addon = new SerializeAddon()
  terminal.loadAddon(addon)
  return { terminal, addon }
}

function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, () => resolve()))
}

async function replay(data: string): Promise<Terminal> {
  const { terminal } = createTerminal()
  await write(terminal, data)
  return terminal
}

function oscLinkAt(terminal: Terminal, row: number, col: number): OscLinkData | null {
  const cell = terminal.buffer.active.getLine(row)?.getCell(col) as
    | { extended?: { urlId?: number } }
    | undefined
  const linkId = cell?.extended?.urlId ?? 0
  if (!linkId) {
    return null
  }
  const internals = terminal as unknown as {
    _core?: { _oscLinkService?: { getLinkData: (id: number) => OscLinkData | undefined } }
  }
  return internals._core?._oscLinkService?.getLinkData(linkId) ?? null
}

describe('OSC 8 hyperlink snapshot round-trip', () => {
  it('keeps an open link active for output arriving after replay', async () => {
    const url = 'https://example.com/streaming-link'
    const { terminal, addon } = createTerminal()
    await write(terminal, `\x1b]8;id=stream;${url}\x1b\\linked`)

    const restored = await replay(addon.serialize())
    await write(restored, 'Z\x1b]8;;\x1b\\')
    expect(oscLinkAt(restored, 0, 6)).toEqual({ id: 'stream', uri: url })
  })

  it('does not leak an open alternate-screen link into its unlinked prefix', async () => {
    const url = 'https://example.com/alternate'
    const { terminal, addon } = createTerminal()
    await write(terminal, `normal\x1b[?1049h\x1b[Hprefix \x1b]8;id=alternate;${url}\x1b\\linked`)

    const restored = await replay(addon.serialize())
    expect(restored.buffer.active.type).toBe('alternate')
    expect(restored.buffer.active.getLine(0)?.translateToString(true)).toBe('prefix linked')
    expect(oscLinkAt(restored, 0, 0)).toBeNull()
    expect(oscLinkAt(restored, 0, 7)).toEqual({ id: 'alternate', uri: url })
    await write(restored, 'Z\x1b]8;;\x1b\\')
    expect(oscLinkAt(restored, 0, 13)).toEqual({ id: 'alternate', uri: url })
  })

  it('validates non-negative ordered coordinates and non-empty URIs in isTerminalOscLinkRanges', () => {
    expect(
      isTerminalOscLinkRanges([
        { row: 0, startCol: 0, endCol: 5, uri: 'https://example.com' },
        { row: 2, startCol: 3, endCol: 3, uri: 'file:///tmp/a.ts' }
      ])
    ).toBe(true)
    expect(isTerminalOscLinkRanges([{ row: -1, startCol: 0, endCol: 2, uri: 'https://a.test' }])).toBe(false)
    expect(isTerminalOscLinkRanges([{ row: 0, startCol: -1, endCol: 2, uri: 'https://a.test' }])).toBe(false)
    expect(isTerminalOscLinkRanges([{ row: 0, startCol: 5, endCol: 2, uri: 'https://a.test' }])).toBe(false)
    expect(isTerminalOscLinkRanges([{ row: 0, startCol: 0, endCol: 2, uri: '' }])).toBe(false)
    expect(isTerminalOscLinkRanges([{ row: 1.5, startCol: 0, endCol: 2, uri: 'https://a.test' }])).toBe(false)
    expect(isTerminalOscLinkRanges([{ row: 0, startCol: 0, endCol: Number.POSITIVE_INFINITY, uri: 'https://a.test' }])).toBe(false)
  })

  it('restores legacy oscLinks metadata into real cell attributes that serialize to ANSI and obey overwrites, buffer switches, and resizes', async () => {
    const legacySnapshot: TerminalSnapshot = {
      snapshotAnsi: 'issue #1234 done\r\nsecond line',
      scrollbackAnsi: '',
      oscLinks: [{ row: 0, startCol: 6, endCol: 11, uri: 'https://example.com/issue/1234' }],
      rehydrateSequences: '',
      cwd: null,
      modes: {
        bracketedPaste: false,
        mouseTracking: false,
        applicationCursor: false,
        alternateScreen: false
      },
      cols: 40,
      rows: 4,
      scrollbackLines: 0
    }

    const emulator = await replayTerminalSnapshot(legacySnapshot)
    try {
      // Restored metadata is applied directly to buffer cells and serialized back into ANSI.
      const first = emulator.getSnapshot()
      expect(first.snapshotAnsi).toContain('\x1b]8;;https://example.com/issue/1234\x1b\\#1234')
      expect(first.oscLinks).toEqual([
        { row: 0, startCol: 6, endCol: 11, uri: 'https://example.com/issue/1234' }
      ])

      // Switching to the alternate buffer does not leak normal-buffer OSC 8 ranges.
      await emulator.write('\x1b[?1049h\x1b[Halt screen text')
      expect(emulator.getSnapshot().oscLinks).toEqual([])
      expect(emulator.getSnapshot().snapshotAnsi).not.toContain('https://example.com/issue/1234')

      // Returning to normal buffer restores access to the normal-buffer link.
      await emulator.write('\x1b[?1049l')
      expect(emulator.getSnapshot().oscLinks).toEqual([
        { row: 0, startCol: 6, endCol: 11, uri: 'https://example.com/issue/1234' }
      ])

      // Resizing reflows and preserves the link instead of dropping it.
      emulator.resize(20, 4)
      expect(emulator.getSnapshot().oscLinks).toEqual([
        { row: 0, startCol: 6, endCol: 11, uri: 'https://example.com/issue/1234' }
      ])
      expect(emulator.getSnapshot().snapshotAnsi).toContain('\x1b]8;;https://example.com/issue/1234\x1b\\#1234')

      // Overwriting the linked cells removes the stale range from both oscLinks and snapshotAnsi.
      await emulator.write('\x1b[1;1Hcompletely replaced')
      const overwritten = emulator.getSnapshot()
      expect(overwritten.oscLinks).toEqual([])
      expect(overwritten.snapshotAnsi).not.toContain('https://example.com/issue/1234')
    } finally {
      emulator.dispose()
    }
  })

  it('preserves surviving legacy oscLinks during trimmed scrollback replay and checkpoint truncation', async () => {
    const source = new HeadlessEmulator({ cols: 40, rows: 2, scrollback: 10 })
    try {
      await source.write('row0 old\r\nrow1 mid\r\nrow2 visA\r\nrow3 visB')
      const base = source.getSnapshot()
      // Simulate a legacy checkpoint whose ANSI has no OSC 8 sequences, only oscLinks.
      const legacy: TerminalSnapshot = {
        ...base,
        oscLinks: [
          { row: 0, startCol: 5, endCol: 8, uri: 'https://example.com/evicted' },
          { row: 2, startCol: 5, endCol: 9, uri: 'https://example.com/kept' }
        ]
      }

      const trimmed = await replayTerminalSnapshot(legacy, { scrollbackRows: 1 })
      try {
        const snap = trimmed.getSnapshot()
        expect(snap.oscLinks?.some((l) => l.uri === 'https://example.com/evicted')).toBe(false)
        expect(snap.oscLinks).toContainEqual({
          row: 1,
          startCol: 5,
          endCol: 9,
          uri: 'https://example.com/kept'
        })
        expect(snap.snapshotAnsi).toContain('\x1b]8;;https://example.com/kept\x1b\\visA')
      } finally {
        trimmed.dispose()
      }

      const json = await serializeTerminalCheckpointWithinLimit(
        legacy,
        { cwd: null, generation: 1, checkpointedAt: '2026-12-03T00:00:00.000Z' },
        50_000
      )
      expect(json).toContain('https://example.com/kept')
    } finally {
      source.dispose()
    }
  })
})
