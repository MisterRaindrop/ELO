import { createHash } from 'node:crypto'
import { chmodSync, rmSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import {
  isMcpBridgeClientFrame,
  MCP_BRIDGE_MAX_FRAME_BYTES,
  MCP_BRIDGE_PROTOCOL_VERSION as v,
  MCP_REVERSE_DAEMON_TIMEOUT_MS,
  MCP_REVERSE_MAX_CONCURRENT,
  type McpBridgeErrorCode,
  type McpBridgeServerFrame,
  type McpProxyDescriptor,
  type McpReverseDaemonFrame,
  type McpReverseMacFrame
} from '../../shared/mcp/mcp-bridge-protocol'
import { readPrivateFile, writePrivateFile } from '../agent/private-files'
import { ensureDaemonSocketDir, ensureOwnedPrivateDir, resolveDaemonSocketPath } from '../endpoint/daemon-socket-endpoint-path'
import type { DaemonIdentity } from '../protocol/daemon-protocol'
import type { DaemonLog } from '../shared/daemon-log'
import { createNdjsonParser, encodeNdjson } from '../shared/ndjson-framer'

const FRAME_OPTIONS = { maxLineBytes: MCP_BRIDGE_MAX_FRAME_BYTES }
const DESCRIPTOR_LIMIT = 64 * 1024
const PROXY_CLIENT_LIMIT = 256
const SUBSCRIBE_TIMEOUT_MS = 5_000
const WRITE_QUEUE_BYTES = 4 * MCP_BRIDGE_MAX_FRAME_BYTES
const OFFLINE = 'The local ELO connection was lost. Try again. Write operations are not retried automatically.'

type Registration = {
  order: number
  registeredAtMs: number
  macLabel: string
  profile: string
  tools?: unknown[]
}
type Upstream = { socket: Socket; registration?: Registration; pending: Map<string, Pending> }
type Subscriber = {
  socket: Socket
  // undefined: waiting for subscribe. null: subscribes to any profile.
  profile?: string | null
  subscribeTimer: NodeJS.Timeout
  pending: Map<string, Pending>
}
type Pending = {
  upstream: Upstream
  subscriber: Subscriber
  id: string
  requestId: string
  timer: NodeJS.Timeout
}
type Proxy = { server: Server; socketPath: string; descriptorPath: string }

function listenForFrames(socket: Socket, handle: (frame: unknown) => void, onError: (error: unknown) => void): void {
  const decoder = new StringDecoder('utf8')
  const parser = createNdjsonParser((frame) => {
    if (socket.destroyed || socket.writableEnded) return
    try {
      handle(frame)
    } catch (error) {
      onError(error)
      socket.destroy()
    }
  }, () => socket.destroy(), FRAME_OPTIONS)
  socket.on('data', (chunk: Buffer) => parser.feed(decoder.write(chunk)))
}

function writeFrame(socket: Socket, line: string): boolean {
  if (socket.destroyed || socket.writableEnded) return false
  if (socket.writableLength + Buffer.byteLength(line) > WRITE_QUEUE_BYTES) {
    socket.destroy()
    return false
  }
  socket.write(line)
  return true
}

function rpcError(id: string, code: McpBridgeErrorCode, message: string): McpBridgeServerFrame {
  return { v, kind: 'rpc_error', id, code, message }
}

function ready(registration: Registration): McpBridgeServerFrame {
  const { profile, macLabel, tools } = registration
  return { v, kind: 'ready', profile, macLabel, tools }
}

function isMacFrame(value: unknown): value is McpReverseMacFrame {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const frame = value as Record<string, unknown>
  switch (frame.type) {
    case 'mcp.register':
      return typeof frame.macLabel === 'string' && typeof frame.profile === 'string' &&
        (frame.toolsCache === undefined || Array.isArray(frame.toolsCache))
    case 'mcp.update_tools': return Array.isArray(frame.toolsCache)
    case 'mcp.response': return typeof frame.requestId === 'string'
    case 'mcp.unregister': return true
    default: return false
  }
}

function peerUidMatches(socket: Socket, uid: number): boolean {
  type ReadCredentials = () => { uid: number } | undefined
  const peer = socket as Socket & {
    getPeerCredentials?: ReadCredentials
    _handle?: { getPeerCredentials?: ReadCredentials }
  }
  // Stock Node relies on the private directory and socket modes when credentials are unavailable.
  const credentials = peer.getPeerCredentials?.() ?? peer._handle?.getPeerCredentials?.()
  return credentials === undefined || credentials.uid === uid
}

export class McpRelay {
  private readonly runtimeDir: string
  private readonly shortId: string
  private readonly upstreams = new Set<Upstream>()
  private readonly subscribers = new Set<Subscriber>()
  private readonly drainingProxies = new Set<Promise<void>>()
  private proxy: Proxy | undefined
  private republishTimer: NodeJS.Timeout | undefined
  private registrationOrder = 0
  private requestSequence = 0
  private closed = false

  constructor(
    runtimeDir: string,
    private readonly identity: DaemonIdentity,
    private readonly log: DaemonLog,
    private readonly onTransportChanged: () => void
  ) {
    this.runtimeDir = resolve(runtimeDir)
    this.shortId = createHash('sha256')
      .update(`${identity.pid}:${identity.launchNonce}:${identity.startedAtMs}`)
      .digest('hex').slice(0, 16)
  }

  get connectionCount(): number {
    return this.upstreams.size
  }

  accept(socket: Socket): void {
    if (this.closed) {
      socket.destroy()
      return
    }
    const upstream: Upstream = { socket, pending: new Map() }
    this.upstreams.add(upstream)
    socket.once('close', () => {
      this.unregister(upstream)
      if (this.upstreams.delete(upstream)) this.onTransportChanged()
    })
    listenForFrames(socket, (frame) => this.onMacFrame(upstream, frame), (error) => this.report(error))
  }

  async close(): Promise<void> {
    this.closed = true
    for (const upstream of this.upstreams) {
      this.failPending(upstream)
      upstream.registration = undefined
      upstream.socket.destroy()
    }
    this.upstreams.clear()
    this.unpublish()
    await Promise.all(this.drainingProxies)
  }

  private active(): Upstream | undefined {
    let selected: Upstream | undefined
    for (const upstream of this.upstreams) {
      const candidate = upstream.registration
      const previous = selected?.registration
      if (candidate && (!previous || candidate.registeredAtMs > previous.registeredAtMs ||
          (candidate.registeredAtMs === previous.registeredAtMs && candidate.order > previous.order))) {
        selected = upstream
      }
    }
    return selected
  }

  private onMacFrame(upstream: Upstream, frame: unknown): void {
    if (!isMacFrame(frame)) throw new Error('Invalid MCP upstream frame')
    switch (frame.type) {
      case 'mcp.register': {
        const registration: Registration = {
          order: ++this.registrationOrder,
          registeredAtMs: Math.max(Date.now(), this.active()?.registration?.registeredAtMs ?? 0),
          macLabel: frame.macLabel,
          profile: frame.profile,
          tools: frame.toolsCache
        }
        const proxy = this.proxy ?? this.openProxy()
        try {
          this.publish(proxy, registration)
        } catch (error) {
          if (!this.active()) this.unpublish()
          throw error
        }
        upstream.registration = registration
        this.sendMac(upstream, { type: 'mcp.registered', proxySocketPath: proxy.socketPath, descriptorPath: proxy.descriptorPath, active: true })
        this.broadcast(registration)
        break
      }
      case 'mcp.update_tools': {
        const active = this.active()
        if (!upstream.registration || !active?.registration || !this.proxy) throw new Error('MCP upstream has not registered')
        const registration = { ...upstream.registration, tools: frame.toolsCache }
        encodeNdjson(ready(registration), MCP_BRIDGE_MAX_FRAME_BYTES)
        const published = active === upstream ? registration : active.registration
        this.publish(this.proxy, published)
        upstream.registration = registration
        this.broadcast(published)
        break
      }
      case 'mcp.response': {
        const pending = upstream.pending.get(frame.requestId)
        if (!pending) return
        this.take(pending)
        this.reply(pending.subscriber, 'error' in frame
          ? rpcError(pending.id,
            typeof frame.error?.code === 'string' ? frame.error.code : 'internal_error',
            typeof frame.error?.message === 'string' ? frame.error.message : 'Invalid MCP upstream error')
          : { v, kind: 'rpc_result', id: pending.id, payload: frame.payload ?? null })
        break
      }
      case 'mcp.unregister': this.unregister(upstream); break
    }
  }

  private openProxy(): Proxy {
    const uid = process.getuid?.()
    if (uid === undefined) throw new Error('MCP relay requires a Unix socket')
    const directory = join(this.runtimeDir, 'mcp-proxies')
    const socketPath = resolveDaemonSocketPath(this.runtimeDir, `mcp-proxy-${this.shortId}.sock`)
    ensureOwnedPrivateDir(directory, uid)
    ensureDaemonSocketDir(socketPath, uid)
    ensureOwnedPrivateDir(dirname(socketPath), uid)

    const server = createServer((socket) => this.acceptSubscriber(socket, uid))
    server.on('error', (error) => this.report(error))
    server.listen(socketPath)
    if (!server.listening) throw new Error(`Could not bind MCP proxy socket ${socketPath}`)
    try {
      chmodSync(socketPath, 0o600)
    } catch (error) {
      server.close()
      throw error
    }
    this.proxy = { server, socketPath, descriptorPath: join(directory, `${this.shortId}.json`) }
    return this.proxy
  }

  private publish(proxy: Proxy, active: Registration): void {
    encodeNdjson(ready(active), MCP_BRIDGE_MAX_FRAME_BYTES)
    const descriptor: McpProxyDescriptor = {
      version: v,
      pid: this.identity.pid,
      launchNonce: this.identity.launchNonce,
      socketPath: proxy.socketPath,
      registeredAtMs: active.registeredAtMs,
      macLabel: active.macLabel,
      profile: active.profile,
      engine: 'node'
    }
    const contents = encodeNdjson(descriptor, DESCRIPTOR_LIMIT).trimEnd()
    const cache = encodeNdjson({ profile: active.profile, mode: 'remote', tools: active.tools ?? [] }, MCP_BRIDGE_MAX_FRAME_BYTES).trimEnd()
    writePrivateFile(join(this.runtimeDir, 'mcp-tools-cache.json'), cache)
    writePrivateFile(proxy.descriptorPath, contents)
    clearTimeout(this.republishTimer)
  }

  private removeDescriptor(proxy: Proxy): void {
    try {
      const raw = readPrivateFile(proxy.descriptorPath, DESCRIPTOR_LIMIT)
      if (!raw) return
      const descriptor = JSON.parse(raw) as McpProxyDescriptor
      if (descriptor.pid === this.identity.pid && descriptor.launchNonce === this.identity.launchNonce &&
          descriptor.socketPath === proxy.socketPath) {
        rmSync(proxy.descriptorPath, { force: true })
      }
    } catch (error) {
      this.report(error)
    }
  }

  private unpublish(): void {
    clearTimeout(this.republishTimer)
    const proxy = this.proxy
    this.proxy = undefined
    if (proxy) this.removeDescriptor(proxy)
    for (const subscriber of this.subscribers) this.disconnectSubscriber(subscriber, true)
    if (proxy) {
      const drained = new Promise<void>((done) => proxy.server.close(() => done()))
      this.drainingProxies.add(drained)
      void drained.then(() => this.drainingProxies.delete(drained))
    }
  }

  private publishActive(): void {
    const active = this.active()?.registration
    const proxy = this.proxy
    if (!active || !proxy) return
    try {
      this.publish(proxy, active)
    } catch (error) {
      this.report(error)
      this.removeDescriptor(proxy)
      this.republishTimer = setTimeout(() => this.publishActive(), 500)
      this.republishTimer.unref()
    }
  }

  private unregister(upstream: Upstream): void {
    if (!upstream.registration) return
    const wasActive = this.active() === upstream
    upstream.registration = undefined
    this.failPending(upstream)
    if (!wasActive) return
    const active = this.active()?.registration
    if (active) {
      this.publishActive()
      this.broadcast(active)
    } else {
      this.unpublish()
    }
  }

  private acceptSubscriber(socket: Socket, uid: number): void {
    socket.on('error', () => socket.destroy())
    try {
      if (!this.proxy || this.subscribers.size >= PROXY_CLIENT_LIMIT || !peerUidMatches(socket, uid)) {
        socket.destroy()
        return
      }
    } catch {
      socket.destroy()
      return
    }

    const subscriber: Subscriber = {
      socket, pending: new Map(), subscribeTimer: setTimeout(() => socket.destroy(), SUBSCRIBE_TIMEOUT_MS)
    }
    this.subscribers.add(subscriber)
    socket.once('close', () => this.disconnectSubscriber(subscriber))
    listenForFrames(socket, (frame) => {
      if (!isMcpBridgeClientFrame(frame)) throw new Error('Invalid MCP bridge frame')
      if (subscriber.profile === undefined) {
        const active = this.active()?.registration
        if (frame.kind !== 'subscribe' || !active || (frame.profile !== undefined && frame.profile !== active.profile)) {
          throw new Error('Expected MCP bridge subscribe for the active profile')
        }
        this.reply(subscriber, ready(active))
        subscriber.profile = frame.profile ?? null
        clearTimeout(subscriber.subscribeTimer)
      } else if (frame.kind === 'rpc') {
        this.request(subscriber, frame.id, frame.payload)
      } else if (frame.kind === 'cancel') {
        const pending = subscriber.pending.get(frame.id)
        if (pending) this.cancel(pending)
      } else {
        throw new Error('Invalid MCP bridge frame')
      }
    }, () => {})
  }

  private disconnectSubscriber(subscriber: Subscriber, drain = false): void {
    if (!this.subscribers.delete(subscriber)) return
    clearTimeout(subscriber.subscribeTimer)
    for (const pending of subscriber.pending.values()) this.cancel(pending)
    if (drain && !subscriber.socket.destroyed) {
      const socket = subscriber.socket
      socket.end()
      const timer = setTimeout(() => socket.destroy(), 250)
      timer.unref()
      socket.once('close', () => clearTimeout(timer))
    }
  }

  private broadcast(active: Registration): void {
    const line = encodeNdjson({ v, kind: 'tools_changed', tools: active.tools }, MCP_BRIDGE_MAX_FRAME_BYTES)
    for (const subscriber of this.subscribers) {
      if (subscriber.profile === undefined) continue
      if (subscriber.profile !== null && subscriber.profile !== active.profile) this.disconnectSubscriber(subscriber, true)
      else writeFrame(subscriber.socket, line)
    }
  }

  private request(subscriber: Subscriber, id: string, payload: unknown): void {
    const upstream = this.active()
    if (!upstream) {
      this.reply(subscriber, rpcError(id, 'upstream_offline', OFFLINE))
      return
    }
    if (subscriber.pending.has(id)) {
      this.reply(subscriber, rpcError(id, 'bad_request', 'Duplicate MCP request id'))
      return
    }
    if (upstream.pending.size >= MCP_REVERSE_MAX_CONCURRENT) {
      this.reply(subscriber, rpcError(id, 'internal_error', 'MCP upstream is busy'))
      return
    }
    const requestId = String(++this.requestSequence)
    let sent: boolean
    try {
      sent = this.sendMac(upstream, { type: 'mcp.request', requestId, payload })
    } catch {
      this.reply(subscriber, rpcError(id, 'payload_too_large', 'MCP request exceeds the frame limit'))
      return
    }
    if (!sent) {
      this.reply(subscriber, rpcError(id, 'upstream_offline', OFFLINE))
      this.unregister(upstream)
      return
    }
    const timer = setTimeout(() => {
      this.cancel(pending)
      this.reply(subscriber, rpcError(id, 'timeout', 'MCP request timed out'))
    }, MCP_REVERSE_DAEMON_TIMEOUT_MS)
    const pending: Pending = { upstream, subscriber, id, requestId, timer }
    upstream.pending.set(requestId, pending)
    subscriber.pending.set(id, pending)
  }

  private take(pending: Pending): void {
    pending.upstream.pending.delete(pending.requestId)
    pending.subscriber.pending.delete(pending.id)
    clearTimeout(pending.timer)
  }

  private cancel(pending: Pending): void {
    this.take(pending)
    this.sendMac(pending.upstream, { type: 'mcp.cancel', requestId: pending.requestId })
  }

  private failPending(upstream: Upstream): void {
    for (const pending of upstream.pending.values()) {
      this.take(pending)
      this.reply(pending.subscriber, rpcError(pending.id, 'upstream_offline', OFFLINE))
    }
  }

  private sendMac(upstream: Upstream, frame: McpReverseDaemonFrame): boolean {
    return writeFrame(upstream.socket, encodeNdjson(frame, MCP_BRIDGE_MAX_FRAME_BYTES))
  }

  private reply(subscriber: Subscriber, frame: McpBridgeServerFrame): void {
    let line: string
    try {
      line = encodeNdjson(frame, MCP_BRIDGE_MAX_FRAME_BYTES)
    } catch (error) {
      if (!('id' in frame)) throw error
      line = encodeNdjson(rpcError(frame.id, 'payload_too_large', 'MCP response exceeds the frame limit'))
    }
    writeFrame(subscriber.socket, line)
  }

  private report(error: unknown): void {
    this.log.log('mcp-relay-error', { error: error instanceof Error ? error.message : String(error) })
  }
}
