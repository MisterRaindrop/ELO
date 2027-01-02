// The claim a daemon takes on a terminal whose daemon died, before it restores it, so that two
// daemons over the same history (two builds side by side) never both restore it (nor both resume
// its Agent).
//
// Claims are numbered generations in the terminal's history directory, `restore-<n>.claim`, each
// naming the daemon that holds it (PID, launch nonce, start time) and created exclusively. A daemon
// may create generation n+1 after finding generation n dead (including an abandoned malformed
// claim from an older writer, see below); whoever
// holds the highest generation owns the restore. Claims are never deleted while the terminal's
// history exists (they go with it), so a daemon acting on an old view always meets the newer
// generation and its holder.
import { lstatSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { checkedDaemonClaimant, sameDaemon, type DaemonClaimant } from '../agent/agent-resume'
import { createExclusiveFile, readPrivateFile } from '../agent/private-files'
import { processIsGone } from '../endpoint/daemon-pid-file'

const CLAIM = /^restore-([1-9][0-9]{0,8})\.claim$/u
const CLAIM_MAX_BYTES = 4_096
/** Give older, non-atomic writers time to finish before treating malformed contents as dead. */
const MALFORMED_CLAIM_GRACE_MS = 5_000
/** Generations created under one daemon's feet before it gives up for now. */
const MAX_ATTEMPTS = 16

function claimPath(dir: string, generation: number): string {
  return join(dir, `restore-${generation}.claim`)
}

/** The highest generation in `dir`, 0 when there is none. */
function highestGeneration(dir: string): number {
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return 0
  }
  let highest = 0
  for (const name of names) {
    const match = CLAIM.exec(name)
    if (match) highest = Math.max(highest, Number(match[1]))
  }
  return highest
}

function readClaim(path: string): DaemonClaimant | undefined {
  const text = readPrivateFile(path, CLAIM_MAX_BYTES)
  if (text === undefined) return undefined
  try {
    return checkedDaemonClaimant(JSON.parse(text))
  } catch {
    return undefined
  }
}

function abandonedMalformedClaim(path: string): boolean {
  try {
    const info = lstatSync(path)
    // Links and files we cannot safely inspect remain refused, regardless of age.
    const text = readPrivateFile(path, CLAIM_MAX_BYTES)
    if (!info.isFile() || text === undefined || Date.now() - info.mtimeMs < MALFORMED_CLAIM_GRACE_MS) return false
    // An older writer could have stopped midway through its JSON. A complete, valid PID must
    // be gone even if the full daemon identity cannot be read. Never mistake an unfinished
    // number for another process's PID. Empty files and invalid PIDs name no holder; a late
    // writer is fenced by the newer generation before it can restore anything.
    const pid = /"pid"\s*:\s*([0-9]+)\s*[,}]/u.exec(text)?.[1]
    return pid === undefined || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 1 || processIsGone(Number(pid))
  } catch {
    return false
  }
}

export type RestoreClaimResult = { path: string; generation: number } | { refused: string }

/**
 * Takes the claim on the terminal whose history is in `dir`: its path and generation when this
 * daemon holds the highest generation, else why not (a daemon that runs holds it, or a claim
 * could not be written or read: then nobody here restores the terminal).
 */
export async function claimRestore(
  dir: string,
  self: DaemonClaimant,
  isAlive: (claimant: DaemonClaimant) => Promise<boolean>,
  released?: (holder: DaemonClaimant, generation: number) => Promise<boolean>
): Promise<RestoreClaimResult> {
  const content = `${JSON.stringify(self)}\n`
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const highest = highestGeneration(dir)
    if (highest > 0) {
      const path = claimPath(dir, highest)
      const holder = readClaim(path)
      if (!holder && !abandonedMalformedClaim(path)) {
        return { refused: `claim ${highest} unreadable` }
      }
      if (sameDaemon(holder, self)) {
        return { path: claimPath(dir, highest), generation: highest }
      }
      if (holder && await isAlive(holder) && !await released?.(holder, highest)) {
        return { refused: 'claimed by a running daemon' }
      }
    }
    // The holder of `highest` is dead (or there is none): the next generation may be taken.
    const next = highest + 1
    try {
      if (createExclusiveFile(claimPath(dir, next), content)) {
        return { path: claimPath(dir, next), generation: next }
      }
    } catch (error) {
      return { refused: `claim not written: ${error instanceof Error ? error.message : String(error)}` }
    }
    // Another daemon took it first: look again.
  }
  return { refused: 'contended' }
}

/** Whether this daemon still holds the claim at `path` and no newer generation exists in `dir`. */
export function holdsRestoreClaim(dir: string, path: string, self: DaemonClaimant): boolean {
  const match = CLAIM.exec(basename(path))
  return Boolean(match && Number(match[1]) === highestGeneration(dir) && sameDaemon(readClaim(path), self))
}
