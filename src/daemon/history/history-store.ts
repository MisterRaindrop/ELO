// The daemon writes its own terminal history (a change from Orca, where the Electron client took
// each daemon's pending output every 5 s and wrote it). History therefore keeps being written
// while Moshi is closed, and a remote daemon's history stays on its own host.
//
// Same cadence and files as Orca: every 5 s each terminal with new output appends a batch to
// output.log; a full checkpoint.json replaces the log when the log would pass 5 MB, when the
// in-memory backlog overflowed (2 MB), and right after a cold restore. meta.json's endedAt stays
// null while the terminal lives, which is what marks it restorable after a crash.
import { mkdirSync, rmSync } from 'node:fs'
import type { Session } from '../session/session'
import type { DaemonLog } from '../shared/daemon-log'
import { PRIVATE_DIR_MODE, tightenPathMode } from '../endpoint/daemon-private-file-modes'
import { historySessionDir } from './terminal-history-files'
import { TerminalHistorySessionWriter } from './terminal-history-session-writer'
import {
  readTerminalHistoryMetaFromDir,
  updateTerminalHistoryMeta,
  writeTerminalHistoryMeta
} from './terminal-history-metadata'

export const HISTORY_FLUSH_INTERVAL_MS = 5_000

type Entry = {
  session: Session
  dir: string
  writer: TerminalHistorySessionWriter
  /** Writes for one terminal run one after another. */
  chain: Promise<void>
  closed: boolean
}

export type HistoryOwner = { pid: number; nonce: string; startedAtMs?: number }

export class HistoryStore {
  private readonly entries = new Map<string, Entry>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    readonly basePath: string,
    private readonly owner: HistoryOwner,
    private readonly log: DaemonLog,
    private readonly flushIntervalMs = HISTORY_FLUSH_INTERVAL_MS
  ) {}

  start(): void {
    mkdirSync(this.basePath, { recursive: true, mode: PRIVATE_DIR_MODE })
    tightenPathMode(this.basePath, PRIVATE_DIR_MODE)
    this.timer = setInterval(() => void this.flushAll(), this.flushIntervalMs)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** Begin writing a terminal's history; a cold-restored terminal keeps its directory. */
  open(session: Session, opts: { restored: boolean }): void {
    const dir = historySessionDir(this.basePath, session.id)
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE })
    tightenPathMode(dir, PRIVATE_DIR_MODE)
    const info = session.info()
    const previous = opts.restored ? readTerminalHistoryMetaFromDir(dir) : null
    writeTerminalHistoryMeta(dir, {
      cwd: previous?.cwd ?? session.startCwd,
      cols: info.cols,
      rows: info.rows,
      startedAt: previous?.startedAt ?? new Date(session.createdAtMs).toISOString(),
      endedAt: null,
      exitCode: null,
      name: session.name,
      ...(session.command ? { command: session.command } : {}),
      terminalIdentity: session.identity,
      ownerPid: this.owner.pid,
      ownerNonce: this.owner.nonce,
      ...(this.owner.startedAtMs !== undefined ? { ownerStartedAtMs: this.owner.startedAtMs } : {})
    })
    this.entries.set(session.id, {
      session,
      dir,
      writer: new TerminalHistorySessionWriter(dir, !opts.restored),
      chain: Promise.resolve(),
      closed: false
    })
  }

  rename(session: Session): void {
    const entry = this.entries.get(session.id)
    if (entry) {
      updateTerminalHistoryMeta(entry.dir, { name: session.name })
    }
  }

  /** The terminal ended for good (exit or kill): its history goes with it. */
  async close(sessionId: string): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (!entry) {
      return
    }
    entry.closed = true
    this.entries.delete(sessionId)
    await entry.chain
    rmSync(entry.dir, { recursive: true, force: true })
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.flush(entry)))
  }

  /** Write everything now (orderly daemon stop): the terminals stay restorable. */
  async flushAllNow(): Promise<void> {
    await this.flushAll()
  }

  private flush(entry: Entry): Promise<void> {
    if (entry.closed || !entry.session.isDirty) {
      return entry.chain
    }
    // Take and snapshot in one synchronous turn so the checkpoint matches the drained records.
    const taken = entry.session.takePendingOutput()
    const snapshot = taken.overflowed ? entry.session.snapshot() : null
    const next = entry.chain.then(async () => {
      if (entry.closed) {
        return
      }
      try {
        if (snapshot) {
          await this.checkpoint(entry, snapshot, taken.seq)
          return
        }
        if (taken.records.length === 0) {
          return
        }
        const appended = await entry.writer.appendIncrements(taken.seq, taken.records)
        if (appended === 'needs-checkpoint') {
          // The log is full. A snapshot taken now could already hold output that is not in
          // these records, so the next turn drains and snapshots together instead.
          entry.session.requestCheckpoint()
          setImmediate(() => void this.flush(entry))
        }
      } catch (error) {
        this.log.log('history-write-failed', {
          sessionId: entry.session.id,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    })
    entry.chain = next
    return next
  }

  private async checkpoint(
    entry: Entry,
    snapshot: ReturnType<Session['snapshot']>,
    seq: number
  ): Promise<void> {
    const result = await entry.writer.checkpoint(snapshot, { pendingOutputSeq: seq })
    if (result.result === 'retryable') {
      this.log.log('history-checkpoint-failed', {
        sessionId: entry.session.id,
        error: result.error.message
      })
    }
  }
}
