/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/launch/daemon-spawner.ts
 * (the PID-record and owned-artifact helpers only).
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi addition: publishDaemonPidFileReplacingDead, so a daemon that died without cleanup (kill -9,
 * crash) does not block its successor; Orca's launcher does the equivalent before forking.
 */
import { randomUUID } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'

export type DaemonPidFile = {
  pid: number
  startedAtMs: number
  launchNonce: string
}

export function serializeDaemonPidFile(pidFile: DaemonPidFile): string {
  return JSON.stringify(pidFile)
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export function publishDaemonPidFile(pidPath: string, pidFile: DaemonPidFile): void {
  writeFileSync(pidPath, serializeDaemonPidFile(pidFile), {
    mode: 0o600,
    flag: 'wx'
  })
}

export function readDaemonPidFile(pidPath: string): DaemonPidFile | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(pidPath, 'utf8'))
    if (!parsed || typeof parsed !== 'object') {
      return null
    }
    const record = parsed as Partial<DaemonPidFile>
    return typeof record.pid === 'number' && Number.isInteger(record.pid) && record.pid > 0 && record.pid <= 0x7fffffff &&
      typeof record.startedAtMs === 'number' && Number.isFinite(record.startedAtMs) &&
      typeof record.launchNonce === 'string' && record.launchNonce.length > 0
      ? (record as DaemonPidFile)
      : null
  } catch {
    return null
  }
}

/** True only when the kernel says the PID is gone; EPERM (someone else's process) counts as alive. */
export function processIsGone(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return false
  try {
    // Node supports signal 0 on Windows as a process-existence probe.
    process.kill(pid, 0)
    return false
  } catch (error) {
    return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ESRCH'
  }
}

/**
 * Publish exclusively; a record left by a daemon whose PID is gone is replaced through the same
 * claim protocol, while a live (or unreadable) owner keeps EEXIST.
 */
export function publishDaemonPidFileReplacingDead(pidPath: string, pidFile: DaemonPidFile): void {
  try {
    publishDaemonPidFile(pidPath, pidFile)
    return
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) {
      throw error
    }
    const existing = readDaemonPidFile(pidPath)
    if (!existing || existing.pid === pidFile.pid || !processIsGone(existing.pid)) {
      throw error
    }
    if (!replaceDaemonPidFile(pidPath, pidFile)) {
      throw error
    }
  }
}

/** Avoid released age-only sweeper patterns: a claim may hold the sole copy of a live owner's record. */
export function getDaemonPidSwapClaimPath(pidPath: string): string {
  return `${pidPath}.swap-${process.pid}-${randomUUID()}`
}

export function getDaemonArtifactHoldClaimPath(filePath: string): string {
  return `${filePath}.hold-${process.pid}-${randomUUID()}`
}

export function replaceDaemonPidFile(pidPath: string, pidFile: DaemonPidFile): boolean {
  const claimedPath = getDaemonPidSwapClaimPath(pidPath)
  let claimedExisting = false
  try {
    renameSync(pidPath, claimedPath)
    claimedExisting = true
  } catch (error) {
    // Only ENOENT permits publishing without a claim.
    if (!isMissingFileError(error)) {
      return false
    }
  }

  try {
    publishDaemonPidFile(pidPath, pidFile)
  } catch {
    if (claimedExisting && restoreClaimedDaemonArtifact(claimedPath, pidPath)) {
      try {
        unlinkSync(claimedPath)
      } catch {
        // A uniquely named restored claim is inert.
      }
    }
    return false
  }

  if (claimedExisting) {
    try {
      unlinkSync(claimedPath)
    } catch {
      // The canonical record is authoritative; the uniquely named claim is inert.
    }
  }
  return true
}

export function unlinkOwnedDaemonPidFile(
  pidPath: string,
  expectedPid: number,
  expectedLaunchNonce: string
): boolean {
  return claimAndUnlinkOwnedFile(pidPath, (content) => {
    try {
      const parsed: unknown = JSON.parse(content.trim())
      if (!parsed || typeof parsed !== 'object') {
        return false
      }
      const record = parsed as { pid?: unknown; launchNonce?: unknown }
      return record.pid === expectedPid && record.launchNonce === expectedLaunchNonce
    } catch {
      return false
    }
  })
}

export function unlinkOwnedDaemonTokenFile(tokenPath: string, expectedToken: string): boolean {
  return claimAndUnlinkOwnedFile(tokenPath, (content) => content.trim() === expectedToken)
}

function claimAndUnlinkOwnedFile(
  filePath: string,
  ownsContent: (content: string) => boolean
): boolean {
  const claimedPath = getDaemonArtifactHoldClaimPath(filePath)
  try {
    // Claim this entry before inspection; later canonical replacements must survive cleanup.
    renameSync(filePath, claimedPath)
  } catch {
    return false
  }
  try {
    if (ownsContent(readFileSync(claimedPath, 'utf8'))) {
      unlinkSync(claimedPath)
      return true
    }
  } catch {
    // Preserve ownership evidence when validation fails.
  }

  const restoredOrReplaced = restoreClaimedDaemonArtifact(claimedPath, filePath)
  if (restoredOrReplaced) {
    try {
      unlinkSync(claimedPath)
    } catch {
      // A uniquely named unowned claim is safer to leave than overwriting a replacement.
    }
  }
  return false
}

export function restoreClaimedDaemonArtifact(
  claimedPath: string,
  canonicalPath: string
): boolean {
  try {
    copyFileSync(claimedPath, canonicalPath, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    // Failed copies may leave partial files; only EEXIST proves a prior canonical replacement.
    return (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'EEXIST' &&
      existsSync(canonicalPath)
    )
  }
}
