// Which terminals the other daemons of a runtime directory run, asked of each of them before a
// daemon restores terminals from history, as Orca asks every daemon generation before it creates
// a session (findLegacySessionOwner): a terminal another daemon runs is never started a second
// time, whatever its history says. A terminal's history names one owner, the daemon that last
// started it; after an older Moshi restored terminals a running daemon still ran, two daemons run
// the same terminal, and the one the history names may be the one that goes.
//
// A daemon that may run (not proven gone, history-owner.ts) but cannot be asked makes the census
// incomplete, and then nothing is restored: unknown is not "none".
import { readFileSync } from 'node:fs'
import { openControl } from '../endpoint/daemon-control-client'
import { daemonRecordState, daemonRecords, type DaemonRecord, type HistoryOwnerProbes } from './history-owner'

const ASK_TIMEOUT_MS = 2_000

export type TerminalCensus = (runtimeDir: string, self: { pid: number; nonce: string }) => Promise<ReadonlySet<string> | null>

/** The ids of every terminal the other live daemons run, or null when one of them cannot be asked. */
export async function terminalsElsewhere(
  runtimeDir: string,
  self: { pid: number; nonce: string },
  probes: HistoryOwnerProbes & { list?: (record: DaemonRecord) => Promise<string[]> } = {}
): Promise<ReadonlySet<string> | null> {
  const ids = new Set<string>()
  for (const record of daemonRecords(runtimeDir)) {
    if (record.pid === self.pid && record.launchNonce === self.nonce) {
      continue
    }
    const state = await daemonRecordState(record, probes)
    if (state === 'dead') {
      continue
    }
    if (state === 'unknown') {
      return null
    }
    try {
      for (const id of await (probes.list ?? listTerminalIds)(record)) {
        ids.add(id)
      }
    } catch {
      return null
    }
  }
  return ids
}

async function listTerminalIds(record: DaemonRecord): Promise<string[]> {
  const token = readFileSync(record.tokenPath, 'utf8').trim()
  const control = await openControl(record.socketPath, token, {
    clientId: `moshi-restore-${process.pid}`,
    timeoutMs: ASK_TIMEOUT_MS,
    tokenPath: record.tokenPath
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const listed = await Promise.race([
      control.request('list', undefined),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('daemon did not answer list')), ASK_TIMEOUT_MS)
      })
    ])
    if (!Array.isArray(listed)) {
      throw new Error('daemon list is not a list')
    }
    return listed.map((terminal: { id?: unknown }) => {
      if (typeof terminal?.id !== 'string') {
        throw new Error('daemon list names a terminal without an id')
      }
      return terminal.id
    })
  } finally {
    clearTimeout(timer)
    control.close()
  }
}
