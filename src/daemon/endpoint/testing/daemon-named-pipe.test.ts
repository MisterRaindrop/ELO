import { EventEmitter } from 'node:events'
import { chmodSync, lstatSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs'
import { connect, createServer, type Server, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { DaemonEndpointLifecycle } from '../daemon-endpoint-lifecycle'
import { publishDaemonEndpoint, readDaemonEndpointOwnershipState } from '../daemon-endpoint-ownership'
import { probeSocketConnect } from '../daemon-endpoint-probe'
import { processIsGone, publishDaemonPidFile, publishDaemonPidFileReplacingDead, readDaemonPidFile } from '../daemon-pid-file'
import { resolveDaemonSocketPath } from '../daemon-socket-endpoint-path'
import { DaemonServer } from '../../server/daemon-server'
import { createNoopDaemonLog } from '../../shared/daemon-log'

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return { ...fs, chmodSync: vi.fn(fs.chmodSync), lstatSync: vi.fn(fs.lstatSync), unlinkSync: vi.fn(fs.unlinkSync) }
})
vi.mock('node:net', async (importOriginal) => {
  const net = await importOriginal<typeof import('node:net')>()
  return { ...net, connect: vi.fn(), createServer: vi.fn() }
})

const pipe = resolveDaemonSocketPath('C:/Users/Alice/daemon', 'moshi-v1-test.sock', 'win32')
const scratch: string[] = []

afterEach(() => {
  vi.clearAllMocks()
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function simulateProbe(code?: string) {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() })
  vi.mocked(connect).mockImplementationOnce(() => {
    queueMicrotask(() => {
      if (code) socket.emit('error', Object.assign(new Error(code), { code }))
      else socket.emit('connect')
    })
    return socket as unknown as Socket
  })
  return socket
}

describe('Windows named-pipe lifecycle', () => {
  it.each([
    [undefined, 'connected'],
    ['ENOENT', 'missing'],
    ['EBUSY', 'unknown'],
    ['EACCES', 'unknown']
  ])('probes a pipe through net.connect and classifies %s as %s', async (code, result) => {
    simulateProbe(code)
    await expect(probeSocketConnect(pipe)).resolves.toBe(result)
    expect(connect).toHaveBeenCalledWith({ path: pipe })
    expect(lstatSync).not.toHaveBeenCalled()
  })

  it('publishes the PID and token while skipping pipe file operations', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'moshi-pipe-'))
    scratch.push(dir)
    const tokenPath = join(dir, 'test.token')
    const pidPath = join(dir, 'test.pid')
    const record = { pid: process.pid, launchNonce: 'sample', startedAtMs: Date.now() }
    const endpoint = new DaemonEndpointLifecycle({
      socketPath: pipe, tokenPath, pidPath, launchNonce: record.launchNonce, token: 'test-token',
      publishEndpointOwnership: () => publishDaemonPidFile(pidPath, record),
      log: createNoopDaemonLog(), isServing: () => true, onOwnershipLost: vi.fn()
    })
    expect(endpoint.bindPath()).toBe(pipe)
    endpoint.secureBindPath(pipe)
    endpoint.abandonBindPath(pipe)
    await expect(publishDaemonEndpoint(pipe, pipe, vi.fn())).resolves.toEqual({ status: 'published', identity: null })
    await endpoint.publish(pipe)
    expect(readDaemonPidFile(pidPath)).toEqual(record)
    expect(processIsGone(record.pid)).toBe(false)
    expect(() => publishDaemonPidFile(pidPath, { ...record, launchNonce: 'racing' })).toThrow(/EEXIST/)
    expect(readDaemonEndpointOwnershipState(pipe, { dev: 1n, ino: 1n })).toBe('indeterminate')
    expect(lstatSync).not.toHaveBeenCalled()
    expect(chmodSync).not.toHaveBeenCalledWith(pipe, expect.anything())
    expect(unlinkSync).not.toHaveBeenCalled()
    endpoint.unlinkOwnedArtifacts()
    expect(readDaemonPidFile(pidPath)).toBeNull()
    expect(unlinkSync).not.toHaveBeenCalledWith(pipe)
  })

  it('replaces a stale PID record only after the process probe proves it gone', () => {
    const dir = mkdtempSync(join(tmpdir(), 'moshi-pipe-'))
    scratch.push(dir)
    const pidPath = join(dir, 'test.pid')
    const incumbent = { pid: 4242, launchNonce: 'prior', startedAtMs: 1 }
    const replacement = { pid: process.pid, launchNonce: 'next', startedAtMs: 2 }
    publishDaemonPidFile(pidPath, incumbent)
    const kill = vi.spyOn(process, 'kill')
    try {
      kill.mockImplementationOnce(() => { throw Object.assign(new Error('denied'), { code: 'EPERM' }) })
      expect(() => publishDaemonPidFileReplacingDead(pidPath, replacement)).toThrow(/EEXIST/)
      expect(readDaemonPidFile(pidPath)).toEqual(incumbent)
      kill.mockImplementationOnce(() => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }) })
      publishDaemonPidFileReplacingDead(pidPath, replacement)
      expect(kill).toHaveBeenCalledWith(incumbent.pid, 0)
      expect(readDaemonPidFile(pidPath)).toEqual(replacement)
    } finally {
      kill.mockRestore()
    }
  })

  it.each([
    [undefined, 'occupied'],
    ['EACCES', 'inconclusive']
  ])('only offers adoption after an EADDRINUSE with a reachable incumbent (%s)', async (code, reason) => {
    const dir = mkdtempSync(join(tmpdir(), 'moshi-pipe-'))
    scratch.push(dir)
    const server = Object.assign(new EventEmitter(), {
      listen: vi.fn(() => queueMicrotask(() => {
        server.emit('error', Object.assign(new Error('bind failed'), { code: 'EADDRINUSE' }))
      }))
    })
    vi.mocked(createServer).mockReturnValueOnce(server as unknown as Server)
    simulateProbe(code)
    const publishEndpointOwnership = vi.fn()
    const daemon = new DaemonServer({
      socketPath: pipe, tokenPath: join(dir, 'token'), publishEndpointOwnership,
      spawnPty: () => { throw new Error('unused') }
    })
    await expect(daemon.start()).rejects.toMatchObject({ reason })
    expect(server.listen).toHaveBeenCalledWith(pipe, expect.any(Function))
    expect(publishEndpointOwnership).not.toHaveBeenCalled()
    expect(lstatSync).not.toHaveBeenCalled()
  })
})
