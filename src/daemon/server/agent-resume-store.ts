// The daemon's side of resuming Agents (agent-resume.ts): the record each terminal keeps of its
// Agent, written next to the hook's files on this host (~/.moshi/state/moshi-<id>.resume.json) so
// it outlives the daemon, the launch recipe Moshi noted when it typed an Agent's command, the check
// that the Agent's process still runs, and typing the resume into a terminal restored from history.
import { privateLaunchEnvironment } from "../../shared/agent-launch-environment"
import { DAEMON_AGENT_RESUME_WAIT_MS, type DaemonAgentResume, type DaemonTerminalState } from '../../shared/hook-contracts'
import { MOSHI_HOME_DIR_NAME } from '../../shared/moshi-paths'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Session } from '../session/session'
import type { ShellMarkKind } from '../terminal/shell-marks'
import type { DaemonLog } from '../shared/daemon-log'
import { randomBytes, randomUUID } from 'node:crypto'
import {
  LAUNCH_ADOPTION_MS,
  checkedResumeRecord,
  isLaunchId,
  nextResumeRecord,
  resumeCommand,
  sameDaemon,
  type AgentLaunchRecipe,
  type AgentResumeRecord,
  type AgentSessionFacts,
  type DaemonClaimant,
  type ResumableAgent
} from '../agent/agent-resume'
import { historyOwnerIsAlive } from '../history/history-owner'
import { daemonStateKey, hookStateDir } from '../agent/hook-files'
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from '../agent/private-files'
import { isShellCommand } from '../agent/agent-state'
import { normaliseCommandName, shellProcessState } from '../terminal/process-info'
import { pasteBytes } from './agent-requests'

/** Output without a shell mark checks the Agent's process at most this often. */
const OUTPUT_CHECK_MS = 250

/** How long the restored shell must stay quiet after its prompt before the resume is typed. */
export const RESUME_QUIET_MS = 400
/** Not typed at all when the shell is not ready by then (the record stays resumable). */
export const RESUME_MAX_WAIT_MS = 20_000
const POLL_MS = 100
/** A record is a few hundred bytes; anything far larger is not one. */
const RECORD_MAX_BYTES = 64 * 1024

export type AgentResumeStoreOptions = {
  /** HOME whose ~/.moshi/state holds the hook's files and the records. */
  home: string
  log: DaemonLog
  /** Whether a process still runs; default `kill(pid, 0)`. */
  processAlive?: (pid: number) => boolean
  now?: () => number
  quietMs?: number
  maxWaitMs?: number
  /** This daemon, named in the claims it takes on records it resumes. */
  self?: DaemonClaimant
  /** Whether the daemon that claimed a record still runs; default its PID with its start time. */
  claimantAlive?: (claimant: DaemonClaimant) => Promise<boolean>
  /** The terminal's foreground process group and the shell's own group (default: from ps). */
  processState?: typeof shellProcessState
}

function defaultClaimantAlive(claimant: DaemonClaimant): Promise<boolean> {
  return historyOwnerIsAlive({ ownerPid: claimant.pid, ownerNonce: claimant.nonce, ownerStartedAtMs: claimant.startedAtMs }, '')
}

export type ResumeResult = 'sent' | 'none' | 'busy' | 'gone' | 'timeout'

function defaultProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch (error) {
    // EPERM: it runs, as another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
  if (process.platform === 'linux') {
    // On Linux, an unreaped zombie process still accepts kill(pid, 0) even though it has exited.
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3)
      if (state === 'Z' || state === 'X') return false
    } catch {
      return false
    }
  }
  return true
}

export class AgentResumeStore {
  private readonly resumes = new Map<string, { status: DaemonAgentResume; startedAt: number; typed?: boolean }>()
  private readonly records = new Map<string, AgentResumeRecord | null>()
  private readonly pending = new Map<string, { recipe: AgentLaunchRecipe; launchId: string; at: number }>()
  private readonly lastOutputCheck = new Map<string, number>()
  private readonly processAlive: (pid: number) => boolean
  private readonly claimantAlive: (claimant: DaemonClaimant) => Promise<boolean>
  private readonly now: () => number
  private readonly self: DaemonClaimant
  private readonly processState: typeof shellProcessState
  private refusedLogged = false

  constructor(private readonly options: AgentResumeStoreOptions) {
    this.processAlive = options.processAlive ?? defaultProcessAlive
    this.claimantAlive = options.claimantAlive ?? defaultClaimantAlive
    this.now = options.now ?? Date.now
    this.self = options.self ?? { pid: process.pid, nonce: randomUUID(), startedAtMs: Date.now() }
    this.processState = options.processState ?? shellProcessState
  }

  /** Progress for the supervisor, separate from hook-writable pane options and persisted recipes. */
  status(id: string): Pick<DaemonTerminalState, 'agentSession' | 'resume'> {
    const attempt = this.resumes.get(id)
    if (attempt?.status.state === 'pending' && this.now() - attempt.startedAt >= DAEMON_AGENT_RESUME_WAIT_MS) {
      this.failRestore(id, 'Agent recovery timed out while waiting for the hook to confirm the original conversation.')
    }
    const record = this.read(id)
    return {
      ...(record?.running && record.pid > 1 && !record.claim && record.launchedAt === undefined && record.session
        ? { agentSession: { agent: record.agent, sessionId: record.session.id } } : {}),
      ...(attempt ? { resume: attempt.status } : {})
    }
  }

  failRestore(id: string, reason: string): void {
    const attempt = this.resumes.get(id)
    if (attempt) attempt.status = { ...attempt.status, state: 'failed', reason }
    else this.resumes.set(id, { status: { state: 'failed', reason }, startedAt: this.now() })
  }

  /**
   * The record's path, only in a ~/.moshi/state of this user that no one else can write to
   * (created 0700 when missing); undefined otherwise: then no record is kept or read, so nothing
   * planted there can make a terminal type a command.
   */
  private path(id: string): string | undefined {
    let name: string
    try {
      name = `${daemonStateKey(id)}.resume.json`
    } catch {
      return undefined
    }
    const dir = hookStateDir(this.options.home)
    if (!ensurePrivateDir(join(this.options.home, MOSHI_HOME_DIR_NAME)) || !ensurePrivateDir(dir)) {
      if (!this.refusedLogged) {
        this.refusedLogged = true
        this.options.log.log('agent-resume-records-refused', { dir, why: 'not a private directory of this user' })
      }
      return undefined
    }
    return join(dir, name)
  }

  read(id: string): AgentResumeRecord | undefined {
    const cached = this.records.get(id)
    if (cached !== undefined) return cached ?? undefined
    const path = this.path(id)
    let record: AgentResumeRecord | undefined
    const text = path ? readPrivateFile(path, RECORD_MAX_BYTES) : undefined
    if (text !== undefined) {
      try {
        record = checkedResumeRecord(JSON.parse(text))
      } catch {
        record = undefined
      }
    }
    this.records.set(id, record ?? null)
    return record
  }

  /** Main/daemon only: inherited by a cold-restored shell, never by terminal input or public status. */
  launchEnvironment(id: string): Record<string, string> | undefined {
    const record = this.read(id)
    return record?.running && record.launch ? privateLaunchEnvironment(record.launch.env) : undefined
  }

  private write(id: string, record: AgentResumeRecord): void {
    this.records.set(id, record)
    const path = this.path(id)
    if (!path) return
    try {
      writePrivateFile(path, `${JSON.stringify(record)}\n`)
    } catch (error) {
      this.options.log.log('agent-resume-record-failed', {
        id,
        error: error instanceof Error ? error.message : String(error)
      })
    }
  }

  /** The terminal ended for good: its record file goes with the hook's other files. */
  forget(id: string): void {
    this.resumes.delete(id)
    this.records.delete(id)
    this.pending.delete(id)
    this.lastOutputCheck.delete(id)
  }

  /**
   * Moshi typed (or is about to type) this Agent's command in the terminal, with `launchId` in its
   * environment; null (or no valid id) withdraws it. Only an Agent of that launch gets the recipe.
   */
  noteLaunch(id: string, recipe: AgentLaunchRecipe | null, launchId?: string): void {
    if (recipe && isLaunchId(launchId)) this.pending.set(id, { recipe, launchId, at: this.now() })
    else this.pending.delete(id)
  }

  /**
   * One hook event of the terminal's Agent (moshi-pane: the process it came from, the payload's
   * facts, and the launch id in the Agent's environment if Moshi typed it).
   */
  onHookEvent(
    id: string,
    agent: ResumableAgent,
    event: string,
    pid: number | undefined,
    facts: AgentSessionFacts | undefined,
    launchId?: string
  ): void {
    const now = this.now()
    const current = this.read(id)
    const noted = this.pending.get(id)
    const pendingLaunch =
      noted && isLaunchId(launchId) && launchId === noted.launchId && now - noted.at <= LAUNCH_ADOPTION_MS ? noted.recipe : undefined
    const ownerAlive = Boolean(current?.running && current.pid > 1 && current.pid !== pid && this.processAlive(current.pid))
    const next = nextResumeRecord(current, { agent, event, pid, facts, pendingLaunch, ownerAlive, now })
    if (!next || next === current) return
    if (pendingLaunch && next.launch === pendingLaunch) this.pending.delete(id)
    this.write(id, next)
    const attempt = this.resumes.get(id)
    if (attempt?.status.state === 'pending' && attempt.typed) {
      if (!next.running) this.failRestore(id, 'The agent exited during recovery.')
      else if (facts?.sessionId && next.pid > 1) {
        if (next.agent === attempt.status.agent && facts.sessionId === attempt.status.sessionId && next.session?.id === facts.sessionId) {
          attempt.status = { ...attempt.status, state: 'resumed' }
        } else this.failRestore(id, 'The agent resumed a different conversation.')
      }
    }
    if (current?.running && !next.running) this.options.log.log('agent-exited', { id, agent, how: event })
  }

  /**
   * Output of a terminal: when its shell writes a prompt or the end of a command (Moshi's shell
   * integration writes them right after it reaped the program in front), its Agent's process is
   * checked at once, so an Agent that just exited is known to have exited before anything else
   * can happen (the daemon dying included); other output checks it at most every 250 ms.
   */
  onOutput(session: Session, marks: readonly ShellMarkKind[]): void {
    const now = Date.now()
    if (!marks.some((kind) => kind === 'A' || kind === 'D') && now - (this.lastOutputCheck.get(session.id) ?? 0) < OUTPUT_CHECK_MS) {
      return
    }
    this.lastOutputCheck.set(session.id, now)
    this.checkProcess(session)
  }

  /** The Agent's process ended while this daemon runs it: it exited on its own, so no resume. */
  checkProcess(session: Session): void {
    const record = this.read(session.id)
    // A record being resumed names no process yet: the resumed Agent's first hook names it.
    if (!record?.running || record.claim || record.launchedAt !== undefined || record.pid <= 1 || this.processAlive(record.pid)) return
    this.write(session.id, { ...record, running: false, updatedAt: this.now() })
    this.options.log.log('agent-exited', { id: session.id, agent: record.agent, how: 'process-gone' })
  }

  /**
   * A terminal just restored from history: when its Agent was still running as its daemon went,
   * type the Agent's resume into the new shell once the shell is ready. The record is claimed for
   * this daemon first (a record another live daemon claimed is left to it; a dead one's claim is
   * abandoned), marked launched only once the resume's bytes are written (a resume that was typed
   * and never reported failed and is not typed again), and released when it was not typed (the
   * terminal was busy or gone, or the shell never got ready), so a later restore still resumes it.
   * `holdsRestore`: whether this daemon still holds the terminal's restore claim (restore-claim.ts),
   * checked again before typing.
   */
  async resumeRestored(session: Session, holdsRestore: () => boolean = () => true): Promise<ResumeResult> {
    const record = this.read(session.id)
    this.resumes.set(session.id, {
      status: { state: 'pending', ...(record ? { agent: record.agent, sessionId: record.session?.id } : {}) },
      startedAt: this.now()
    })
    const refused = (reason: string): ResumeResult => { this.failRestore(session.id, reason); return 'none' }
    if (!record) return refused('No agent recovery record was found.')
    if (!record.running) return refused('The agent has already exited.')
    if (record.claim && !sameDaemon(record.claim, this.self) && (await this.claimantAlive(record.claim))) return refused('Another daemon is already handling agent recovery.')
    // The resumed Agent is a new process; it keeps the recipe the first one was started with, by
    // this launch's own id in its environment.
    const launchId = record.launch ? randomBytes(8).toString('hex') : undefined
    // TerminalHost has already restored this environment privately into the new shell.
    const command = resumeCommand(record, session.startCwd, launchId, true)
    if (!command) return refused(record.launchedAt !== undefined ? 'The previous recovery attempt was started but not confirmed.' : 'The recovery record lacks a valid conversation or launch arguments.')
    const now = this.now()
    this.write(session.id, { ...record, pid: 0, claim: this.self, updatedAt: now })
    if (record.launch && launchId) this.pending.set(session.id, { recipe: record.launch, launchId, at: now })
    this.options.log.log('agent-resume', { id: session.id, agent: record.agent })
    const result = await this.typeWhenReady(
      session,
      command,
      // Both claims, checked again right before the write: the record's and the terminal's.
      () => sameDaemon(this.read(session.id)?.claim, this.self) && holdsRestore(),
      () => {
        const attempt = this.resumes.get(session.id)
        if (attempt) attempt.typed = true
        const claimed = this.read(session.id)
        if (claimed) {
          const { claim: _claim, ...rest } = claimed
          this.write(session.id, { ...rest, launchedAt: this.now(), updatedAt: this.now() })
        }
      }
    )
    if (result !== 'sent') {
      this.failRestore(session.id, result === 'timeout' ? 'Timed out waiting for the shell prompt.' : result === 'gone' ? 'The terminal closed during recovery.' : 'The agent recovery claim is no longer valid.')
      this.releaseClaim(session.id)
      // Nothing was typed: no Agent may take this launch's recipe.
      if (launchId && this.pending.get(session.id)?.launchId === launchId) this.pending.delete(session.id)
    }
    this.options.log.log('agent-resume-typed', { id: session.id, result })
    return result
  }

  /** The resume was not typed: the record stays resumable for a later restore. */
  private releaseClaim(id: string): void {
    const current = this.read(id)
    if (!current?.claim || !sameDaemon(current.claim, this.self)) return
    const { claim: _claim, ...rest } = current
    this.write(id, { ...rest, updatedAt: this.now() })
  }

  /**
   * Types the resume once the restored shell itself waits at its prompt: the last mark it wrote is
   * a prompt mark (Moshi's shell integration), its output has stayed quiet, nothing was typed since
   * the prompt, and the terminal's foreground process group is the shell's (background children
   * are allowed). Rechecked in the
   * same turn as the write (nothing came in or out since, the shell still in front, the claim still
   * this daemon's), and the command and its Enter written at once. Not ready by the deadline:
   * nothing is typed.
   */
  private async typeWhenReady(
    session: Session,
    command: string,
    stillClaimed: () => boolean,
    onWritten: () => void
  ): Promise<'sent' | 'busy' | 'gone' | 'timeout'> {
    const quietMs = this.options.quietMs ?? RESUME_QUIET_MS
    const deadline = Date.now() + (this.options.maxWaitMs ?? RESUME_MAX_WAIT_MS)
    // Known limitation: startup output can print plain OSC 133;A then block in a builtin `read`,
    // passing this readiness check. A per-shell nonce alone is unreliable: user startup files
    // (.zshenv, etc.) run before Moshi's integration and can read its environment. The fix needs
    // Moshi's integration to run first, via a ZDOTDIR / --rcfile wrapper.
    const atPrompt = (): boolean => session.shellMarks.last === 'A' && session.lastInputSeq < session.shellMarks.lastPromptSeq
    for (;;) {
      if (!session.isAlive) return 'gone'
      if (!stillClaimed()) return 'busy'
      if (Date.now() >= deadline) return 'timeout'
      if (atPrompt() && Date.now() - session.lastActivityAtMs >= quietMs) {
        const seq = session.activitySeq
        const state = await this.processState(session.pid)
        if (state.shellGroup !== null && state.foregroundGroup === state.shellGroup) {
          const result = await session.serializeGuardedWrite(async () => {
            if (!session.isAlive) return 'gone' as const
            if (
              session.activitySeq !== seq ||
              !atPrompt() ||
              !isShellCommand(normaliseCommandName(session.foregroundName))
            ) {
              return 'again' as const
            }
            if (!stillClaimed()) return 'busy' as const
            if (!session.write(`${pasteBytes(command, session.bracketedPaste)}\r`)) return 'gone' as const
            onWritten()
            return 'sent' as const
          })
          if (result !== 'again') return result
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS))
    }
  }
}
