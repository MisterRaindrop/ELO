import { once } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createConnection } from 'node:net'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MCP_BRIDGE_MAX_FRAME_BYTES,
  MCP_REVERSE_CAPABILITY,
  MCP_REVERSE_DAEMON_TIMEOUT_MS,
  MCP_REVERSE_MAX_CONCURRENT,
  type McpBridgeServerFrame,
  type McpProxyDescriptor,
  type McpReverseDaemonFrame
} from '../../shared/mcp/mcp-bridge-protocol'
import { parseDaemonArgs } from '../daemon-main'
import { daemonEndpointPaths } from '../daemon-paths'
import { encodeNdjson, createNdjsonParser } from '../shared/ndjson-framer'
import { DaemonServer, type DaemonServerOptions } from './daemon-server'

type Registered = Extract<McpReverseDaemonFrame, { type: 'mcp.registered' }>
type Request = Extract<McpReverseDaemonFrame, { type: 'mcp.request' }>

describe.skipIf(process.platform === 'win32')('Node daemon reverse MCP', () => {
  const cleanups: (() => void | Promise<void>)[] = []

  afterEach(async () => {
    vi.useRealTimers()
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  function peer(path: string) {
    const socket = createConnection({ path })
    socket.on('error', () => socket.destroy())
    const frames: Record<string, unknown>[] = []
    const parser = createNdjsonParser((frame) => frames.push(frame as Record<string, unknown>), undefined, {
      maxLineBytes: MCP_BRIDGE_MAX_FRAME_BYTES
    })
    socket.setEncoding('utf8').on('data', parser.feed)
    cleanups.push(() => { socket.destroy() })
    return {
      socket,
      frames,
      send: (...messages: object[]) => socket.write(messages.map((message) => encodeNdjson(message)).join('')),
      receive: <T = Record<string, unknown>>(match: object) => vi.waitFor(() => {
        const frame = frames.find((frame) => Object.entries(match).every(([key, value]) => frame[key] === value))
        expect(frame).toBeDefined()
        return frame as T
      }, { interval: 5 })
    }
  }

  async function fixture(options: Partial<DaemonServerOptions> = {}) {
    const runtimeDir = mkdtempSync('/tmp/moshi-mcp-')
    cleanups.push(() => rmSync(runtimeDir, { recursive: true, force: true }))
    const paths = daemonEndpointPaths(runtimeDir, 'test')
    const hookRegistryPath = join(runtimeDir, 'hook-registry')
    const spawnPty = vi.fn(() => { throw new Error('Unexpected PTY spawn') })
    const server = new DaemonServer({
      socketPath: paths.socketPath,
      tokenPath: paths.tokenPath,
      historyDir: paths.historyDir,
      hookRegistry: { path: hookRegistryPath, node: '/bin/node', tool: '/bin/moshi-pane.js' },
      homeDir: runtimeDir,
      spawnPty,
      ...options
    })
    cleanups.push(() => server.shutdown())
    await server.start()
    const token = readFileSync(paths.tokenPath, 'utf8')
    function hello(role: string) {
      return { type: 'hello', version: 1, token, clientId: 'same-mac-client-id', role }
    }
    async function mac(label: string, profile = 'dev') {
      const mac = peer(paths.socketPath)
      // A transport can deliver both frames together, even when the hello is fragmented.
      const greeting = encodeNdjson(hello('mcp'))
      mac.socket.write(greeting.slice(0, 12))
      mac.socket.write(greeting.slice(12) + encodeNdjson({
        type: 'mcp.register', macLabel: label, profile, toolsCache: [{ name: label }]
      }))
      expect(await mac.receive({ type: 'hello' })).toEqual({
        type: 'hello', ok: true, daemon: server.identity, capabilities: [MCP_REVERSE_CAPABILITY]
      })
      const registered = await mac.receive<Registered>({ type: 'mcp.registered' })
      expect(registered.active).toBe(true)
      return { ...mac, ...registered }
    }
    return { runtimeDir, paths, hookRegistryPath, spawnPty, server, hello, mac }
  }

  async function subscribe(socketPath: string, profile = 'dev') {
    const client = peer(socketPath)
    client.send({ v: 1, kind: 'subscribe', profile })
    const ready = await client.receive<Extract<McpBridgeServerFrame, { kind: 'ready' }>>({ kind: 'ready' })
    return { ...client, ready }
  }

  it('routes to the latest Mac, keeps requests bound to their original Mac, and fails over only for new calls', async () => {
    const { mac, runtimeDir, server } = await fixture()
    const old = await mac('old')
    const client = await subscribe(old.proxySocketPath)
    expect(client.ready).toEqual({ v: 1, kind: 'ready', profile: 'dev', macLabel: 'old', tools: [{ name: 'old' }] })
    client.send({ v: 1, kind: 'rpc', id: 'old-inflight', payload: 'started before takeover' })
    const first = await old.receive<Request>({ type: 'mcp.request' })

    const fresh = await mac('fresh')
    expect(fresh.proxySocketPath).toBe(old.proxySocketPath)
    expect(fresh.descriptorPath).toBe(old.descriptorPath)
    const descriptor = (): McpProxyDescriptor => JSON.parse(readFileSync(fresh.descriptorPath, 'utf8'))
    const cache = () => JSON.parse(readFileSync(join(runtimeDir, 'mcp-tools-cache.json'), 'utf8'))
    expect(descriptor()).toMatchObject({
      version: 1, pid: process.pid, launchNonce: server.identity.launchNonce, socketPath: fresh.proxySocketPath,
      registeredAtMs: expect.any(Number), macLabel: 'fresh', profile: 'dev', engine: 'node'
    })
    expect(statSync(join(runtimeDir, 'mcp-proxies')).mode & 0o777).toBe(0o700)
    for (const file of [fresh.descriptorPath, fresh.proxySocketPath, join(runtimeDir, 'mcp-tools-cache.json')]) {
      expect(statSync(file).mode & 0o777).toBe(0o600)
    }
    expect(cache()).toEqual({ profile: 'dev', mode: 'remote', tools: [{ name: 'fresh' }] })
    old.send({ type: 'mcp.update_tools', toolsCache: [{ name: 'fallback' }] })
    old.send({ type: 'mcp.response', requestId: first.requestId, payload: 'old-result' })
    expect(await client.receive({ id: 'old-inflight' })).toMatchObject({ kind: 'rpc_result', payload: 'old-result' })

    client.send({ v: 1, kind: 'rpc', id: 'inflight', payload: 'a write' })
    const write = await fresh.receive<Request>({ type: 'mcp.request' })
    expect(write.payload).toBe('a write')
    old.send({ type: 'mcp.response', requestId: write.requestId, payload: 'other upstream cannot finish it' })
    fresh.socket.destroy()
    expect(await client.receive({ id: 'inflight' })).toMatchObject({ kind: 'rpc_error', code: 'upstream_offline' })
    expect(descriptor().macLabel).toBe('old')
    expect(cache().tools).toEqual([{ name: 'fallback' }])
    expect(old.frames.filter(({ type }) => type === 'mcp.request')).toEqual([first])

    client.send({ v: 1, kind: 'rpc', id: 'next', payload: 'next write' })
    const next = await old.receive<Request>({ type: 'mcp.request', payload: 'next write' })
    old.send({ type: 'mcp.response', requestId: next.requestId, payload: 'next result' })
    expect(await client.receive({ id: 'next' })).toMatchObject({ kind: 'rpc_result', payload: 'next result' })

    client.send({ v: 1, kind: 'rpc', id: 'last', payload: 'last write' })
    await old.receive({ type: 'mcp.request', payload: 'last write' })
    const disconnected = once(client.socket, 'close')
    old.send({ type: 'mcp.unregister' })
    expect(await client.receive({ id: 'last' })).toMatchObject({ kind: 'rpc_error', code: 'upstream_offline' })
    await disconnected
    expect(existsSync(old.descriptorPath)).toBe(false)
    expect(existsSync(old.proxySocketPath)).toBe(false)
    expect(cache().tools).toEqual([{ name: 'fallback' }])
  })

  it('propagates cancellation to the original Mac and cancels pending work when a proxy client disconnects', async () => {
    const { mac } = await fixture()
    const old = await mac('old')
    const client = await subscribe(old.proxySocketPath)
    client.send({ v: 1, kind: 'rpc', id: 'cancel', payload: true })
    const request = await old.receive<Request>({ type: 'mcp.request' })
    const fresh = await mac('fresh')
    client.send({ v: 1, kind: 'cancel', id: 'cancel' })
    await old.receive({ type: 'mcp.cancel', requestId: request.requestId })
    expect(fresh.frames.some(({ type }) => type === 'mcp.cancel')).toBe(false)

    client.send({ v: 1, kind: 'rpc', id: 'disconnect', payload: false })
    const dropped = await fresh.receive<Request>({ type: 'mcp.request' })
    old.send({ type: 'mcp.response', requestId: request.requestId, payload: 'late response' })
    expect(client.frames.some(({ id }) => id === 'cancel')).toBe(false)
    client.socket.destroy()
    await fresh.receive({ type: 'mcp.cancel', requestId: dropped.requestId })
  })

  it('bounds frame size and per-Mac concurrency and cancels expired requests at 60 seconds', async () => {
    const { mac } = await fixture()
    const upstream = await mac('mac')
    const client = await subscribe(upstream.proxySocketPath)
    const header = { v: 1, kind: 'rpc', id: 'huge', payload: '' }
    client.send({ ...header, payload: 'x'.repeat(MCP_BRIDGE_MAX_FRAME_BYTES - JSON.stringify(header).length) })
    expect(await client.receive({ id: 'huge' })).toMatchObject({ code: 'payload_too_large' })

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    client.send(...Array.from({ length: MCP_REVERSE_MAX_CONCURRENT + 1 }, (_, index) => ({
      v: 1, kind: 'rpc', id: String(index), payload: index
    })))
    expect(await client.receive({ id: String(MCP_REVERSE_MAX_CONCURRENT) })).toMatchObject({ code: 'internal_error' })
    const forwarded = await upstream.receive<Request>({ type: 'mcp.request', payload: 0 })
    expect(upstream.frames.filter(({ type }) => type === 'mcp.request')).toHaveLength(MCP_REVERSE_MAX_CONCURRENT)
    await vi.advanceTimersByTimeAsync(MCP_REVERSE_DAEMON_TIMEOUT_MS)
    expect(await client.receive({ id: '0' })).toMatchObject({ code: 'timeout' })
    await upstream.receive({ type: 'mcp.cancel', requestId: forwarded.requestId })
  })

  it('allows only management requests in relay-only mode and retires with a connected Mac', async () => {
    expect(parseDaemonArgs(['--runtime-dir', '/tmp/runtime', '--daemon-version', '1', '--relay-only']))
      .toMatchObject({ relayOnly: true, restore: false })
    const stopped = vi.fn()
    const { mac, paths, hello, spawnPty, hookRegistryPath } = await fixture({ relayOnly: true, onStopped: stopped })
    const upstream = await mac('mac')
    const control = peer(paths.socketPath)
    control.send(hello('control'))
    expect(await control.receive({ type: 'hello' })).toMatchObject({ ok: true })
    expect(existsSync(paths.historyDir)).toBe(false)
    expect(existsSync(hookRegistryPath)).toBe(false)
    for (const type of ['create', 'restoreOrphans', 'write', 'capture', 'kill', 'unknown']) {
      control.send({ id: type, type, payload: {} })
      expect(await control.receive({ id: type })).toMatchObject({ ok: false, code: 'ERELAYONLY' })
    }
    expect(spawnPty).not.toHaveBeenCalled()
    control.send({ id: 'ping', type: 'ping' }, { id: 'list', type: 'list' })
    expect(await control.receive({ id: 'ping' })).toMatchObject({ ok: true, payload: { terminals: 0, acceptingTerminals: false } })
    expect(await control.receive({ id: 'list' })).toMatchObject({ ok: true, payload: [] })
    control.send({ id: 'retire', type: 'retire' })
    expect(await control.receive({ id: 'retire' })).toMatchObject({ ok: true, payload: { retiring: true } })
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith('idle'))
    expect(existsSync(upstream.descriptorPath)).toBe(false)
    expect(existsSync(upstream.proxySocketPath)).toBe(false)
  })

  it('counts MCP transports for idle and still accepts an independent control/stream pair', async () => {
    const stopped = vi.fn()
    const { mac, paths, hello } = await fixture({ initialAdoptionTimeoutMs: 100, onStopped: stopped })
    const upstream = await mac('mac')
    const control = peer(paths.socketPath)
    control.send(hello('control'))
    expect(await control.receive({ type: 'hello' })).toMatchObject({ ok: true })
    const stream = peer(paths.socketPath)
    stream.send(hello('stream'))
    expect(await stream.receive({ type: 'hello' })).toMatchObject({ ok: true })
    const controlClosed = once(control.socket, 'close')
    stream.socket.destroy()
    await controlClosed
    expect((await subscribe(upstream.proxySocketPath)).ready.macLabel).toBe('mac')
    expect(stopped).not.toHaveBeenCalled()
    upstream.socket.destroy()
    await vi.waitFor(() => expect(stopped).toHaveBeenCalledWith('idle'))
  })
})
