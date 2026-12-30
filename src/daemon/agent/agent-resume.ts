/*
 * Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
 * src/shared/agent-session/lifecycle/agent-session-resume.ts and resume/agent-resume-record-from-status.ts,
 * src/shared/agent-launch/startup/agent-resume-argv.ts, agent-resume-launch-command.ts and
 * tui-agent-resume-startup.ts, src/shared/agent-launch/choices/resume-launch-recipe.ts,
 * src/shared/agent-hook-listener/hook-envelope.ts and providers/codex/codex-ephemeral-threads.ts.
 * See THIRD_PARTY_NOTICES.md.
 *
 * The record a daemon terminal keeps of the Agent running in it, so that a terminal cold-restored
 * after its daemon died gets its Agent back on the same conversation.
 *
 * Kept from Orca: an Agent stays resumable while it runs, whatever its turn state (working, waiting
 * for approval, or done with its turn); only its own exit ends that: a process-ending SessionEnd
 * (Claude's exit reasons, never a subagent's) or its process seen gone. A terminal has one owning
 * Agent; an Agent nested inside it (started by the owner's tools) never takes it over. A Codex
 * thread without a rollout (a hidden or ephemeral thread: title, recap, memory writing) never
 * becomes the conversation. The resume replays the recorded launch recipe: Claude gets its live
 * effort and `--resume <id>` with stale resume selectors removed; Codex gets `resume <id>` after the
 * recipe, without the launch's permission flags (the thread restores the permissions it was left
 * with). The Agent resumes in the directory it reported.
 *
 * Moshi: the daemon keeps the record itself, next to the hook's files on the terminal's host
 * (~/.moshi/state/moshi-<terminal id>.resume.json), and types the resume into the restored shell;
 * Antigravity uses agy --resume with the root conversation ID. What a hook reports
 * never raises the resumed Agent's privileges: a permission flag comes only from the recipe Moshi
 * recorded when it started the Agent on the user's choice (anything running in a terminal can run
 * the hook with a payload of its choosing). Every value from a hook is held to a strict shape
 * before it can reach a command line.
 */
import { withPrivateLaunchEnvironment } from "../../shared/agent-launch-environment"
import { isLaunchId, isResumableAgent, type ResumableAgent } from '../../shared/hook-contracts'
import { isSubagentPayload } from './subagent-state'
import { posix } from 'node:path'

export { RESUMABLE_AGENTS, isLaunchId, isResumableAgent, type ResumableAgent } from '../../shared/hook-contracts'

/** What one hook payload says about the Agent's conversation (moshi-pane reads it from the raw payload). */
export type AgentSessionFacts = {
  sessionId?: string
  /** null: the Agent said it keeps no transcript for this conversation (a Codex hidden thread). */
  transcriptPath?: string | null
  cwd?: string
  /** Claude's live effort level. */
  effort?: string
  /** SessionStart's source (startup, resume, clear, compact…). */
  source?: string
  /** The event belongs to a child agent or conversation. */
  subagent?: boolean
  /** SessionEnd's reason. */
  reason?: string
}

/** How Moshi started an Agent in the terminal: its flags and environment, without the first message. */
export type AgentLaunchRecipe = {
  agent: ResumableAgent
  /** Executable words overridden in launch settings, retained for crash recovery. */
  command?: string[]
  args: string[]
  env: Record<string, string>
  /** Shell environment variables masked with `env -u` (e.g. managed-account isolation). */
  unset?: string[]
}

/** A launch Moshi typed: its recipe and the id it put in the command's environment (LAUNCH_ID_ENV). */
export type NotedLaunch = AgentLaunchRecipe & { launchId: string }

export type AgentResumeSession = {
  id: string
  transcriptPath?: string
  cwd?: string
  effort?: string
}

/** A daemon process: its PID, launch nonce and start time (a live PID alone may be reused). */
export type DaemonClaimant = { pid: number; nonce: string; startedAtMs: number }

export type AgentResumeRecord = {
  version: 2
  agent: ResumableAgent
  /** The Agent's own process. 0 until it reports (after a resume). */
  pid: number
  /** Still running when last seen; cleared by its own exit only. */
  running: boolean
  session?: AgentResumeSession
  launch?: AgentLaunchRecipe
  /** A tagged process without its recipe must never acquire a resumable session. */
  unmatchedLaunch?: true
  /** A daemon is resuming this record in a restored terminal and has not typed the resume yet. */
  claim?: DaemonClaimant
  /** A daemon typed the resume; the resumed Agent's first hook clears it. */
  launchedAt?: number
  updatedAt: number
}

// Session, thread and conversation ids must be UUIDs before they reach a shell.
const SESSION_ID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/u
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max'])
const WORD = /^[a-z_]{1,64}$/u
const NONCE = /^[A-Za-z0-9_-]{1,128}$/u
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u
const MAX_PATH = 4_096
const MAX_ARGS = 64
const MAX_ARG = 4_096
// Only known process-exit reasons prove the Agent ended; /clear, /resume and unknown reasons do not.
const EXIT_SESSION_END_REASONS = new Set(['prompt_input_exit', 'logout', 'other', 'bypass_permissions_disabled'])
// The store checks this only after matching the launch ID. A pending match never expires.
export const LAUNCH_ADOPTION_MS = Number.POSITIVE_INFINITY
/**
 * The environment variable naming one launch Moshi typed (16 hex digits): the launched Agent and
 * its hooks inherit it, and only a hook that carries the id noted with a recipe gets the recipe.
 */
export const LAUNCH_ID_ENV = 'MOSHI_LAUNCH_ID'

function hasControlCharacters(value: string): boolean {
  return /[\u0000-\u001f\u007f-\u009f]/u.test(value)
}

/** An absolute path in normal form: no `.` or `..` part, no empty part, no trailing slash, no control character. */
export function strictAbsolutePath(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > MAX_PATH || hasControlCharacters(value)) {
    return undefined
  }
  return value === '/' || (posix.normalize(value) === value && !value.endsWith('/')) ? value : undefined
}

function sessionId(value: unknown): string | undefined {
  return typeof value === 'string' && SESSION_ID.test(value) ? value : undefined
}

function effortLevel(value: unknown): string | undefined {
  const level = typeof value === 'object' && value !== null ? (value as { level?: unknown }).level : value
  return typeof level === 'string' && EFFORTS.has(level) ? level : undefined
}

/** The facts of a raw hook payload (JSON text); undefined when it is not a JSON object. */
export function sessionFactsFromPayload(raw: string): AgentSessionFacts | undefined {
  let payload: unknown
  try {
    payload = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return undefined
  }
  const record = payload as Record<string, unknown>
  const facts: AgentSessionFacts = {}
  const id = sessionId(record.session_id) ?? sessionId(record.conversationId)
  if (id) facts.sessionId = id
  if (record.transcript_path === null) facts.transcriptPath = null
  else {
    const transcriptPath = strictAbsolutePath(record.transcript_path) ?? strictAbsolutePath(record.transcriptPath)
    if (transcriptPath) facts.transcriptPath = transcriptPath
  }
  const cwd = strictAbsolutePath(record.cwd)
  if (cwd) facts.cwd = cwd
  const effort = effortLevel(record.effort)
  if (effort) facts.effort = effort
  if (typeof record.source === 'string' && WORD.test(record.source)) facts.source = record.source
  if (isSubagentPayload(record)) facts.subagent = true
  if (typeof record.reason === 'string' && WORD.test(record.reason)) facts.reason = record.reason
  return facts
}

/** The same facts, checked again where they arrive from another process (the daemon). */
export function checkedSessionFacts(value: unknown): AgentSessionFacts | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const raw = value as Record<string, unknown>
  return sessionFactsFromPayload(
    JSON.stringify({
      session_id: raw.sessionId,
      transcript_path: raw.transcriptPath,
      cwd: raw.cwd,
      effort: raw.effort,
      source: raw.source,
      subagent: raw.subagent === true,
      reason: raw.reason
    })
  )
}

/** A launch recipe Moshi may replay, or undefined. */
export function checkedLaunchRecipe(value: unknown): AgentLaunchRecipe | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined
  }
  const raw = value as Record<string, unknown>
  if (!isResumableAgent(raw.agent) || !Array.isArray(raw.args) || raw.args.length > MAX_ARGS) {
    return undefined
  }
  const args: string[] = []
  for (const arg of raw.args) {
    if (typeof arg !== 'string' || arg.length > MAX_ARG || hasControlCharacters(arg)) return undefined
    args.push(arg)
  }
  const env: Record<string, string> = {}
  if (raw.env !== undefined) {
    if (typeof raw.env !== 'object' || raw.env === null || Array.isArray(raw.env)) return undefined
    for (const [name, envValue] of Object.entries(raw.env)) {
      // Match the Rust recipe reader. Ephemeral askpass values cannot be persisted or replayed.
      if (/^(?:MOSHI_HUB_ASKPASS_SECRET|MOSHI_EPHEMERAL_ASKPASS_SOCK)$/iu.test(name)) continue
      if (!ENV_NAME.test(name) || typeof envValue !== 'string' || envValue.length > MAX_ARG || hasControlCharacters(envValue)) {
        return undefined
      }
      env[name] = envValue
    }
  }
  let command: string[] | undefined
  if (raw.command !== undefined) {
    if (!Array.isArray(raw.command) || !raw.command.length || raw.command.length > MAX_ARGS) return undefined
    if (raw.command.some((word) => typeof word !== 'string' || word.length > MAX_ARG || hasControlCharacters(word))) return undefined
    command = raw.command as string[]
    if (!command[0] || command[0].startsWith('-') || command[0].includes('=')) return undefined
  }
  let unset: string[] | undefined
  if (raw.unset !== undefined) {
    if (!Array.isArray(raw.unset) || raw.unset.length > MAX_ARGS) return undefined
    const seen = new Set<string>()
    const list: string[] = []
    for (const item of raw.unset) {
      if (typeof item !== 'string' || !ENV_NAME.test(item)) return undefined
      if (!seen.has(item)) {
        seen.add(item)
        list.push(item)
      }
    }
    if (list.length > 0) unset = list
  }
  return { agent: raw.agent, args, env, ...(command ? { command } : {}), ...(unset ? { unset } : {}) }
}

/** A daemon identity read back from a file, or undefined. */
export function checkedDaemonClaimant(value: unknown): DaemonClaimant | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  return Number.isInteger(raw.pid) && (raw.pid as number) > 1 && typeof raw.nonce === 'string' && NONCE.test(raw.nonce) &&
    typeof raw.startedAtMs === 'number' && Number.isFinite(raw.startedAtMs)
    ? { pid: raw.pid as number, nonce: raw.nonce, startedAtMs: raw.startedAtMs }
    : undefined
}

export function sameDaemon(a: DaemonClaimant | undefined, b: DaemonClaimant | undefined): boolean {
  return Boolean(a && b && a.pid === b.pid && a.nonce === b.nonce)
}

/** A main Agent's SessionEnd that ends its process (Orca's isProcessExitSessionEnd). */
export function isProcessExitSessionEnd(facts: AgentSessionFacts | undefined): boolean {
  return Boolean(facts && !facts.subagent && facts.reason && EXIT_SESSION_END_REASONS.has(facts.reason))
}

/**
 * The conversation an event names, if it may become the terminal's: a session id, and for Codex a
 * rollout file (a thread without one is hidden or ephemeral and cannot be resumed).
 */
function adoptableSession(agent: ResumableAgent, facts: AgentSessionFacts): AgentResumeSession | undefined {
  if (!facts.sessionId || facts.subagent) return undefined
  if (agent === 'codex' && typeof facts.transcriptPath !== 'string') return undefined
  return {
    id: facts.sessionId,
    ...(typeof facts.transcriptPath === 'string' ? { transcriptPath: facts.transcriptPath } : {}),
    ...(facts.cwd ? { cwd: facts.cwd } : {}),
    ...(agent === 'claude' && facts.effort ? { effort: facts.effort } : {})
  }
}

export type ResumeRecordEvent = {
  agent: ResumableAgent
  event: string
  /**
   * The Agent process the event came from: the hook's nearest ancestor that runs the Agent (an
   * Agent started by another one's tools is its own process); undefined when not known.
   */
  pid: number | undefined
  facts: AgentSessionFacts | undefined
  /** The hook's launch ID, including when no pending recipe matched it. */
  launchId?: string
  /** A pending recipe matched by launch ID in the store. */
  pendingLaunch: AgentLaunchRecipe | undefined
  /** Whether the record's own Agent process still runs. */
  ownerAlive: boolean
  now: number
}

/** The record after one hook event; the same object when nothing changes. */
export function nextResumeRecord(current: AgentResumeRecord | undefined, event: ResumeRecordEvent): AgentResumeRecord | undefined {
  const { agent, pid, now } = event
  const facts = event.facts ?? {}
  // No new process owns the record while the daemon waits to type its resume.
  if (current?.claim || pid === undefined || !Number.isInteger(pid) || pid <= 1 || facts.subagent) {
    return current
  }
  // Only the owning process changes the record: an Agent started by its tools (another process,
  // same provider or not) neither renames its conversation nor ends it.
  const owner = current && current.running && current.pid === pid ? current : undefined
  if (event.event === 'SessionEnd') {
    return owner && owner.agent === agent && isProcessExitSessionEnd(facts)
      ? { ...owner, running: false, updatedAt: now }
      : current
  }
  if (owner && owner.agent !== agent) return current
  // Another Agent while the terminal's own still runs (one owner per terminal).
  if (!owner && current?.running && current.pid > 1 && event.ownerAlive) return current
  const launch = event.pendingLaunch?.agent === agent ? event.pendingLaunch : undefined
  // Only the first hook consumes the recipe. Later hooks keep that owner's recipe. With
  // no match, omit the session even on disk so older daemons cannot replay it bare.
  if (!launch && owner?.unmatchedLaunch) return current
  const tagged = event.launchId !== undefined || event.pendingLaunch !== undefined
  if (tagged && !launch && !owner?.launch) {
    return { version: 2, agent, pid, running: true, unmatchedLaunch: true, updatedAt: now }
  }
  const session = adoptableSession(agent, facts)
  if (owner && !launch) {
    // The same process reporting another conversation is a switch (/clear, /resume).
    if (!session) return current
    const merged = owner.session && owner.session.id === session.id ? { ...owner.session, ...session } : session
    if (JSON.stringify(merged) === JSON.stringify(owner.session)) return current
    return { ...owner, session: merged, updatedAt: now }
  }
  return {
    version: 2,
    agent,
    pid,
    running: true,
    ...(session ? { session } : {}),
    ...(launch ? { launch } : {}),
    updatedAt: now
  }
}

/** A record read back from disk, or undefined when it is not one. */
export function checkedResumeRecord(value: unknown): AgentResumeRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.version !== 2 || !isResumableAgent(raw.agent) || typeof raw.pid !== 'number' || typeof raw.running !== 'boolean') {
    return undefined
  }
  const record: AgentResumeRecord = {
    version: 2,
    agent: raw.agent,
    pid: Number.isInteger(raw.pid) && raw.pid > 1 ? raw.pid : 0,
    running: raw.running,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0
  }
  if (raw.unmatchedLaunch !== undefined) {
    if (raw.unmatchedLaunch !== true || raw.session !== undefined || raw.launch !== undefined) return undefined
    record.unmatchedLaunch = true
  }
  if (raw.session !== undefined) {
    const session = raw.session as Record<string, unknown> | null
    const id = sessionId(session?.id)
    if (!session || !id) return undefined
    const transcriptPath = strictAbsolutePath(session.transcriptPath)
    const cwd = strictAbsolutePath(session.cwd)
    const effort = effortLevel(session.effort)
    record.session = {
      id,
      ...(transcriptPath ? { transcriptPath } : {}),
      ...(cwd ? { cwd } : {}),
      ...(effort ? { effort } : {})
    }
  }
  if (raw.launch !== undefined) {
    const launch = checkedLaunchRecipe(raw.launch)
    if (!launch || launch.agent !== record.agent) return undefined
    record.launch = launch
  }
  if (raw.claim !== undefined) {
    const claim = checkedDaemonClaimant(raw.claim)
    if (!claim) return undefined
    record.claim = claim
  }
  if (raw.launchedAt !== undefined) {
    if (typeof raw.launchedAt !== 'number') return undefined
    record.launchedAt = raw.launchedAt
  }
  return record
}

/**
 * A word as POSIX shells and fish read it: as it is when it holds only characters no shell treats
 * specially, single-quoted otherwise (src/main/sessions/agent-launch.ts shellWord).
 */
export function shellWord(value: string): string {
  if (/^[A-Za-z0-9._:/=@%+,-]+$/u.test(value)) return value
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Removes a flag and the value after it (or joined with `=`). */
function withoutFlag(args: readonly string[], names: readonly string[], takesValue: boolean): string[] {
  const out: string[] = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (names.includes(arg)) {
      if (takesValue && i + 1 < args.length && !args[i + 1].startsWith('-')) i += 1
      continue
    }
    if (takesValue && names.some((name) => arg.startsWith(`${name}=`))) continue
    out.push(arg)
  }
  return out
}

/** Claude's recorded flags without any earlier resume selector (one authoritative session, Orca #12982). */
function claudeRecipeArgs(args: readonly string[], liveEffort: string | undefined): string[] {
  let out = withoutFlag(args, ['--resume', '-r', '--session-id'], true)
  out = withoutFlag(out, ['--continue', '-c', '--fork-session'], false)
  return liveEffort ? withoutFlag(out, ['--effort'], true) : out
}

/** Codex's recorded flags without its permission flags: a resumed thread keeps its own. */
function codexRecipeArgs(args: readonly string[]): string[] {
  const out = withoutFlag(args, ['--sandbox', '-s', '--ask-for-approval', '-a'], true)
  return withoutFlag(out, ['--full-auto', '--dangerously-bypass-approvals-and-sandbox', '--yolo'], false)
}

/** Keep the launch policy, but never replay a selector or the original prompt. */
function antigravityRecipeArgs(args: readonly string[]): string[] {
  const out = withoutFlag(args, ['--resume', '-r', '--conversation', '--prompt-interactive', '--prompt', '-p'], true)
  return withoutFlag(out, ['--continue', '-c'], false)
}

/**
 * The argv that resumes the record's conversation (environment assignments first), or undefined.
 * Flags, permission flags above all, come only from the recipe Moshi recorded; from the hook only
 * the conversation id and Claude's effort (one of its levels).
 */
export function resumeArgv(record: AgentResumeRecord, launchId?: string): string[] | undefined {
  const session = record.session
  if (!record.running || record.launchedAt !== undefined || record.unmatchedLaunch || !session || !SESSION_ID.test(session.id)) return undefined
  const launch = record.launch
  // Cloud and required OS sandbox launches both use /usr/bin/false as a do-not-resume marker.
  if (launch && (launch.agent !== record.agent || launch.command?.[0] === '/usr/bin/false')) return undefined
  const unset = (launch?.unset ?? []).filter((name) => ENV_NAME.test(name)).flatMap((name) => ['-u', name])
  const env = [
    ...unset,
    ...(isLaunchId(launchId) ? [`${LAUNCH_ID_ENV}=${launchId}`] : []),
    ...Object.entries(launch?.env ?? {}).map(([name, value]) => `${name}=${value}`)
  ]
  const prefix = env.length > 0 ? ['env', ...env] : []
  if (record.agent === 'claude') {
    const effort = session.effort && EFFORTS.has(session.effort) ? session.effort : undefined
    const flags = launch ? claudeRecipeArgs(launch.args, effort) : []
    return [...prefix, ...(launch?.command ?? ['claude']), ...flags, ...(effort ? ['--effort', effort] : []), '--resume', session.id]
  }
  if (record.agent === 'antigravity') {
    return [...prefix, ...(launch?.command ?? ['agy']), ...antigravityRecipeArgs(launch?.args ?? []), '--resume', session.id]
  }
  if (record.agent !== 'codex' || !session.transcriptPath) return undefined
  return [...prefix, ...(launch?.command ?? ['codex']), ...codexRecipeArgs(launch?.args ?? []), 'resume', session.id]
}

/**
 * The shell line a cold-restored terminal runs to resume its Agent, or undefined when it does not:
 * the Agent had exited, a daemon already typed this resume and the resumed Agent never reported
 * (it failed; typing it again after another restore would fail again), or the record names no
 * conversation that can be resumed. `shellCwd` is where the restored shell starts; `launchId`
 * names this launch in the resumed Agent's environment (so it, and only it, keeps the recipe). A
 * claim by another daemon is for the caller to weigh: only it can tell whether that daemon runs.
 */
export function resumeCommand(record: AgentResumeRecord | undefined, shellCwd: string, launchId?: string, privateEnvironment = false): string | undefined {
  if (!record) return undefined
  const replay = privateEnvironment && record.launch ? { ...record, launch: { ...record.launch, env: {} } } : record
  const argv = resumeArgv(replay, launchId)
  if (!argv) return undefined
  const command = argv.map(shellWord).join(' ')
  const line = privateEnvironment ? withPrivateLaunchEnvironment(command, record.launch?.env ?? {}) : command
  const cwd = strictAbsolutePath(record.session?.cwd)
  return cwd && cwd !== shellCwd ? `cd ${shellWord(cwd)} && ${line}` : line
}
