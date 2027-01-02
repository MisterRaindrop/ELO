/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/history/restoration/history-reader.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * Moshi: the daemon reads its own history at startup, so there is no quarantine, tombstone,
 * legacy scrollback.bin, WSL or retention cap, and replays are already sequential. The result is
 * the replayed emulator snapshot plus the terminal's metadata.
 */
import { existsSync, opendirSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { HandoverIndex } from './history-owner'
import type { TerminalCheckpointFile } from '../protocol/daemon-checkpoint-file'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'
import { decodeTerminalHistoryLog, LOG_HEADER_BYTES } from './terminal-history-log'
import { HeadlessEmulator } from '../emulation/headless-emulator'
import { ColdRestoreReplayWriter } from './cold-restore-replay-writer'
import {
  historySessionDir,
  isValidTerminalHistorySize,
  readTerminalHistoryBufferAsync,
  TERMINAL_HISTORY_LOG_MAX_BYTES
} from './terminal-history-files'
import { readTerminalHistoryMeta, type SessionMeta } from './terminal-history-metadata'
import { readTerminalHistoryCheckpoint } from './terminal-history-checkpoint-reader'

export type ColdRestore = {
  sessionId: string
  meta: SessionMeta
  snapshot: TerminalSnapshot
  /** Part of the history could not be read (torn log tail, unreadable checkpoint). */
  partial: boolean
}

type IncrementalLogRestore = { snapshot: TerminalSnapshot | null; readFailed: boolean }

export class HistoryReader {
  constructor(readonly basePath: string) {}

  /** Sessions whose meta says they never ended: their daemon died or was stopped with them. */
  unendedMeta(sessionId: string, index?: HandoverIndex): SessionMeta | undefined {
    const read = readTerminalHistoryMeta(this.basePath, sessionId)
    if (read.status !== 'readable' || read.meta.endedAt !== null) return
    return index ? index.resolve(sessionId, read.meta) : read.meta
  }

  listUnended(index?: HandoverIndex): { sessionId: string; meta: SessionMeta }[] {
    if (!existsSync(this.basePath)) {
      return []
    }
    const found: { sessionId: string; meta: SessionMeta }[] = []
    let directory: ReturnType<typeof opendirSync>
    try {
      directory = opendirSync(this.basePath)
    } catch {
      return []
    }
    try {
      for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
        if (!entry.isDirectory()) {
          continue
        }
        let sessionId: string
        try {
          sessionId = decodeURIComponent(entry.name)
        } catch {
          continue
        }
        const meta = this.unendedMeta(sessionId, index)
        if (meta) found.push({ sessionId, meta })
      }
    } finally {
      try {
        directory.closeSync()
      } catch {
        // Best effort after a directory read failure.
      }
    }
    // Oldest first, so restored terminals keep their original order.
    return found.sort((a, b) => Date.parse(a.meta.startedAt) - Date.parse(b.meta.startedAt))
  }

  async readColdRestore(sessionId: string, meta: SessionMeta): Promise<ColdRestore | null> {
    const sessionDir = historySessionDir(this.basePath, sessionId)
    const checkpointRead = await readTerminalHistoryCheckpoint(join(sessionDir, 'checkpoint.json'))
    const checkpoint = checkpointRead.status === 'readable' ? checkpointRead.checkpoint : null
    const checkpointReadFailed = checkpointRead.status === 'unreadable'

    // Incremental logs contain newer output than the last full checkpoint.
    const logRestore = await this.restoreFromIncrementalLog(sessionDir, meta, checkpoint)
    if (logRestore.snapshot) {
      return {
        sessionId,
        meta,
        snapshot: logRestore.snapshot,
        partial: checkpointReadFailed || logRestore.readFailed
      }
    }
    if (!checkpoint) {
      return null
    }
    return {
      sessionId,
      meta,
      snapshot: snapshotFromCheckpoint(checkpoint),
      partial: logRestore.readFailed
    }
  }

  // Replay through the daemon emulator to preserve modes, alternate screens and snapshot normalization.
  private async restoreFromIncrementalLog(
    sessionDir: string,
    meta: SessionMeta,
    checkpoint: TerminalCheckpointFile | null
  ): Promise<IncrementalLogRestore> {
    const logPath = join(sessionDir, 'output.log')
    try {
      if ((await stat(logPath)).size <= LOG_HEADER_BYTES) {
        return { snapshot: null, readFailed: false }
      }
    } catch {
      return { snapshot: null, readFailed: existsSync(logPath) }
    }
    let logBuffer: Buffer
    try {
      logBuffer = await readTerminalHistoryBufferAsync(logPath, TERMINAL_HISTORY_LOG_MAX_BYTES)
    } catch {
      return { snapshot: null, readFailed: true }
    }
    const log = decodeTerminalHistoryLog(logBuffer)
    if (!log || log.batches.length === 0) {
      return { snapshot: null, readFailed: true }
    }
    // A mismatched generation cannot extend this checkpoint; replay would duplicate or corrupt output.
    if (checkpoint) {
      if (typeof checkpoint.generation !== 'number' || log.generation !== checkpoint.generation) {
        return { snapshot: null, readFailed: false }
      }
    } else if (log.generation !== 0) {
      return { snapshot: null, readFailed: true }
    }

    const emulator = new HeadlessEmulator({
      cols: checkpoint?.cols ?? meta.cols,
      rows: checkpoint?.rows ?? meta.rows
    })
    const replay = new ColdRestoreReplayWriter(emulator)
    try {
      if (checkpoint) {
        if (
          !(await replay.write(checkpoint.scrollbackAnsi ?? '')) ||
          !(await replay.write(checkpoint.rehydrateSequences)) ||
          !(await replay.write(checkpoint.snapshotAnsi))
        ) {
          return { snapshot: null, readFailed: true }
        }
        // Restore Kitty flags on the active buffer before replaying any incomplete escape.
        await emulator.applyKittyKeyboardFlags(checkpoint.modes.kittyKeyboardFlags ?? 0)
        if (!(await replay.write(checkpoint.pendingEscapeTailAnsi ?? ''))) {
          return { snapshot: null, readFailed: true }
        }
        emulator.setRestoredOscLinks(checkpoint.oscLinks)
        emulator.setCwd(checkpoint.cwd)
        if (checkpoint.lastTitle) {
          emulator.setLastTitle(checkpoint.lastTitle)
        }
      }
      for (const batch of log.batches) {
        for (const record of batch.records) {
          if (record.kind === 'output') {
            if (!(await replay.write(record.data))) {
              return { snapshot: null, readFailed: true }
            }
          } else if (record.kind === 'resize') {
            if (!isValidTerminalHistorySize(record.cols, record.rows)) {
              return { snapshot: null, readFailed: true }
            }
            await replay.resize(record.cols, record.rows)
          } else {
            await replay.clearScrollback()
          }
        }
      }
      return { snapshot: emulator.getSnapshot(), readFailed: log.truncatedTail }
    } catch {
      // Degrade to checkpoint-only restore instead of failing.
      return { snapshot: null, readFailed: true }
    } finally {
      emulator.dispose()
    }
  }
}

function snapshotFromCheckpoint(checkpoint: TerminalCheckpointFile): TerminalSnapshot {
  return {
    snapshotAnsi: checkpoint.snapshotAnsi,
    scrollbackAnsi: checkpoint.scrollbackAnsi,
    oscLinks: checkpoint.oscLinks,
    rehydrateSequences: checkpoint.rehydrateSequences,
    ...(checkpoint.pendingEscapeTailAnsi
      ? { pendingEscapeTailAnsi: checkpoint.pendingEscapeTailAnsi }
      : {}),
    cwd: checkpoint.cwd,
    modes: checkpoint.modes,
    cols: checkpoint.cols,
    rows: checkpoint.rows,
    scrollbackLines: checkpoint.scrollbackLines,
    ...(checkpoint.lastTitle ? { lastTitle: checkpoint.lastTitle } : {})
  }
}
