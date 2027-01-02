/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/server/
 * daemon-server.ts, daemon-server-lifecycle.ts and daemon-control-request.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Kept from Orca: listen on a private bind name and publish it through the endpoint ownership
 * protocol, the token written 0600 only after the endpoint and PID record are ours, the
 * ownership watch, never removing the canonical endpoint on exit, the two-minute initial
 * adoption window, and retiring once idle after the last client leaves. Moshi adds: the daemon
 * writes terminal history itself and restores dead terminals from it at start; `retire` lets a
 * newer daemon's client tell an older one to exit when its last terminal closes; any number of
 * clients may attach to one terminal.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { createServer, type Server, type Socket } from 'node:net'
import { DaemonEndpointLifecycle } from '../endpoint/daemon-endpoint-lifecycle'
import { ensureDaemonSocketDir, isDaemonNamedPipe } from '../endpoint/daemon-socket-endpoint-path'
import { DaemonEndpointUnavailableError } from '../endpoint/daemon-endpoint-ownership'
import { probeSocketConnect } from '../endpoint/daemon-endpoint-probe'
import { PRIVATE_DIR_MODE, tightenPathMode } from '../endpoint/daemon-private-file-modes'
import { createNoopDaemonLog, type DaemonLog } from '../shared/daemon-log'
import { encodeNdjson, NDJSON_MAX_LINE_BYTES } from '../shared/ndjson-framer'
import { MCP_BRIDGE_MAX_FRAME_BYTES, MCP_REVERSE_CAPABILITY } from '../../shared/mcp/mcp-bridge-protocol'
import {
  DAEMON_CAPABILITIES,
  NOTIFY_PREFIX,
  PROTOCOL_VERSION,
  type DaemonEvent,
  type DaemonIdentity,
  type DaemonRequestFrame
} from '../protocol/daemon-protocol'
import { DaemonClientConnections } from './daemon-client-connections'
import { isHelloFrame } from './daemon-client-frame-guards'
import { McpRelay } from './daemon-mcp-relay'
import { DaemonStreamBatcher } from '../transport/daemon-stream-batcher'
import { TerminalHost } from './terminal-host'
import { createRequestRouter } from './daemon-request-router'
import { KILL_ESCALATION_MS, type Session, type SpawnPty } from '../session/session'
import { HistoryStore, HISTORY_FLUSH_INTERVAL_MS } from '../history/history-store'
import { HistoryReader } from '../history/history-reader'
import { dirname } from 'node:path'
import { hookRegistryContent, removeHookRegistry, writeHookRegistry } from '../daemon-hook-registry'
import { AgentResumeStore } from './agent-resume-store'

export type DaemonServerOptions = {
  socketPath: string
  tokenPath: string
  pidPath?: string
  launchNonce?: string
  startedAtMs?: number
  daemonVersion?: string
  protocolVersion?: number
  /** What the hello says this daemon can do; default DAEMON_CAPABILITIES ([] stands in an older daemon in tests). */
  capabilities?: readonly string[]
  /** Where terminal history is written; absent: no history (tests). */
  historyDir?: string
  /** Rebuild terminals whose daemon died from historyDir at start (default true with history). */
  restoreHistory?: boolean
  historyFlushIntervalMs?: number
  relayOnly?: boolean
  /** Called after the endpoint is ours and before the token exists (PID record). */
  publishEndpointOwnership?: () => void
  spawnPty: SpawnPty
  /** Login shell for new terminals; default $SHELL. */
  shell?: string
  /** Extra environment of every terminal (MOSHI_NODE, MOSHI_PANE_TOOL for the hook). */
  terminalEnv?: Record<string, string>
  /**
   * HOME of the hook's payload files (~/.moshi/state); default $HOME. Only when given are a
   * terminal's files removed when it ends (the daemon entry always gives it).
   */
  homeDir?: string
  /**
   * ~/.moshi/daemons entry naming this daemon's moshi-pane for hooks run outside its terminals
   * (daemon-hook-registry.ts); written while serving, removed on stop.
   */
  hookRegistry?: { path: string; node: string; tool: string }
  /** How often the terminals' Agents are checked for having exited on their own (resume records). */
  agentCheckIntervalMs?: number
  log?: DaemonLog
  initialAdoptionTimeoutMs?: number
  /** The daemon stopped serving (idle, retired, shutdown); the entry exits the process. */
  onStopped?: (reason: DaemonStopReason) => void
}

export type DaemonStopReason = 'idle' | 'shutdown' | 'signal' | 'ownership-lost'

type Attachment = { detach: () => void }

export class DaemonServer {
  private static readonly INITIAL_ADOPTION_TIMEOUT_MS = 2 * 60 * 1000
  private static readonly AGENT_CHECK_INTERVAL_MS = 2_000

  readonly host: TerminalHost
  readonly identity: DaemonIdentity
  private readonly log: DaemonLog
  private readonly token = randomUUID()
  private readonly connections: DaemonClientConnections
  private readonly greetingSockets = new Set<Socket>()
  private readonly mcpRelay: McpRelay
  private readonly batcher: DaemonStreamBatcher
  private readonly endpoint: DaemonEndpointLifecycle
  private readonly history: HistoryStore | null
  private readonly attachments = new Map<string, Map<string, Attachment>>()
  private readonly route: ReturnType<typeof createRequestRouter>
  private server: Server | null = null
  private state: 'new' | 'running' | 'stopping' | 'stopped' = 'new'
  private retirementRequested = false
  private retiredByRequest = false
  private adoptionTimer: ReturnType<typeof setTimeout> | null = null
  private stopPromise: Promise<void> | null = null
  private hookRegistryContent: string | null = null
  private readonly agentResume: AgentResumeStore | null
  private agentCheckTimer: ReturnType<typeof setInterval> | null = null

  constructor(private readonly options: DaemonServerOptions) {
    this.log = options.log ?? createNoopDaemonLog()
    const launchNonce = options.launchNonce ?? randomUUID()
    this.identity = {
      pid: process.pid,
      startedAtMs: options.startedAtMs ?? Math.round(Date.now() - process.uptime() * 1000),
      launchNonce,
      daemonVersion: options.daemonVersion ?? '0.0.0',
      protocolVersion: options.protocolVersion ?? PROTOCOL_VERSION,
      capabilities: [...(options.capabilities ?? DAEMON_CAPABILITIES)]
    }
    this.mcpRelay = new McpRelay(dirname(options.tokenPath), this.identity, this.log, () => this.reevaluateIdle())
    this.history = !options.relayOnly && options.historyDir
      ? new HistoryStore(
          options.historyDir,
          { pid: process.pid, nonce: launchNonce, startedAtMs: this.identity.startedAtMs },
          this.log,
          options.historyFlushIntervalMs ?? HISTORY_FLUSH_INTERVAL_MS
        )
      : null
    this.batcher = new DaemonStreamBatcher(
      (clientId) => this.connections.get(clientId)?.streamSocket,
      {
        isOnlyReader: (clientId, sessionId) => {
          const clients = this.attachments.get(sessionId)
          return clients?.size === 1 && clients.has(clientId)
        },
        onProducerBackpressureChanged: (sessionId, paused, onStall) =>
          this.host.find(sessionId)?.setStreamPaused(paused, onStall)
      }
    )
    // Only where the hook's files are kept (the daemon entry always says): the records live there.
    this.agentResume = !options.relayOnly && options.homeDir
      ? new AgentResumeStore({
          home: options.homeDir,
          log: this.log,
          self: { pid: this.identity.pid, nonce: launchNonce, startedAtMs: this.identity.startedAtMs }
        })
      : null
    this.host = new TerminalHost({
      spawnPty: options.spawnPty,
      daemonSocketPath: options.socketPath,
      // moshi-pane finds the daemon by MOSHI_DAEMON and its token here (a long runtime path moves
      // the socket to a short directory, away from the token).
      terminalEnv: { ...options.terminalEnv, MOSHI_DAEMON_TOKEN_FILE: options.tokenPath },
      ...(options.shell ? { shell: options.shell } : {}),
      history: this.history,
      ...(options.homeDir ? { hookStateHome: options.homeDir } : {}),
      ...(this.agentResume ? { agentResume: this.agentResume } : {}),
      log: this.log,
      onProgramStatus: (sessionId, programStatus) =>
        this.broadcast(sessionId, { type: 'event', event: 'programStatus', sessionId, programStatus }),
      onSubagents: (sessionId, subagents) =>
        this.broadcast(sessionId, { type: 'event', event: 'subagents', sessionId, subagents, observedAtMs: Date.now() }),
      onCreated: (session) =>
        this.broadcast(session.id, { type: 'event', event: 'created', sessionId: session.id, info: session.info() }),
      onClosed: (sessionId, _exitCode, _signal, terminal) => {
        for (const clients of this.attachments.get(sessionId)?.values() ?? []) {
          clients.detach()
        }
        this.attachments.delete(sessionId)
        this.batcher.readersChanged()
        this.broadcast(sessionId, { type: 'event', event: 'closed', sessionId, terminal })
        this.reevaluateIdle()
      }
    })
    this.connections = new DaemonClientConnections({
      token: this.token,
      protocolVersion: this.identity.protocolVersion,
      identity: this.identity,
      log: this.log,
      isAcceptingWork: () => this.state === 'running',
      onTransportChanged: () => this.reevaluateIdle(),
      onConnectionAccepted: () => this.cancelAdoptionTimer(),
      onAuthenticatedPair: () => {
        this.cancelAdoptionTimer()
        if (!this.retiredByRequest && !this.endpoint.lost) {
          this.retirementRequested = false
        }
      },
      onLastAuthenticatedClientDisconnected: () => {
        this.retirementRequested = true
      },
      onControlRequest: (socket, clientId, request) => {
        // Unhandled request rejections are fatal to the daemon.
        this.handleRequest(socket, clientId, request).catch((error: unknown) => {
          this.log.log('client-request-failed', {
            error: error instanceof Error ? error.message : String(error)
          })
        })
      },
      onStreamDrain: (clientId) => this.batcher.flush(clientId),
      onStreamReplaced: (clientId) => {
        this.batcher.clear(clientId)
        // Only a new snapshot can replace the bytes left in the old stream's socket.
        for (const [sessionId, clients] of this.attachments) {
          if (clients.has(clientId)) this.batcher.enqueueControl(clientId, sessionId, { type: 'event', event: 'dataGap', sessionId })
        }
      },
      onClientDisconnected: (clientId) => this.detachClient(clientId)
    })
    this.endpoint = new DaemonEndpointLifecycle({
      socketPath: options.socketPath,
      tokenPath: options.tokenPath,
      pidPath: options.pidPath ?? null,
      launchNonce,
      token: this.token,
      publishEndpointOwnership: options.publishEndpointOwnership ?? (() => {}),
      log: this.log,
      isServing: () => this.state === 'running',
      onOwnershipLost: () => {
        this.retirementRequested = true
        this.reevaluateIdle()
      }
    })
    this.route = createRequestRouter({
      host: this.host,
      identity: this.identity,
      relayOnly: options.relayOnly,
      attach: (clientId, session, attachmentId) => this.attach(clientId, session, attachmentId),
      detach: (clientId, sessionId) => this.detach(clientId, sessionId),
      broadcastOptions: (session) =>
        this.broadcast(session.id, {
          type: 'event',
          event: 'options',
          sessionId: session.id,
          options: session.getOptions()
        }),
      broadcastSubagents: (session) =>
        this.broadcast(session.id, { type: 'event', event: 'subagents', sessionId: session.id, subagents: session.getSubagents(), observedAtMs: Date.now() }),
      retire: () => {
        this.retiredByRequest = true
        this.retirementRequested = true
        this.reevaluateIdle()
      },
      restoreOrphans: () => this.restoreOrphans(),
      shutdown: (killTerminals) => void this.stop('shutdown', killTerminals),
      homeDir: options.homeDir ?? process.env.HOME ?? homedir(),
      ...(this.agentResume ? { resume: this.agentResume } : {}),
      isAcceptingTerminals: () =>
        !options.relayOnly && this.state === 'running' && !this.retiredByRequest && !this.endpoint.hasLostOwnership()
    })
  }

  async start(): Promise<void> {
    if (this.state !== 'new') {
      throw new Error('Daemon server already started')
    }
    mkdirSync(dirname(this.options.tokenPath), { recursive: true, mode: PRIVATE_DIR_MODE })
    tightenPathMode(dirname(this.options.tokenPath), PRIVATE_DIR_MODE)
    // A relocated (short) socket directory must be private and ours before binding in it.
    const namedPipe = isDaemonNamedPipe(this.options.socketPath)
    if (!namedPipe) {
      ensureDaemonSocketDir(this.options.socketPath)
      mkdirSync(dirname(this.options.socketPath), { recursive: true, mode: PRIVATE_DIR_MODE })
    }
    await new Promise<void>((resolve, reject) => {
      const server = createServer((socket) => this.accept(socket))
      this.server = server
      let settled = false
      server.on('error', (error: NodeJS.ErrnoException) => {
        if (!settled) {
          settled = true
          this.server = null
          if (namedPipe && error.code === 'EADDRINUSE') {
            // Windows reserves the pipe at listen(). Only a reachable incumbent is adoptable.
            void probeSocketConnect(this.options.socketPath).then((outcome) => {
              reject(new DaemonEndpointUnavailableError(outcome === 'connected' ? 'occupied' : 'inconclusive'))
            }, reject)
          } else {
            reject(error)
          }
          return
        }
        this.log.log('server-error', { message: error.message })
      })
      const bindPath = this.endpoint.bindPath()
      server.listen(bindPath, () => {
        this.endpoint.secureBindPath(bindPath)
        this.endpoint.publish(bindPath).then(
          () => {
            settled = true
            resolve()
          },
          (error: unknown) => {
            settled = true
            this.server = null
            server.close()
            this.endpoint.abandonBindPath(bindPath)
            reject(error)
          }
        )
      })
    })
    this.state = 'running'
    this.endpoint.startOwnershipWatch()
    if (!this.options.relayOnly) this.publishHookRegistry()
    if (this.agentResume) {
      this.agentCheckTimer = setInterval(
        () => this.host.checkAgentProcesses(),
        this.options.agentCheckIntervalMs ?? DaemonServer.AGENT_CHECK_INTERVAL_MS
      )
      this.agentCheckTimer.unref()
    }
    if (this.history) {
      this.history.start()
      if (this.options.restoreHistory !== false) {
        await this.restoreOrphans()
      }
    }
    if (this.state !== 'running') return
    this.adoptionTimer = setTimeout(() => {
      this.adoptionTimer = null
      // Nobody came for a fresh daemon: retire as soon as it is idle.
      this.retirementRequested = true
      this.reevaluateIdle()
    }, this.options.initialAdoptionTimeoutMs ?? DaemonServer.INITIAL_ADOPTION_TIMEOUT_MS)
    this.adoptionTimer.unref()
  }

  private accept(socket: Socket): void {
    this.greetingSockets.add(socket)
    socket.on('error', () => socket.destroy())
    socket.once('close', () => {
      if (this.greetingSockets.delete(socket)) this.reevaluateIdle()
    })
    const parts: Buffer[] = []
    let bytes = 0
    const onData = (chunk: Buffer): void => {
      let start = 0
      while (start < chunk.length) {
        const newline = chunk.indexOf(0x0a, start)
        const part = chunk.subarray(start, newline === -1 ? chunk.length : newline + 1)
        bytes += part.length
        if (bytes > NDJSON_MAX_LINE_BYTES + 1) {
          socket.destroy()
          return
        }
        parts.push(part)
        if (newline === -1) return
        const line = Buffer.concat(parts, bytes)
        parts.length = 0
        bytes = 0
        start = newline + 1
        const raw = line.toString('utf8')
        if (!raw.trim()) continue

        socket.off('data', onData)
        let hello: unknown
        try { hello = JSON.parse(raw) } catch { /* The terminal handshake handles malformed JSON. */ }
        if (isHelloFrame(hello) && hello.role === 'mcp') {
          this.acceptMcp(socket, hello, line.length - 1)
        } else {
          this.greetingSockets.delete(socket)
          this.connections.accept(socket)
          socket.emit('data', line)
        }
        // SSH can deliver the first request in the same chunk as hello.
        if (!socket.destroyed && !socket.writableEnded && start < chunk.length) {
          socket.emit('data', chunk.subarray(start))
        }
        return
      }
    }
    socket.on('data', onData)
  }

  private acceptMcp(socket: Socket, hello: { version: number; token: string }, bytes: number): void {
    if (bytes > MCP_BRIDGE_MAX_FRAME_BYTES) {
      socket.destroy()
      return
    }
    const token = Buffer.from(hello.token)
    const expected = Buffer.from(this.token)
    const error = hello.version !== this.identity.protocolVersion ? 'Protocol version mismatch'
      : token.length !== expected.length || !timingSafeEqual(token, expected) ? 'Invalid token'
        : !this.identity.capabilities?.includes(MCP_REVERSE_CAPABILITY) || isDaemonNamedPipe(this.options.socketPath)
          ? 'Invalid role' : undefined
    if (error || this.state !== 'running') {
      socket.end(encodeNdjson(error ? { type: 'hello', ok: false, error } : {
        type: 'hello', ok: false, error: 'Daemon temporarily unavailable; reconnect', retryable: true
      }))
      return
    }
    this.greetingSockets.delete(socket)
    socket.write(encodeNdjson({ type: 'hello', ok: true, daemon: this.identity, capabilities: [MCP_REVERSE_CAPABILITY] }))
    this.mcpRelay.accept(socket)
  }

  /**
   * Stop serving. 'shutdown' with killTerminals ends every terminal (history removed); every other
   * stop flushes history and leaves the terminals restorable by the next daemon. Either way the
   * terminals' processes are ended before this resolves (and so before the daemon process exits):
   * hung up, and SIGKILLed by process group if still there after KILL_ESCALATION_MS, so no program
   * that ignores SIGHUP outlives the daemon as an orphan while its terminal is cold-restored.
   */
  stop(reason: DaemonStopReason, killTerminals = false): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise
    }
    if (this.state === 'new') {
      this.state = 'stopped'
      this.endpoint.retireUnstarted()
      this.stopPromise = Promise.resolve()
      return this.stopPromise
    }
    this.state = 'stopping'
    // From here the daemon ends the terminals' processes itself: their Agents did not exit.
    if (this.agentCheckTimer) {
      clearInterval(this.agentCheckTimer)
      this.agentCheckTimer = null
    }
    this.stopPromise = (async () => {
      this.cancelAdoptionTimer()
      this.endpoint.stopOwnershipWatch()
      const relayClosed = this.mcpRelay.close()
      if (killTerminals) {
        this.host.killAll()
        await this.waitForNoTerminals(5_000)
      }
      if (this.history) {
        this.history.stop()
        await this.history.flushAllNow()
      }
      if (!killTerminals) {
        // The terminals are not ending: readers see the daemon go, not an exit of each terminal.
        for (const clients of this.attachments.values()) {
          for (const attachment of clients.values()) {
            attachment.detach()
          }
        }
        this.attachments.clear()
        this.batcher.clear()
        // Bounded wait rather than orphans: the process stays until its terminals' processes
        // are gone (hangup, then SIGKILL of the process group after KILL_ESCALATION_MS).
        await this.host.endProcessesKeepingHistory(KILL_ESCALATION_MS, 1_000)
      }
      this.host.disposeAll()
      // Never the canonical endpoint: removing it could delete a replacement's name.
      this.endpoint.unlinkOwnedArtifacts()
      if (this.options.hookRegistry && this.hookRegistryContent) {
        removeHookRegistry(this.options.hookRegistry.path, this.hookRegistryContent)
      }
      this.batcher.clear()
      // Let queued replies reach their sockets before the transports go.
      await new Promise((resolve) => setImmediate(resolve))
      this.connections.dispose()
      for (const socket of this.greetingSockets) socket.destroy()
      this.greetingSockets.clear()
      const server = this.server
      this.server = null
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
      await relayClosed
      this.state = 'stopped'
      this.log.log('daemon-stopped', { reason })
      this.options.onStopped?.(reason)
    })()
    return this.stopPromise
  }

  private publishHookRegistry(): void {
    const registry = this.options.hookRegistry
    if (!registry) {
      return
    }
    const content = hookRegistryContent({
      node: registry.node,
      tool: registry.tool,
      socketPath: this.options.socketPath,
      tokenPath: this.options.tokenPath
    })
    if (!content) {
      this.log.log('hook-registry-skipped', { reason: 'unusable path' })
      return
    }
    try {
      writeHookRegistry(registry.path, content)
      this.hookRegistryContent = content
    } catch (error) {
      this.log.log('hook-registry-failed', { error: error instanceof Error ? error.message : String(error) })
    }
  }

  /** Cold-restore the terminals in history whose daemon is gone (at start, and on request). */
  async restoreOrphans(): Promise<string[]> {
    if (!this.history || this.options.restoreHistory === false || this.state !== 'running') {
      return []
    }
    const restored = await this.host.restoreFromHistory(
      new HistoryReader(this.history.basePath),
      { pid: process.pid, nonce: this.identity.launchNonce, startedAtMs: this.identity.startedAtMs },
      dirname(this.options.pidPath ?? this.history.basePath)
    )
    if (restored.length > 0) {
      this.log.log('cold-restore', { count: restored.length })
    }
    return restored
  }

  /** Orca's name for an ordinary stop (tests). */
  shutdown(): Promise<void> {
    return this.stop('shutdown')
  }

  private async waitForNoTerminals(timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.host.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }

  private cancelAdoptionTimer(): void {
    if (this.adoptionTimer) {
      clearTimeout(this.adoptionTimer)
      this.adoptionTimer = null
    }
  }

  private reevaluateIdle(): void {
    if (this.state !== 'running' || !this.retirementRequested || this.host.size > 0) {
      return
    }
    // A retired or displaced daemon leaves once its terminals are gone, whoever is connected;
    // otherwise only when nobody is connected any more.
    const transports = this.connections.transportCount + this.mcpRelay.connectionCount + this.greetingSockets.size
    if (this.retiredByRequest || this.endpoint.lost || transports === 0) {
      void this.stop(this.endpoint.lost ? 'ownership-lost' : 'idle')
    }
  }

  /**
   * One subscription per client and terminal, made by the first attach. A later attach of the
   * same client (a second view, or a redraw) keeps it: re-subscribing would let output queued
   * for the old subscription arrive after the new snapshot that already holds it. With an
   * attachment id the client learns from the marker where its new snapshot sits in the stream;
   * without one (an older client, one view per terminal) the queued output is dropped instead.
   */
  private attach(clientId: string, session: Session, attachmentId: string | undefined): void {
    let clients = this.attachments.get(session.id)
    if (!clients) {
      clients = new Map()
      this.attachments.set(session.id, clients)
    }
    const sessionId = session.id
    if (clients.has(clientId)) {
      if (attachmentId === undefined) {
        this.batcher.clearSession(clientId, sessionId)
      }
    } else {
      this.subscribe(clients, clientId, session)
      this.batcher.readersChanged()
    }
    if (attachmentId !== undefined) {
      this.batcher.enqueueControl(clientId, sessionId, { type: 'event', event: 'attached', sessionId, attachmentId })
    }
  }

  private subscribe(clients: Map<string, Attachment>, clientId: string, session: Session): void {
    const sessionId = session.id
    const unsubscribe = session.attach({
      onData: (data) => this.batcher.enqueue(clientId, sessionId, data),
      onExit: (exitCode, signal) =>
        this.batcher.enqueueControl(clientId, sessionId, {
          type: 'event',
          event: 'exit',
          sessionId,
          terminal: { id: sessionId, pid: session.pid, ...session.identity },
          exitCode,
          signal
        })
    })
    clients.set(clientId, { detach: unsubscribe })
  }

  private detach(clientId: string, sessionId: string): boolean {
    const clients = this.attachments.get(sessionId)
    const attachment = clients?.get(clientId)
    if (!clients || !attachment) {
      return false
    }
    attachment.detach()
    clients.delete(clientId)
    if (!clients.size) this.attachments.delete(sessionId)
    this.batcher.clearSession(clientId, sessionId)
    return true
  }

  private detachClient(clientId: string): void {
    for (const [sessionId, clients] of this.attachments) {
      const attachment = clients.get(clientId)
      if (attachment) {
        attachment.detach()
        clients.delete(clientId)
      }
      if (clients.size === 0) {
        this.attachments.delete(sessionId)
      }
    }
    this.batcher.clear(clientId)
  }

  private broadcast(sessionId: string, event: DaemonEvent): void {
    for (const client of this.connections.values()) {
      if (client.streamSocket) {
        this.batcher.enqueueControl(client.clientId, sessionId, event)
      }
    }
  }

  private async handleRequest(socket: Socket, clientId: string, request: DaemonRequestFrame): Promise<void> {
    const isNotify = request.id.startsWith(NOTIFY_PREFIX)
    try {
      const result = await this.route(clientId, request)
      if (!isNotify && !socket.destroyed) {
        socket.write(encodeNdjson({ id: request.id, ok: true, payload: result }))
      }
    } catch (error) {
      if (socket.destroyed) return
      const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
        ? error.code : undefined
      if (isNotify && (code === 'ESTALE' || code === 'ENOTERMINAL')) {
        const { id, expectedLineageId, expectedGeneration, expectedPid } = request.payload as Record<string, unknown>
        if (typeof id === 'string' && typeof expectedLineageId === 'string' &&
            typeof expectedGeneration === 'number' && (expectedPid === undefined || typeof expectedPid === 'number')) {
          socket.write(encodeNdjson({
            type: 'event', event: 'inputInterrupted', sessionId: id, notificationId: request.id,
            terminal: { id, lineageId: expectedLineageId, generation: expectedGeneration, pid: expectedPid ?? 0 }
          }))
        }
      } else if (!isNotify) {
        socket.write(
          encodeNdjson({
            id: request.id,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {})
          })
        )
      }
    }
  }
}
