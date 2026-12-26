import { mkdir, mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IPty } from 'node-pty'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Session } from '../session/session'
import { HistoryStore } from './history-store'
import { historySessionDir, TERMINAL_HISTORY_LOG_MAX_BYTES } from './terminal-history-files'
import { decodeTerminalHistoryLog, encodeLogHeader } from './terminal-history-log'
import { TerminalHistorySessionWriter } from './terminal-history-session-writer'

describe('daemon history scheduling', () => {
  let dir: string
  let store: HistoryStore
  const log = { log: vi.fn() }
  const owner = { pid: process.pid, nonce: 'test' }
  const dispose: (() => void)[] = []

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'elo-store-'))
    store = new HistoryStore(dir, owner, log)
  })

  afterEach(async () => {
    vi.useRealTimers()
    store.stop()
    await store.flushAllNow()
    for (const close of dispose.splice(0)) close()
    vi.restoreAllMocks()
    await rm(dir, { recursive: true, force: true })
  })

  function open(id: string, restored = false) {
    let output!: (text: string) => void
    let exit!: (event: { exitCode: number }) => void
    const pty = {
      pid: 9001,
      onData: (fn: typeof output) => { output = fn },
      onExit: (fn: typeof exit) => { exit = fn }
    } as unknown as IPty
    const session = new Session({
      id, name: id, cwd: dir, cols: 80, rows: 3, daemonSocketPath: '/unused', spawnPty: () => pty
    })
    dispose.push(() => { exit({ exitCode: 0 }); session.dispose() })
    store.open(session, { restored })
    return { session, output, snapshot: vi.spyOn(session, 'snapshot') }
  }

  it('staggers periodic writes and schedules large UTF-8 output ahead of the timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    store.start()
    const first = open('first')
    const second = open('second')
    first.output('one')
    second.output('two')
    const append = vi.spyOn(TerminalHistorySessionWriter.prototype, 'appendIncrements')
    vi.advanceTimersByTime(312)
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(1))
    expect(second.session.isDirty).toBe(true)
    second.output('猫'.repeat(90_000))
    await vi.waitFor(() => expect(append).toHaveBeenCalledTimes(2))
    expect(second.snapshot).not.toHaveBeenCalled()
  })

  it('charges UTF-8 frames and in-flight writes against a shared budget until the append settles', async () => {
    store = new HistoryStore(dir, owner, log, 5_000, 42)
    const first = open('first')
    const second = open('second')
    let begin!: () => void
    let finish!: (result: 'ok') => void
    const started = new Promise<void>((resolve) => { begin = resolve })
    const done = new Promise<'ok'>((resolve) => { finish = resolve })
    vi.spyOn(TerminalHistorySessionWriter.prototype, 'appendIncrements').mockImplementationOnce(() => {
      begin()
      return done
    })
    first.output('猫猫猫') // 9 batch + 5 frame + 9 data bytes
    const initial = store.flushAll()
    await started
    second.output('猫猫猫')
    const flushing = store.flushAllNow()
    expect(second.snapshot).not.toHaveBeenCalled()
    finish('ok')
    await Promise.all([initial, flushing])
    expect(second.snapshot).toHaveBeenCalledOnce()
    second.output('猫猫猫')
    await store.flushAllNow()
    expect(second.snapshot).toHaveBeenCalledOnce()
    const bytes = await readFile(join(dir, 'second', 'output.log'))
    expect(decodeTerminalHistoryLog(bytes)?.batches[0].records).toEqual([{ kind: 'output', data: '猫猫猫' }])
  })

  it('awaits a single follow-up checkpoint after an actual full log, including a concurrent flush', async () => {
    const sessionDir = historySessionDir(dir, 'busy')
    await mkdir(sessionDir)
    const path = join(sessionDir, 'output.log')
    await writeFile(path, encodeLogHeader(9))
    await truncate(path, TERMINAL_HISTORY_LOG_MAX_BYTES)
    const { output, snapshot } = open('busy', true)
    output('before rollover')
    const append = TerminalHistorySessionWriter.prototype.appendIncrements
    vi.spyOn(TerminalHistorySessionWriter.prototype, 'appendIncrements').mockImplementationOnce(async function (this: TerminalHistorySessionWriter, seq, records) {
      const result = await append.call(this, seq, records)
      output(' at the cut')
      return result
    })
    const flushing = Promise.all([store.flushAllNow(), store.flushAllNow()])
    expect(snapshot).not.toHaveBeenCalled()
    await flushing
    expect(snapshot).toHaveBeenCalledOnce()
    expect(JSON.parse(await readFile(join(sessionDir, 'checkpoint.json'), 'utf8'))).toMatchObject({
      generation: 10, pendingOutputSeq: 2, snapshotAnsi: expect.stringContaining('before rollover at the cut')
    })
    expect(await readFile(path)).toEqual(encodeLogHeader(10))
  })

  it('isolates queued closes from a reused ID and fences an active writer through shutdown', async () => {
    const active = open('active')
    const queued = open('queued')
    active.session.requestCheckpoint()
    queued.output('old')
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const checkpoint = vi.spyOn(TerminalHistorySessionWriter.prototype, 'checkpoint')
      .mockImplementationOnce(async () => { await blocked; return { result: 'committed' } })
    const writes = store.flushAll()
    try {
      await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce())
      void store.close('active', 7)
      void store.close('queued')
      expect(() => store.assertCanOpen('active')).toThrow(/closing/)
      expect(JSON.parse(await readFile(join(dir, 'active', 'meta.json'), 'utf8')))
        .toMatchObject({ endedAt: expect.any(String), exitCode: 7 })
      const replacement = open('queued')
      const finished = vi.fn()
      const stop = store.flushAllNow().then(finished)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(finished).not.toHaveBeenCalled()
      release()
      await stop
      expect(() => store.assertCanOpen('active')).not.toThrow()
      await expect(readFile(join(dir, 'active', 'meta.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(JSON.parse(await readFile(join(dir, 'queued', 'meta.json'), 'utf8')))
        .toMatchObject({ endedAt: null, terminalIdentity: replacement.session.identity })
      replacement.output('new')
      await store.flushAllNow()
      const bytes = await readFile(join(dir, 'queued', 'output.log'))
      expect(decodeTerminalHistoryLog(bytes)?.batches[0].records).toEqual([{ kind: 'output', data: 'new' }])
    } finally {
      release()
      await writes
    }
  })

  it('retains a retryable checkpoint for the next turn without spinning on a failed disk', async () => {
    const { session, snapshot } = open('retry')
    session.requestCheckpoint()
    vi.spyOn(TerminalHistorySessionWriter.prototype, 'checkpoint').mockResolvedValueOnce({
      result: 'retryable', error: new Error('no space')
    })
    await store.flushAllNow()
    expect(session.isDirty).toBe(true)
    expect(snapshot).toHaveBeenCalledOnce()
    await store.flushAllNow()
    expect(session.isDirty).toBe(false)
    expect(snapshot).toHaveBeenCalledTimes(2)
  })
})
