/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/history/storage/terminal-history-metadata.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi: the daemon itself writes history, so meta.json also names the terminal and the daemon
 * process that owns it; a cold restore only takes terminals whose owner is gone. No resize model
 * (ConPTY only).
 */
import type { DaemonTerminalIdentity } from '../../shared/hook-contracts'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  historySessionDir,
  isValidTerminalHistorySize,
  readTerminalHistoryJson,
  TERMINAL_HISTORY_META_MAX_BYTES
} from './terminal-history-files'
import { PRIVATE_FILE_MODE, tightenPathMode } from '../endpoint/daemon-private-file-modes'

export type SessionMeta = {
  cwd: string
  cols: number
  rows: number
  startedAt: string
  endedAt: string | null
  exitCode: number | null
  /** Moshi: the terminal's name and the command it was started with, for a cold restore. */
  name: string
  command?: string
  /** Moshi: the daemon process writing this history (PID plus its launch nonce). */
  ownerPid: number
  ownerNonce: string
  /** Moshi: when that daemon process started (epoch ms), to tell it from a reused PID. */
  ownerStartedAtMs?: number
  /** Kept across restores; a newly created terminal with the same id gets another lineage. */
  terminalIdentity?: DaemonTerminalIdentity
}

export type SessionMetaRead =
  | { status: 'missing' }
  | { status: 'readable'; meta: SessionMeta }
  | { status: 'unreadable' }

export function readTerminalHistoryMeta(basePath: string, sessionId: string): SessionMetaRead {
  const metaPath = join(historySessionDir(basePath, sessionId), 'meta.json')
  if (!existsSync(metaPath)) {
    return { status: 'missing' }
  }
  try {
    const meta = readTerminalHistoryJson<unknown>(metaPath, TERMINAL_HISTORY_META_MAX_BYTES)
    return isSessionMeta(meta) ? { status: 'readable', meta } : { status: 'unreadable' }
  } catch (err) {
    // Concurrent cleanup can remove metadata between the existence check and read.
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'missing' }
    }
    return { status: 'unreadable' }
  }
}

export function readTerminalHistoryMetaFromDir(dir: string): SessionMeta | null {
  try {
    return JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf-8'))
  } catch {
    return null
  }
}

export function writeTerminalHistoryMeta(dir: string, meta: SessionMeta): void {
  const metaPath = join(dir, 'meta.json')
  writeFileSync(metaPath, JSON.stringify(meta, null, 2), { mode: PRIVATE_FILE_MODE })
  // Creation modes do not tighten existing files.
  tightenPathMode(metaPath, PRIVATE_FILE_MODE)
}

export function updateTerminalHistoryMeta(dir: string, updates: Partial<SessionMeta>): void {
  const meta = readTerminalHistoryMetaFromDir(dir)
  if (!meta) {
    return
  }
  Object.assign(meta, updates)
  writeTerminalHistoryMeta(dir, meta)
}

function isSessionMeta(value: unknown): value is SessionMeta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const meta = value as Partial<SessionMeta>
  return (
    typeof meta.cwd === 'string' &&
    typeof meta.startedAt === 'string' &&
    isValidTerminalHistorySize(meta.cols, meta.rows) &&
    (meta.endedAt === null || typeof meta.endedAt === 'string') &&
    (meta.exitCode === null || typeof meta.exitCode === 'number') &&
    typeof meta.name === 'string' &&
    (meta.command === undefined || typeof meta.command === 'string') &&
    typeof meta.ownerPid === 'number' &&
    typeof meta.ownerNonce === 'string' &&
    (meta.ownerStartedAtMs === undefined || typeof meta.ownerStartedAtMs === 'number') &&
    (meta.terminalIdentity === undefined || (
      typeof meta.terminalIdentity?.lineageId === 'string' && meta.terminalIdentity.lineageId.length > 0 &&
      Number.isSafeInteger(meta.terminalIdentity.generation) && meta.terminalIdentity.generation >= 0
    ))
  )
}
