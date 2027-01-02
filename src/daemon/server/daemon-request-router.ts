// Answers control requests (Orca: server/daemon-request-router.ts, with Moshi's request set).
// Guarded writes check the terminal's option values in the same turn as the write, so a state
// the hooks changed a moment ago cannot be written over (the tmux version re-read the pane
// options in a shell script right before pasting).
import type {
  CreateTerminalRequest,
  DaemonIdentity,
  DaemonRequestFrame,
  DaemonRequestMap,
  DaemonRequestType,
  OptionExpectation
} from '../protocol/daemon-protocol'
import type { TerminalHost } from './terminal-host'
import type { Session } from '../session/session'
import { encodeKeys } from '../terminal/send-keys'
import {
  guardedWrite,
  hookEvent,
  markTerminalState,
  pasteBytes,
  readHookPayload,
  type AgentRequestContext
} from './agent-requests'
import type { AgentResumeStore } from './agent-resume-store'
import { checkedLaunchRecipe, isLaunchId } from '../agent/agent-resume'
import { AGENT, STATE } from '../agent/agent-state'
import { antigravityBrainRoot } from '../terminal/antigravity-tasks'
import {
  agentInProcessTree,
  foregroundProcessGroup,
  normaliseCommandName,
  nestedAgentsInProcessTree,
  processCwd
} from '../terminal/process-info'

export type RouterContext = {
  host: TerminalHost
  identity: DaemonIdentity
  relayOnly?: boolean
  attach: (clientId: string, session: Session, attachmentId: string | undefined) => void
  detach: (clientId: string, sessionId: string) => boolean
  broadcastOptions: (session: Session) => void
  broadcastSubagents?: (session: Session) => void
  retire: () => void
  restoreOrphans: () => Promise<string[]>
  shutdown: (killTerminals: boolean) => void
  isAcceptingTerminals: () => boolean
  /** HOME whose ~/.moshi/state holds the hook's payload files. */
  homeDir: string
  /** Each terminal's record of its Agent for a resume after a cold restore; absent: none kept. */
  resume?: AgentResumeStore
}

type Handler<K extends DaemonRequestType> = (
  payload: DaemonRequestMap[K]['request'],
  clientId: string
) => DaemonRequestMap[K]['response'] | Promise<DaemonRequestMap[K]['response']>

function record(value: unknown, what: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${what}: expected an object`)
  }
  return value as Record<string, unknown>
}

function text(value: unknown, what: string): string {
  if (typeof value !== 'string') {
    throw new Error(`${what}: expected a string`)
  }
  return value
}

function int(value: unknown, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${what}: expected a number`)
  }
  return Math.floor(value)
}

function optionalInt(value: unknown, what: string): number | undefined {
  return value === undefined ? undefined : int(value, what)
}

function stringMap(value: unknown, what: string, allowNull: boolean): Record<string, string | null> {
  const entries = record(value, what)
  for (const [key, entry] of Object.entries(entries)) {
    if (!(typeof entry === 'string' || (allowNull && entry === null))) {
      throw new Error(`${what}.${key}: expected a string${allowNull ? ' or null' : ''}`)
    }
  }
  return entries as Record<string, string | null>
}

function expectation(value: unknown): OptionExpectation | undefined {
  return value === undefined ? undefined : stringMap(value, 'expect', true)
}

export { pasteBytes }

export function createRequestRouter(context: RouterContext) {
  const { host } = context
  const brainRoot = antigravityBrainRoot({ ...process.env, HOME: context.homeDir })
  const agent: AgentRequestContext = {
    find: (id) => host.find(id),
    broadcastOptions: context.broadcastOptions,
    broadcastSubagents: context.broadcastSubagents,
    homeDir: context.homeDir,
    ...(context.resume ? { resume: context.resume } : {})
  }
  const handlers: { [K in DaemonRequestType]: Handler<K> } = {
    ping: () => ({ ...context.identity, terminals: host.size, acceptingTerminals: context.isAcceptingTerminals() }),
    list: () => context.relayOnly ? [] : host.list(),
    info: (payload) => host.get(text(record(payload, 'info').id, 'id')).info(),
    create: (payload) => {
      if (!context.isAcceptingTerminals()) {
        throw Object.assign(new Error('Daemon is retiring; create terminals in the newest daemon'), {
          code: 'ERETIRING'
        })
      }
      const request = record(payload, 'create')
      const create: CreateTerminalRequest = {
        cols: int(request.cols, 'cols'),
        rows: int(request.rows, 'rows'),
        ...(request.id !== undefined ? { id: text(request.id, 'id') } : {}),
        ...(request.name !== undefined ? { name: text(request.name, 'name') } : {}),
        ...(request.cwd !== undefined ? { cwd: text(request.cwd, 'cwd') } : {}),
        ...(request.command !== undefined ? { command: text(request.command, 'command') } : {}),
        ...(request.env !== undefined
          ? { env: stringMap(request.env, 'env', false) as Record<string, string> }
          : {})
      }
      return host.create(create).info()
    },
    attach: (payload, clientId) => {
      const request = record(payload, 'attach')
      const session = host.get(text(request.id, 'id'))
      const attachmentId = request.attachmentId === undefined ? undefined : text(request.attachmentId, 'attachmentId')
      if (attachmentId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/u.test(attachmentId)) {
        throw new Error('attachmentId: expected 1-64 letters, digits, _ or -')
      }
      // Snapshot, subscription and stream marker in one turn: no output can fall between them.
      const snapshot = session.snapshot({ scrollbackRows: optionalInt(request.scrollbackRows, 'scrollbackRows') })
      context.attach(clientId, session, attachmentId)
      return { info: session.info(), snapshot, ...(attachmentId !== undefined ? { attachmentId } : {}) }
    },
    detach: (payload, clientId) => ({
      detached: context.detach(clientId, text(record(payload, 'detach').id, 'id'))
    }),
    write: (payload) => {
      const request = record(payload, 'write')
      return { written: host.get(text(request.id, 'id')).write(text(request.data, 'data'), request.binary === true) }
    },
    resize: (payload) => {
      const request = record(payload, 'resize')
      return {
        resized: host
          .get(text(request.id, 'id'))
          .resize(int(request.cols, 'cols'), int(request.rows, 'rows'))
      }
    },
    kill: (payload) => ({ killed: host.kill(text(record(payload, 'kill').id, 'id')) }),
    rename: (payload) => {
      const request = record(payload, 'rename')
      return host.rename(text(request.id, 'id'), text(request.name, 'name')).info()
    },
    snapshot: (payload) => {
      const request = record(payload, 'snapshot')
      return host
        .get(text(request.id, 'id'))
        .snapshot({ scrollbackRows: optionalInt(request.scrollbackRows, 'scrollbackRows') })
    },
    capture: (payload) => {
      const request = record(payload, 'capture')
      return {
        text: host.get(text(request.id, 'id')).capture({
          historyLines: optionalInt(request.historyLines, 'historyLines'),
          escapes: request.escapes === true
        })
      }
    },
    sendText: (payload) => {
      const request = record(payload, 'sendText')
      const session = host.get(text(request.id, 'id'))
      const expect = expectation(request.expect)
      if (expect && !session.optionsMatch(expect)) {
        return { result: 'stale', options: session.getOptions() }
      }
      const body = text(request.text, 'text')
      session.write(request.paste === true ? pasteBytes(body, session.bracketedPaste) : body)
      return { result: 'sent' }
    },
    sendKeys: (payload) => {
      const request = record(payload, 'sendKeys')
      const session = host.get(text(request.id, 'id'))
      if (!Array.isArray(request.keys) || !request.keys.every((key) => typeof key === 'string')) {
        throw new Error('keys: expected an array of strings')
      }
      const expect = expectation(request.expect)
      if (expect && !session.optionsMatch(expect)) {
        return { result: 'stale', options: session.getOptions() }
      }
      session.write(encodeKeys(request.keys, { applicationCursorKeys: session.applicationCursorKeys }))
      return { result: 'sent' }
    },
    getOptions: (payload) => host.get(text(record(payload, 'getOptions').id, 'id')).getOptions(),
    setOptions: (payload) => {
      const request = record(payload, 'setOptions')
      const session = host.get(text(request.id, 'id'))
      const ok = session.setOptions(stringMap(request.set, 'set', true), expectation(request.expect))
      if (ok) {
        context.broadcastOptions(session)
      }
      return { ok, options: session.getOptions() }
    },
    findByOption: (payload) => {
      const request = record(payload, 'findByOption')
      const key = text(request.key, 'key')
      const value = text(request.value, 'value')
      return [...host.values()]
        .filter((session) => session.isAlive && session.getOption(key) === value)
        .map((session) => session.id)
    },
    processInfo: async (payload) => {
      const session = host.get(text(record(payload, 'processInfo').id, 'id'))
      const rootPid = session.pid
      const foregroundPid = await foregroundProcessGroup(rootPid)
      const brain = brainRoot && session.getOption(AGENT) === 'antigravity' && session.getOption(STATE) === 'idle'
        ? { homeDir: context.homeDir, terminalId: session.id, createdAtMs: session.createdAtMs, brainRoot }
        : undefined
      const [cwd, agentInTree, nestedAgents] = await Promise.all([
        processCwd(foregroundPid ?? rootPid),
        agentInProcessTree(rootPid),
        nestedAgentsInProcessTree(rootPid, brain)
      ])
      return {
        foreground: normaliseCommandName(session.foregroundName),
        foregroundPid,
        pid: rootPid,
        cwd,
        agentInTree,
        ...(nestedAgents.length > 0 ? { nestedAgents } : {})
      }
    },
    guardedWrite: (payload) => {
      const request = record(payload, 'guardedWrite')
      return guardedWrite(agent, {
        id: text(request.id, 'id'),
        expect: record(request.expect, 'expect') as never,
        steps: request.steps as never
      })
    },
    hookEvent: (payload) => {
      const request = record(payload, 'hookEvent')
      return hookEvent(agent, host.get(text(request.id, 'id')), request as never)
    },
    markState: (payload) => {
      const request = record(payload, 'markState')
      return markTerminalState(agent, host.get(text(request.id, 'id')), request as never)
    },
    noteAgentLaunch: (payload) => {
      const request = record(payload, 'noteAgentLaunch')
      const session = host.get(text(request.id, 'id'))
      if (!context.resume) {
        return { noted: false }
      }
      if (request.launch === null) {
        context.resume.noteLaunch(session.id, null)
        return { noted: true }
      }
      const launch = checkedLaunchRecipe(request.launch)
      if (!launch || !isLaunchId(request.launchId)) {
        throw new Error('noteAgentLaunch: expected { agent, args, env } and a launch id')
      }
      context.resume.noteLaunch(session.id, launch, request.launchId)
      return { noted: true }
    },
    readPayload: (payload) => {
      const request = record(payload, 'readPayload')
      return readHookPayload(agent, text(request.id, 'id'), request.kind as never)
    },
    restoreOrphans: async () => {
      if (!context.isAcceptingTerminals()) {
        return { restored: [] }
      }
      return { restored: await context.restoreOrphans() }
    },
    retire: () => {
      context.retire()
      return { retiring: true }
    },
    shutdown: (payload) => {
      const killTerminals = payload !== undefined && record(payload, 'shutdown').killTerminals === true
      // Reply first; the server closes after the reply is flushed.
      setImmediate(() => context.shutdown(killTerminals))
      return { shuttingDown: true }
    }
  }

  return async (clientId: string, request: DaemonRequestFrame): Promise<unknown> => {
    if (context.relayOnly && !['ping', 'list', 'retire', 'shutdown'].includes(request.type)) {
      throw Object.assign(new Error('Relay-only daemon does not host terminals'), { code: 'ERELAYONLY' })
    }
    const handler = handlers[request.type as DaemonRequestType] as Handler<DaemonRequestType> | undefined
    if (!handler) {
      throw new Error(`Unknown request ${request.type}`)
    }
    // Check the route in the same turn in which the handler acquires the
    // Session. Async handlers retain that object through every await.
    const payload = request.payload
    if (payload && typeof payload === 'object' && request.type !== 'create' &&
        ('expectedLineageId' in payload || 'expectedGeneration' in payload || 'expectedPid' in payload)) {
      const target = record(payload, request.type)
      const session = host.get(text(target.id, 'id'))
      if (target.expectedLineageId !== session.identity.lineageId ||
          target.expectedGeneration !== session.identity.generation ||
          ('expectedPid' in target && target.expectedPid !== session.pid)) {
        throw Object.assign(new Error('Terminal identity changed'), { code: 'ESTALE' })
      }
    }
    return handler(payload as never, clientId)
  }
}
