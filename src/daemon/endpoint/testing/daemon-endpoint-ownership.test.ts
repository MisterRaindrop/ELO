/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/endpoint/publication/testing/daemon-endpoint-ownership.test.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi: runs against Moshi's DaemonServer (a PTY spawner that is never called stands in for
 * Orca's mock subprocess), plus the case Moshi adds: a PID record left by a daemon that died
 * is replaced, while a live owner's still refuses.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DaemonServer } from '../../server/daemon-server'
import { daemonEndpointPaths } from '../../daemon-paths'
import {
  publishDaemonPidFile,
  publishDaemonPidFileReplacingDead
} from '../daemon-pid-file'
import { getDaemonSocketBindPath, readDaemonSocketIdentity } from '../daemon-endpoint-ownership'
import { waitForEndpointUnreachable } from './daemon-endpoint-reachability-test-harness'

function connectsTo(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ path: socketPath })
    socket.on('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.on('error', () => resolve(false))
  })
}

const spawnPty = (): never => {
  throw new Error('no terminals in these tests')
}

describe.skipIf(process.platform === 'win32')('Unix socket ownership publication', () => {
  let dir: string
  let socketPath: string
  let tokenPath: string
  let server: DaemonServer | undefined

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'zzd-own-'))
    socketPath = daemonEndpointPaths(dir, 'test').socketPath
    tokenPath = join(dir, 'daemon.token')
    server = undefined
  })

  afterEach(async () => {
    await server?.shutdown()
    rmSync(dir, { recursive: true, force: true })
  })

  it('does not publish an adoptable endpoint before durable ownership succeeds', async () => {
    writeFileSync(tokenPath, 'previous-token')
    const publishEndpointOwnership = vi.fn(() => {
      expect(readFileSync(tokenPath, 'utf8')).toBe('previous-token')
      throw Object.assign(new Error('PID record already owned'), {
        code: 'EEXIST'
      })
    })
    server = new DaemonServer({ socketPath, tokenPath, publishEndpointOwnership, spawnPty })

    await expect(server.start()).rejects.toThrow('PID record already owned')

    expect(publishEndpointOwnership).toHaveBeenCalledOnce()
    expect(readFileSync(tokenPath, 'utf8')).toBe('previous-token')
    await expect(connectsTo(socketPath)).resolves.toBe(false)
  })

  it('rolls back exact PID ownership when token publication fails', async () => {
    const pidPath = join(dir, 'daemon.pid')
    const launchNonce = 'failed-launch'
    mkdirSync(tokenPath)
    server = new DaemonServer({
      socketPath,
      tokenPath,
      pidPath,
      launchNonce,
      publishEndpointOwnership: () =>
        publishDaemonPidFile(pidPath, { pid: process.pid, startedAtMs: 1_000, launchNonce }),
      spawnPty
    })

    await expect(server.start()).rejects.toMatchObject({ code: 'EISDIR' })

    expect(existsSync(pidPath)).toBe(false)
    expect(existsSync(tokenPath)).toBe(true)
  })

  it('keeps a replacement endpoint when the daemon it replaced closes late', async () => {
    const replacedPidPath = join(dir, 'replaced.pid')
    const replaced = new DaemonServer({
      socketPath,
      tokenPath,
      pidPath: replacedPidPath,
      launchNonce: 'replaced-daemon',
      publishEndpointOwnership: () =>
        publishDaemonPidFile(replacedPidPath, {
          pid: process.pid,
          startedAtMs: 1_000,
          launchNonce: 'replaced-daemon'
        }),
      spawnPty
    })
    const replacement = createServer((socket) => socket.end())
    try {
      await replaced.start()
      const replacementBind = getDaemonSocketBindPath(socketPath)
      await new Promise<void>((resolve) => replacement.listen(replacementBind, resolve))
      renameSync(replacementBind, socketPath)
      const replacementIdentity = readDaemonSocketIdentity(socketPath)

      await replaced.shutdown()

      expect(readDaemonSocketIdentity(socketPath)).toEqual(replacementIdentity)
      await expect(connectsTo(socketPath)).resolves.toBe(true)
    } finally {
      await replaced.shutdown()
      await new Promise<void>((resolve) => {
        if (!replacement.listening) {
          resolve()
          return
        }
        replacement.close(() => resolve())
      })
    }
  })

  it('refuses a duplicate launch through the exclusive PID record', async () => {
    // This checks PID-record exclusivity; daemon-endpoint-publish.test.ts covers endpoint exclusivity.
    const pidPath = join(dir, 'daemon.pid')
    server = new DaemonServer({
      socketPath,
      tokenPath,
      pidPath,
      launchNonce: 'first-launch',
      publishEndpointOwnership: () =>
        publishDaemonPidFile(pidPath, {
          pid: process.pid,
          startedAtMs: 1_000,
          launchNonce: 'first-launch'
        }),
      spawnPty
    })
    await server.start()
    const firstToken = readFileSync(tokenPath, 'utf8')
    unlinkSync(socketPath)

    const duplicate = new DaemonServer({
      socketPath,
      tokenPath,
      pidPath,
      launchNonce: 'second-launch',
      publishEndpointOwnership: () =>
        publishDaemonPidFileReplacingDead(pidPath, {
          pid: process.pid + 1_000_000,
          startedAtMs: 2_000,
          launchNonce: 'second-launch'
        }),
      spawnPty
    })
    try {
      // The recorded owner (this process) is alive, so even the replacing variant refuses.
      await expect(duplicate.start()).rejects.toMatchObject({ code: 'EEXIST' })
      expect(readFileSync(tokenPath, 'utf8')).toBe(firstToken)
      expect(JSON.parse(readFileSync(pidPath, 'utf8'))).toMatchObject({
        startedAtMs: 1_000,
        launchNonce: 'first-launch'
      })
    } finally {
      await duplicate.shutdown()
    }
  })

  it('replaces a PID record whose daemon is gone (Moshi)', () => {
    const pidPath = join(dir, 'daemon.pid')
    // PID 2^22 + 1 is above macOS and default Linux pid_max, so no process can hold it.
    publishDaemonPidFile(pidPath, { pid: 4_194_305, startedAtMs: 1, launchNonce: 'crashed' })
    publishDaemonPidFileReplacingDead(pidPath, { pid: process.pid, startedAtMs: 2, launchNonce: 'next' })
    expect(JSON.parse(readFileSync(pidPath, 'utf8'))).toMatchObject({ pid: process.pid, launchNonce: 'next' })
  })

  it('leaves its endpoint unreachable but in place after an ordinary stop', async () => {
    server = new DaemonServer({ socketPath, tokenPath, spawnPty })
    await server.start()
    await expect(connectsTo(socketPath)).resolves.toBe(true)
    await server.shutdown()
    await expect(waitForEndpointUnreachable(socketPath)).resolves.toBe(true)
    expect(readDaemonSocketIdentity(socketPath)).not.toBeNull()
    // Its token is its own and goes with it.
    expect(existsSync(tokenPath)).toBe(false)
  })
})
