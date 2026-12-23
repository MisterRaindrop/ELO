/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/history/storage/
 * (history-paths.ts, terminal-history-file-limits.ts, terminal-history-session-files.ts,
 * terminal-history-file-reader.ts) and history/restoration/terminal-history-dimensions.ts,
 * merged into one file; the legacy scrollback.bin and the bounded-reader dependency are dropped.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { promises as fsPromises, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
  tightenPathMode
} from '../endpoint/daemon-private-file-modes'

export const TERMINAL_HISTORY_META_MAX_BYTES = 64 * 1024
export const TERMINAL_HISTORY_LOG_MAX_BYTES = 5 * 1024 * 1024
// Shared reader/writer contract: oversized snapshots trim their oldest rows before commit.
export const TERMINAL_HISTORY_CHECKPOINT_MAX_BYTES = 200_000_000

export const TERMINAL_HISTORY_SESSION_FILE_NAMES = ['checkpoint.json', 'output.log', 'meta.json'] as const

export function getHistorySessionDirName(sessionId: string): string {
  // Encode session IDs containing slashes or colons into portable directory names.
  return encodeURIComponent(sessionId)
}

/** A terminal's directory, always a direct child of basePath (the daemon removes it on exit). */
export function historySessionDir(basePath: string, sessionId: string): string {
  const name = getHistorySessionDirName(sessionId)
  if (dirname(resolve(basePath, name)) !== resolve(basePath)) {
    throw new Error(`Terminal id ${JSON.stringify(sessionId)} does not name a history directory`)
  }
  return join(basePath, name)
}

/** Tighten existing files too: writeFile creation modes leave older permissions unchanged. */
export function tightenTerminalHistorySessionDirMode(dir: string): void {
  tightenPathMode(dir, PRIVATE_DIR_MODE)
  for (const name of TERMINAL_HISTORY_SESSION_FILE_NAMES) {
    tightenPathMode(join(dir, name), PRIVATE_FILE_MODE)
  }
}

// Preserve recovery written under the older 1,000-column viewport limit.
const MAX_TERMINAL_HISTORY_COLS = 1_000
const MAX_TERMINAL_HISTORY_ROWS = 500

export function isValidTerminalHistorySize(cols: unknown, rows: unknown): boolean {
  return (
    Number.isSafeInteger(cols) &&
    (cols as number) >= 1 &&
    (cols as number) <= MAX_TERMINAL_HISTORY_COLS &&
    Number.isSafeInteger(rows) &&
    (rows as number) >= 1 &&
    (rows as number) <= MAX_TERMINAL_HISTORY_ROWS
  )
}

function tooLarge(filePath: string, size: number, maxBytes: number): Error {
  return new Error(`${filePath} is ${size} bytes, over the ${maxBytes}-byte limit`)
}

export function readTerminalHistoryJson<T>(filePath: string, maxBytes: number): T {
  const size = statSync(filePath).size
  if (size > maxBytes) {
    throw tooLarge(filePath, size, maxBytes)
  }
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

// Cold-restore payload reads must yield the event loop while retaining the byte bound.
export async function readTerminalHistoryBufferAsync(
  filePath: string,
  maxBytes: number
): Promise<Buffer> {
  const size = (await fsPromises.stat(filePath)).size
  if (size > maxBytes) {
    throw tooLarge(filePath, size, maxBytes)
  }
  return fsPromises.readFile(filePath)
}

export async function readTerminalHistoryJsonAsync<T>(
  filePath: string,
  maxBytes: number
): Promise<T> {
  return JSON.parse((await readTerminalHistoryBufferAsync(filePath, maxBytes)).toString('utf8')) as T
}
