/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/transport/stream/daemon-stream-backpressure.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { Socket } from 'node:net'

// Budget callbacks, stream requests and queue objects even when their data payload is empty.
// (Orca: transport/stream/daemon-stream-entry-accounting.ts.)
export const STREAM_ENTRY_OVERHEAD_BYTES = 256

const HIGH_WATER_BYTES = 4 * 1024 * 1024
const LOW_WATER_BYTES = 1024 * 1024
const SESSION_HIGH_WATER_BYTES = 64 * 1024
const SESSION_LOW_WATER_BYTES = 32 * 1024

type ClientBacklog = {
  queued: Map<string, number>
  pendingWriteBytes: Map<string, number>
  queuedBytes: number
  writingBytes: number
}

/** Counts held strings and socket writes together, including small writes that bypass the hold. */
export class DaemonStreamBackpressure {
  private readonly clients = new Map<string, ClientBacklog>()
  private readonly pausedSessions = new Map<string, { clientId: string; onStall: () => void }>()
  private pressured = false
  private backlogBytes = 0

  constructor(
    private readonly setPaused: (
      sessionId: string,
      paused: boolean,
      onStallTimeout?: () => void
    ) => void,
    private readonly canPause: (clientId: string, sessionId: string) => boolean,
    private readonly onStall: (clientId: string, sessionId: string) => void
  ) {}

  bytesForClient(clientId: string): number {
    const client = this.clients.get(clientId)
    return client ? client.queuedBytes + client.writingBytes : 0
  }

  adjustQueuedBytes(clientId: string, sessionId: string, delta: number): void {
    const client = this.getOrCreateClient(clientId)
    this.adjust(client, sessionId, delta)
    this.pruneClient(clientId, client)
    this.refresh()
  }

  clearSession(clientId: string, sessionId: string): void {
    const client = this.clients.get(clientId)
    if (client) {
      this.adjust(client, sessionId, -(client.queued.get(sessionId) ?? 0))
      this.pruneClient(clientId, client)
    }
    // Removing a reader can change which producer may pause even without queued bytes.
    this.refresh()
  }

  private adjust(client: ClientBacklog, sessionId: string, delta: number): void {
    const bytes = (client.queued.get(sessionId) ?? 0) + delta
    if (bytes) client.queued.set(sessionId, bytes)
    else client.queued.delete(sessionId)
    client.queuedBytes += delta
    this.backlogBytes += delta
  }

  write(
    clientId: string,
    sessionId: string,
    socket: Pick<Socket, 'write'>,
    line: string,
    fromQueueBytes: number,
    onComplete?: () => void
  ): boolean {
    const client = this.getOrCreateClient(clientId)
    // Transfer ownership in one step. An empty queue does not mean the socket has drained.
    this.adjust(client, sessionId, -fromQueueBytes)
    const bytes = Buffer.byteLength(line) + STREAM_ENTRY_OVERHEAD_BYTES
    client.pendingWriteBytes.set(sessionId, (client.pendingWriteBytes.get(sessionId) ?? 0) + bytes)
    client.writingBytes += bytes
    this.backlogBytes += bytes
    this.refresh()
    return socket.write(line, () => {
      // A disconnected client's callbacks must not debit a replacement connection's writes.
      if (this.clients.get(clientId) !== client) return
      this.backlogBytes -= bytes
      client.writingBytes -= bytes
      const remaining = (client.pendingWriteBytes.get(sessionId) ?? 0) - bytes
      if (remaining > 0) client.pendingWriteBytes.set(sessionId, remaining)
      else client.pendingWriteBytes.delete(sessionId)
      this.pruneClient(clientId, client)
      this.refresh()
      onComplete?.()
    })
  }

  refresh(): void {
    if (this.backlogBytes < HIGH_WATER_BYTES && !this.pressured) return
    // Only a sole reader can pause its producer. Backlog for observers, including broadcast
    // controls, cannot push unrelated terminals over the pressure threshold.
    const producers = new Map<string, { clientId: string; bytes: number }>()
    let total = 0
    for (const [clientId, client] of this.clients) {
      for (const counts of [client.queued, client.pendingWriteBytes]) {
        for (const [sessionId, bytes] of counts) {
          if (!this.canPause(clientId, sessionId)) continue
          total += bytes
          const producer = producers.get(sessionId)
          if (producer) producer.bytes += bytes
          else producers.set(sessionId, { clientId, bytes })
        }
      }
    }
    if (total >= HIGH_WATER_BYTES) this.pressured = true
    else if (total <= LOW_WATER_BYTES) this.pressured = false

    for (const [sessionId, pause] of this.pausedSessions) {
      const producer = producers.get(sessionId)
      if (!this.pressured || producer?.clientId !== pause.clientId || producer.bytes <= SESSION_LOW_WATER_BYTES) {
        this.pausedSessions.delete(sessionId)
        this.setPaused(sessionId, false)
      }
    }
    if (!this.pressured) return
    for (const [sessionId, { clientId, bytes }] of producers) {
      if (bytes < SESSION_HIGH_WATER_BYTES || this.pausedSessions.has(sessionId)) continue
      const onStall = () => {
        if (this.pausedSessions.get(sessionId)?.onStall === onStall) this.onStall(clientId, sessionId)
      }
      this.pausedSessions.set(sessionId, { clientId, onStall })
      this.setPaused(sessionId, true, onStall)
    }
  }

  clear(clientId?: string): void {
    if (clientId === undefined) {
      this.clients.clear()
      this.backlogBytes = 0
    } else {
      this.backlogBytes -= this.bytesForClient(clientId)
      this.clients.delete(clientId)
    }
    this.refresh()
  }

  private getOrCreateClient(clientId: string): ClientBacklog {
    let client = this.clients.get(clientId)
    if (!client) {
      client = { queued: new Map(), pendingWriteBytes: new Map(), queuedBytes: 0, writingBytes: 0 }
      this.clients.set(clientId, client)
    }
    return client
  }

  private pruneClient(clientId: string, client: ClientBacklog): void {
    if (!client.queuedBytes && !client.writingBytes) this.clients.delete(clientId)
  }
}
