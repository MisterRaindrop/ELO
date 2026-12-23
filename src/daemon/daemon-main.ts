// Runs one Moshi daemon in this process: parse arguments, take the endpoint, serve, and tell
// the launcher. Under Electron (spawn + ELECTRON_RUN_AS_NODE) readiness goes over the IPC channel
// as in Orca's daemon-entry.ts; under plain `node daemon-entry.js` (a remote host) it is one line
// on stdout, so an ssh launcher can wait for it without IPC.
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DaemonServer, type DaemonStopReason } from './server/daemon-server'
import { daemonEndpointPaths } from './daemon-paths'
import { hookRegistryPath } from './daemon-hook-registry'
import { publishDaemonPidFileReplacingDead } from './endpoint/daemon-pid-file'
import {
  DAEMON_EXIT_ENDPOINT_OCCUPIED,
  DaemonEndpointUnavailableError
} from './endpoint/daemon-endpoint-ownership'
import { createFileDaemonLog } from './shared/daemon-log'
import type { SpawnPty } from './session/session'
import type { DaemonIdentity } from './protocol/daemon-protocol'

export const READY_LINE_PREFIX = 'MOSHI_DAEMON_READY '
export const UNAVAILABLE_LINE_PREFIX = 'MOSHI_DAEMON_UNAVAILABLE '

export type DaemonArgs = {
  runtimeDir: string
  daemonVersion: string
  launchNonce: string
  ready: 'ipc' | 'stdout' | 'none'
  restore: boolean
  relayOnly: boolean
  historyFlushMs?: number
  shell?: string
  adoptionTimeoutMs?: number
  /** How often Agents are checked for having exited (tests); default the server's. */
  agentCheckMs?: number
}

export type DaemonReadyMessage = { type: 'ready' } & DaemonIdentity & { socketPath: string; tokenPath: string }

export function parseDaemonArgs(argv: readonly string[]): DaemonArgs {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      continue
    }
    const eq = arg.indexOf('=')
    if (eq !== -1) {
      values.set(arg.slice(2, eq), arg.slice(eq + 1))
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      values.set(arg.slice(2), argv[i + 1])
      i += 1
    } else {
      flags.add(arg.slice(2))
    }
  }
  const runtimeDir = values.get('runtime-dir')
  const daemonVersion = values.get('daemon-version')
  if (!runtimeDir || !daemonVersion) {
    throw new Error('Usage: daemon-entry.js --runtime-dir <dir> --daemon-version <version> [--ready ipc|stdout|none] [--relay-only]')
  }
  const ready = values.get('ready') ?? (process.send ? 'ipc' : 'stdout')
  if (ready !== 'ipc' && ready !== 'stdout' && ready !== 'none') {
    throw new Error(`Unknown --ready ${ready}`)
  }
  const number = (name: string): number | undefined => {
    const value = values.get(name)
    return value === undefined ? undefined : Number(value)
  }
  const relayOnly = flags.has('relay-only')
  return {
    runtimeDir,
    daemonVersion,
    launchNonce: values.get('launch-nonce') ?? `${process.pid}-${Date.now()}`,
    ready,
    restore: !relayOnly && !flags.has('no-restore'),
    relayOnly,
    historyFlushMs: number('history-flush-ms'),
    shell: values.get('shell'),
    adoptionTimeoutMs: number('adoption-timeout-ms'),
    agentCheckMs: number('agent-check-ms')
  }
}

function loadSpawnPty(): SpawnPty {
  // node-pty stays outside the bundle: a native module next to the daemon (unpacked from asar,
  // or uploaded with the Linux build on a remote host).
  const require = createRequire(import.meta.url)
  const pty = require('node-pty') as typeof import('node-pty')
  return (file, args, { windowsCommandLine, ...options }) => pty.spawn(file, windowsCommandLine ?? args, options)
}

/** File name of the hook tool, built next to daemon-entry.js (vite.daemon.config.ts). */
export const MOSHI_PANE_TOOL_FILE = 'moshi-pane.js'

/**
 * How a hook in one of this daemon's terminals runs moshi-pane: with the binary that runs the
 * daemon (Electron's, as Node with ELECTRON_RUN_AS_NODE=1, or a remote host's node) on the tool
 * file beside the daemon's entry.
 */
export function hookToolEnv(entryUrl: string, execPath: string): Record<string, string> {
  const tool = join(dirname(fileURLToPath(entryUrl)), MOSHI_PANE_TOOL_FILE)
  return existsSync(tool) ? { MOSHI_NODE: execPath, MOSHI_PANE_TOOL: tool } : {}
}

function announce(args: DaemonArgs, message: Record<string, unknown>, line: string): void {
  if (args.ready === 'ipc' && process.send) {
    process.send(message)
  } else if (args.ready === 'stdout') {
    process.stdout.write(`${line}\n`)
  }
}

export async function runDaemon(argv: readonly string[]): Promise<void> {
  const args = parseDaemonArgs(argv)
  const paths = daemonEndpointPaths(args.runtimeDir, args.daemonVersion)
  const log = createFileDaemonLog(paths.logPath)
  const startedAtMs = Math.round(Date.now() - process.uptime() * 1000)
  let exiting = false
  const exit = (code: number): void => {
    if (exiting) {
      return
    }
    exiting = true
    // Let the last log line and IPC message out before leaving.
    setImmediate(() => process.exit(code))
  }
  const terminalEnv = args.relayOnly ? {} : hookToolEnv(import.meta.url, process.execPath)
  const home = process.env.HOME || homedir()
  const server = new DaemonServer({
    socketPath: paths.socketPath,
    tokenPath: paths.tokenPath,
    pidPath: paths.pidPath,
    launchNonce: args.launchNonce,
    startedAtMs,
    daemonVersion: args.daemonVersion,
    relayOnly: args.relayOnly,
    ...(!args.relayOnly ? { historyDir: paths.historyDir } : {}),
    restoreHistory: args.restore,
    historyFlushIntervalMs: args.historyFlushMs,
    initialAdoptionTimeoutMs: args.adoptionTimeoutMs,
    ...(args.agentCheckMs !== undefined && Number.isFinite(args.agentCheckMs) && args.agentCheckMs > 0
      ? { agentCheckIntervalMs: args.agentCheckMs }
      : {}),
    spawnPty: args.relayOnly ? () => { throw new Error('Relay-only daemon does not host terminals') } : loadSpawnPty(),
    ...(args.shell ? { shell: args.shell } : {}),
    terminalEnv,
    homeDir: home,
    ...(terminalEnv.MOSHI_NODE && terminalEnv.MOSHI_PANE_TOOL
      ? {
          hookRegistry: {
            path: hookRegistryPath(home, paths.name, args.runtimeDir),
            node: terminalEnv.MOSHI_NODE,
            tool: terminalEnv.MOSHI_PANE_TOOL
          }
        }
      : {}),
    log,
    publishEndpointOwnership: () =>
      publishDaemonPidFileReplacingDead(paths.pidPath, {
        pid: process.pid,
        startedAtMs,
        launchNonce: args.launchNonce
      }),
    onStopped: (_reason: DaemonStopReason) => exit(0)
  })

  const stopOnSignal = (): void => void server.stop('signal')
  process.on('SIGINT', stopOnSignal)
  if (process.platform !== 'win32') {
    process.on('SIGTERM', stopOnSignal)
    // Detached from any terminal; a stray hangup must not end every terminal.
    process.on('SIGHUP', () => {})
  }
  process.on('uncaughtException', (error) => {
    log.log('uncaught-exception', { error: error.stack ?? String(error) })
    exit(1)
  })
  process.on('unhandledRejection', (error) => {
    log.log('unhandled-rejection', { error: error instanceof Error ? (error.stack ?? error.message) : String(error) })
  })

  try {
    await server.start()
  } catch (error) {
    if (error instanceof DaemonEndpointUnavailableError) {
      log.log('endpoint-unavailable', { reason: error.reason })
      announce(
        args,
        { type: 'endpoint-unavailable', reason: error.reason },
        `${UNAVAILABLE_LINE_PREFIX}${JSON.stringify({ reason: error.reason })}`
      )
      exit(error.reason === 'occupied' ? DAEMON_EXIT_ENDPOINT_OCCUPIED : 1)
      return
    }
    log.log('start-failed', { error: error instanceof Error ? error.message : String(error) })
    process.stderr.write(`[moshi-daemon] start failed: ${error instanceof Error ? error.message : String(error)}\n`)
    exit(1)
    return
  }
  log.log('daemon-ready', { socketPath: paths.socketPath, version: args.daemonVersion })
  const ready: DaemonReadyMessage = {
    type: 'ready',
    ...server.identity,
    socketPath: paths.socketPath,
    tokenPath: paths.tokenPath
  }
  announce(args, ready, `${READY_LINE_PREFIX}${JSON.stringify(ready)}`)
}
