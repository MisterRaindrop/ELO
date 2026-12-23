/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/endpoint/publication/testing/daemon-socket-endpoint-path.test.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi: the relocated directory lives under os.tmpdir(); the planted-listener case is checked
 * against Moshi's client and server instead of Orca's launcher and health probe.
 */
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DaemonClient } from '../../../main/daemon/daemon-client'
import { DaemonServer } from '../../server/daemon-server'
import { daemonEndpointPaths, daemonRuntimeDirFor } from '../../daemon-paths'
import { getDaemonSocketBindPath } from '../daemon-endpoint-ownership'
import {
  daemonSocketDirIsTrusted, ensureDaemonSocketDir, ensureOwnedPrivateDir, resolveDaemonSocketPath, shortDaemonSocketDir,
} from '../daemon-socket-endpoint-path'
import { unixSocketPathFits } from '../../shared/unix-socket-path-limit'

describe('daemon endpoint paths', () => {
  it('hashes a Windows profile, protocol and build into a deterministic pipe name', () => {
    const profile = 'C:/Users/Alice/AppData/Roaming/' + '長'.repeat(120)
    const runtime = daemonRuntimeDirFor(profile, 'win32')
    const endpoint = daemonEndpointPaths(runtime, '0.9.9', 1, 'win32')
    expect(endpoint.socketPath).toMatch(/^\\\\\.\\pipe\\moshi-hub-[a-f0-9]{24}$/u)
    expect(endpoint.tokenPath).toBe(`${runtime}\\moshi-v1-0.9.9.token`)
    expect(endpoint.pidPath).toBe(`${runtime}\\moshi-v1-0.9.9.pid`)
    expect(endpoint.logPath).toBe(`${runtime}\\moshi-v1-0.9.9.log`)
    expect(endpoint.historyDir).toBe(`${runtime}\\history`)
    expect(daemonEndpointPaths(profile.toLowerCase() + '/daemon/', '0.9.9', 1, 'win32').socketPath).toBe(endpoint.socketPath)
    expect(daemonEndpointPaths(runtime, '0.9.9', 2, 'win32').socketPath).not.toBe(endpoint.socketPath)
    expect(daemonEndpointPaths(runtime, '0.9.10', 1, 'win32').socketPath).not.toBe(endpoint.socketPath)
    expect(daemonEndpointPaths(runtime.replace('Alice', 'Bob'), '0.9.9', 1, 'win32').socketPath).not.toBe(endpoint.socketPath)
    expect(getDaemonSocketBindPath(endpoint.socketPath)).toBe(endpoint.socketPath)
  })

  it('matches the Rust Windows fixture for dot segments and Unicode lowercase', () => {
    expect(resolveDaemonSocketPath(
      String.raw`C:/Users/ALİCE/終端/../ΡΟΦΙΛ\daemon`, 'moshi-v1-0.9.5+rust.sock', 'win32'
    )).toBe(String.raw`\\.\pipe\moshi-hub-193d1f66be9f62ed6212084f`)
  })

  it('measures UTF-8 bytes against each Unix platform limit', () => {
    expect(unixSocketPathFits('/' + 'é'.repeat(51), 'darwin')).toBe(true)
    expect(unixSocketPathFits('/' + 'é'.repeat(52), 'darwin')).toBe(false)
    expect(unixSocketPathFits('/' + 'é'.repeat(53), 'linux')).toBe(true)
    expect(unixSocketPathFits('/' + 'é'.repeat(54), 'linux')).toBe(false)
    const dir = '/tmp/' + 'a'.repeat(95)
    expect(resolveDaemonSocketPath(dir, 's.sock', 'linux', 123)).toBe(`${dir}/s.sock`)
    expect(resolveDaemonSocketPath(dir, 's.sock', 'darwin', 123)).not.toBe(`${dir}/s.sock`)
  })

  it.each([
    ['darwin', 103],
    ['linux', 107],
  ] as const)('keeps a %s socket at the byte limit and relocates it one byte beyond', (platform, limit) => {
    const socketName = 's.sock'
    const directory = '/r/a' + 'é'.repeat((limit - Buffer.byteLength('/r/a/s.sock')) / 2)
    const exact = posix.join(directory, socketName)
    const over = resolveDaemonSocketPath(directory + 'x', socketName, platform, 123)
    expect(Buffer.byteLength(exact)).toBe(limit)
    expect(resolveDaemonSocketPath(directory, socketName, platform, 123)).toBe(exact)
    expect(over).toBe(`${shortDaemonSocketDir(directory + 'x', 123, platform)}/${socketName}`)
    expect(Buffer.byteLength(over)).toBeLessThanOrEqual(limit)
  })
})

describe.skipIf(process.platform === 'win32')('relocated socket directory policies', () => {
  const uid = process.getuid?.() ?? 0
  const dirs: string[] = []

  afterEach(() => {
    vi.unstubAllEnvs()
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
  })

  it('falls back to /tmp when TMPDIR cannot fit a shortened socket name', () => {
    vi.stubEnv('TMPDIR', `/tmp/${'é'.repeat(50)}`)
    const runtime = `/profile/${'x'.repeat(120)}`
    const socket = resolveDaemonSocketPath(runtime, `build-${'a'.repeat(64)}.sock`, 'darwin', uid)
    expect(dirname(socket)).toMatch(/^\/tmp\/moshi-d-\d+\/[a-f0-9]{12}$/u)
    expect(socket).toMatch(/\/s-[a-f0-9]{16}\.sock$/u)
    expect(unixSocketPathFits(socket, 'darwin')).toBe(true)
  })

  it('refuses a file and a different owner without changing directory permissions', () => {
    const base = mkdtempSync('/tmp/moshi-dir-test-')
    dirs.push(base)
    const file = join(base, 'file')
    const directory = join(base, 'directory')
    writeFileSync(file, 'keep me')
    mkdirSync(directory, { mode: 0o700 })
    expect(() => ensureOwnedPrivateDir(file, uid)).toThrow('not a private directory owned by this user')
    expect(() => ensureOwnedPrivateDir(directory, uid + 1)).toThrow('not a private directory owned by this user')
    expect(lstatSync(file).isFile()).toBe(true)
    expect(lstatSync(directory).mode & 0o777).toBe(0o700)
  })

  it('propagates directory creation errors other than EEXIST', () => {
    const base = mkdtempSync('/tmp/moshi-dir-test-')
    dirs.push(base)
    expect(() => ensureOwnedPrivateDir(join(base, 'missing', 'leaf'), uid))
      .toThrow(expect.objectContaining({ code: 'ENOENT' }))
  })

  it('checks relocated directories before connecting and leaves ordinary endpoints alone', () => {
    const base = mkdtempSync('/tmp/moshi-dir-test-')
    dirs.push(base)
    vi.stubEnv('TMPDIR', base)
    const ordinary = join(base, 'ordinary', 's.sock')
    expect(daemonSocketDirIsTrusted(ordinary)).toBe(true)
    expect(() => lstatSync(dirname(ordinary))).toThrow(expect.objectContaining({ code: 'ENOENT' }))

    const runtime = join(base, 'x'.repeat(110))
    const socket = resolveDaemonSocketPath(runtime, 's.sock')
    expect(daemonSocketDirIsTrusted(socket)).toBe(true)
    chmodSync(dirname(socket), 0o755)
    expect(daemonSocketDirIsTrusted(socket)).toBe(false)
    expect(lstatSync(dirname(socket)).mode & 0o777).toBe(0o755)
  })
})

describe.skipIf(process.platform === 'win32')('relocated endpoint binds (Orca #17840)', () => {
  const uid = process.getuid ? process.getuid() : 0
  let base = ''
  let runtimeDir = ''

  afterEach(() => {
    rmSync(shortDaemonSocketDir(runtimeDir, uid), { recursive: true, force: true })
    rmSync(base, { recursive: true, force: true })
    try {
      rmdirSync(dirname(shortDaemonSocketDir(runtimeDir, uid)))
    } catch {
      // Another daemon may still use the shared parent.
    }
  })

  it('creates a private dir the over-long data root can bind its socket in', async () => {
    base = mkdtempSync(join(tmpdir(), 'zzd-long-'))
    runtimeDir = join(base, 'x'.repeat(130))
    mkdirSync(runtimeDir, { recursive: true })
    const socketPath = daemonEndpointPaths(runtimeDir, '9.9.9').socketPath
    expect(socketPath.startsWith(runtimeDir)).toBe(false)

    ensureDaemonSocketDir(socketPath)
    expect(lstatSync(shortDaemonSocketDir(runtimeDir, uid)).mode & 0o777).toBe(0o700)
    const server = createServer()
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(getDaemonSocketBindPath(socketPath), resolve)
    })
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  it('keeps the same short socket for the same profile, a different one for another', () => {
    base = mkdtempSync(join(tmpdir(), 'zzd-long-'))
    runtimeDir = join(base, 'x'.repeat(130))
    const again = daemonEndpointPaths(runtimeDir, '1.0.0').socketPath
    expect(daemonEndpointPaths(runtimeDir, '1.0.0').socketPath).toBe(again)
    expect(daemonEndpointPaths(join(base, 'y'.repeat(130)), '1.0.0').socketPath).not.toBe(again)
    expect(daemonEndpointPaths(runtimeDir, '1.0.1').socketPath).not.toBe(again)
  })

  it.each([
    `0.9.0-build.${'a'.repeat(64)}`,
    `0.9.0-dev.1795506396485-build.${'b'.repeat(64)}`
  ])('authenticates a client through a content-identity version socket: %s', async (version) => {
    base = mkdtempSync(join(tmpdir(), 'zzd-identity-'))
    runtimeDir = join(base, 'moshi-hub-dev', 'daemon')
    mkdirSync(runtimeDir, { recursive: true })
    const paths = daemonEndpointPaths(runtimeDir, version)
    expect(unixSocketPathFits(paths.socketPath, 'linux')).toBe(true)
    expect(unixSocketPathFits(paths.socketPath, 'darwin')).toBe(true)
    expect(daemonEndpointPaths(runtimeDir, version).socketPath).toBe(paths.socketPath)
    expect(daemonEndpointPaths(runtimeDir, `${version}1`).socketPath).not.toBe(paths.socketPath)
    const server = new DaemonServer({
      socketPath: paths.socketPath,
      tokenPath: paths.tokenPath,
      spawnPty: () => { throw new Error('unused') }
    })
    const client = new DaemonClient({ socketPath: paths.socketPath, tokenPath: paths.tokenPath })
    try {
      await server.start()
      await client.connect()
      expect(await client.request('list')).toEqual([])
    } finally {
      client.disconnect()
      await server.shutdown()
    }
  })

  it('never connects to a listener planted in a shared relocated dir', async () => {
    base = mkdtempSync(join(tmpdir(), 'zzd-long-'))
    runtimeDir = join(base, 'x'.repeat(130))
    mkdirSync(runtimeDir, { recursive: true })
    const { socketPath, tokenPath } = daemonEndpointPaths(runtimeDir, '9.9.9')
    writeFileSync(tokenPath, 'secret-token')
    // Shared permissions model an untrusted directory despite the test owning it.
    mkdirSync(shortDaemonSocketDir(runtimeDir, uid), { recursive: true, mode: 0o700 })
    chmodSync(shortDaemonSocketDir(runtimeDir, uid), 0o777)
    const received: string[] = []
    const accepted: Socket[] = []
    const fake: Server = createServer((socket) => {
      accepted.push(socket)
      socket.on('data', (chunk) => {
        received.push(chunk.toString())
        socket.write(`${JSON.stringify({ type: 'hello', ok: true })}\n`)
      })
    })
    await new Promise<void>((resolve, reject) => {
      fake.once('error', reject)
      fake.listen(socketPath, resolve)
    })
    try {
      await expect(new DaemonClient({ socketPath, tokenPath }).connect()).rejects.toThrow(
        /not a private directory/
      )
      const daemon = new DaemonServer({
        socketPath,
        tokenPath,
        spawnPty: () => {
          throw new Error('unused')
        }
      })
      await expect(daemon.start()).rejects.toThrow(/not a private directory/)
      await daemon.shutdown()
      expect(accepted).toHaveLength(0)
      expect(received).toEqual([])
    } finally {
      for (const socket of accepted) {
        socket.destroy()
      }
      await new Promise<void>((resolve) => fake.close(() => resolve()))
    }
  })
})
