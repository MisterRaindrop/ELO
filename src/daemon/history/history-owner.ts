// Whether the daemon that wrote a terminal's history may still run it. Restoring a terminal whose
// daemon still runs starts it a second time (and resumes its Agent a second time), so only proof
// counts as death, as in Orca's daemon ("never collapse can't-tell into dead"):
//
//   - no process has the owner's PID; or
//   - the process with that PID started after the owner did: the PID was reused (a reboot).
//
// Everything else is "alive" or "unknown", and neither is restored. The owner is alive when its
// endpoint (found through the PID record with its PID and launch nonce) accepts a connection.
//
// A start time alone cannot prove the owner alive, nor dead when it started earlier than
// recorded: a daemon records Date.now() - process.uptime(), and process.uptime() counts from
// Node's start, which under Electron (the macOS daemon helper) comes 4-5 s after the process
// started as ps sees it. Comparing the two within a few seconds took every running older daemon
// for dead, and each upgrade restored all its terminals once more.
import { execFile } from 'node:child_process'
import { lstatSync, readdirSync, unlinkSync } from 'node:fs'
import { join, win32 } from 'node:path'
import { processIsGone, readDaemonPidFile, type DaemonPidFile } from '../endpoint/daemon-pid-file'
import { probeSocketConnect, type SocketProbeOutcome } from '../endpoint/daemon-endpoint-probe'
import { resolveDaemonSocketPath } from '../endpoint/daemon-socket-endpoint-path'
import { readTerminalHistoryMeta, type SessionMeta } from './terminal-history-metadata'
import { historySessionDir } from './terminal-history-files'
import { checkedDaemonClaimant, type DaemonClaimant } from '../agent/agent-resume'
import { isPrivateDir, readPrivateFile } from '../agent/private-files'
import { TERMINAL_ID_PATTERN, type TerminalIdentity } from '../protocol/daemon-protocol'

/**
 * How much later than its recorded start a process may have started and still be that daemon: ps
 * reports whole seconds of elapsed time, and the recorded start is rounded too.
 */
const START_TIME_TOLERANCE_MS = 3_000
const PS_TIMEOUT_MS = 2_000

/** alive: its endpoint answers. dead: proven gone. unknown: neither (never restored either). */
export type HistoryOwnerState = 'alive' | 'dead' | 'unknown'

export type HistoryOwner = Pick<SessionMeta, 'ownerPid' | 'ownerNonce' | 'ownerStartedAtMs'>

export type HistoryOwnerProbes = {
  startTimeOf?: (pid: number) => Promise<number | null>
  probeSocket?: (socketPath: string) => Promise<SocketProbeOutcome>
  isGone?: (pid: number) => boolean
}

/** "[[dd-]hh:]mm:ss" (ps etime) in seconds, or null. */
export function parseElapsed(text: string): number | null {
  const match = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/u.exec(text)
  if (!match) {
    return null
  }
  const [, days = '0', hours = '0', minutes, seconds] = match
  return ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds)
}

/** When the process started (epoch ms), or null when process metadata is unavailable. */
export function processStartTimeMs(pid: number): Promise<number | null> {
  if (process.platform === 'win32') {
    const systemRoot = process.env.SystemRoot
    if (!systemRoot || !Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
      return Promise.resolve(null)
    }
    const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const command = `([DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime)).ToUnixTimeMilliseconds()`
    return new Promise<number | null>((resolve) => {
      execFile(powershell, ['-NoProfile', '-NonInteractive', '-Command', command],
        { timeout: PS_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
          const started = error || !/^\d+$/u.test(stdout.trim()) ? Number.NaN : Number(stdout)
          resolve(Number.isSafeInteger(started) && started > 0 ? started : null)
        })
    }).catch(() => null)
  }
  return new Promise<number | null>((resolve) => {
    execFile('ps', ['-o', 'etime=', '-p', String(pid)], { timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => {
      const elapsed = error ? null : parseElapsed(stdout)
      resolve(elapsed === null ? null : Date.now() - elapsed * 1000)
    })
  }).catch(() => null) // spawn can throw synchronously in a restricted runtime.
}

/** A daemon's PID record in the runtime directory, with its endpoint and token named as it is. */
export type DaemonRecord = DaemonPidFile & { name: string; socketPath: string; tokenPath: string }

/** The PID records of the daemons of runtimeDir (live or not). */
export function daemonRecords(runtimeDir: string): DaemonRecord[] {
  if (!runtimeDir) {
    return []
  }
  let names: string[]
  try {
    names = readdirSync(runtimeDir)
  } catch {
    return []
  }
  const records: DaemonRecord[] = []
  for (const file of names) {
    if (!file.startsWith('moshi-') || !file.endsWith('.pid')) {
      continue
    }
    const record = readDaemonPidFile(join(runtimeDir, file))
    if (!record) {
      continue
    }
    // As daemonEndpointPaths names them.
    const name = file.slice(0, -'.pid'.length)
    records.push({
      ...record,
      name,
      socketPath: resolveDaemonSocketPath(runtimeDir, `${name}.sock`),
      tokenPath: join(runtimeDir, `${name}.token`)
    })
  }
  return records
}

function findPidRecord(runtimeDir: string, pid: number, nonce: string): DaemonRecord | undefined {
  return daemonRecords(runtimeDir).find((record) => record.pid === pid && record.launchNonce === nonce)
}

/** Start time in the PID record of the daemon with this PID and nonce, among runtimeDir's records. */
export function pidRecordStartedAtMs(runtimeDir: string, pid: number, nonce: string): number | undefined {
  return findPidRecord(runtimeDir, pid, nonce)?.startedAtMs
}

/** Whether another process has the PID now: it started after the daemon recorded its own start. */
function reused(started: number | null, recorded: number | undefined): boolean {
  return started !== null && recorded !== undefined && started - recorded > START_TIME_TOLERANCE_MS
}

async function endpointAnswers(record: DaemonRecord, probes: HistoryOwnerProbes): Promise<boolean> {
  return (await (probes.probeSocket ?? probeSocketConnect)(record.socketPath)) === 'connected'
}

/** The state of the daemon a PID record names. */
export async function daemonRecordState(record: DaemonRecord, probes: HistoryOwnerProbes = {}): Promise<HistoryOwnerState> {
  if ((probes.isGone ?? processIsGone)(record.pid)) {
    return 'dead'
  }
  if (reused(await (probes.startTimeOf ?? processStartTimeMs)(record.pid), record.startedAtMs)) {
    return 'dead'
  }
  return (await endpointAnswers(record, probes)) ? 'alive' : 'unknown'
}

export async function historyOwnerState(
  meta: HistoryOwner,
  runtimeDir: string,
  probes: HistoryOwnerProbes = {}
): Promise<HistoryOwnerState> {
  if ((probes.isGone ?? processIsGone)(meta.ownerPid)) {
    return 'dead'
  }
  const record = findPidRecord(runtimeDir, meta.ownerPid, meta.ownerNonce)
  const recorded = meta.ownerStartedAtMs ?? record?.startedAtMs
  const started = await (probes.startTimeOf ?? processStartTimeMs)(meta.ownerPid)
  if (reused(started, recorded)) {
    return 'dead'
  }
  if (record) {
    // Its PID record names the endpoint. Refused or missing while a process with its PID runs:
    // a daemon still ending its terminals, or one that lost its endpoint; neither proves anything.
    return (await endpointAnswers(record, probes)) ? 'alive' : 'unknown'
  }
  // No endpoint to ask (an agent record's claim, or a record gone): a start time that fits.
  return started !== null && recorded !== undefined ? 'alive' : 'unknown'
}

/** False only when the owner is proven gone; a terminal is restored only then. */
export async function historyOwnerIsAlive(meta: HistoryOwner, runtimeDir: string, probes?: HistoryOwnerProbes): Promise<boolean> {
  return (await historyOwnerState(meta, runtimeDir, probes)) !== 'dead'
}

type Transaction = { source: DaemonClaimant; target: DaemonClaimant; terminals: TerminalIdentity[] }
type Change = Pick<Transaction, 'source' | 'target'> & { terminal: TerminalIdentity }

function sameOwner(a: DaemonClaimant, b: DaemonClaimant): boolean {
  return a.pid === b.pid && a.nonce === b.nonce && a.startedAtMs === b.startedAtMs
}

function validOwner(value: unknown): value is DaemonClaimant {
  const owner = checkedDaemonClaimant(value)
  return !!owner && owner.pid <= 0x7fffffff && Number.isSafeInteger(owner.startedAtMs) && owner.startedAtMs >= 0
}

function validTransaction(value: Partial<Transaction>): value is Transaction {
  const ids = new Set<string>()
  return validOwner(value.source) && validOwner(value.target) && !sameOwner(value.source, value.target) &&
    Array.isArray(value.terminals) && value.terminals.length <= 4096 && value.terminals.every((t) => {
      if (typeof t?.id !== 'string' || !TERMINAL_ID_PATTERN.test(t.id) || ids.has(t.id)) return false
      ids.add(t.id)
      return typeof t.lineageId === 'string' && !!t.lineageId && Number.isSafeInteger(t.generation) &&
        t.generation >= 0 && Number.isInteger(t.pid) && t.pid > 1 && t.pid <= 0x7fffffff
    })
}

function ownerOf(meta: SessionMeta): DaemonClaimant | undefined {
  if (meta.ownerStartedAtMs === undefined) return
  return { pid: meta.ownerPid, nonce: meta.ownerNonce, startedAtMs: meta.ownerStartedAtMs }
}

function matches(meta: SessionMeta, terminal: TerminalIdentity): boolean {
  return meta.terminalIdentity?.lineageId === terminal.lineageId && meta.terminalIdentity.generation === terminal.generation
}

/** Rust's atomic pending -> committed rename precedes both ownership writes.
 * Index evidence by id once per discovery, before reading any metadata. */
export class HandoverIndex {
  private readonly changes = new Map<string, Change[]>()
  private readonly uncertain = new Set<string>()

  static async load(runtime: string, history: string, alive: (owner: DaemonClaimant) => Promise<boolean>,
    warn: (file: string) => void): Promise<HandoverIndex | undefined> {
    const index = new HandoverIndex()
    if (!runtime || process.platform === 'win32') return index
    let names: string[]
    try {
      names = readdirSync(runtime)
    } catch {
      return undefined
    }
    for (const name of names) {
      if (!/^\.h[\da-fA-F]{16}\.committed$/u.test(name)) continue
      const path = join(runtime, name)
      let raw = ''
      let record: Partial<Transaction> | undefined
      try {
        const file = lstatSync(path)
        if (!isPrivateDir(runtime) || !file.isFile() || file.nlink !== 1) throw new Error('unsafe record')
        raw = readPrivateFile(path, 8 * 1024 * 1024) ?? ''
        record = JSON.parse(raw)
        if (!record || !validTransaction(record)) throw new Error('invalid record')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        warn(name)
        // An incomplete record can still veto recovery of identifiable ids.
        for (const [, id] of raw.matchAll(/"id"\s*:\s*"([A-Za-z0-9_.-]{1,64})"/gu)) index.uncertain.add(id)
        continue
      }
      const { source, target, terminals } = record
      for (const terminal of terminals) {
        const entries = index.changes.get(terminal.id) ?? []
        entries.push({ terminal, source, target })
        index.changes.set(terminal.id, entries)
      }
      // A live sender may still need the decision even after every write.
      if (!await alive(source) && terminals.every((t) => published(history, t, source))) {
        try { unlinkSync(path) } catch { /* A concurrent sweep is harmless. */ }
      }
    }
    return index
  }

  private successor(id: string, meta: SessionMeta, owner: DaemonClaimant): DaemonClaimant | undefined {
    if (this.uncertain.has(id)) return
    const changes = this.changes.get(id) ?? []
    for (let i = 0; i <= changes.length; i++) {
      const next = changes.filter((t) => matches(meta, t.terminal) && sameOwner(owner, t.source))
      if (!next.length) return owner
      if (next.length !== 1) return
      owner = next[0].target
    }
    return undefined // cycle
  }

  resolve(id: string, meta: SessionMeta): SessionMeta | undefined {
    if (this.uncertain.has(id)) return
    const owner = ownerOf(meta)
    if (!owner) return meta
    const final = this.successor(id, meta, owner)
    if (final) return { ...meta, ownerPid: final.pid, ownerNonce: final.nonce, ownerStartedAtMs: final.startedAtMs }
  }

  async released(id: string, meta: SessionMeta, generation: number, holder: DaemonClaimant,
    alive: (owner: DaemonClaimant) => Promise<boolean>): Promise<boolean> {
    const owner = ownerOf(meta)
    if (!owner || meta.terminalIdentity?.generation !== generation) return false
    const target = this.successor(id, meta, holder)
    return !!target && !sameOwner(target, holder) && sameOwner(target, owner) && !await alive(target)
  }
}

function published(history: string, terminal: TerminalIdentity, source: DaemonClaimant): boolean {
  const dir = historySessionDir(history, terminal.id)
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(join(dir, 'meta.json')).isFile()) return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
  }
  const read = readTerminalHistoryMeta(history, terminal.id)
  if (read.status !== 'readable') return read.status === 'missing'
  const owner = ownerOf(read.meta)
  if (!read.meta.terminalIdentity || !validOwner(owner)) return false
  if (!matches(read.meta, terminal)) return true
  if (sameOwner(owner, source)) return false
  if (!terminal.generation) return true
  try {
    const path = join(dir, 'restore-' + terminal.generation + '.claim')
    const holder: unknown = JSON.parse(readPrivateFile(path, 4096) ?? '')
    return validOwner(holder) && !sameOwner(holder, source)
  } catch {
    return false
  }
}
