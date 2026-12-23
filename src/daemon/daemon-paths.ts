// Where a daemon lives. One runtime directory per Moshi profile (`<userData>/daemon`), so the
// development and release builds, which have different userData directories, never share a
// daemon, a socket or history. Every file name carries the protocol version and the daemon's
// build version: a new Moshi starts its own daemon beside an older one instead of taking over
// that one's terminals.
import { posix, win32 } from 'node:path'
import { PROTOCOL_VERSION } from './protocol/daemon-protocol'
import { resolveDaemonSocketPath } from './endpoint/daemon-socket-endpoint-path'

export type DaemonEndpointPaths = {
  name: string
  daemonVersion: string
  runtimeDir: string
  socketPath: string
  tokenPath: string
  pidPath: string
  logPath: string
  historyDir: string
}

const VERSION_TEXT = /[^0-9A-Za-z.+_-]/gu

export function daemonRuntimeDirFor(userDataPath: string, platform = process.platform): string {
  return (platform === 'win32' ? win32 : posix).join(userDataPath, 'daemon')
}

export function endpointNamePrefix(protocolVersion = PROTOCOL_VERSION): string {
  return `moshi-v${protocolVersion}-`
}

export function daemonEndpointName(daemonVersion: string, protocolVersion = PROTOCOL_VERSION): string {
  return `${endpointNamePrefix(protocolVersion)}${daemonVersion.replace(VERSION_TEXT, '_')}`
}

export function daemonEndpointPaths(
  runtimeDir: string,
  daemonVersion: string,
  protocolVersion = PROTOCOL_VERSION,
  platform = process.platform
): DaemonEndpointPaths {
  const name = daemonEndpointName(daemonVersion, protocolVersion)
  const { join } = platform === 'win32' ? win32 : posix
  return {
    name,
    daemonVersion,
    runtimeDir,
    socketPath: resolveDaemonSocketPath(runtimeDir, `${name}.sock`, platform),
    tokenPath: join(runtimeDir, `${name}.token`),
    pidPath: join(runtimeDir, `${name}.pid`),
    logPath: join(runtimeDir, `${name}.log`),
    // Shared by every version: a cold restore can take terminals whose daemon is gone.
    historyDir: join(runtimeDir, 'history')
  }
}

/** Versioned endpoints for the local Rust engine, including retired generations. */
export function isLocalRustDaemonVersion(version: string): boolean {
  return /\+rust(?:\.local\.\d+)?$/u.test(version)
}

export function isLocalRustDaemonTokenPath(tokenPath: string): boolean {
  return isLocalRustDaemonVersion(win32.basename(tokenPath, '.token'))
}

/** Compare two daemon versions; numeric parts compare as numbers (0.10.0 > 0.9.9). */
export function compareDaemonVersions(a: string, b: string): number {
  const pa = a.split(/[.+_-]/u)
  const pb = b.split(/[.+_-]/u)
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i] ?? ''
    const y = pb[i] ?? ''
    const nx = /^\d+$/u.test(x) ? Number(x) : Number.NaN
    const ny = /^\d+$/u.test(y) ? Number(y) : Number.NaN
    const order = Number.isNaN(nx) || Number.isNaN(ny) ? x.localeCompare(y) : nx - ny
    if (order !== 0) {
      return order < 0 ? -1 : 1
    }
  }
  return 0
}
