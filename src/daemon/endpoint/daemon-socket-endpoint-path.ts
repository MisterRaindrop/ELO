/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/endpoint/publication/daemon-socket-endpoint-path.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi: prefer os.tmpdir() (per-user on macOS) and fall back to /tmp when it is too long.
 */
/** Relocate overlong Unix socket paths; token, PID record and history stay under userData (#17840). */
import { createHash } from 'node:crypto'
import { lstatSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { posix, win32 } from 'node:path'
import { unixSocketPathFits } from '../shared/unix-socket-path-limit'
import { errnoCodeOrUnknown } from '../shared/errno-code'
import { PRIVATE_DIR_MODE } from './daemon-private-file-modes'

// Keep the fallback path independent of user-directory length. Read per call: tests and the
// remote host may point TMPDIR elsewhere.
export function shortDaemonSocketDirPrefix(base = tmpdir()): string {
  return posix.join(base, 'moshi-d-')
}

export function shortDaemonSocketDir(runtimeDir: string, uid: number, os: 'darwin' | 'linux' = process.platform === 'darwin' ? 'darwin' : 'linux'): string {
  const runtimeHash = createHash('sha256').update(runtimeDir).digest('hex').slice(0, 12)
  const suffix = `${uid}/${runtimeHash}`
  const preferred = shortDaemonSocketDirPrefix() + suffix
  // Reserve enough bytes for the shortened socket filename, including the slash.
  return unixSocketPathFits(posix.join(preferred, 's-0000000000000000.sock'), os)
    ? preferred
    : shortDaemonSocketDirPrefix('/tmp') + suffix
}

const WINDOWS_PIPE_PREFIX = '\\\\.\\pipe\\'

export function isDaemonNamedPipe(path: string): boolean {
  return path.toLowerCase().startsWith(WINDOWS_PIPE_PREFIX)
}

export function resolveDaemonSocketPath(
  runtimeDir: string,
  socketName: string,
  platform: NodeJS.Platform = process.platform,
  uid: number | undefined = process.getuid?.()
): string {
  if (platform === 'win32') {
    // The pipe namespace is machine-wide and case-insensitive. Include the profile
    // and the protocol/build name so parallel profiles and releases stay isolated.
    const identity = win32.resolve(runtimeDir, socketName).toLowerCase()
    const hash = createHash('sha256').update(identity).digest('hex').slice(0, 24)
    return `${WINDOWS_PIPE_PREFIX}moshi-hub-${hash}`
  }
  const preferred = posix.join(runtimeDir, socketName)
  const os = platform === 'darwin' ? 'darwin' : 'linux'
  if (
    uid === undefined ||
    unixSocketPathFits(preferred, os)
  ) {
    return preferred
  }
  const directory = shortDaemonSocketDir(runtimeDir, uid, os)
  const relocated = posix.join(directory, socketName)
  if (unixSocketPathFits(relocated, os)) {
    return relocated
  }
  // Content-identity versions carry a full build hash. Relocating their directory alone
  // still exceeds sun_path; shorten only the socket name, keeping PID/token/log names intact.
  const nameHash = createHash('sha256').update(socketName).digest('hex').slice(0, 16)
  const shortened = posix.join(directory, `s-${nameHash}.sock`)
  if (!unixSocketPathFits(shortened, os)) {
    throw new Error('Moshi daemon socket path is too long. Use a shorter TMPDIR.')
  }
  return shortened
}

export { resolveDaemonSocketPath as resolveDaemonUnixSocketPath }

/** Refuse untrusted directories without repairing their permissions. */
export function ensureOwnedPrivateDir(dir: string, uid: number): void {
  try {
    mkdirSync(dir, { mode: PRIVATE_DIR_MODE })
  } catch (error) {
    if (errnoCodeOrUnknown(error) !== 'EEXIST') {
      throw error
    }
  }
  const entry = lstatSync(dir)
  if (!entry.isDirectory() || entry.uid !== uid || (entry.mode & 0o077) !== 0) {
    throw new Error(`${dir} is not a private directory owned by this user`)
  }
}

/** Check before connecting too: a planted listener at this predictable path could receive the hello token. */
export function ensureDaemonSocketDir(
  socketPath: string,
  uid: number | undefined = process.getuid?.()
): void {
  if (isDaemonNamedPipe(socketPath) || uid === undefined || ![shortDaemonSocketDirPrefix(), shortDaemonSocketDirPrefix('/tmp')]
    .some((prefix) => socketPath.startsWith(`${prefix}${uid}/`))) {
    return
  }
  const runtimeDir = posix.dirname(socketPath)
  ensureOwnedPrivateDir(posix.dirname(runtimeDir), uid)
  ensureOwnedPrivateDir(runtimeDir, uid)
}

export function daemonSocketDirIsTrusted(socketPath: string): boolean {
  try {
    ensureDaemonSocketDir(socketPath)
    return true
  } catch {
    return false
  }
}
