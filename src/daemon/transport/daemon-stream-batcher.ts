/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/transport/stream/
 * daemon-stream-data-batcher.ts (with daemon-stream-data-batch.ts and daemon-stream-held-refill.ts).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Batch ordinary NDJSON output every 2 ms per client, preserving each session's stream order.
 * A sole reader can pause its PTY until the stall watchdog fires. A slow observer of a shared
 * PTY gets an ordered dataGap instead, so it can re-attach without stopping other readers.
 */
import type { Socket } from 'node:net'
import { encodeNdjson } from '../shared/ndjson-framer'
import { DaemonStreamBackpressure, STREAM_ENTRY_OVERHEAD_BYTES } from './daemon-stream-backpressure'
import { TerminalTextQueue } from './terminal-text-queue'
import type { DaemonEvent } from '../protocol/daemon-protocol'

const STREAM_DATA_BATCH_INTERVAL_MS = 2
const SHALLOW_SOCKET_WRITE_GATE_BYTES = 4 * 1024
const BULK_SOCKET_WRITE_GATE_BYTES = 128 * 1024
const BULK_WRITE_SLICE_CHARS = 64 * 1024
const FAST_PATH_MAX_CHARS = 512
const FAST_PATH_COOLDOWN_MS = 4
const SHARED_READER_HIGH_WATER_BYTES = 2 * 1024 * 1024
// Leave room above the 4 MiB producer pause threshold for output already in transit.
const CLIENT_HARD_LIMIT_BYTES = 8 * 1024 * 1024
const SHARED_FRAME_CACHE_BYTES = 1024 * 1024

function endsWithHighSurrogate(data: string): boolean {
  const last = data.charCodeAt(data.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

class Entry extends TerminalTextQueue {
  constructor(readonly sessionId: string, data: string, readonly control?: string, readonly onComplete?: () => void) {
    super(data)
  }

  get bytes(): number {
    return STREAM_ENTRY_OVERHEAD_BYTES + 2 * (this.control?.length ?? this.length)
  }
}

type PendingBatch = {
  queue: Entry[]
  waitingForDrain: boolean
  timer: ReturnType<typeof setTimeout> | null
  immediate: NodeJS.Immediate | null
}

export type StreamBatcherOptions = {
  now?: () => number
  isOnlyReader?: (clientId: string, sessionId: string) => boolean
  onProducerBackpressureChanged?: (
    sessionId: string,
    paused: boolean,
    onStallTimeout?: () => void
  ) => void
}

export class DaemonStreamBatcher {
  private readonly pending = new Map<string, PendingBatch>()
  private readonly lastImmediateFlushAt = new Map<string, number>()
  private readonly now: () => number
  private readonly isOnlyReader: (clientId: string, sessionId: string) => boolean
  private readonly backpressure: DaemonStreamBackpressure
  private readonly gaps = new Map<string, Map<string, { pending: boolean }>>()
  private readonly controlLines = new WeakMap<DaemonEvent, string>()
  // Readers with different queue boundaries may need different frames for the same PTY output.
  // Share only identical slices of a shared session during the current flush turn.
  private readonly sharedLines = new Map<string, Map<string, string>>()
  private sharedLineBytes = 0
  private clearLines?: NodeJS.Immediate

  constructor(
    private readonly getStreamSocket: (clientId: string) => Socket | null | undefined,
    options: StreamBatcherOptions = {}
  ) {
    this.now = options.now ?? (() => performance.now())
    this.isOnlyReader = options.isOnlyReader ?? (() => true)
    this.backpressure = new DaemonStreamBackpressure(
      options.onProducerBackpressureChanged ?? (() => {}),
      (clientId, sessionId) => this.isOnlyReader(clientId, sessionId) && !this.gaps.get(clientId)?.get(sessionId)?.pending,
      (clientId, sessionId) => this.markGap(clientId, sessionId)
    )
  }

  /** A new reader must be able to unpause a terminal before the next PTY output arrives. */
  readersChanged(): void {
    this.backpressure.refresh()
  }

  enqueue(clientId: string, sessionId: string, data: string): void {
    const socket = this.streamOf(clientId)
    if (!socket || !data.length) return
    const gap = this.gaps.get(clientId)?.get(sessionId)
    if (gap?.pending) return
    if (gap) this.forgetGap(clientId, sessionId)
    const batch = this.batchFor(clientId)
    const wasEmpty = batch.queue.length === 0
    const last = batch.queue.at(-1)
    const append = last && !last.control && last.sessionId === sessionId
    const bytes = data.length * 2 + (append ? 0 : STREAM_ENTRY_OVERHEAD_BYTES)
    const total = this.backpressure.bytesForClient(clientId) + bytes
    if (total > CLIENT_HARD_LIMIT_BYTES || (
      total > SHARED_READER_HIGH_WATER_BYTES && !this.isOnlyReader(clientId, sessionId) &&
      (batch.waitingForDrain || socket.writableNeedDrain || socket.writableLength >= BULK_SOCKET_WRITE_GATE_BYTES)
    )) {
      this.markGap(clientId, sessionId)
      return
    }
    if (append) last.append(data)
    else batch.queue.push(new Entry(sessionId, data))
    this.backpressure.adjustQueuedBytes(clientId, sessionId, bytes)
    // Give a trailing high surrogate the usual window to join the next data event.
    if (
      wasEmpty && batch.timer === null && batch.immediate === null && !gap && !batch.waitingForDrain &&
      data.length <= FAST_PATH_MAX_CHARS && !endsWithHighSurrogate(data) &&
      socket.writableLength < SHALLOW_SOCKET_WRITE_GATE_BYTES &&
      process.env.MOSHI_DISABLE_FASTPATH !== '1' &&
      this.now() - (this.lastImmediateFlushAt.get(clientId) ?? -Infinity) >= FAST_PATH_COOLDOWN_MS
    ) {
      batch.immediate = setImmediate(() => {
        this.lastImmediateFlushAt.set(clientId, this.now())
        this.flush(clientId)
      })
      return
    }
    this.schedule(clientId, batch)
  }

  /** Keep control events at their position in the session stream (exit after the last output). */
  enqueueControl(clientId: string, sessionId: string, control: DaemonEvent): void {
    if (control.event === 'attached' || control.event === 'exit' || control.event === 'closed') {
      this.forgetGap(clientId, sessionId)
    }
    let line = this.controlLines.get(control)
    if (!line) {
      line = encodeNdjson(control)
      this.controlLines.set(control, line)
    }
    this.queueControl(clientId, new Entry(sessionId, '', line))
  }

  private queueControl(clientId: string, entry: Entry): void {
    const socket = this.streamOf(clientId)
    if (!socket) return
    if (this.backpressure.bytesForClient(clientId) + entry.bytes > CLIENT_HARD_LIMIT_BYTES) {
      // Controls include barriers and exits. Never drop one silently or let them grow unbounded.
      this.clear(clientId)
      socket.destroy()
      return
    }
    const batch = this.batchFor(clientId)
    batch.queue.push(entry)
    this.backpressure.adjustQueuedBytes(clientId, entry.sessionId, entry.bytes)
    this.schedule(clientId, batch)
  }

  queuedCharsForClient(clientId: string): number {
    let total = 0
    for (const entry of this.pending.get(clientId)?.queue ?? []) total += entry.length
    return total
  }

  flush(clientId: string): void {
    const batch = this.pending.get(clientId)
    if (!batch) return
    this.cancelScheduledFlush(batch)
    const socket = this.streamOf(clientId)
    if (!socket) {
      this.clear(clientId)
      return
    }
    // After write(false) only the owning stream's drain callback invokes flush again.
    batch.waitingForDrain = socket.writableNeedDrain
    let held: Set<string> | undefined
    let retained = 0
    let read = 0
    while (read < batch.queue.length) {
      const entry = batch.queue[read]
      const deep = socket.writableLength >= BULK_SOCKET_WRITE_GATE_BYTES
      if (batch.waitingForDrain || held?.has(entry.sessionId) || (deep && !entry.control)) {
        // Holding one entry holds that session's later entries, preserving byte order.
        held ??= new Set()
        held.add(entry.sessionId)
        batch.queue[retained++] = entry
        read++
        continue
      }
      const before = entry.bytes
      const line = entry.control ?? this.dataLine(clientId, entry.sessionId, entry.take(BULK_WRITE_SLICE_CHARS))
      if (!entry.length) read++
      const consumed = before - (entry.length ? entry.bytes : 0)
      try {
        batch.waitingForDrain = this.backpressure.write(
          clientId, entry.sessionId, socket, line, consumed, entry.onComplete
        ) === false
      } catch {
        this.clear(clientId)
        socket.destroy()
        return
      }
    }
    batch.queue.length = retained
    if (!retained && !batch.waitingForDrain) this.pending.delete(clientId)
  }

  /** Forget a client's queued output (disconnect, replaced stream). */
  clear(clientId?: string): void {
    const ids = clientId === undefined ? this.pending.keys() : [clientId]
    for (const id of ids) {
      const batch = this.pending.get(id)
      if (batch) this.cancelScheduledFlush(batch)
      this.pending.delete(id)
    }
    if (clientId === undefined) {
      this.lastImmediateFlushAt.clear()
      this.gaps.clear()
    } else {
      this.lastImmediateFlushAt.delete(clientId)
      this.gaps.delete(clientId)
    }
    this.clearSharedLines()
    this.backpressure.clear(clientId)
  }

  /** Drop a client's queued output for one session (detach). */
  clearSession(clientId: string, sessionId: string): void {
    this.forgetGap(clientId, sessionId)
    if (this.sharedLines.has(sessionId)) this.clearSharedLines()
    const batch = this.pending.get(clientId)
    if (batch) {
      batch.queue = batch.queue.filter((entry) => entry.sessionId !== sessionId)
      if (!batch.queue.length) {
        this.cancelScheduledFlush(batch)
        if (!batch.waitingForDrain) this.pending.delete(clientId)
      }
    }
    this.backpressure.clearSession(clientId, sessionId)
  }

  private streamOf(clientId: string): Socket | null {
    const socket = this.getStreamSocket(clientId)
    return socket && !socket.destroyed ? socket : null
  }

  private batchFor(clientId: string): PendingBatch {
    let batch = this.pending.get(clientId)
    if (!batch) {
      batch = { queue: [], waitingForDrain: false, timer: null, immediate: null }
      this.pending.set(clientId, batch)
    }
    return batch
  }

  private schedule(clientId: string, batch: PendingBatch): void {
    if (!batch.timer && !batch.waitingForDrain) {
      // More data or a control event joined the queue. Use the normal batching window.
      this.cancelScheduledFlush(batch)
      batch.timer = setTimeout(() => this.flush(clientId), STREAM_DATA_BATCH_INTERVAL_MS)
    }
  }

  private cancelScheduledFlush(batch: PendingBatch): void {
    if (batch.timer) {
      clearTimeout(batch.timer)
      batch.timer = null
    }
    if (batch.immediate) {
      clearImmediate(batch.immediate)
      batch.immediate = null
    }
  }

  private forgetGap(clientId: string, sessionId: string): void {
    const gaps = this.gaps.get(clientId)
    if (gaps?.delete(sessionId) && !gaps.size) this.gaps.delete(clientId)
  }

  private markGap(clientId: string, sessionId: string): void {
    if (!this.streamOf(clientId)) {
      this.clear(clientId)
      return
    }
    const batch = this.batchFor(clientId)
    const gaps = this.gaps.get(clientId) ?? new Map()
    const gap = { pending: true }
    gaps.set(sessionId, gap)
    this.gaps.set(clientId, gaps)
    let dropped = 0
    batch.queue = batch.queue.filter((entry) => {
      if (entry.sessionId !== sessionId || entry.control) return true
      dropped += entry.bytes
      return false
    })
    this.backpressure.adjustQueuedBytes(clientId, sessionId, -dropped)
    const line = encodeNdjson({ type: 'event', event: 'dataGap', sessionId })
    this.queueControl(clientId, new Entry(sessionId, '', line, () => { gap.pending = false }))
  }

  private dataLine(clientId: string, sessionId: string, data: string): string {
    const shared = !this.isOnlyReader(clientId, sessionId)
    const hit = shared && this.sharedLines.get(sessionId)?.get(data)
    if (hit) return hit
    const line = encodeNdjson({ type: 'event', event: 'data', sessionId, data })
    if (shared) {
      const bytes = STREAM_ENTRY_OVERHEAD_BYTES + 2 * (line.length + data.length)
      if (this.sharedLineBytes + bytes <= SHARED_FRAME_CACHE_BYTES) {
        const lines = this.sharedLines.get(sessionId) ?? new Map()
        lines.set(data, line)
        this.sharedLines.set(sessionId, lines)
        this.sharedLineBytes += bytes
        this.clearLines ??= setImmediate(() => this.clearSharedLines())
      }
    }
    return line
  }

  private clearSharedLines(): void {
    if (this.clearLines) clearImmediate(this.clearLines)
    this.clearLines = undefined
    this.sharedLineBytes = 0
    this.sharedLines.clear()
  }
}
