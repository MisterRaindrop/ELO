// The daemon's table of terminals (Orca: terminal-host/terminal-host.ts, without Agent session
// claims, tombstones, fenced termination and spawn admission). Creating, ending, renaming and
// restoring terminals; the terminal history follows every change.
import type { DaemonTerminalIdentity } from '../../shared/hook-contracts'
import { randomBytes } from 'node:crypto'
import type { CreateTerminalRequest, TerminalIdentity, TerminalInfo } from '../protocol/daemon-protocol'
import { TERMINAL_ID_PATTERN } from '../protocol/daemon-protocol'
import { Session, type SpawnPty } from '../session/session'
import type { HistoryStore } from '../history/history-store'
import type { HistoryReader } from '../history/history-reader'
import type { DaemonLog } from '../shared/daemon-log'
import { HandoverIndex, historyOwnerState } from '../history/history-owner'
import { terminalsElsewhere, type TerminalCensus } from '../history/terminal-census'
import { removeHookStateFiles } from '../agent/hook-files'
import type { TerminalSnapshot } from '../protocol/terminal-snapshot'
import type { AgentResumeStore } from './agent-resume-store'
import { historySessionDir } from '../history/terminal-history-files'
import { claimRestore, holdsRestoreClaim } from '../history/restore-claim'

export type TerminalHostOptions = {
  spawnPty: SpawnPty
  daemonSocketPath: string
  /** Extra environment of every terminal (MOSHI_NODE, MOSHI_PANE_TOOL for the hook). */
  terminalEnv?: Record<string, string>
  shell?: string
  history: HistoryStore | null
  /** HOME of the hook's state files, removed with a terminal that ends; absent: left alone. */
  hookStateHome?: string
  /** Each terminal's record of its Agent: a restored terminal gets its Agent resumed from it. */
  agentResume?: AgentResumeStore
  log: DaemonLog
  onProgramStatus?: (id: string, status: TerminalInfo['programStatus']) => void
  onSubagents?: (id: string, subagents: NonNullable<TerminalInfo['subagents']>) => void
  onCreated: (session: Session) => void
  onClosed: (sessionId: string, exitCode: number, signal: number | null, terminal: TerminalIdentity) => void
}

export class TerminalHost {
  private readonly sessions = new Map<string, Session>()
  private stopping = false
  /** Terminals left alone, logged once per terminal and reason (restores repeat every few seconds). */
  private readonly skipsLogged = new Set<string>()

  constructor(private readonly options: TerminalHostOptions) {}

  get size(): number {
    return this.sessions.size
  }

  list(): TerminalInfo[] {
    return [...this.sessions.values()].map((session) => session.info())
  }

  values(): IterableIterator<Session> {
    return this.sessions.values()
  }

  get(id: string): Session {
    const session = this.sessions.get(id)
    if (!session || !session.isAlive) {
      throw Object.assign(new Error(`No terminal ${id}`), { code: 'ENOTERMINAL' })
    }
    return session
  }

  find(id: string): Session | undefined {
    return this.sessions.get(id)
  }

  create(request: CreateTerminalRequest, seed?: TerminalSnapshot, identity?: DaemonTerminalIdentity): Session {
    const id = request.id ?? this.generateId()
    if (!TERMINAL_ID_PATTERN.test(id)) {
      throw new Error(`Invalid terminal id ${JSON.stringify(id)}`)
    }
    if (this.sessions.has(id)) {
      throw Object.assign(new Error(`Terminal ${id} already exists`), { code: 'EEXIST' })
    }
    this.options.history?.assertCanOpen(id)
    const session = new Session({
      id,
      name: request.name ?? id,
      cwd: request.cwd,
      cols: request.cols,
      rows: request.rows,
      env: request.env ?? (seed ? this.options.agentResume?.launchEnvironment(id) : undefined),
      command: request.command,
      daemonSocketPath: this.options.daemonSocketPath,
      ...(this.options.terminalEnv ? { terminalEnv: this.options.terminalEnv } : {}),
      ...(this.options.shell ? { shell: this.options.shell } : {}),
      spawnPty: this.options.spawnPty,
      seed,
      identity,
      agentStatus: () => this.options.agentResume?.status(id) ?? {},
      onProgramStatus: (status) => this.options.onProgramStatus?.(id, status),
      onSubagents: (subagents) => this.options.onSubagents?.(id, subagents),
      onExit: (exitCode, signal) => this.handleExit(id, exitCode, signal),
      // What the terminal shows tells at once when its Agent exited (the shell is back at its
      // prompt); not while the daemon stops: then it ends the processes itself.
      onOutput: (marks) => {
        const session = this.sessions.get(id)
        if (session && !this.stopping) {
          this.options.agentResume?.onOutput(session, marks)
        }
      }
    })
    this.sessions.set(id, session)
    this.options.history?.open(session, { restored: seed !== undefined })
    this.options.log.log('terminal-created', { id, pid: session.pid, restored: seed !== undefined })
    this.options.onCreated(session)
    return session
  }

  rename(id: string, name: string): Session {
    const session = this.get(id)
    session.name = name
    this.options.history?.rename(session)
    return session
  }

  kill(id: string): boolean {
    const session = this.sessions.get(id)
    if (!session || !session.isAlive) {
      return false
    }
    session.kill()
    return true
  }

  /**
   * Bring back terminals whose daemon died: rebuild screen and scrollback from their history and
   * start a fresh shell in the same directory. The old processes are gone, as after a tmux server
   * is killed. A terminal is restored only when its owner is proven gone (historyOwnerState, with
   * the PID records and endpoints in runtimeDir) and no other live daemon runs it (the census,
   * terminal-census.ts); when a live daemon cannot be asked, nothing is restored this time. A live
   * process that only reuses the owner's PID (after a reboot) does not count. Before it restores a
   * terminal the daemon takes the terminal's restore claim (restore-claim.ts): of two daemons
   * taking the same terminal over at once only one restores it; one that cannot write the claim
   * restores nothing.
   */
  async restoreFromHistory(
    reader: HistoryReader,
    self: { pid: number; nonce: string; startedAtMs?: number },
    runtimeDir: string,
    ownerState: typeof historyOwnerState = historyOwnerState,
    census: TerminalCensus = terminalsElsewhere
  ): Promise<string[]> {
    const restored: string[] = []
    const claimant = { pid: self.pid, nonce: self.nonce, startedAtMs: self.startedAtMs ?? Date.now() }
    const claimantAlive = async (other: { pid: number; nonce: string; startedAtMs: number }) =>
      (await ownerState({ ownerPid: other.pid, ownerNonce: other.nonce, ownerStartedAtMs: other.startedAtMs }, runtimeDir)) !== 'dead'
    const decisions = await HandoverIndex.load(runtimeDir, reader.basePath, claimantAlive,
      (file) => this.options.log.log('invalid-handover-record', { file }))
    if (!decisions) return []
    const orphans: ReturnType<HistoryReader['listUnended']> = []
    for (const entry of reader.listUnended(decisions)) {
      const { sessionId, meta } = entry
      if (this.sessions.has(sessionId)) {
        continue
      }
      if (meta.ownerPid === self.pid && meta.ownerNonce === self.nonce) {
        continue
      }
      const owner = await ownerState(meta, runtimeDir)
      if (owner === 'dead') {
        orphans.push(entry)
      } else if (owner === 'unknown') {
        // A live owner keeps its terminal silently; an unproven one is worth a line.
        this.skippedOnce(sessionId, `${meta.ownerPid}\0${meta.ownerNonce}`, 'owner not proven gone', { ownerPid: meta.ownerPid })
      }
    }
    if (orphans.length === 0) {
      return restored
    }
    const elsewhere = await census(runtimeDir, self)
    if (!elsewhere) {
      for (const { sessionId } of orphans) {
        this.skippedOnce(sessionId, 'census', 'another daemon may run it and cannot be asked')
      }
      return restored
    }
    for (const { sessionId, meta } of orphans) {
      if (elsewhere.has(sessionId)) {
        this.skippedOnce(sessionId, 'elsewhere', 'another daemon runs it')
        continue
      }
      const dir = historySessionDir(reader.basePath, sessionId)
      const claim = await claimRestore(dir, claimant, claimantAlive, async (holder, generation) => {
        const current = reader.unendedMeta(sessionId, decisions)
        return !!current && decisions.released(sessionId, current, generation, holder, claimantAlive)
      })
      if (!('path' in claim)) {
        this.options.log.log('terminal-restore-skipped', { id: sessionId, why: claim.refused })
        continue
      }
      try {
        const restore = await reader.readColdRestore(sessionId, meta)
        const current = reader.unendedMeta(sessionId, decisions)
        if (this.sessions.has(sessionId) || !current || current.ownerPid !== meta.ownerPid ||
            current.ownerNonce !== meta.ownerNonce || current.ownerStartedAtMs !== meta.ownerStartedAtMs ||
            current.terminalIdentity?.lineageId !== meta.terminalIdentity?.lineageId ||
            current.terminalIdentity?.generation !== meta.terminalIdentity?.generation ||
            !holdsRestoreClaim(dir, claim.path, claimant)) continue
        // A terminal that died before its first history write still comes back, empty.
        const snapshot = restore?.snapshot ?? emptySnapshot(meta.cwd, meta.cols, meta.rows)
        const session = this.create(
          {
            id: sessionId,
            name: meta.name,
            cwd: snapshot.cwd ?? meta.cwd,
            cols: snapshot.cols,
            rows: snapshot.rows,
            ...(meta.command ? { command: meta.command } : {})
          },
          snapshot,
          meta.terminalIdentity ? { lineageId: meta.terminalIdentity.lineageId, generation: claim.generation } : undefined
        )
        restored.push(sessionId)
        this.options.log.log('terminal-cold-restored', {
          id: sessionId,
          partial: restore?.partial ?? true,
          empty: restore === null
        })
        // The Agent that ran in it comes back on its conversation, typed into the new shell, while
        // this daemon still holds the terminal's restore claim.
        void this.options.agentResume?.resumeRestored(session, () => holdsRestoreClaim(dir, claim.path, claimant)).catch((error: unknown) => {
          this.options.agentResume?.failRestore(session.id, error instanceof Error ? error.message : String(error))
          this.options.log.log('agent-resume-failed', {
            id: sessionId,
            error: error instanceof Error ? error.message : String(error)
          })
        })
      } catch (error) {
        this.options.log.log('terminal-cold-restore-failed', {
          id: sessionId,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
    return restored
  }

  private skippedOnce(sessionId: string, key: string, why: string, details: Record<string, unknown> = {}): void {
    const logged = `${sessionId}\0${key}`
    if (this.skipsLogged.has(logged)) {
      return
    }
    this.skipsLogged.add(logged)
    this.options.log.log('terminal-restore-skipped', { id: sessionId, why, ...details })
  }

  /**
   * Notes the Agents that exited on their own: a resume record whose process is gone. Not while
   * the daemon stops: then it ends the processes itself, and the next daemon resumes the Agents.
   */
  checkAgentProcesses(): void {
    if (this.stopping || !this.options.agentResume) {
      return
    }
    for (const session of this.sessions.values()) {
      this.options.agentResume.checkProcess(session)
    }
  }

  /** Stop every terminal (shutdown with killTerminals). */
  killAll(): void {
    for (const session of this.sessions.values()) {
      session.kill()
    }
  }

  /**
   * The daemon stops but keeps its terminals restorable: hang every terminal up and wait for its
   * processes to end, SIGKILLing the process group of any that ignores the hangup after
   * `graceMs`, and waiting at most `reapMs` more. From here on an exit no longer ends the
   * terminal's history (it is cold-restored by the next daemon), so nothing may keep running:
   * a process left behind would run on unseen while its terminal is restored a second time.
   */
  async endProcessesKeepingHistory(graceMs: number, reapMs: number): Promise<void> {
    this.stopping = true
    const sessions = [...this.sessions.values()]
    for (const session of sessions) {
      session.kill()
    }
    const allExited = () => sessions.every((session) => !session.isAlive)
    await waitFor(allExited, graceMs)
    for (const session of sessions) {
      session.forceKill()
    }
    await waitFor(allExited, reapMs)
    const left = sessions.filter((session) => session.isAlive).map((session) => session.id)
    if (left.length > 0) {
      this.options.log.log('terminal-processes-left', { ids: left })
    }
  }

  /** Release emulators without touching history (orderly daemon stop keeps terminals restorable). */
  disposeAll(): void {
    this.stopping = true
    for (const session of this.sessions.values()) {
      session.dispose()
    }
    this.sessions.clear()
  }

  private handleExit(id: string, exitCode: number, signal: number | null): void {
    const session = this.sessions.get(id)
    if (!session) {
      return
    }
    this.sessions.delete(id)
    session.dispose()
    if (!this.stopping) {
      void this.options.history?.close(id, exitCode)
      this.options.agentResume?.forget(id)
      if (this.options.hookStateHome) {
        try {
          removeHookStateFiles(this.options.hookStateHome, id)
        } catch (error) {
          this.options.log.log('hook-state-cleanup-failed', {
            id,
            error: error instanceof Error ? error.message : String(error)
          })
        }
      }
    }
    this.options.log.log('terminal-exited', { id, exitCode, signal, keptForRestore: this.stopping })
    if (!this.stopping) {
      this.options.onClosed(id, exitCode, signal, { id, pid: session.pid, ...session.identity })
    }
  }

  private generateId(): string {
    for (;;) {
      const id = `d${randomBytes(5).toString('hex')}`
      if (!this.sessions.has(id)) {
        return id
      }
    }
  }
}

function emptySnapshot(cwd: string, cols: number, rows: number): TerminalSnapshot {
  return {
    snapshotAnsi: '',
    scrollbackAnsi: '',
    rehydrateSequences: '',
    cwd,
    modes: { bracketedPaste: false, mouseTracking: false, applicationCursor: false, alternateScreen: false },
    cols,
    rows,
    scrollbackLines: 0
  }
}

async function waitFor(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!done() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}
