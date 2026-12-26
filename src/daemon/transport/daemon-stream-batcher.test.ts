import type { Socket } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DaemonEvent } from '../protocol/daemon-protocol'
import * as ndjson from '../shared/ndjson-framer'
import { DaemonStreamBatcher, type StreamBatcherOptions } from './daemon-stream-batcher'

function stream(writableLength = 0) {
  const frames: string[] = []
  const completions: (() => void)[] = []
  const socket = {
    destroyed: false,
    destroy() { this.destroyed = true },
    writableLength,
    write(line: string, done?: () => void) {
      frames.push(line)
      if (done) completions.push(done)
      return true
    }
  }
  return {
    socket,
    wire: socket as unknown as Socket,
    frames,
    events: (): DaemonEvent[] => frames.map((frame) => JSON.parse(frame)),
    ack: () => completions.splice(0).forEach((done) => done())
  }
}

const dataEvent = (sessionId: string, data: string): DaemonEvent => ({
  type: 'event', event: 'data', sessionId, data
})
const gap = (sessionId: string): DaemonEvent => ({ type: 'event', event: 'dataGap', sessionId })
const exited = (sessionId: string): DaemonEvent => ({ type: 'event', event: 'exit', sessionId, exitCode: 7, signal: null })

describe('DaemonStreamBatcher', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('shares matching NDJSON slices and controls without mixing per-client cuts or session ids', () => {
    const a = stream(), b = stream()
    const batcher = new DaemonStreamBatcher(id => id === 'a' ? a.wire : b.wire, { isOnlyReader: () => false })
    const encode = vi.spyOn(ndjson, 'encodeNdjson')
    const body = 'x'.repeat(64 * 1024 - 1) + '猫🐈\n'
    const control = exited('one')
    for (const id of ['a', 'b']) {
      batcher.enqueue(id, 'one', body)
      batcher.enqueueControl(id, 'one', control)
      batcher.enqueue(id, 'two', 'same')
      batcher.enqueue(id, 'three', 'same')
    }
    batcher.enqueue('b', 'three', ' extra')
    batcher.flush('a')
    batcher.flush('b')
    expect(a.events().slice(0, 4)).toEqual(b.events().slice(0, 4))
    expect(a.events().slice(2)).toEqual([control, dataEvent('two', 'same'), dataEvent('three', 'same')])
    expect(b.events().at(-1)).toEqual(dataEvent('three', 'same extra'))
    expect(encode).toHaveBeenCalledTimes(6)
    vi.advanceTimersByTime(1)
    batcher.enqueue('a', 'two', 'same')
    batcher.flush('a')
    expect(encode).toHaveBeenCalledTimes(7)
    batcher.clear()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('stops on write(false), gaps only the over-budget observer and keeps the other consumer lossless', () => {
    const slow = stream(), fast = stream()
    const pause = vi.fn()
    const batcher = new DaemonStreamBatcher(id => id === 'slow' ? slow.wire : fast.wire, {
      isOnlyReader: () => false, onProducerBackpressureChanged: pause
    })
    const write = slow.socket.write.bind(slow.socket)
    slow.socket.write = (line, done) => { write(line, done); return false }
    batcher.enqueue('slow', 'one', 'sent')
    batcher.enqueue('slow', 'two', 'independent')
    batcher.flush('slow')
    const data = '中文🐈'.repeat(16 * 1024)
    for (let index = 0; index < 64; index++) {
      batcher.enqueue('slow', 'one', data)
      batcher.enqueue('fast', 'one', data)
      batcher.flush('fast')
      fast.ack()
    }
    expect(batcher.queuedCharsForClient('slow')).toBe('independent'.length)
    batcher.enqueueControl('slow', 'one', exited('one'))
    batcher.enqueueControl('fast', 'one', exited('one'))
    vi.advanceTimersByTime(5)
    expect(slow.events()).toEqual([dataEvent('one', 'sent')])
    expect(fast.events()).toEqual([...Array(64).fill(dataEvent('one', data)), exited('one')])
    expect(pause).not.toHaveBeenCalled()
    slow.socket.write = write
    batcher.flush('slow')
    expect(slow.events()).toEqual([dataEvent('one', 'sent'), dataEvent('two', 'independent'), gap('one'), exited('one')])
    slow.ack()
    fast.ack()
    expect(batcher['gaps'].size).toBe(0)
    expect(batcher['backpressure'].bytesForClient('slow')).toBe(0)
  })

  it('unpauses when another reader attaches, ignoring the old watchdog and limiting only the slow copy', () => {
    let sole = true
    const slow = stream(128 * 1024), fast = stream()
    const pause = vi.fn<NonNullable<StreamBatcherOptions['onProducerBackpressureChanged']>>()
    const batcher = new DaemonStreamBatcher(id => id === 'slow' ? slow.wire : fast.wire, {
      isOnlyReader: () => sole, onProducerBackpressureChanged: pause
    })
    batcher.enqueue('slow', 'one', 'x'.repeat(2 * 1024 * 1024))
    const stale = pause.mock.calls[0][2]!
    sole = false
    batcher.readersChanged()
    expect(pause).toHaveBeenLastCalledWith('one', false)
    stale()
    expect(batcher.queuedCharsForClient('slow')).toBe(2 * 1024 * 1024)
    batcher.enqueue('slow', 'one', 'live')
    batcher.enqueue('fast', 'one', 'live')
    vi.advanceTimersByTime(2)
    expect(slow.events()).toEqual([gap('one')])
    expect(fast.events()).toEqual([dataEvent('one', 'live')])
    batcher.clear()
    expect(batcher['gaps'].size).toBe(0)
  })

  it.each(['detach', 'disconnect', 'reattach'])('does not mute a replacement subscription after %s', action => {
    const slow = stream(128 * 1024)
    const batcher = new DaemonStreamBatcher(() => slow.wire, { isOnlyReader: () => false })
    batcher.enqueue('slow', 'one', 'x'.repeat(1024 * 1024))
    batcher.flush('slow')
    expect(slow.events()).toEqual([gap('one')])
    if (action === 'detach') batcher.clearSession('slow', 'one')
    else if (action === 'disconnect') batcher.clear('slow')
    else batcher.enqueueControl('slow', 'one', { type: 'event', event: 'attached', sessionId: 'one', attachmentId: 'cut' })
    expect(batcher['gaps'].size).toBe(0)
    slow.socket.writableLength = 0
    batcher.enqueue('slow', 'one', 'after cut')
    batcher.flush('slow')
    expect(slow.events().at(-1)).toEqual(dataEvent('one', 'after cut'))
    slow.socket.writableLength = 128 * 1024
    batcher.enqueue('slow', 'one', 'x'.repeat(1024 * 1024))
    slow.ack() // Delayed write callbacks from the first gap and the replacement view.
    batcher.enqueue('slow', 'one', 'still gapped')
    expect(batcher.queuedCharsForClient('slow')).toBe(0)
    batcher.flush('slow')
    expect(slow.events().filter(e => e.event === 'dataGap')).toHaveLength(2)
    batcher.clear('slow')
    expect(batcher['gaps'].size).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('disconnects only the overflowing client when a stalled stream accumulates undroppable controls', () => {
    const slow = stream(), fast = stream()
    slow.socket.write = () => false
    const batcher = new DaemonStreamBatcher(id => id === 'slow' ? slow.wire : fast.wire, { isOnlyReader: () => false })
    batcher.enqueue('slow', 'one', 'blocked')
    batcher.flush('slow')
    const control: DaemonEvent = { type: 'event', event: 'options', sessionId: 'one', options: { text: 'x'.repeat(64 * 1024) } }
    for (let i = 0; i < 70; i++) batcher.enqueueControl('slow', 'one', control)
    batcher.enqueue('fast', 'one', 'ok')
    batcher.flush('fast')
    expect(slow.socket.destroyed).toBe(true)
    expect(batcher['backpressure'].bytesForClient('slow')).toBe(0)
    expect(fast.socket.destroyed).toBe(false)
    expect(fast.events()).toEqual([dataEvent('one', 'ok')])
    batcher.clear()
  })

  it('coalesces adjacent output into NDJSON after 2 ms without moving data across controls or sessions', () => {
    const client = stream()
    const batcher = new DaemonStreamBatcher(() => client.wire)
    batcher.enqueue('c', 'one', 'a\n')
    batcher.enqueue('c', 'one', '🐈')
    batcher.enqueue('c', 'two', 'b')
    batcher.enqueueControl('c', 'one', exited('one'))
    batcher.enqueue('c', 'two', 'c')

    expect(batcher.queuedCharsForClient('c')).toBe(6)
    vi.advanceTimersByTime(1)
    expect(client.frames).toEqual([])
    vi.advanceTimersByTime(1)
    expect(client.frames[0]).toBe(JSON.stringify(dataEvent('one', 'a\n🐈')) + '\n')
    expect(client.events()).toEqual([
      dataEvent('one', 'a\n🐈'), dataEvent('two', 'b'), exited('one'), dataEvent('two', 'c')
    ])
    expect(batcher.queuedCharsForClient('c')).toBe(0)
    batcher.flush('c')
    expect(client.frames).toHaveLength(4)
  })

  it('holds output at the socket gate and preserves same-session exit order and surrogate pairs on drain', () => {
    const client = stream(128 * 1024)
    const batcher = new DaemonStreamBatcher(() => client.wire)
    const prefix = 'x'.repeat(64 * 1024 - 1)
    const suffix = '🐈tail'
    batcher.enqueue('c', 'one', prefix + suffix)
    batcher.enqueueControl('c', 'one', exited('one'))
    batcher.enqueueControl('c', 'two', exited('two'))
    vi.advanceTimersByTime(2)
    expect(client.events()).toEqual([exited('two')])
    expect(batcher.queuedCharsForClient('c')).toBe(prefix.length + suffix.length)
    expect(vi.getTimerCount()).toBe(0)

    client.socket.writableLength = 0
    batcher.flush('c')
    expect(client.events()).toEqual([
      exited('two'), dataEvent('one', prefix), dataEvent('one', suffix), exited('one')
    ])
    expect(batcher.queuedCharsForClient('c')).toBe(0)
  })

  it('drops detached sessions and disconnected streams, including their scheduled controls', () => {
    const a = stream()
    const b = stream()
    const clients = new Map([['a', a.wire], ['b', b.wire]])
    const batcher = new DaemonStreamBatcher((id) => clients.get(id))
    batcher.enqueue('absent', 'one', 'lost')
    batcher.enqueueControl('absent', 'one', exited('one'))
    batcher.clearSession('absent', 'one')
    batcher.enqueue('a', 'one', 'stale')
    batcher.enqueueControl('a', 'one', exited('one'))
    batcher.enqueue('a', 'two', 'kept')
    batcher.enqueue('b', 'one', 'lost after disconnect')
    batcher.clearSession('a', 'one')
    expect(batcher.queuedCharsForClient('a')).toBe(4)
    b.socket.destroyed = true
    vi.advanceTimersByTime(2)
    expect(a.events()).toEqual([dataEvent('two', 'kept')])
    expect(b.events()).toEqual([])
    expect(batcher.queuedCharsForClient('b')).toBe(0)

    batcher.enqueue('a', 'two', 'discarded on shutdown')
    batcher.clear()
    expect(vi.getTimerCount()).toBe(0)
    expect(batcher.queuedCharsForClient('a')).toBe(0)
    expect(a.frames).toHaveLength(1)
  })

  it('pauses a backed-up producer, drops stalled output once, and resumes delivery after acknowledgment', () => {
    const client = stream()
    const onPressure = vi.fn<NonNullable<StreamBatcherOptions['onProducerBackpressureChanged']>>()
    const batcher = new DaemonStreamBatcher(() => client.wire, {
      onProducerBackpressureChanged: onPressure
    })
    batcher.enqueue('c', 'one', 'in flight')
    batcher.flush('c')
    client.socket.writableLength = 128 * 1024
    const flood = 'x'.repeat(2 * 1024 * 1024)
    batcher.enqueue('c', 'one', flood)
    batcher.enqueue('c', 'two', 'independent')
    expect(onPressure).toHaveBeenCalledWith('one', true, expect.any(Function))
    const stall = onPressure.mock.calls.find(([id, paused]) => id === 'one' && paused)?.[2]
    expect(stall).toBeTypeOf('function')
    stall?.()
    expect(onPressure).toHaveBeenCalledWith('one', false)
    batcher.enqueue('c', 'one', 'lost while the write is pending')
    batcher.enqueue('c', 'one', 'also lost')
    expect(batcher.queuedCharsForClient('c')).toBe('independent'.length)

    vi.advanceTimersByTime(2)
    expect(client.events()).toEqual([dataEvent('one', 'in flight'), gap('one')])
    client.ack()
    client.socket.writableLength = 0
    batcher.enqueue('c', 'one', 'after recovery')
    batcher.flush('c')
    expect(client.events()).toEqual([
      dataEvent('one', 'in flight'), gap('one'), dataEvent('two', 'independent'),
      dataEvent('one', 'after recovery')
    ])
    client.ack()
  })
})

const clientId = 'client'
const sessionId = 'terminal'
const exit: DaemonEvent = { type: 'event', event: 'exit', sessionId, exitCode: 0, signal: null }

function setup(options: StreamBatcherOptions = {}, holdWrites = false) {
  const events: DaemonEvent[] = []
  const writeCallbacks: Array<() => void> = []
  const socket = {
    destroyed: false,
    writableLength: 0,
    write(line: string, callback?: () => void) {
      events.push(JSON.parse(line) as DaemonEvent)
      if (callback && holdWrites) writeCallbacks.push(callback)
      else callback?.()
      return true
    }
  }
  const batcher = new DaemonStreamBatcher(() => socket as unknown as Socket, {
    now: () => Date.now(),
    ...options
  })
  return {
    batcher,
    events,
    socket,
    enqueue: (data: string) => batcher.enqueue(clientId, sessionId, data),
    completeWrites: () => { for (const callback of writeCallbacks.splice(0)) callback() }
  }
}

const singleSessionDataEvent = (data: string): DaemonEvent => ({ type: 'event', event: 'data', sessionId, data })

describe('daemon stream batcher', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
    vi.stubEnv('MOSHI_DISABLE_FASTPATH', '0')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('flushes an idle 512-character packet immediately and cools down per client', () => {
    const { batcher, enqueue, events } = setup()
    const first = 'x'.repeat(512)
    enqueue(first)
    expect(events).toEqual([])
    vi.advanceTimersByTime(0)
    expect(events).toEqual([singleSessionDataEvent(first)])

    vi.advanceTimersByTime(1)
    batcher.enqueue('other-client', sessionId, 'other')
    enqueue('a')
    vi.advanceTimersByTime(0)
    expect(events).toEqual([singleSessionDataEvent(first), singleSessionDataEvent('other')])

    vi.advanceTimersByTime(1)
    for (let i = 0; i < 20; i += 1) enqueue('b')
    expect(events).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(events[2]).toEqual(singleSessionDataEvent(`a${'b'.repeat(20)}`))

    vi.advanceTimersByTime(1)
    enqueue('after exactly 4 ms')
    vi.advanceTimersByTime(0)
    expect(events[3]).toEqual(singleSessionDataEvent('after exactly 4 ms'))
  })

  it.each(['immediate', 'timer'])('cancels a pending %s on flush or clear', (kind) => {
    const data = kind === 'immediate' ? 'small' : 'x'.repeat(513)
    for (const action of ['flush', 'clear client', 'clear all', 'detach session']) {
      const { batcher, enqueue, events } = setup()
      enqueue(data)
      expect(vi.getTimerCount(), action).toBe(1)
      if (action === 'flush') batcher.flush(clientId)
      if (action === 'clear client') batcher.clear(clientId)
      if (action === 'clear all') batcher.clear()
      if (action === 'detach session') batcher.clearSession(clientId, sessionId)
      expect(vi.getTimerCount(), action).toBe(0)
      expect(batcher.queuedCharsForClient(clientId), action).toBe(0)

      enqueue('new data')
      vi.advanceTimersByTime(4)
      expect(events, action).toEqual(action === 'flush'
        ? [singleSessionDataEvent(data), singleSessionDataEvent('new data')]
        : [singleSessionDataEvent('new data')])
    }
  })

  it.each(['large packet', 'socket at shallow gate', 'disabled fast path'])(
    'uses the 2 ms window for %s', (condition) => {
      const { enqueue, events, socket } = setup()
      if (condition === 'socket at shallow gate') socket.writableLength = 4 * 1024
      if (condition === 'disabled fast path') vi.stubEnv('MOSHI_DISABLE_FASTPATH', '1')
      const data = condition === 'large packet' ? 'x'.repeat(513) : 'small'
      enqueue(data)
      vi.advanceTimersByTime(1)
      expect(events).toEqual([])
      vi.advanceTimersByTime(1)
      expect(events).toEqual([singleSessionDataEvent(data)])
    }
  )

  it('uses the existing 2 ms batch when another session is already queued', () => {
    const { batcher, enqueue, events } = setup()
    batcher.enqueue(clientId, 'other-session', 'x'.repeat(513))
    enqueue('small')
    vi.advanceTimersByTime(1)
    expect(events).toEqual([])
    vi.advanceTimersByTime(1)
    expect(events).toEqual([
      { ...singleSessionDataEvent('x'.repeat(513)), sessionId: 'other-session' },
      singleSessionDataEvent('small')
    ])
  })

  it('batches controls with surrounding output and keeps their stream positions', () => {
    const { batcher, enqueue, events } = setup()
    const status: DaemonEvent = { type: 'event', event: 'programStatus', sessionId }
    enqueue('before status')
    batcher.enqueueControl(clientId, sessionId, status)
    enqueue('after status')
    batcher.enqueueControl(clientId, sessionId, exit)
    vi.advanceTimersByTime(1)
    expect(events).toEqual([])
    vi.advanceTimersByTime(1)
    expect(events).toEqual([singleSessionDataEvent('before status'), status, singleSessionDataEvent('after status'), exit])
  })

  it('preserves surrogate pairs across enqueue calls and the bulk slice before exit', () => {
    const { batcher, enqueue, events } = setup()
    enqueue('\ud83d')
    vi.advanceTimersByTime(1)
    expect(events).toEqual([])
    enqueue('\ude00')
    vi.advanceTimersByTime(1)
    expect(events).toEqual([singleSessionDataEvent('😀')])

    const beforePair = 'x'.repeat(64 * 1024 - 1)
    enqueue(`${beforePair}😀tail`)
    batcher.enqueueControl(clientId, sessionId, exit)
    vi.advanceTimersByTime(2)
    expect(events).toEqual([singleSessionDataEvent('😀'), singleSessionDataEvent(beforePair), singleSessionDataEvent('😀tail'), exit])
  })

  it('holds output and its exit together until the socket drains', () => {
    const { batcher, enqueue, events, socket } = setup()
    socket.writableLength = 128 * 1024
    enqueue('tail')
    batcher.enqueueControl(clientId, sessionId, exit)
    vi.advanceTimersByTime(2)
    expect(events).toEqual([])
    expect(batcher.queuedCharsForClient(clientId)).toBe(4)

    socket.writableLength = 0
    batcher.flush(clientId)
    expect(events).toEqual([singleSessionDataEvent('tail'), exit])
    expect(batcher.queuedCharsForClient(clientId)).toBe(0)
  })

  it('retains a split scalar and its exit when a write fills the gate halfway through a burst', () => {
    const client = stream()
    const batcher = new DaemonStreamBatcher(() => client.wire)
    const write = client.socket.write.bind(client.socket)
    client.socket.write = (line, done) => {
      if (client.frames.length === 0) client.socket.writableLength = 128 * 1024
      return write(line, done)
    }
    const prefix = 'x'.repeat(64 * 1024 - 1)
    batcher.enqueue(clientId, sessionId, prefix)
    batcher.enqueue(clientId, sessionId, '\ud83d')
    batcher.enqueue(clientId, sessionId, '\ude00!')
    batcher.enqueueControl(clientId, sessionId, exit)
    batcher.enqueueControl(clientId, 'other', exited('other'))
    batcher.flush(clientId)
    expect(client.events()).toEqual([singleSessionDataEvent(prefix), exited('other')])
    expect(batcher.queuedCharsForClient(clientId)).toBe(3)
    client.socket.writableLength = 0
    batcher.flush(clientId)
    expect(client.events().slice(2)).toEqual([singleSessionDataEvent('😀!'), exit])
  })

  it('keeps shared pressure accounting intact across disconnect and stale write completions', () => {
    const old = stream(), replacement = stream(), other = stream()
    let current = old.wire
    const pause = vi.fn()
    const batcher = new DaemonStreamBatcher(id => id === 'a' ? current : other.wire, { onProducerBackpressureChanged: pause })
    const meg = 'x'.repeat(1024 * 1024)
    batcher.enqueue('a', 'one', meg)
    batcher.flush('a')
    batcher.clear('a')
    current = replacement.wire
    batcher.enqueue('a', 'one', meg)
    old.ack()
    batcher.enqueue('b', 'two', meg)
    expect(pause).toHaveBeenCalledWith('one', true, expect.any(Function))
    expect(pause).toHaveBeenCalledWith('two', true, expect.any(Function))
    batcher.clear('b')
    batcher.clear('a')
    expect(pause).toHaveBeenCalledWith('one', false)
    expect(pause).toHaveBeenCalledWith('two', false)
    pause.mockClear()
    batcher.enqueue('a', 'one', meg)
    expect(pause).not.toHaveBeenCalled()
    batcher.clear()
  })

  it('emits one batched gap during stall release and batches the first recovered data', () => {
    let releaseStall: (() => void) | undefined
    const { batcher, enqueue, events, socket, completeWrites } = setup({
      onProducerBackpressureChanged: (_session, paused, onStall) => {
        if (paused) releaseStall = onStall
      }
    }, true)
    enqueue('in flight')
    vi.advanceTimersByTime(0)
    socket.writableLength = 128 * 1024
    enqueue('x'.repeat(2 * 1024 * 1024))
    expect(releaseStall).toBeTypeOf('function')
    releaseStall!()
    socket.writableLength = 0
    enqueue('dropped before gap')
    vi.advanceTimersByTime(1)
    expect(events).toEqual([singleSessionDataEvent('in flight')])
    vi.advanceTimersByTime(1)
    enqueue('dropped after gap')
    vi.advanceTimersByTime(4)
    expect(events).toEqual([singleSessionDataEvent('in flight'), { type: 'event', event: 'dataGap', sessionId }])
    expect(batcher.queuedCharsForClient(clientId)).toBe(0)

    completeWrites()
    enqueue('resumed')
    vi.advanceTimersByTime(1)
    expect(events).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(events[2]).toEqual(singleSessionDataEvent('resumed'))
    enqueue('next small packet')
    vi.advanceTimersByTime(0)
    expect(events[3]).toEqual(singleSessionDataEvent('next small packet'))
  })

  it('merges a sustained 1 MiB/s of small packets and clears the held tail on drain', () => {
    const { batcher, enqueue, events, socket } = setup({ onProducerBackpressureChanged: vi.fn() })
    const totalBytes = 1024 * 1024
    const input: string[] = []
    let inputPackets = 0
    for (let ms = 0; ms < 1_000; ms += 1) {
      if (ms === 990) socket.writableLength = 128 * 1024
      const byteCount = Math.floor((ms + 1) * totalBytes / 1_000) - Math.floor(ms * totalBytes / 1_000)
      const data = String(ms).padStart(4, '0').padEnd(byteCount, 'x')
      input.push(data)
      for (let offset = 0; offset < data.length; offset += 512) {
        enqueue(data.slice(offset, offset + 512))
        inputPackets += 1
      }
      vi.advanceTimersByTime(1)
    }
    expect(batcher.queuedCharsForClient(clientId)).toBeGreaterThan(0)
    socket.writableLength = 0
    batcher.flush(clientId)
    expect(batcher.queuedCharsForClient(clientId)).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    expect(events.length).toBeLessThan(inputPackets / 4)
    const output = events.map((event) => event.event === 'data' ? event.data : '').join('')
    expect(Buffer.byteLength(output)).toBe(totalBytes)
    expect(output).toBe(input.join(''))
  })
})
