import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessEmulator } from '../emulation/headless-emulator'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'
import {
  replayTerminalSnapshot,
  serializeTerminalCheckpointWithinLimit
} from './terminal-checkpoint-serializer'
import { readTerminalHistoryCheckpoint } from './terminal-history-checkpoint-reader'
import { TerminalHistorySessionWriter } from './terminal-history-session-writer'

const metadata = { cwd: '/workspace/保存', generation: 7, checkpointedAt: '2026-01-02T03:04:05Z' }
const emptyModes = {
  bracketedPaste: false, mouseTracking: false, applicationCursor: false, alternateScreen: false
}

describe('terminal checkpoint serialization', () => {
  const emulators: HeadlessEmulator[] = []
  let dir: string

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'moshi-checkpoint-'))
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    for (const emulator of emulators.splice(0)) emulator.dispose()
    await rm(dir, { force: true, recursive: true })
  })

  function terminal() {
    const emulator = new HeadlessEmulator({ cols: 48, rows: 3 })
    emulators.push(emulator)
    return emulator
  }

  async function replay(snapshot: TerminalSnapshot, opts?: { scrollbackRows?: number }) {
    const emulator = await replayTerminalSnapshot(snapshot, opts)
    emulators.push(emulator)
    return emulator
  }

  it('writes escaped JSON at the exact UTF-8 budget and reads its metadata back from disk', async () => {
    const snapshot = {
      // Cross the writer's chunk boundary inside a surrogate pair.
      snapshotAnsi: 'x'.repeat(16 * 1024 - 1) + '🐈\x1b[31m"中"\\\n\ud800',
      scrollbackAnsi: '',
      rehydrateSequences: '',
      pendingEscapeTailAnsi: '\x1b[2',
      lastTitle: '状态 "ready"',
      cwd: '/previous',
      cols: 48,
      rows: 3,
      modes: emptyModes,
      scrollbackLines: 0,
      outputSequence: 19
    }
    const checkpoint = {
      snapshotAnsi: snapshot.snapshotAnsi,
      scrollbackAnsi: '',
      rehydrateSequences: '',
      pendingEscapeTailAnsi: snapshot.pendingEscapeTailAnsi,
      cwd: metadata.cwd,
      cols: 48,
      rows: 3,
      modes: emptyModes,
      scrollbackLines: 0,
      lastTitle: snapshot.lastTitle,
      generation: 7,
      pendingOutputSeq: 0,
      checkpointedAt: metadata.checkpointedAt
    }
    const expected = JSON.stringify(checkpoint)
    const maxBytes = Buffer.byteLength(expected, 'utf8')
    expect(maxBytes).toBeGreaterThan(expected.length)
    const serialized = await serializeTerminalCheckpointWithinLimit(
      snapshot, { ...metadata, pendingOutputSeq: 0 }, maxBytes
    )
    expect(serialized).toBe(expected)
    const path = join(dir, 'checkpoint.json')
    await writeFile(path, serialized)
    expect(await readTerminalHistoryCheckpoint(path)).toEqual({ status: 'readable', checkpoint })
  })

  it('round-trips OSC 8 ranges and rejects limits that end inside checkpoint JSON', async () => {
    const source = terminal()
    await source.write(
      '\x1b]8;;https://example.test/one\x1b\\first\x1b]8;;\x1b\\ ' +
      '\x1b]8;;https://example.test/two\x1b\\second\x1b]8;;\x1b\\'
    )
    const snapshot = source.getSnapshot()
    const saved = await serializeTerminalCheckpointWithinLimit(snapshot, { ...metadata, cwd: null }, 4096)
    expect(JSON.parse(saved)).toMatchObject({
      cwd: null,
      oscLinks: [
        { row: 0, startCol: 0, endCol: 5, uri: 'https://example.test/one' },
        { row: 0, startCol: 6, endCol: 12, uri: 'https://example.test/two' }
      ]
    })
    const arrayStart = saved.indexOf('"oscLinks":[') + '"oscLinks":'.length
    const firstUri = saved.indexOf('https://example.test/one')
    const separator = saved.indexOf('},{', arrayStart) + 1
    for (const end of [0, arrayStart, firstUri + 'https://'.length, separator]) {
      await expect(serializeTerminalCheckpointWithinLimit(
        snapshot, { ...metadata, cwd: null }, Buffer.byteLength(saved.slice(0, end), 'utf8')
      )).rejects.toThrow('Terminal checkpoint metadata exceeds byte limit')
    }
  })

  it('rejects circular and BigInt values in extension metadata with JSON serialization errors', async () => {
    const snapshot = terminal().getSnapshot()
    const circular: { next?: unknown } = {}
    circular.next = circular
    for (const [value, expected] of [
      [circular, /circular structure/i], [1n, /BigInt/]
    ] as const) {
      const modes = { ...snapshot.modes, extension: value }
      await expect(serializeTerminalCheckpointWithinLimit({ ...snapshot, modes }, metadata, 4096))
        .rejects.toThrow(expected)
    }
  })

  it('restores alternate screen, saved normal buffer, mode flags, OSC links and a pending OSC in order', async () => {
    const source = terminal()
    const link = 'https://example.test/replay'
    await source.write(
      'normal buffer\r\n' +
      '\x1b[?1049h\x1b[H\x1b[?2004h' +
      '\x1b]8;;' + link + '\x1b\\linked\x1b]8;;\x1b\\'
    )
    await source.applyKittyKeyboardFlags(5)
    source.setCwd('/workspace')
    source.setLastTitle('before replay')
    await source.write('\x1b]2;restored')
    const snapshot = source.getSnapshot()
    expect(snapshot.oscLinks).toEqual([{ row: 0, startCol: 0, endCol: 6, uri: link }])

    const restored = await replay(snapshot)
    expect(restored.getAppliedSize()).toEqual({ cols: 48, rows: 3 })
    expect(restored.getVisibleLines()).toEqual(['linked', '', ''])
    expect(restored.getSnapshot()).toMatchObject({
      cwd: '/workspace',
      lastTitle: 'before replay',
      pendingEscapeTailAnsi: '\x1b]2;restored',
      modes: { alternateScreen: true, bracketedPaste: true, kittyKeyboardFlags: 5 },
      oscLinks: snapshot.oscLinks
    })
    await restored.write(' title\x07\x1b[?1049l')
    expect(restored.getLastTitle()).toBe('restored title')
    expect(restored.getVisibleLines()).toEqual(['normal buffer', '', ''])
    expect(restored.partialEscapeTailAnsi).toBe('')
  })

  it('keeps the newest full scrollback rows that fit a byte limit and preserves the visible frame', async () => {
    const source = terminal()
    await source.write(Array.from({ length: 16 }, (_, i) => `history-${i} 🐈\r\n`).join('') + 'prompt> ')
    const snapshot = source.getSnapshot()
    const full = await serializeTerminalCheckpointWithinLimit(snapshot, metadata, 64 * 1024)
    const normalized = await replay(snapshot)
    const twoRows = normalized.getSnapshot({ scrollbackRows: 2 })
    const threeRows = normalized.getSnapshot({ scrollbackRows: 3 })
    const expected = await serializeTerminalCheckpointWithinLimit(twoRows, metadata, 64 * 1024)
    const maxBytes = Buffer.byteLength(expected, 'utf8')
    expect(Buffer.byteLength(full, 'utf8')).toBeGreaterThan(maxBytes)
    expect(Buffer.byteLength(
      await serializeTerminalCheckpointWithinLimit(threeRows, metadata, 64 * 1024), 'utf8'
    )).toBeGreaterThan(maxBytes)

    const replayWrite = vi.spyOn(HeadlessEmulator.prototype, 'writeSync')
    const trimmed = await serializeTerminalCheckpointWithinLimit(snapshot, metadata, maxBytes)
    expect(replayWrite).not.toHaveBeenCalled()
    expect(trimmed).toBe(expected)
    const path = join(dir, 'checkpoint.json')
    await writeFile(path, trimmed)
    const read = await readTerminalHistoryCheckpoint(path)
    if (read.status !== 'readable') throw new Error(`Trimmed checkpoint is ${read.status}`)
    const restored = await replay(read.checkpoint, { scrollbackRows: 2 })
    expect(restored.getVisibleLines()).toEqual(source.getVisibleLines())
    expect(restored.getSnapshot().snapshotAnsi).toContain('history-12 🐈')
    expect(restored.getSnapshot().snapshotAnsi).not.toContain('history-11')
  })

  it('bounds serialization probes for styled history and preserves the visible frame', async () => {
    const source = terminal()
    await source.write(Array.from({ length: 1024 }, (_, i) => `\x1b[3${i % 7}mrow-${i}\x1b[0m\r\n`).join('') + 'prompt> ')
    const snapshot = source.getSnapshot()
    const snapshots = vi.spyOn(HeadlessEmulator.prototype, 'getSnapshot')
    const trimmed = await serializeTerminalCheckpointWithinLimit(snapshot, metadata, 4096)
    expect(Buffer.byteLength(trimmed)).toBeLessThanOrEqual(4096)
    expect(snapshots.mock.calls.length).toBeLessThanOrEqual(8)
    const restored = await replay(JSON.parse(trimmed))
    expect(restored.getVisibleLines()).toEqual(source.getVisibleLines())
    expect(restored.getSnapshot().snapshotAnsi).toContain('row-1021')
  })

  it('keeps an existing checkpoint when even the visible frame and metadata exceed the limit', async () => {
    const source = terminal()
    await source.write('prompt> ')
    const writer = new TerminalHistorySessionWriter(dir, true)
    expect(await writer.checkpoint(source.getSnapshot())).toEqual({ result: 'committed' })
    await writer.appendIncrements(1, [{ kind: 'output', data: 'since checkpoint' }])
    const before = await readFile(writer.checkpointPath)
    const logBefore = await readFile(writer.logPath)
    const dispose = vi.spyOn(HeadlessEmulator.prototype, 'dispose')

    await source.write('since checkpoint')
    const boundedWriter = new TerminalHistorySessionWriter(dir, false, 1)
    const result = await boundedWriter.checkpoint(source.getSnapshot())
    expect(result).toMatchObject({
      result: 'retryable',
      error: { message: 'Terminal checkpoint metadata exceeds byte limit' }
    })
    expect(dispose).toHaveBeenCalledOnce()
    expect(await readFile(writer.checkpointPath)).toEqual(before)
    expect(await readFile(writer.logPath)).toEqual(logBefore)
    expect((await readdir(dir)).sort()).toEqual(['checkpoint.json', 'output.log'])
  })

  it('disposes an emulator when synchronous checkpoint replay is unavailable', async () => {
    const source = terminal()
    await source.write('visible')
    vi.spyOn(HeadlessEmulator.prototype, 'writeSync').mockReturnValueOnce(false)
    const dispose = vi.spyOn(HeadlessEmulator.prototype, 'dispose')

    await expect(replayTerminalSnapshot(source.getSnapshot())).rejects.toThrow('checkpoint replay is unavailable')
    expect(dispose).toHaveBeenCalledOnce()
    expect(source.getVisibleLines()).toEqual(['visible', '', ''])
  })
})
