/*
 * Adapted from Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/sessions/
 * session.ts, session-output-plane.ts and session-producer-pause.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 *
 * One daemon terminal: a node-pty process in the daemon, its headless emulator, the output kept
 * for the history files, the attached readers and the terminal's option values. Orca's shell
 * readiness barrier, startup query ingress, focus reports and Agent launch are cut:
 * Moshi starts plain login shells and writes nothing on the shell's behalf.
 */
import { randomUUID } from 'node:crypto'
import type { DaemonTerminalIdentity, DaemonTerminalState } from '../../shared/hook-contracts'
import { existsSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { win32 } from 'node:path'
import type { IPty } from 'node-pty'
import { HeadlessEmulator } from '../emulation/headless-emulator'
import { LOG_BATCH_HEADER_BYTES, LOG_FRAME_HEADER_BYTES, logRecordBytes } from '../history/terminal-history-log'
import type { PendingOutputRecord, TerminalInfo, TerminalOptions } from '../protocol/daemon-protocol'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'
import { capturePane, type CaptureOptions } from '../terminal/capture-pane'
import { ShellMarks, type ShellMarkKind } from '../terminal/shell-marks'
import { ProgramStatusFeed, type ProgramStatusSnapshot } from '../../shared/program-status/state'
import type { SessionSubagent } from '../../shared/subagent-roster'
import { createProgramStatusOscScanner } from '../../shared/program-status/osc-scanner'
import { SubagentRoster } from '../agent/subagent-state'

// Count encoded UTF-8 log frames, including batch and resize headers.
const PENDING_OUTPUT_MAX_BYTES = 2 * 1024 * 1024
const PENDING_OUTPUT_FLUSH_BYTES = 256 * 1024

type HistoryBudget = {
  reserve(bytes: number): boolean
  release(bytes: number): void
  flushSoon(): void
}
// A paused reader that stops answering: give the stream backlog up rather than freeze the shell.
const STREAM_STALL_RELEASE_MS = 10_000
// tmux kill-session hangs up the pane; a program that ignores SIGHUP is killed after this.
export const KILL_ESCALATION_MS = 3_000

/**
 * Leaves whatever input modes the dead program had, so the new shell starts clean on the line
 * below the restored screen. Leaving the alternate screen restores the cursor it saved, so that
 * is only sent when the restored screen is an alternate one.
 */
function coldRestoreGround(snapshot: TerminalSnapshot): string {
  return (
    (snapshot.modes.alternateScreen ? '\x1b[?1049l' : '') +
    '\x1b[0m\x1b[?25h\x1b[?1l\x1b[?2004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\r\n'
  )
}

export type SpawnPty = (
  file: string,
  args: string[],
  options: {
    name: string; cols: number; rows: number; cwd: string; env: Record<string, string>
    windowsCommandLine?: string
  }
) => IPty

export type SessionOptions = {
  id: string
  name: string
  cwd?: string
  cols: number
  rows: number
  env?: Record<string, string>
  command?: string
  /** The daemon's control socket, given to the terminal as MOSHI_DAEMON. */
  daemonSocketPath: string
  /** Set on every terminal after MOSHI_PANE/MOSHI_DAEMON (the hook's moshi-pane tool). */
  terminalEnv?: Record<string, string>
  /** Shell to start. Defaults to $SHELL or /bin/sh on Unix and ComSpec or cmd.exe on Windows. */
  shell?: string
  spawnPty: SpawnPty
  /** Screen and scrollback of a terminal whose daemon died, restored before the new shell. */
  seed?: TerminalSnapshot
  identity?: DaemonTerminalIdentity
  agentStatus?: () => Pick<DaemonTerminalState, 'agentSession' | 'resume'>
  /** After each chunk of output, with the marks the shell wrote in it (Moshi's shell integration). */
  onOutput?: (marks: ShellMarkKind[]) => void
  onProgramStatus?: (status: ProgramStatusSnapshot | undefined) => void
  onSubagents?: (subagents: SessionSubagent[]) => void
  onData?: (data: string) => void
  onExit?: (exitCode: number, signal: number | null) => void
}

export type SessionListener = {
  onData: (data: string) => void
  onExit: (exitCode: number, signal: number | null) => void
}

export type TakePendingOutputResult = {
  records: PendingOutputRecord[]
  bytes: number
  seq: number
  overflowed: boolean
}

function clampSize(value: number, fallback: number, max: number): number {
  return Number.isFinite(value) && value >= 1 ? Math.min(max, Math.floor(value)) : fallback
}

function sameProgramStatusChildren(a: ProgramStatusSnapshot['children'], b: ProgramStatusSnapshot['children']): boolean {
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false
  return (a ?? []).every((child, index) => {
    const other = b![index]
    return child.id === other.id && child.state === other.state && child.kind === other.kind
      && child.app === other.app && child.title === other.title && child.msg === other.msg && child.progress === other.progress
  })
}

export function resolveSessionCwd(cwd: string | undefined): string {
  if (cwd) {
    try {
      if (statSync(cwd).isDirectory()) {
        return cwd
      }
    } catch {
      // Fall through to home.
    }
  }
  const home = process.env.HOME || homedir()
  return existsSync(home) ? home : (process.platform === 'win32' ? process.cwd() : '/')
}

function sessionShell(shell: string | undefined, command: string | undefined): {
  file: string; args: string[]; windowsCommandLine?: string
} {
  const windows = process.platform === 'win32'
  const file = shell ?? (windows
    ? (process.env.ComSpec || 'cmd.exe')
    : (process.env.SHELL && existsSync(process.env.SHELL) ? process.env.SHELL : '/bin/sh'))
  if (windows) {
    const executable = win32.basename(file).toLowerCase().replace(/\.exe$/u, '')
    if (executable === 'cmd') {
      const args = command ? ['/d', '/s', '/c', command] : ['/d']
      // Pass a raw command line to preserve cmd.exe quoting.
      return command ? { file, args, windowsCommandLine: `/d /s /c "${command}"` } : { file, args }
    }
    if (executable === 'pwsh' || executable === 'powershell') {
      return { file, args: command ? ['-NoLogo', '-Command', command] : ['-NoLogo'] }
    }
  }
  return { file, args: command ? ['-l', '-c', command] : ['-l'] }
}

/** The environment a daemon terminal starts with: the daemon's, cleaned, plus Moshi's markers. */
export function buildSessionEnv(
  id: string,
  daemonSocketPath: string,
  extra: Record<string, string> | undefined,
  terminalEnv: Record<string, string> = {}
): Record<string, string> {
  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value
    }
  }
  // The daemon runs as plain Node inside Electron's binary; its shells must not inherit that,
  // nor a tmux the launching Moshi happened to run in, nor the session or non-interactive color
  // suppression (NO_COLOR / CLICOLOR) of an agent that opened Moshi (a Claude seeing
  // CLAUDECODE/CLAUDE_CODE_CHILD_SESSION takes itself for a child session and saves no transcript,
  // and CLIs like agy honor NO_COLOR=1 and drop all terminal colors). Values set in the user's
  // shell files come back: shells start login.
  for (const key of Object.keys(env)) {
    if (
      key.startsWith('ELECTRON_') ||
      key === 'TMUX' ||
      key === 'TMUX_PANE' ||
      key.startsWith('MOSHI_DAEMON_') ||
      MOSHI_TERMINAL_KEYS.has(key) ||
      key === 'NO_COLOR' ||
      key === 'CLICOLOR' ||
      key === 'AI_AGENT' ||
      key === 'CLAUDECODE' ||
      key === 'CLAUDE_PID' ||
      key === 'CLAUDE_EFFORT' ||
      key.startsWith('CLAUDE_CODE_') ||
      key.startsWith('CODEX_') ||
      key.startsWith('ANTIGRAVITY_')
    ) {
      delete env[key]
    }
  }
  env.TERM = 'xterm-256color'
  env.COLORTERM = 'truecolor'
  if (!env.LANG && !env.LC_ALL && !env.LC_CTYPE) {
    env.LANG = 'en_US.UTF-8'
  }
  Object.assign(env, extra ?? {})
  env.MOSHI_PANE = id
  env.MOSHI_DAEMON = daemonSocketPath
  Object.assign(env, terminalEnv)
  return env
}

// What one terminal tells its hooks; never inherited from the daemon's own environment (a daemon
// started from another daemon's terminal would hand out that terminal's identity).
const MOSHI_TERMINAL_KEYS = new Set(['MOSHI_PANE', 'MOSHI_DAEMON', 'MOSHI_NODE', 'MOSHI_PANE_TOOL', 'MOSHI_LAUNCH_ID'])

export class Session {
  readonly id: string
  name: string
  readonly command: string | undefined
  readonly startCwd: string
  readonly createdAtMs = Date.now()
  readonly coldRestored: boolean
  readonly identity: DaemonTerminalIdentity
  private readonly agentStatus?: SessionOptions['agentStatus']
  lastActivityAtMs = Date.now()
  /** When anything was last written to the terminal (keystrokes, pastes); 0 before any. */
  lastInputAtMs = 0
  /** Activity sequence of the last input, ordered against shellMarks.lastPromptSeq; 0 before any. */
  lastInputSeq = 0
  /** Counts every output chunk and every write: unchanged means nothing came in or out. */
  activitySeq = 0
  /** The shell's own marks in the output (Moshi's shell integration). */
  readonly shellMarks = new ShellMarks()
  private readonly onProgramStatus?: SessionOptions['onProgramStatus']
  private readonly onSubagents?: SessionOptions['onSubagents']
  private readonly subagents = new SubagentRoster()
  private readonly scanSubagentResets = createProgramStatusOscScanner()
  private subagentPruneTimer: ReturnType<typeof setInterval> | undefined
  private readonly onOutput?: (marks: ShellMarkKind[]) => void
  private readonly pty: IPty
  private readonly emulator: HeadlessEmulator
  private readonly listeners = new Set<SessionListener>()
  private readonly options = new Map<string, string>()
  private readonly programStatus = new ProgramStatusFeed((reply) => this.pty.write(reply), Date.now, () => Number(this.getOption('@moshi_seq')) || 0)
  /** Last Stop / PermissionRequest payloads the hook sent (the tmux hook's payload files). */
  readonly hookPayloads = new Map<'stop' | 'permission', string>()
  private guardedWrites: Promise<unknown> = Promise.resolve()
  private pendingOutputRecords: PendingOutputRecord[] = []
  private historyBudget?: HistoryBudget
  private pendingOutputBytes = 0
  private pendingOutputOverflowed = false
  private pendingOutputSeq = 0
  private dirty = false
  private exited = false
  private disposed = false
  private exitCode: number | null = null
  private paused = false
  private stallTimer: ReturnType<typeof setTimeout> | null = null
  private killTimer: ReturnType<typeof setTimeout> | null = null
  private windowsKillRequested = false
  private readonly onSessionExit?: (exitCode: number, signal: number | null) => void

  constructor(opts: SessionOptions) {
    this.identity = opts.identity ?? { lineageId: randomUUID(), generation: 0 }
    this.agentStatus = opts.agentStatus
    this.id = opts.id
    this.name = opts.name
    this.command = opts.command
    this.coldRestored = opts.seed !== undefined
    this.onSessionExit = opts.onExit
    this.onOutput = opts.onOutput
    this.onProgramStatus = opts.onProgramStatus
    this.onSubagents = opts.onSubagents
    const cols = clampSize(opts.cols, 80, 1000)
    const rows = clampSize(opts.rows, 24, 500)
    this.startCwd = resolveSessionCwd(opts.cwd)
    this.emulator = new HeadlessEmulator({ cols, rows })
    if (opts.seed) {
      this.seed(opts.seed)
    }
    const { file, args, windowsCommandLine } = sessionShell(opts.shell, opts.command)
    try {
      this.pty = opts.spawnPty(file, args, {
        name: 'xterm-256color',
        cols,
        rows,
        cwd: this.startCwd,
        env: buildSessionEnv(opts.id, opts.daemonSocketPath, opts.env, opts.terminalEnv),
        ...(windowsCommandLine ? { windowsCommandLine } : {})
      })
    } catch (error) {
      this.emulator.dispose()
      throw error
    }
    this.pty.onData((data) => this.handleOutput(data))
    this.pty.onExit(({ exitCode, signal }) => this.handleExit(exitCode, signal ?? null))
  }

  get pid(): number {
    return this.pty.pid
  }

  get isAlive(): boolean {
    return !this.exited
  }

  /** Program name node-pty reads for the terminal's foreground process group. */
  get foregroundName(): string {
    try {
      return this.pty.process
    } catch {
      return ''
    }
  }

  get applicationCursorKeys(): boolean {
    return this.emulator.applicationCursorKeys
  }

  get bracketedPaste(): boolean {
    return this.emulator.bracketedPaste
  }

  get hasListeners(): boolean {
    return this.listeners.size > 0
  }

  get isDirty(): boolean {
    return this.dirty
  }

  info(): TerminalInfo {
    const size = this.emulator.getAppliedSize()
    const subagents = this.getSubagents()
    const now = Date.now()
    return {
      observedAtMs: now,
      daemonNowMs: now,
      id: this.id,
      name: this.name,
      pid: this.pty.pid,
      cols: size.cols,
      rows: size.rows,
      createdAtMs: this.createdAtMs,
      lastActivityAtMs: this.lastActivityAtMs,
      attachedClients: this.listeners.size,
      oscCwd: this.emulator.getCwd(),
      title: this.emulator.getLastTitle(),
      alternateScreen: this.emulator.isAlternateScreen,
      mouseTracking: this.emulator.mouseTracking,
      coldRestored: this.coldRestored,
      shellPromptReady: this.shellMarks.last === 'A' && this.lastInputSeq < this.shellMarks.lastPromptSeq,
      daemon: { ...this.identity, ...this.agentStatus?.() },
      options: this.getOptions(),
      ...(this.programStatus.snapshot() ? { programStatus: this.programStatus.snapshot() } : {}),
      ...(subagents.length > 0 ? { subagents } : {})
    }
  }

  getSubagents(): SessionSubagent[] {
    if (this.subagents.hasTrackedPids()) this.pruneSubagents()
    return this.subagents.snapshot()
  }

  applySubagentHook(input: Parameters<SubagentRoster['applyEvent']>[0]): boolean {
    if (this.exited || this.disposed) return false
    const { changed } = this.subagents.applyEvent(input)
    this.updateSubagentPruneTimer()
    return changed
  }

  pruneSubagents(): boolean {
    const changed = this.subagents.pruneDeadPids()
    this.updateSubagentPruneTimer()
    if (changed) this.onSubagents?.(this.subagents.snapshot())
    return changed
  }

  private updateSubagentPruneTimer(): void {
    if (this.exited || !this.subagents.hasTrackedPids()) {
      if (this.subagentPruneTimer) clearInterval(this.subagentPruneTimer)
      this.subagentPruneTimer = undefined
    } else if (!this.subagentPruneTimer) {
      this.subagentPruneTimer = setInterval(() => this.pruneSubagents(), 2_000)
      this.subagentPruneTimer.unref()
    }
  }

  clearSubagents(): void {
    const changed = this.subagents.clear()
    this.updateSubagentPruneTimer()
    if (changed) this.onSubagents?.([])
  }

  // --- output ---

  private handleOutput(data: string): void {
    if (this.exited) {
      return
    }
    this.lastActivityAtMs = Date.now()
    this.activitySeq += 1
    const marks = this.shellMarks.scan(data, this.lastActivityAtMs, this.activitySeq)
    if (this.scanSubagentResets(data).some((event) => event.type === 'prompt-start' || event.type === 'full-reset')) this.clearSubagents()
    // The daemon owns the PTY: renderers/remote clients must never also answer these probes.
    const previousStatus = this.programStatus.snapshot()
    this.programStatus.process(data)
    const status = this.programStatus.snapshot()
    // Root delivery timestamps and progress ticks are not transitions; child roster changes are.
    if (previousStatus !== status && (
      previousStatus?.state !== status?.state || previousStatus?.kind !== status?.kind
      || previousStatus?.message !== status?.message || previousStatus?.app !== status?.app
      || previousStatus?.active !== status?.active || previousStatus?.seq !== status?.seq
      || previousStatus?.hookSeq !== status?.hookSeq
      || !sameProgramStatusChildren(previousStatus?.children, status?.children)
    )) this.onProgramStatus?.(status)
    this.emulator.write(data)
    this.record({ kind: 'output', data })
    for (const listener of this.listeners) {
      listener.onData(data)
    }
    this.onOutput?.(marks)
  }

  private seed(snapshot: TerminalSnapshot): void {
    // Orca's cold-restore order: scrollback, modes, screen, then the unfinished escape.
    for (const part of [
      snapshot.scrollbackAnsi,
      snapshot.rehydrateSequences,
      snapshot.snapshotAnsi,
      snapshot.pendingEscapeTailAnsi ?? '',
      coldRestoreGround(snapshot)
    ]) {
      if (part) {
        this.emulator.writeSync(part)
      }
    }
    this.emulator.setCwd(snapshot.cwd)
    if (snapshot.lastTitle) {
      this.emulator.setLastTitle(snapshot.lastTitle)
    }
    // The first history write after a restore must be a full checkpoint.
    this.pendingOutputOverflowed = true
    this.dirty = true
  }

  /** The daemon owns one shared budget. Account for any data received before open(). */
  setHistoryBudget(budget?: HistoryBudget): void {
    this.historyBudget?.release(this.pendingOutputBytes)
    this.historyBudget = budget
    if (budget && !budget.reserve(this.pendingOutputBytes)) {
      this.pendingOutputBytes = 0
      this.requestCheckpoint()
      budget.flushSoon()
    }
  }

  private record(record: PendingOutputRecord): void {
    this.dirty = true
    if (this.pendingOutputOverflowed) {
      return
    }
    const last = this.pendingOutputRecords.at(-1)
    const merge = record.kind === 'output' && last?.kind === 'output' && last.data.length < 64 * 1024
    const bytes = logRecordBytes(record) + (last ? 0 : LOG_BATCH_HEADER_BYTES) - (merge ? LOG_FRAME_HEADER_BYTES : 0)
    const next = this.pendingOutputBytes + bytes
    if (next > PENDING_OUTPUT_MAX_BYTES || (this.historyBudget && !this.historyBudget.reserve(bytes))) {
      this.requestCheckpoint()
      this.historyBudget?.flushSoon()
      return
    }
    // Coalesce small adjacent output records to reduce log-frame overhead.
    if (merge) {
      last.data += record.data
    } else {
      this.pendingOutputRecords.push(record)
    }
    this.pendingOutputBytes = next
    if (next >= PENDING_OUTPUT_FLUSH_BYTES && next - bytes < PENDING_OUTPUT_FLUSH_BYTES) {
      this.historyBudget?.flushSoon()
    }
  }

  /** Drain in one synchronous turn so no PTY bytes can be written twice. */
  takePendingOutput(): TakePendingOutputResult {
    const records = this.pendingOutputRecords
    const bytes = this.pendingOutputBytes
    this.historyBudget?.release(bytes)
    const overflowed = this.pendingOutputOverflowed
    this.pendingOutputRecords = []
    this.pendingOutputBytes = 0
    this.pendingOutputOverflowed = false
    this.dirty = false
    if (records.length > 0 || overflowed) {
      this.pendingOutputSeq += 1
    }
    return { records, bytes, seq: this.pendingOutputSeq, overflowed }
  }

  /** The next history write must be a full checkpoint (the log is full). */
  requestCheckpoint(): void {
    this.historyBudget?.release(this.pendingOutputBytes)
    this.pendingOutputRecords = []
    this.pendingOutputBytes = 0
    this.pendingOutputOverflowed = true
    this.dirty = true
  }

  get outputSeq(): number {
    return this.pendingOutputSeq
  }

  snapshot(opts: { scrollbackRows?: number } = {}): TerminalSnapshot {
    return this.emulator.getSnapshot(opts)
  }

  capture(options: CaptureOptions): string {
    return capturePane(this.emulator.xterm, options)
  }

  // --- readers ---

  attach(listener: SessionListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        // No reader is left to drain; never keep the program frozen for one.
        this.setStreamPaused(false)
      }
    }
  }

  /** Stream backpressure (DaemonStreamBackpressure); the stall callback gives the backlog up. */
  setStreamPaused(paused: boolean, onStall?: () => void): void {
    if (this.exited || paused === this.paused) {
      return
    }
    this.paused = paused
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
    if (paused) {
      this.pty.pause()
      this.stallTimer = setTimeout(() => {
        this.stallTimer = null
        onStall?.()
      }, STREAM_STALL_RELEASE_MS)
      this.stallTimer.unref()
    } else {
      this.pty.resume()
    }
  }

  // --- input and control ---

  /** `binary`: each character of `data` is one byte for the program, not UTF-8 encoded. */
  write(data: string, binary = false): boolean {
    if (this.exited) {
      return false
    }
    this.lastInputAtMs = Date.now()
    this.activitySeq += 1
    this.lastInputSeq = this.activitySeq
    this.pty.write(binary ? Buffer.from(data, 'latin1') : data)
    return true
  }

  resize(cols: number, rows: number): boolean {
    if (this.exited || !Number.isFinite(cols) || !Number.isFinite(rows) || cols < 1 || rows < 1) {
      return false
    }
    const c = clampSize(cols, 80, 1000)
    const r = clampSize(rows, 24, 500)
    const size = this.emulator.getAppliedSize()
    if (size.cols === c && size.rows === r) {
      return true
    }
    this.emulator.resize(c, r)
    // Preserve emulator apply order so recovery reflows at the same stream position.
    this.record({ kind: 'resize', cols: c, rows: r })
    this.pty.resize(c, r)
    return true
  }

  kill(): void {
    if (this.exited || this.killTimer) {
      return
    }
    if (process.platform === 'win32') {
      this.forceKill()
      return
    }
    try {
      this.pty.kill('SIGHUP')
    } catch {
      // Already gone.
    }
    this.killTimer = setTimeout(() => this.forceKill(), KILL_ESCALATION_MS)
    this.killTimer.unref()
  }

  /** End the terminal through ConPTY on Windows or kill its process group on Unix. */
  forceKill(): void {
    if (this.exited) {
      return
    }
    if (process.platform === 'win32') {
      if (this.windowsKillRequested) return
      try {
        this.pty.kill()
        this.windowsKillRequested = true
      } catch {
        // Already gone.
      }
      return
    }
    try {
      // node-pty makes the shell a session leader, so its process group is its PID.
      process.kill(-this.pty.pid, 'SIGKILL')
    } catch {
      try {
        this.pty.kill('SIGKILL')
      } catch {
        // Gone between the check and the signal.
      }
    }
  }

  // --- options (tmux pane options) ---

  getOptions(): TerminalOptions {
    return Object.fromEntries(this.options)
  }

  /** Set (string) or unset (null) values, all at once, only if every expectation holds. */
  setOptions(
    set: Record<string, string | null>,
    expect?: Record<string, string | null>
  ): boolean {
    if (expect && !this.optionsMatch(expect)) {
      return false
    }
    for (const [key, value] of Object.entries(set)) {
      if (value === null) {
        this.options.delete(key)
      } else {
        this.options.set(key, value)
      }
    }
    return true
  }

  optionsMatch(expect: Record<string, string | null>): boolean {
    return Object.entries(expect).every(([key, value]) =>
      value === null ? !this.options.has(key) : this.options.get(key) === value
    )
  }

  getOption(key: string): string | undefined {
    return this.options.get(key)
  }

  /** Runs guarded writes one after another, so two fills never interleave their bytes. */
  serializeGuardedWrite<T>(run: () => Promise<T>): Promise<T> {
    const next = this.guardedWrites.then(run, run)
    this.guardedWrites = next.catch(() => undefined)
    return next
  }

  // --- end ---

  private handleExit(exitCode: number, signal: number | null): void {
    if (this.exited) {
      return
    }
    this.exited = true
    this.clearSubagents()
    this.programStatus.end()
    this.exitCode = exitCode
    if (this.killTimer) {
      clearTimeout(this.killTimer)
      this.killTimer = null
    }
    if (this.stallTimer) {
      clearTimeout(this.stallTimer)
      this.stallTimer = null
    }
    for (const listener of [...this.listeners]) {
      listener.onExit(exitCode, signal)
    }
    this.listeners.clear()
    this.onSessionExit?.(exitCode, signal)
  }

  get finalExitCode(): number | null {
    return this.exitCode
  }

  dispose(): void {
    this.disposed = true
    this.clearSubagents()
    if (!this.exited) {
      this.kill()
    }
    this.emulator.dispose()
  }
}
