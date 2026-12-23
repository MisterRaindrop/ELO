/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/transport/stream/
 * daemon-stream-data-batcher.ts (with daemon-stream-data-batch.ts and daemon-stream-held-refill.ts).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi keeps Orca's order guarantees and batches ordinary output every 2 ms per client;
 * a session's entries never overtake each other, floods are written in 64K slices while the
 * socket stays shallow (128K), and DaemonStreamBackpressure pauses the PTY of a session whose
 * stream backs up. Dropped: binary framing (NDJSON only), background-terminal keep-tail dropping
 * and query salvage. A stalled reader's session (no progress past Orca's stall watchdog) has its
 * queued output dropped and gets one `dataGap` event; the client re-attaches for a snapshot.
 */
import type { Socket } from 'node:net'
import { encodeNdjson } from '../shared/ndjson-framer'
import { DaemonStreamBackpressure } from './daemon-stream-backpressure'
import { TerminalTextQueue } from './terminal-text-queue'
import type { DaemonEvent } from '../protocol/daemon-protocol'

const STREAM_DATA_BATCH_INTERVAL_MS = 2
const SHALLOW_SOCKET_WRITE_GATE_BYTES = 4 * 1024
const BULK_SOCKET_WRITE_GATE_BYTES = 128 * 1024
const BULK_WRITE_SLICE_CHARS = 64 * 1024
const FAST_PATH_MAX_CHARS = 512
const FAST_PATH_COOLDOWN_MS = 4

function endsWithHighSurrogate(data: string): boolean {
  const last = data.charCodeAt(data.length - 1)
  return last >= 0xd800 && last <= 0xdbff
}

class Entry extends TerminalTextQueue {
  constructor(readonly sessionId: string, data: string, readonly control?: DaemonEvent) {
    super(data)
  }
}

type PendingBatch = {
  queue: Entry[]
  queuedCharsBySession: Map<string, number>
  timer: ReturnType<typeof setTimeout> | null
  immediate: NodeJS.Immediate | null
}

export type StreamBatcherOptions = {
  now?: () => number
  onProducerBackpressureChanged?: (
    sessionId: string,
    paused: boolean,
    onStallTimeout?: () => void
  ) => void
}

export class DaemonStreamBatcher {
  private readonly pending = new Map<string, PendingBatch>()
  // A completed batch is deleted, so the cooldown belongs to the client.
  private readonly lastImmediateFlushAt = new Map<string, number>()
  private readonly now: () => number
  private readonly backpressure: DaemonStreamBackpressure | undefined
  /** Sessions whose stalled output was dropped; their next data goes out after one dataGap. */
  private readonly gapped = new Set<string>()

  constructor(
    private readonly getStreamSocket: (clientId: string) => Socket | null | undefined,
    options: StreamBatcherOptions = {}
  ) {
    this.now = options.now ?? (() => performance.now())
    this.backpressure = options.onProducerBackpressureChanged
      ? new DaemonStreamBackpressure(
          options.onProducerBackpressureChanged,
          (sessionId) => this.backpressure?.isStallReleased(sessionId) === true,
          () => true,
          (sessionId) => this.dropStalled(sessionId)
        )
      : undefined
  }

  enqueue(clientId: string, sessionId: string, data: string): void {
    const socket = this.streamOf(clientId)
    if (!socket) {
      return
    }
    const batch = this.batchFor(clientId)
    if (this.backpressure?.isStallReleased(sessionId)) {
      // The reader stopped draining; keep the producer running and let it re-snapshot later.
      this.markGap(clientId, batch, sessionId)
      return
    }
    // Once its backlog is gone the session is no longer released; a later stall gaps again.
    const wasGapped = this.gapped.size > 0 && this.gapped.delete(`${clientId}\u0000${sessionId}`)
    const wasEmpty = batch.queue.length === 0
    const last = batch.queue.at(-1)
    if (last && !last.control && last.sessionId === sessionId) {
      last.append(data)
    } else {
      batch.queue.push(new Entry(sessionId, data))
    }
    const chars = (batch.queuedCharsBySession.get(sessionId) ?? 0) + data.length
    batch.queuedCharsBySession.set(sessionId, chars)
    this.backpressure?.setQueuedChars(clientId, sessionId, chars)
    // Give a trailing high surrogate the usual window to join the next data event.
    if (
      wasEmpty && batch.timer === null && batch.immediate === null && !wasGapped &&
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
    if (!this.streamOf(clientId)) {
      return
    }
    const batch = this.batchFor(clientId)
    batch.queue.push(new Entry(sessionId, '', control))
    this.schedule(clientId, batch)
  }

  queuedCharsForClient(clientId: string): number {
    let total = 0
    for (const chars of this.pending.get(clientId)?.queuedCharsBySession.values() ?? []) {
      total += chars
    }
    return total
  }

  flush(clientId: string): void {
    const batch = this.pending.get(clientId)
    if (!batch) {
      return
    }
    this.cancelScheduledFlush(batch)
    const socket = this.streamOf(clientId)
    if (!socket) {
      // Reconnection restores from the daemon model, so the disconnected stream copy can go.
      this.clear(clientId)
      return
    }
    let held: Set<string> | undefined
    let retained = 0
    let read = 0
    while (read < batch.queue.length) {
      const entry = batch.queue[read]
      const deep = socket.writableLength >= BULK_SOCKET_WRITE_GATE_BYTES
      if (held?.has(entry.sessionId) || (deep && !entry.control)) {
        // Holding one entry holds that session's later entries, preserving byte order.
        held ??= new Set()
        held.add(entry.sessionId)
        batch.queue[retained++] = entry
        read++
        continue
      }
      if (entry.control) {
        read++
        this.write(clientId, entry.sessionId, socket, encodeNdjson(entry.control))
        continue
      }
      const slice = entry.take(BULK_WRITE_SLICE_CHARS)
      this.debit(batch, entry.sessionId, slice.length)
      const event: DaemonEvent = { type: 'event', event: 'data', sessionId: entry.sessionId, data: slice }
      this.write(clientId, entry.sessionId, socket, encodeNdjson(event))
      if (entry.length === 0) read++
    }
    batch.queue.length = retained
    this.updateBackpressure(clientId, batch)
    if (retained === 0) {
      this.pending.delete(clientId)
    }
    // Held entries go out from the socket's 'drain' (DaemonClientConnections calls flush).
  }

  /** Forget a client's queued output (disconnect, replaced stream). */
  clear(clientId?: string): void {
    const ids = clientId === undefined ? [...this.pending.keys()] : [clientId]
    for (const id of ids) {
      const batch = this.pending.get(id)
      if (batch) {
        this.cancelScheduledFlush(batch)
      }
      this.pending.delete(id)
    }
    if (clientId === undefined) {
      this.lastImmediateFlushAt.clear()
    } else {
      this.lastImmediateFlushAt.delete(clientId)
    }
    this.backpressure?.clear(clientId)
  }

  /** Drop a client's queued output for one session (detach). */
  clearSession(clientId: string, sessionId: string): void {
    const batch = this.pending.get(clientId)
    if (!batch) {
      return
    }
    batch.queue = batch.queue.filter((entry) => entry.sessionId !== sessionId)
    batch.queuedCharsBySession.delete(sessionId)
    this.updateBackpressure(clientId, batch)
    if (batch.queue.length === 0) {
      this.cancelScheduledFlush(batch)
      this.pending.delete(clientId)
    }
  }

  private streamOf(clientId: string): Socket | null {
    const socket = this.getStreamSocket(clientId)
    return socket && !socket.destroyed ? socket : null
  }

  private batchFor(clientId: string): PendingBatch {
    let batch = this.pending.get(clientId)
    if (!batch) {
      batch = { queue: [], queuedCharsBySession: new Map(), timer: null, immediate: null }
      this.pending.set(clientId, batch)
    }
    return batch
  }

  private schedule(clientId: string, batch: PendingBatch): void {
    if (!batch.timer) {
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

  private debit(batch: PendingBatch, sessionId: string, chars: number): void {
    const remaining = (batch.queuedCharsBySession.get(sessionId) ?? 0) - chars
    if (remaining > 0) {
      batch.queuedCharsBySession.set(sessionId, remaining)
    } else {
      batch.queuedCharsBySession.delete(sessionId)
    }
  }

  private markGap(clientId: string, batch: PendingBatch, sessionId: string): void {
    const key = `${clientId}\u0000${sessionId}`
    if (this.gapped.has(key)) {
      return
    }
    this.gapped.add(key)
    batch.queue = batch.queue.filter((entry) => entry.sessionId !== sessionId || entry.control)
    batch.queuedCharsBySession.delete(sessionId)
    batch.queue.push(new Entry(sessionId, '', { type: 'event', event: 'dataGap', sessionId }))
    this.updateBackpressure(clientId, batch)
    this.schedule(clientId, batch)
  }

  private dropStalled(sessionId: string): void {
    for (const [clientId, batch] of this.pending) {
      if (batch.queuedCharsBySession.has(sessionId)) {
        this.markGap(clientId, batch, sessionId)
      }
    }
  }

  private write(clientId: string, sessionId: string, socket: Socket, line: string): void {
    if (this.backpressure) {
      this.backpressure.write(clientId, sessionId, socket, line)
    } else {
      socket.write(line)
    }
  }

  private updateBackpressure(clientId: string, batch: PendingBatch): void {
    this.backpressure?.setQueued(clientId, batch.queuedCharsBySession)
  }
}
