// The daemon writes its own terminal history (a change from Orca, where the Electron client took
// each daemon's pending output every 5 s and wrote it). History therefore keeps being written
// while Moshi is closed, and a remote daemon's history stays on its own host.
//
// Normal flushes are spread over 5 s. Busy terminals flush sooner to avoid a full snapshot.
// A checkpoint.json replaces output.log when the log would pass 5 MB, when the
// in-memory backlog overflowed (2 MB), and right after a cold restore. meta.json's endedAt stays
// null while the terminal lives, which is what marks it restorable after a crash.
import { mkdirSync, rmSync } from 'node:fs'
import { setImmediate as nextTurn } from 'node:timers/promises'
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
const FLUSH_SLOTS = 16
const PENDING_HISTORY_BYTES = 16 * 1024 * 1024

type Entry = {
  session: Session
  dir: string
  writer: TerminalHistorySessionWriter
  slot: Set<Entry>
  job?: Promise<void>
  again: boolean
  closed: boolean
}

export type HistoryOwner = { pid: number; nonce: string; startedAtMs?: number }

export class HistoryStore {
  private readonly entries = new Map<string, Entry>()
  private readonly slots = Array.from({ length: FLUSH_SLOTS }, () => new Set<Entry>())
  private tick = 0
  private nextSlot = 0
  private pendingBytes = 0
  // Queue entries, not snapshots. Only one checkpoint can occupy memory at once.
  private writes = Promise.resolve()
  private writing?: Entry
  private readonly pendingCloses = new Set<Promise<void>>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    readonly basePath: string,
    private readonly owner: HistoryOwner,
    private readonly log: DaemonLog,
    private readonly flushIntervalMs = HISTORY_FLUSH_INTERVAL_MS,
    private readonly maxPendingBytes = PENDING_HISTORY_BYTES
  ) {}

  start(): void {
    mkdirSync(this.basePath, { recursive: true, mode: PRIVATE_DIR_MODE })
    tightenPathMode(this.basePath, PRIVATE_DIR_MODE)
    if (this.timer) return
    this.timer = setInterval(() => {
      for (const entry of this.slots[this.tick++ % FLUSH_SLOTS]) void this.flush(entry)
    }, Math.max(1, Math.floor(this.flushIntervalMs / FLUSH_SLOTS)))
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  /** A writer already inside filesystem I/O may still reopen paths after an await. */
  assertCanOpen(sessionId: string): void {
    if (this.writing?.closed && this.writing.session.id === sessionId) {
      throw Object.assign(new Error(`Terminal ${sessionId} history is closing`), { code: 'EBUSY' })
    }
  }

  /** Begin writing a terminal's history; a cold-restored terminal keeps its directory. */
  open(session: Session, opts: { restored: boolean }): void {
    this.assertCanOpen(session.id)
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
    const entry: Entry = {
      session,
      dir,
      writer: new TerminalHistorySessionWriter(dir, !opts.restored),
      slot: this.slots[this.nextSlot++ % FLUSH_SLOTS],
      again: false,
      closed: false
    }
    this.entries.set(session.id, entry)
    entry.slot.add(entry)
    session.setHistoryBudget({
      reserve: (bytes) => {
        if (this.pendingBytes + bytes > this.maxPendingBytes) return false
        this.pendingBytes += bytes
        if (this.timer && this.pendingBytes >= this.maxPendingBytes * 0.75) void this.flush(entry)
        return true
      },
      release: (bytes) => { this.pendingBytes -= bytes },
      flushSoon: () => { if (this.timer) void this.flush(entry) }
    })
  }

  rename(session: Session): void {
    const entry = this.entries.get(session.id)
    if (entry) {
      updateTerminalHistoryMeta(entry.dir, { name: session.name })
    }
  }

  /** The terminal ended for good (exit or kill): its history goes with it. */
  close(sessionId: string, exitCode: number | null = null): Promise<void> {
    const entry = this.entries.get(sessionId)
    if (!entry) return Promise.resolve()
    entry.closed = true
    this.entries.delete(sessionId)
    entry.slot.delete(entry)
    entry.session.setHistoryBudget(undefined)
    // Mark the history ineligible for cold restore even if the daemon stops mid-write.
    try {
      updateTerminalHistoryMeta(entry.dir, { endedAt: new Date().toISOString(), exitCode })
    } catch (error) {
      this.log.log('history-end-marker-failed', { sessionId, error: String(error) })
    }
    // Queued jobs check closed before touching disk. Reclaim their directory
    // synchronously so a new terminal can immediately take the same ID.
    if (this.writing !== entry) this.removeClosed(entry)
    if (!entry.job) return Promise.resolve()
    const close = entry.job.finally(() => this.pendingCloses.delete(close))
    this.pendingCloses.add(close)
    return close
  }

  private removeClosed(entry: Entry): void {
    try {
      rmSync(entry.dir, { recursive: true, force: true })
    } catch (error) {
      this.log.log('history-cleanup-failed', { sessionId: entry.session.id, error: String(error) })
    }
  }

  async flushAll(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.flush(entry)))
  }

  /** Write everything now (orderly daemon stop): the terminals stay restorable. */
  async flushAllNow(): Promise<void> {
    await this.flushAll()
    while (this.pendingCloses.size) await Promise.all(this.pendingCloses)
  }

  private flush(entry: Entry): Promise<void> {
    if (entry.closed || !entry.session.isDirty) return entry.job ?? Promise.resolve()
    if (entry.job) {
      // A queued (not yet started) write will already include the latest data.
      // During I/O, remember at most one new request for this session.
      entry.again = true
      return entry.job
    }
    this.writes = this.writes.then(async () => {
      await nextTurn()
      entry.again = false
      if (entry.closed || !entry.session.isDirty) return
      this.writing = entry
      try {
        await this.write(entry)
      } catch (error) {
        // A failed append may have committed a prefix. Repair at a new cut
        // on the next scheduled flush instead of appending across a gap.
        entry.session.requestCheckpoint()
        this.log.log('history-write-failed', {
          sessionId: entry.session.id,
          error: error instanceof Error ? error.message : String(error)
        })
      } finally {
        if (entry.closed) this.removeClosed(entry)
        this.writing = undefined
      }
    })
    // Only queue the follow-up after releasing the global writer. Keep it
    // in the caller's promise so shutdown cannot race a log rollover.
    entry.job = this.writes.then(() => {
      entry.job = undefined
      if (entry.again && !entry.closed) return this.flush(entry)
    })
    return entry.job
  }

  private async write(entry: Entry): Promise<void> {
    // Take and snapshot in one synchronous turn so the checkpoint matches the drained records.
    const taken = entry.session.takePendingOutput()
    if (taken.overflowed) {
      const snapshot = entry.session.snapshot()
      const result = await entry.writer.checkpoint(snapshot, { pendingOutputSeq: taken.seq })
      if (result.result === 'retryable') {
        entry.session.requestCheckpoint()
        this.log.log('history-checkpoint-failed', {
          sessionId: entry.session.id,
          error: result.error.message
        })
      }
      return
    }
    if (!taken.records.length) return
    // Keep charging drained records while the filesystem still owns the batch.
    this.pendingBytes += taken.bytes
    try {
      const appended = await entry.writer.appendIncrements(taken.seq, taken.records)
      if (appended === 'needs-checkpoint' && !entry.closed) {
        entry.session.requestCheckpoint()
        entry.again = true
      }
    } finally {
      this.pendingBytes -= taken.bytes
    }
  }
}
