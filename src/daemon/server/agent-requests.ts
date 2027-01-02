// The Agent operations on a daemon terminal, each answered inside the daemon: the safety checks of
// TmuxAgentTerminal (sendText, pasteText, startAgent, sendApprovalKey, sendChoiceKeys, markState)
// and the hook script's state rules. tmux ran the check and the write in one shell script on the
// host; here the final check and the first write happen in one synchronous turn of the daemon, so
// nothing the terminal or a hook does can fall between them.
//
// The foreground program is read with node-pty's `process`, which asks the kernel synchronously
// (tcgetpgrp on the PTY, then the group leader's name: p_comm on macOS, /proc cmdline on Linux),
// the same name tmux reports as pane_current_command. Two checks need a child process and run
// before that turn: `command -v` (startAgent) and the ps walk for an Agent under the root process
// (pasteText, when the foreground name alone does not tell). The final turn re-reads the
// foreground name and refuses unless it is still the program the walk was made for.
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type {
  GuardedWriteExpect,
  GuardedWriteRequest,
  GuardedWriteResponse,
  GuardedWriteStep,
  HookEventRequest
} from '../protocol/daemon-protocol'
import type { Session } from '../session/session'
import { encodeKeys } from '../terminal/send-keys'
import { agentInProcessTree, normaliseCommandName } from '../terminal/process-info'
import {
  BIND,
  PERMSEQ,
  SEQ,
  STATE,
  applyHookEvent,
  isAgentCommand,
  isBindMark,
  isShellCommand,
  markState
} from '../agent/agent-state'
import { hookPayloadPath } from '../agent/hook-files'
import { processTable, runsAgent, walkToRoot } from '../agent/hook-owner'
import { checkedSessionFacts, isResumableAgent } from '../agent/agent-resume'
import type { AgentResumeStore } from './agent-resume-store'
import { checkedHookSubagentOrigin, subagentOriginFromPayload } from '../agent/subagent-state'

const MAX_STEPS = 16
const MAX_DELAY_MS = 2_000
const COMMAND_CHECK_TIMEOUT_MS = 5_000
/** File times are coarser than Date.now() on some file systems. */
const PAYLOAD_CLOCK_SLACK_MS = 1_000
/** Payloads above this stay in the hook's file only. */
export const HOOK_PAYLOAD_MAX_CHARS = 4 * 1024 * 1024

const PASTE_END = '\x1b[201~'

/** Removes every paste end marker, including ones that only form once an inner one is removed. */
function withoutPasteEnd(text: string): string {
  let out = text
  while (out.includes(PASTE_END)) {
    out = out.replaceAll(PASTE_END, '')
  }
  return out
}

/**
 * tmux paste-buffer: line feeds become carriage returns; -p brackets when the program asked.
 * Text is otherwise passed as it is, as tmux does (guardedPaste strips control characters
 * before it gets here, as TmuxAgentTerminal.pasteText does; sendText pastes raw as tmux does).
 */
export function pasteBytes(textToPaste: string, bracketed: boolean): string {
  const body = textToPaste.replace(/\r\n?/gu, '\n').replace(/\n/gu, '\r')
  // A bracketed paste must not be able to end itself early.
  return bracketed ? `\x1b[200~${withoutPasteEnd(body)}${PASTE_END}` : body
}

export function foregroundCommand(session: Session): string {
  return normaliseCommandName(session.foregroundName)
}

type Failure = Exclude<GuardedWriteResponse['result'], 'sent'>

/**
 * The checks of one guarded write against the terminal as it is now. `agentTree` is the ps walk's
 * answer for the current foreground program, or undefined when it has not been needed yet.
 */
export function checkExpectations(
  expect: GuardedWriteExpect,
  options: { get(key: string): string | undefined },
  foreground: string,
  agentTree: boolean | undefined
): Failure | 'needs_tree' | undefined {
  if (expect.foregroundCommand !== undefined && foreground !== expect.foregroundCommand) {
    return 'busy'
  }
  const shell = isShellCommand(foreground)
  if (expect.foreground === 'agent' && shell) {
    return 'shell'
  }
  if (expect.foreground === 'shell' && !shell) {
    return 'busy'
  }
  if (expect.agentInTree) {
    if (shell || foreground === '') {
      return 'not_agent'
    }
    if (!isAgentCommand(foreground)) {
      if (agentTree === undefined) {
        return 'needs_tree'
      }
      if (!agentTree) {
        return 'not_agent'
      }
    }
  }
  if (expect.state && !expect.state.includes(options.get(STATE) ?? '')) {
    return 'stale'
  }
  if (expect.seq !== undefined) {
    const raw = options.get(SEQ) ?? ''
    const seq = typeof expect.seq === 'number' ? (raw === '' ? '0' : raw) : raw
    if (seq !== String(expect.seq)) {
      return 'stale'
    }
  }
  if (expect.permissionSeq !== undefined && (options.get(PERMSEQ) ?? '') !== expect.permissionSeq) {
    return 'stale'
  }
  return undefined
}

function commandAvailable(name: string, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      '/bin/sh',
      ['-c', 'command -v "$1" >/dev/null 2>&1', 'sh', name],
      { env: { ...process.env, PATH: path }, timeout: COMMAND_CHECK_TIMEOUT_MS },
      (error) => resolve(!error)
    )
  })
}

function validateRequest(request: GuardedWriteRequest): void {
  const { expect, steps } = request
  if (!expect || typeof expect !== 'object' || !Array.isArray(steps) || steps.length > MAX_STEPS) {
    throw new Error('guardedWrite: expected { id, expect, steps[] }')
  }
  if (expect.state !== undefined && !(Array.isArray(expect.state) && expect.state.every((v) => typeof v === 'string'))) {
    throw new Error('guardedWrite: expect.state must be a string array')
  }
  if (expect.seq !== undefined && typeof expect.seq !== 'number' && typeof expect.seq !== 'string') {
    throw new Error('guardedWrite: expect.seq must be a number or a string')
  }
  if (expect.permissionSeq !== undefined && typeof expect.permissionSeq !== 'string') {
    throw new Error('guardedWrite: expect.permissionSeq must be a string')
  }
  if (expect.foreground !== undefined && !['agent', 'shell', 'any'].includes(expect.foreground)) {
    throw new Error('guardedWrite: expect.foreground must be agent, shell or any')
  }
  if (
    expect.foregroundCommand !== undefined &&
    (typeof expect.foregroundCommand !== 'string' || !expect.foregroundCommand.trim() || /\p{Cc}/u.test(expect.foregroundCommand))
  ) {
    throw new Error('guardedWrite: expect.foregroundCommand must be a non-empty string without control characters')
  }
  if (
    expect.command !== undefined &&
    !(
      typeof expect.command === 'object' &&
      typeof expect.command.name === 'string' &&
      /^[A-Za-z0-9._-]{1,64}$/u.test(expect.command.name) &&
      typeof expect.command.path === 'string'
    )
  ) {
    throw new Error('guardedWrite: expect.command must be { name, path }')
  }
  if (expect.identity !== undefined && (!expect.identity || typeof expect.identity.lineageId !== 'string'
    || !Number.isSafeInteger(expect.identity.generation) || expect.identity.generation < 0)) {
    throw new Error('guardedWrite: expect.identity must be { lineageId, generation }')
  }
  for (const step of steps) {
    const ok =
      step !== null &&
      typeof step === 'object' &&
      (('paste' in step && typeof step.paste === 'string') ||
        ('literal' in step && typeof step.literal === 'string') ||
        ('keys' in step && Array.isArray(step.keys) && step.keys.every((key) => typeof key === 'string')) ||
        ('delayMs' in step &&
          typeof step.delayMs === 'number' &&
          step.delayMs >= 0 &&
          step.delayMs <= MAX_DELAY_MS))
    if (!ok) {
      throw new Error(`guardedWrite: invalid step ${JSON.stringify(step)}`)
    }
  }
}

function stepBytes(session: Session, step: Exclude<GuardedWriteStep, { delayMs: number }>, bind: string): string {
  if ('paste' in step) {
    return pasteBytes(step.mark ? `${step.paste}\n\n[moshi:${bind}]` : step.paste, session.bracketedPaste)
  }
  if ('literal' in step) {
    return step.literal
  }
  return encodeKeys(step.keys, { applicationCursorKeys: session.applicationCursorKeys })
}

export type AgentRequestContext = {
  find: (id: string) => Session | undefined
  broadcastOptions: (session: Session) => void
  broadcastSubagents?: (session: Session) => void
  homeDir: string
  /** Each terminal's record of its Agent for a resume after a cold restore; absent: none kept. */
  resume?: AgentResumeStore
}

export function guardedWrite(
  context: AgentRequestContext,
  request: GuardedWriteRequest
): Promise<GuardedWriteResponse> {
  validateRequest(request)
  const first = context.find(request.id)
  if (!first || !first.isAlive) {
    return Promise.resolve({ result: 'gone', options: {}, foreground: '' })
  }
  const session = first
  const { expect, steps } = request
  const fail = (result: Failure, foreground: string): GuardedWriteResponse => ({
    result,
    options: session.getOptions(),
    foreground
  })
  const options = { get: (key: string) => session.getOption(key) }

  return session.serializeGuardedWrite(async () => {
    // A cheap first pass, so a refused write never waits for a child process (and answers in
    // tmux's order: a busy pane before an unavailable command).
    if (expect.identity && (expect.identity.lineageId !== session.identity.lineageId || expect.identity.generation !== session.identity.generation)) {
      return fail('stale', foregroundCommand(session))
    }
    const before = foregroundCommand(session)
    const early = checkExpectations(expect, options, before, undefined)
    if (early && early !== 'needs_tree') {
      return fail(early, before)
    }
    if (expect.command && !(await commandAvailable(expect.command.name, expect.command.path))) {
      return fail('unavailable', before)
    }
    const tree = early === 'needs_tree' ? await agentInProcessTree(session.pid) : undefined

    // --- From here to the first write: one synchronous turn. ---
    if (!session.isAlive) {
      return fail('gone', '')
    }
    const foreground = foregroundCommand(session)
    // The walk's answer only holds for the program it was made for.
    const verdict = checkExpectations(expect, options, foreground, foreground === before ? tree : false)
    if (verdict) {
      return fail(verdict === 'needs_tree' ? 'not_agent' : verdict, foreground)
    }
    let bind = session.getOption(BIND)
    if (steps.some((step) => 'paste' in step && step.mark) && !isBindMark(bind)) {
      // The terminal keeps one random marker; a new one only when it has none yet.
      bind = randomBytes(6).toString('hex')
      session.setOptions({ [BIND]: bind })
      context.broadcastOptions(session)
    }
    for (const step of steps) {
      if ('delayMs' in step) {
        await new Promise((resolve) => setTimeout(resolve, step.delayMs))
        continue
      }
      if (!session.write(stepBytes(session, step, bind ?? ''))) {
        return fail('gone', foreground)
      }
    }
    return { result: 'sent', options: session.getOptions() }
  })
}

export async function hookEvent(
  context: AgentRequestContext,
  session: Session,
  request: HookEventRequest
): Promise<{ applied: boolean; seq: number }> {
  if (request.agent !== 'codex' && request.agent !== 'claude' && request.agent !== 'antigravity') {
    throw new Error('hookEvent: agent must be codex, claude, or antigravity')
  }
  if (typeof request.event !== 'string' || typeof request.detail !== 'string') {
    throw new Error('hookEvent: expected event and detail strings')
  }
  const ignored = () => ({ applied: false, seq: Number(session.getOption(SEQ)) || 0 })
  const facts = checkedSessionFacts(request.session)
  const envelopeOrigin = checkedHookSubagentOrigin(request.subagent)
  let origin = envelopeOrigin
    ?? subagentOriginFromPayload(request.agent, request.event, typeof request.payload === 'string' ? request.payload : '')
  if (!origin && facts?.subagent) {
    origin = { kind: 'subagent', id: `subagent:${request.agent}:${facts.sessionId ?? 'default'}`.slice(0, 200) }
  }
  // A malformed child envelope must not accidentally become a parent hook.
  if (request.subagent !== undefined && !envelopeOrigin) return ignored()
  if (envelopeOrigin?.pid !== undefined && request.agentPid !== undefined && envelopeOrigin.pid !== request.agentPid) return ignored()
  const agentPid = request.agentPid ?? envelopeOrigin?.pid
  if (origin?.kind === 'nested' && agentPid === undefined) return ignored()
  if (!session.isAlive) return ignored()
  if (agentPid !== undefined) {
    if (!Number.isSafeInteger(agentPid) || agentPid <= 0) return ignored()
    const rows = await processTable()
    const walk = walkToRoot(rows, agentPid, session.pid, request.agent)
    if (!walk.inside || walk.served) return ignored()
    const command = rows.get(agentPid)?.command ?? ''
    if (origin && ['claude', 'codex', 'antigravity'].some((agent) => agent !== request.agent && runsAgent(command, agent))
      && !runsAgent(command, request.agent)) return ignored()
    if (origin?.kind === 'nested' && !walk.nested) return ignored()
    if (walk.nested) {
      const pid = walk.agent ?? agentPid
      origin = origin ? { ...origin, pid } : { kind: 'nested', id: `nested:${request.agent}:${pid}`, pid }
    }
    if (walk.agent !== agentPid) return ignored()
  }
  // The process lookup yields; a terminal can exit while it is running.
  if (!session.isAlive) return ignored()
  if (origin) {
    const changed = session.applySubagentHook({
      agent: request.agent, event: request.event, detail: request.detail,
      nowMs: typeof request.nowSec === 'number' && Number.isFinite(request.nowSec) ? request.nowSec * 1000 : Date.now(), origin
    })
    if (changed) context.broadcastSubagents?.(session)
    return ignored()
  }
  // A parent Stop may leave children working. A new session cannot inherit them.
  if (request.event === 'SessionStart' || request.event === 'SessionEnd') session.clearSubagents()
  const seq = applyHookEvent(session, {
    agent: request.agent,
    event: request.event,
    detail: request.detail.replace(/[\r\n]/gu, ' '),
    nowSec: typeof request.nowSec === 'number' ? request.nowSec : Date.now() / 1000
  })
  if (seq === undefined) {
    return { applied: false, seq: Number(session.getOption(SEQ)) || 0 }
  }
  if (isResumableAgent(request.agent)) {
    context.resume?.onHookEvent(
      session.id,
      request.agent,
      request.event,
      typeof request.agentPid === 'number' ? request.agentPid : undefined,
      facts,
      typeof request.launchId === 'string' ? request.launchId : undefined
    )
  }
  const kind = request.event === 'Stop' ? 'stop' : request.event === 'PermissionRequest' ? 'permission' : undefined
  if (kind) {
    if (typeof request.payload === 'string' && request.payload.length <= HOOK_PAYLOAD_MAX_CHARS) {
      session.hookPayloads.set(kind, request.payload)
    } else {
      // Too large to send: the hook's file has it.
      session.hookPayloads.delete(kind)
    }
  }
  context.broadcastOptions(session)
  return { applied: true, seq }
}

export function markTerminalState(
  context: AgentRequestContext,
  session: Session,
  request: { state: 'idle' | 'working'; event: string; expectSeq: number }
): { marked: boolean } {
  if (request.state !== 'idle' && request.state !== 'working') {
    throw new Error('markState: state must be idle or working')
  }
  if (typeof request.event !== 'string' || typeof request.expectSeq !== 'number') {
    throw new Error('markState: expected event and expectSeq')
  }
  const marked = markState(session, request)
  if (marked) {
    context.broadcastOptions(session)
  }
  return { marked }
}

export async function readHookPayload(
  context: AgentRequestContext,
  id: string,
  kind: 'stop' | 'permission'
): Promise<{ payload: string | null }> {
  if (kind !== 'stop' && kind !== 'permission') {
    throw new Error('readPayload: kind must be stop or permission')
  }
  const session = context.find(id)
  const kept = session?.hookPayloads.get(kind)
  if (kept !== undefined) {
    return { payload: kept }
  }
  try {
    const path = hookPayloadPath(context.homeDir, id, kind)
    // Only a file the hook wrote for this terminal: one from before it started (the Agent of a
    // terminal that died and was cold-restored, or an earlier terminal with the same id) is not.
    if (session && (await stat(path)).mtimeMs < session.createdAtMs - PAYLOAD_CLOCK_SLACK_MS) {
      return { payload: null }
    }
    return { payload: await readFile(path, 'utf8') }
  } catch {
    return { payload: null }
  }
}
