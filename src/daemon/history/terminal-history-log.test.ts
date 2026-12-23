import { appendFile, mkdir, mkdtemp, open, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { HeadlessEmulator } from '../emulation/headless-emulator'
import type { PendingOutputRecord } from '../protocol/daemon-protocol'
import { replayTerminalSnapshot } from './terminal-checkpoint-serializer'
import {
  decodeLogHeader,
  decodeTerminalHistoryLog,
  encodeLogBatch,
  encodeLogHeader,
  LOG_HEADER_BYTES
} from './terminal-history-log'
import { HistoryReader } from './history-reader'
import {
  historySessionDir,
  TERMINAL_HISTORY_LOG_MAX_BYTES
} from './terminal-history-files'
import { writeTerminalHistoryMeta, type SessionMeta } from './terminal-history-metadata'
import { TerminalHistorySessionWriter } from './terminal-history-session-writer'

const sessionId = 'tab/remote:1'
const meta: SessionMeta = {
  cols: 80, rows: 3, cwd: '/workspace', name: 'shell',
  startedAt: '2026-01-02T03:04:05Z', endedAt: null, exitCode: null,
  ownerPid: 42, ownerNonce: 'test-owner'
}

function output(data: string): PendingOutputRecord {
  return { kind: 'output', data }
}

// Independent encoder for deliberately malformed frames the real writer cannot produce.
function frame(kind: number, payload: number[]) {
  const header = Buffer.alloc(5)
  header.writeUInt8(kind)
  header.writeUInt32LE(payload.length, 1)
  return Buffer.concat([header, Buffer.from(payload)])
}

describe('terminal history on disk', () => {
  let root: string
  let dir: string
  let writer: TerminalHistorySessionWriter
  let reader: HistoryReader

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'moshi-history-'))
    dir = historySessionDir(root, sessionId)
    await mkdir(dir)
    writeTerminalHistoryMeta(dir, meta)
    writer = new TerminalHistorySessionWriter(dir, true)
    reader = new HistoryReader(root)
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  async function checkpoint(text: string) {
    const emulator = new HeadlessEmulator(meta)
    try {
      await emulator.write(text)
      expect(await writer.checkpoint(emulator.getSnapshot(), { pendingOutputSeq: 40 }))
        .toEqual({ result: 'committed' })
    } finally {
      emulator.dispose()
    }
  }

  it('decodes the persisted little-endian header and appends at the previous byte offset across warm attach', async () => {
    const records: PendingOutputRecord[] = [
      output('猫🐈\x1b[31m'), { kind: 'resize', cols: 100.9, rows: 35.1 }, { kind: 'clear' }
    ]
    expect(await writer.appendIncrements(41, records)).toBe('ok')
    const firstBytes = await readFile(writer.logPath)
    const next = [output(''), { kind: 'resize', cols: -3, rows: 70_000 }] satisfies PendingOutputRecord[]
    const reopened = new TerminalHistorySessionWriter(dir, false)
    expect(await reopened.appendIncrements(42, next)).toBe('ok')
    const file = await open(writer.logPath, 'r')
    try {
      const header = Buffer.alloc(LOG_HEADER_BYTES)
      expect((await file.read(header, 0, header.length, 0)).bytesRead).toBe(9)
      expect(header.toString('hex')).toBe('4f434b4c0100000000')
      expect(decodeLogHeader(header)).toBe(0)
      const appended = Buffer.alloc(23)
      expect((await file.read(appended, 0, appended.length, firstBytes.length)).bytesRead).toBe(23)
      expect(appended.toString('hex')).toBe('01040000002a000000020000000003040000000000ffff')
    } finally {
      await file.close()
    }
    const bytes = await readFile(writer.logPath)
    expect(bytes.subarray(0, firstBytes.length)).toEqual(firstBytes)
    expect(decodeTerminalHistoryLog(bytes)).toEqual({
      generation: 0,
      truncatedTail: false,
      batches: [
        { seq: 41, records: [records[0], { kind: 'resize', cols: 100, rows: 35 }, records[2]] },
        { seq: 42, records: [next[0], { kind: 'resize', cols: 0, rows: 65535 }] }
      ]
    })
    expect(encodeLogHeader(0x12345678).toString('hex')).toBe('4f434b4c0178563412')
  })

  it.each([2, 8])('recovers complete records before a torn frame truncated to %i bytes', async (keptBytes) => {
    await writer.appendIncrements(1, [output('first\r\n')])
    await writer.appendIncrements(2, [output('second\r\n')])
    const complete = await readFile(writer.logPath)
    await appendFile(writer.logPath, frame(2, [...Buffer.from('猫🐈 never completed')]))
    await truncate(writer.logPath, complete.length + keptBytes)
    expect(decodeTerminalHistoryLog(await readFile(writer.logPath))).toEqual({
      generation: 0,
      batches: [
        { seq: 1, records: [output('first\r\n')] },
        { seq: 2, records: [output('second\r\n')] }
      ],
      truncatedTail: true
    })
    const restored = await reader.readColdRestore(sessionId, meta)
    expect(restored).toMatchObject({ sessionId, meta, partial: true, snapshot: { cols: 80, rows: 3 } })
    expect(restored?.snapshot.snapshotAnsi).toContain('first\r\nsecond')
    expect(restored?.snapshot.snapshotAnsi).not.toContain('猫')
  })

  it.each([
    ['short header', Buffer.from('OCKL')],
    ['bad magic', Buffer.from('4f434b580100000000', 'hex')],
    ['unknown version', Buffer.from('4f434b4c0200000000', 'hex')],
    ['record outside a batch', Buffer.concat([encodeLogHeader(1), frame(2, [65])])],
    ['invalid batch length', Buffer.concat([encodeLogHeader(1), frame(1, [1])])],
    ['unknown frame type', Buffer.concat([encodeLogHeader(1), encodeLogBatch(41, []), frame(9, [])])],
    ['invalid resize length', Buffer.concat([encodeLogHeader(1), encodeLogBatch(41, []), frame(3, [80])])],
    ['invalid clear length', Buffer.concat([encodeLogHeader(1), encodeLogBatch(41, []), frame(4, [0])])],
    ['skipped sequence', Buffer.concat([encodeLogHeader(1), encodeLogBatch(41, []), encodeLogBatch(43, [])])],
    ['repeated sequence', Buffer.concat([encodeLogHeader(1), encodeLogBatch(41, []), encodeLogBatch(41, [])])]
  ])('rejects an invalid log with %s', async (_reason, malformed) => {
    await writeFile(writer.logPath, malformed)
    expect(decodeTerminalHistoryLog(await readFile(writer.logPath))).toBeNull()
    expect(await reader.readColdRestore(sessionId, meta)).toBeNull()
  })

  it('discovers unended metadata by decoded session ID, oldest first', async () => {
    const newer = { ...meta, startedAt: '2026-01-04T00:00:00Z' }
    const older = { ...meta, startedAt: '2026-01-01T00:00:00Z' }
    for (const [id, entry] of [
      ['newer', newer], ['oldest:tab/2', older], ['ended', { ...meta, endedAt: meta.startedAt }]
    ] as const) {
      const path = historySessionDir(root, id)
      await mkdir(path)
      writeTerminalHistoryMeta(path, entry)
    }
    await mkdir(join(root, '%ZZ'))
    await mkdir(join(root, 'invalid-meta'))
    await writeFile(join(root, 'invalid-meta', 'meta.json'), 'torn JSON')
    const strayFile = join(root, 'stray-file')
    await writeFile(strayFile, 'not a session')
    expect(reader.listUnended()).toEqual([
      { sessionId: 'oldest:tab/2', meta: older }, { sessionId, meta }, { sessionId: 'newer', meta: newer }
    ])
    expect(new HistoryReader(strayFile).listUnended()).toEqual([])
    expect(new HistoryReader(join(root, 'missing')).listUnended()).toEqual([])
  })

  it('rotates the log at checkpoint, then restores pending title bytes, new output and a size change', async () => {
    await writer.appendIncrements(40, [output('already in checkpoint')])
    await checkpoint('\x1b[=5;1u\x1b]2;saved\x07base prompt\r\n\x1b]2;par')
    expect(await readFile(writer.logPath)).toEqual(encodeLogHeader(1))
    expect(JSON.parse(await readFile(writer.checkpointPath, 'utf8'))).toMatchObject({
      generation: 1, pendingOutputSeq: 40, cwd: meta.cwd, lastTitle: 'saved',
      pendingEscapeTailAnsi: '\x1b]2;par'
    })
    expect(await reader.readColdRestore(sessionId, meta)).toMatchObject({
      partial: false, snapshot: { lastTitle: 'saved', pendingEscapeTailAnsi: '\x1b]2;par' }
    })

    await writer.appendIncrements(41, [
      output('tial title\x07new input'),
      { kind: 'resize', cols: 56, rows: 4 }
    ])
    const restored = await reader.readColdRestore(sessionId, meta)
    expect(restored).toMatchObject({
      partial: false,
      snapshot: { rows: 4, cols: 56, cwd: meta.cwd, lastTitle: 'partial title', modes: { kittyKeyboardFlags: 5 } }
    })
    expect(restored?.snapshot.snapshotAnsi).toContain('base prompt\r\nnew input')
    expect(restored?.snapshot.snapshotAnsi).not.toContain('already in checkpoint')
    expect(restored?.snapshot).not.toHaveProperty('pendingEscapeTailAnsi')
  })

  it('restores checkpoint Kitty flags before replaying output and Kitty set and pop sequences', async () => {
    await checkpoint('\x1b[?1049h\x1b[=5;1ubase prompt\r\n')
    expect(await reader.readColdRestore(sessionId, meta)).toMatchObject({
      partial: false, snapshot: { modes: { alternateScreen: true, kittyKeyboardFlags: 5 } }
    })

    expect(await writer.appendIncrements(41, [output('new output')])).toBe('ok')
    expect(await reader.readColdRestore(sessionId, meta)).toMatchObject({
      partial: false,
      snapshot: {
        modes: { alternateScreen: true, kittyKeyboardFlags: 5 },
        snapshotAnsi: expect.stringContaining('new output')
      }
    })

    // Mode 2 adds the requested bits to the restored flags.
    expect(await writer.appendIncrements(42, [output('\x1b[=2;2u')])).toBe('ok')
    expect((await reader.readColdRestore(sessionId, meta))?.snapshot.modes.kittyKeyboardFlags).toBe(7)

    expect(await writer.appendIncrements(43, [output('\x1b[<u')])).toBe('ok')
    expect((await reader.readColdRestore(sessionId, meta))?.snapshot.modes.kittyKeyboardFlags).toBe(0)
  })

  it('replays surrogate pairs and split escapes across the chunk budget and honors a logged clear', async () => {
    const padding = '\r'.repeat(64 * 1024 - 1)
    await writer.appendIncrements(1, [
      output(padding + '🐈 boundary\r\n\x1b[31'),
      output('mred\r\nscroll one\r\nscroll two\r\ncurrent')
    ])
    const beforeClear = await reader.readColdRestore(sessionId, meta)
    expect(beforeClear).toMatchObject({ partial: false, snapshot: { scrollbackLines: 2 } })
    expect(beforeClear?.snapshot.snapshotAnsi).toContain('🐈 boundary')
    expect(beforeClear?.snapshot.snapshotAnsi).not.toContain('\ufffd')
    expect(beforeClear?.snapshot.snapshotAnsi).toContain('\x1b[31mred')
    await writer.appendIncrements(2, [{ kind: 'clear' }, output(' prompt>')])

    const restored = await reader.readColdRestore(sessionId, meta)
    expect(restored).toMatchObject({ partial: false, snapshot: { scrollbackLines: 0 } })
    expect(restored?.snapshot.snapshotAnsi).not.toContain('scroll one')
    const emulator = await replayTerminalSnapshot(restored!.snapshot)
    try {
      expect(emulator.getVisibleLines()).toEqual(['current prompt>', '', ''])
    } finally {
      emulator.dispose()
    }
  })

  it('marks generation-zero replay partial when checkpoint JSON is damaged', async () => {
    await writeFile(writer.checkpointPath, '{"snapshotAnsi":')
    await writer.appendIncrements(1, [output('independent generation-zero output')])
    expect(await reader.readColdRestore(sessionId, meta)).toMatchObject({
      partial: true,
      snapshot: { snapshotAnsi: expect.stringContaining('independent generation-zero output') }
    })
  })

  it('ignores unrelated generations and refuses a nonzero log without its checkpoint', async () => {
    await checkpoint('checkpoint only')
    await writeFile(writer.logPath, Buffer.concat([
      encodeLogHeader(2), encodeLogBatch(41, [output('unrelated log output')])
    ]))
    expect(await reader.readColdRestore(sessionId, meta)).toMatchObject({
      partial: false,
      snapshot: { snapshotAnsi: expect.stringContaining('checkpoint only') }
    })
    expect((await reader.readColdRestore(sessionId, meta))?.snapshot.snapshotAnsi)
      .not.toContain('unrelated log output')
    await rm(writer.checkpointPath)
    expect(await reader.readColdRestore(sessionId, meta)).toBeNull()
  })

  it.each(['oversized log', 'invalid resize', 'unavailable parser', 'parser exception'])(
    'falls back to the checkpoint and reports partial on %s',
    async (failure) => {
      await checkpoint('last safe checkpoint')
      const records: PendingOutputRecord[] = [output('increment only')]
      if (failure === 'invalid resize') records.push({ kind: 'resize', cols: 1001, rows: 3 })
      await writer.appendIncrements(41, records)
      if (failure === 'oversized log') await truncate(writer.logPath, TERMINAL_HISTORY_LOG_MAX_BYTES + 1)
      if (failure === 'unavailable parser') {
        const writeSync = HeadlessEmulator.prototype.writeSync
        vi.spyOn(HeadlessEmulator.prototype, 'writeSync').mockImplementation(function (this: HeadlessEmulator, data) {
          return data === 'increment only' ? false : writeSync.call(this, data)
        })
      }
      if (failure === 'parser exception') {
        vi.spyOn(HeadlessEmulator.prototype, 'writeSync').mockImplementationOnce(() => {
          throw new Error('xterm parser failed')
        })
      }
      const restored = await reader.readColdRestore(sessionId, meta)
      expect(restored).toMatchObject({
        partial: true, snapshot: { snapshotAnsi: expect.stringContaining('last safe checkpoint') }
      })
      expect(restored?.snapshot.snapshotAnsi).not.toContain('increment only')
    }
  )
})
