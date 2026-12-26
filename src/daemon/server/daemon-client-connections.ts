/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/server/daemon-client-connections.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi: NDJSON on both connections (no binary stream framing), no resize-model or launch
 * metadata in the hello reply, the daemon's identity carries its build version.
 */
import type { Socket } from 'node:net'
import { StringDecoder } from 'node:string_decoder'
import { isDaemonRequestFrame, isHelloFrame } from './daemon-client-frame-guards'
import type { DaemonLog } from '../shared/daemon-log'
import { createNdjsonParser, encodeNdjson } from '../shared/ndjson-framer'
import type { DaemonIdentity, DaemonRequestFrame } from '../protocol/daemon-protocol'

// Kernel probe timing can exceed this idle delay; producer-stall recovery has its own bound.
const STREAM_SOCKET_KEEPALIVE_DELAY_MS = 30_000

export type ConnectedDaemonClient = {
  clientId: string
  controlSocket: Socket
  streamSocket: Socket | null
  authenticatedPairEstablished: boolean
}

type DaemonClientConnectionOptions = {
  token: string
  protocolVersion: number
  identity: DaemonIdentity
  log: DaemonLog
  isAcceptingWork: () => boolean
  onTransportChanged: () => void
  onConnectionAccepted: () => void
  onAuthenticatedPair: () => void
  onLastAuthenticatedClientDisconnected: () => void
  onControlRequest: (socket: Socket, clientId: string, request: DaemonRequestFrame) => void
  onStreamDrain: (clientId: string) => void
  onStreamReplaced: (clientId: string) => void
  onClientDisconnected: (clientId: string) => void
}

export class DaemonClientConnections {
  private readonly clients = new Map<string, ConnectedDaemonClient>()
  private readonly transportSockets = new Set<Socket>()

  constructor(private readonly options: DaemonClientConnectionOptions) {}

  accept(socket: Socket): void {
    this.options.onConnectionAccepted()
    this.transportSockets.add(socket)
    socket.once('close', () => {
      this.transportSockets.delete(socket)
      this.options.onTransportChanged()
    })
    socket.on('error', () => socket.destroy())

    if (!this.options.isAcceptingWork()) {
      socket.end(
        encodeNdjson({
          type: 'hello',
          ok: false,
          error: 'Daemon temporarily unavailable; reconnect',
          retryable: true
        })
      )
      return
    }
    const decoder = new StringDecoder('utf8')
    let greeted = false
    const parser = createNdjsonParser(
      (message) => {
        if (greeted) {
          return
        }
        greeted = true
        this.handleFirstMessage(socket, message)
      },
      () => socket.destroy()
    )
    socket.on('data', (chunk) => {
      if (!greeted) {
        parser.feed(decoder.write(chunk))
      }
    })
  }

  get(clientId: string): ConnectedDaemonClient | undefined {
    return this.clients.get(clientId)
  }

  values(): IterableIterator<ConnectedDaemonClient> {
    return this.clients.values()
  }

  get size(): number {
    return this.clients.size
  }

  get transportCount(): number {
    return this.transportSockets.size
  }

  dispose(): void {
    for (const client of this.clients.values()) {
      client.controlSocket.destroy()
      client.streamSocket?.destroy()
    }
    this.clients.clear()
    for (const socket of this.transportSockets) {
      socket.destroy()
    }
    this.transportSockets.clear()
  }

  private handleFirstMessage(socket: Socket, message: unknown): void {
    if (!isHelloFrame(message)) {
      this.options.log.log('client-hello-rejected', { reason: 'expected-hello' })
      socket.write(encodeNdjson({ type: 'hello', ok: false, error: 'Expected hello' }))
      socket.destroy()
      return
    }
    const hello = message
    if (hello.version !== this.options.protocolVersion) {
      this.options.log.log('client-hello-rejected', {
        reason: 'protocol-mismatch',
        clientVersion: hello.version
      })
      socket.write(encodeNdjson({ type: 'hello', ok: false, error: 'Protocol version mismatch' }))
      socket.destroy()
      return
    }
    if (hello.token !== this.options.token) {
      this.options.log.log('client-hello-rejected', { reason: 'invalid-token', role: hello.role })
      socket.write(encodeNdjson({ type: 'hello', ok: false, error: 'Invalid token' }))
      socket.destroy()
      return
    }
    if (hello.role !== 'control' && hello.role !== 'stream') {
      this.options.log.log('client-hello-rejected', { reason: 'invalid-role', role: hello.role })
      socket.end(encodeNdjson({ type: 'hello', ok: false, error: 'Invalid role' }))
      return
    }
    if (hello.role === 'stream' && !this.clients.has(hello.clientId)) {
      socket.end(encodeNdjson({ type: 'hello', ok: false, error: 'Stream before control' }))
      return
    }
    this.options.log.log('client-hello-accepted', { role: hello.role, clientId: hello.clientId })
    socket.write(encodeNdjson({ type: 'hello', ok: true, daemon: this.options.identity }))

    if (hello.role === 'control') {
      this.installControlSocket(socket, hello.clientId)
      return
    }
    const client = this.clients.get(hello.clientId)!
    this.installStreamSocket(socket, client)
    client.authenticatedPairEstablished = true
    this.options.onAuthenticatedPair()
  }

  private installControlSocket(socket: Socket, clientId: string): void {
    const previous = this.clients.get(clientId)
    const client: ConnectedDaemonClient = {
      clientId,
      controlSocket: socket,
      streamSocket: null,
      authenticatedPairEstablished: false
    }
    this.clients.set(clientId, client)
    if (previous) {
      // A reconnect under the same id replaces the old pair.
      this.options.onClientDisconnected(clientId)
      previous.streamSocket?.destroy()
      previous.controlSocket.destroy()
    }
    const decoder = new StringDecoder('utf8')
    const parser = createNdjsonParser(
      (message) => {
        if (isDaemonRequestFrame(message)) {
          this.options.onControlRequest(socket, clientId, message)
          return
        }
        this.options.log.log('client-frame-rejected', { clientId })
        socket.destroy()
      },
      () => {}
    )
    socket.removeAllListeners('data')
    socket.on('data', (chunk) => parser.feed(decoder.write(chunk)))
    socket.on('close', () => {
      const current = this.clients.get(clientId)
      if (current?.controlSocket !== socket) {
        return
      }
      this.options.onClientDisconnected(clientId)
      const wasFullyAuthenticated = current.authenticatedPairEstablished
      current.streamSocket?.destroy()
      this.clients.delete(clientId)
      if (
        wasFullyAuthenticated &&
        ![...this.clients.values()].some((other) => other.authenticatedPairEstablished) &&
        this.options.isAcceptingWork()
      ) {
        this.options.onLastAuthenticatedClientDisconnected()
      }
      this.options.onTransportChanged()
    })
  }

  private installStreamSocket(socket: Socket, client: ConnectedDaemonClient): void {
    const previous = client.streamSocket
    socket.removeAllListeners('data')
    // Probe half-open peers; local pipes and SSH relay stalls still need the producer watchdog.
    socket.setKeepAlive(true, STREAM_SOCKET_KEEPALIVE_DELAY_MS)
    // The stream is write-only from here; drop anything the client sends.
    socket.on('data', () => {})
    client.streamSocket = socket
    if (previous) this.options.onStreamReplaced(client.clientId)
    const drain = (): void => {
      if (this.clients.get(client.clientId) === client && client.streamSocket === socket) {
        this.options.onStreamDrain(client.clientId)
      }
    }
    socket.on('drain', drain)
    const cleanup = (): void => {
      socket.removeListener('drain', drain)
      socket.removeListener('close', cleanup)
      socket.removeListener('error', cleanup)
      if (this.clients.get(client.clientId) !== client || client.streamSocket !== socket) {
        return
      }
      client.streamSocket = null
      // Without its stream the client cannot read output; the pair goes as a whole.
      client.controlSocket.destroy()
    }
    socket.on('close', cleanup)
    socket.on('error', cleanup)
    previous?.destroy()
  }
}
