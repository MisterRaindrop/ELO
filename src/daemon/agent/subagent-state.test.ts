import type { IPty } from 'node-pty'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkedHookSubagentOrigin, SubagentRoster, subagentOriginFromPayload } from './subagent-state'
import { Session } from '../session/session'

describe('native subagent origins', () => {
  it('recognizes only distinct nonempty Antigravity conversation IDs and preserves native ID priority', () => {
    const origin = (fields: object) => subagentOriginFromPayload('antigravity', 'PreInvocation', JSON.stringify(fields))
    const child = { conversationId: ' child ', rootConversationId: 'root', session_id: 'session' }
    expect(origin(child)).toEqual({ kind: 'subagent', id: 'subagent:antigravity:child' })
    expect(origin({ ...child, conversation_id: 'native' })?.id).toBe('subagent:antigravity:native')
    expect(origin({ ...child, subagent_id: 'sub', agent_id: 'agent' })?.id).toBe('subagent:antigravity:agent')
    expect(origin({ ...child, subagent_id: 'sub' })?.id).toBe('subagent:antigravity:sub')
    for (const rootConversationId of ['child', '', ' ', undefined, 42, null]) {
      expect(origin({ ...child, rootConversationId })).toBeUndefined()
    }
    expect(origin({ ...child, conversationId: ' ' })).toBeUndefined()
    expect(origin({ tool_input: child })).toBeUndefined()
  })

  it('accepts only top-level identity and normalizes title and fallback fields', () => {
    expect(subagentOriginFromPayload('claude', 'PreToolUse', JSON.stringify({ agent_id: ' child ', agent_type: ' Explore\n  code ' })))
      .toEqual({ kind: 'subagent', id: 'subagent:claude:child', title: 'Explore code' })
    expect(subagentOriginFromPayload('codex', 'Stop', '{"subagent_id":"c","name":"review"}'))
      .toEqual({ kind: 'subagent', id: 'subagent:codex:c', title: 'review' })
    expect(subagentOriginFromPayload('codex', 'Stop', '{"subagent":true,"conversation_id":"conversation"}'))
      .toMatchObject({ id: 'subagent:codex:conversation' })
    expect(subagentOriginFromPayload('codex', 'SubagentStart', '{"session_id":"s","description":"' + 'x'.repeat(100) + '"}'))
      .toMatchObject({ id: 'subagent:codex:s', title: 'x'.repeat(80) })
    for (const raw of ['bad', 'null', '[]', '{"agent_id":" "}', '{"tool_input":{"agent_id":"child"}}']) {
      expect(subagentOriginFromPayload('claude', 'Stop', raw)).toBeUndefined()
    }
    for (const event of ['SubagentStart', 'SubagentStop']) {
      expect(subagentOriginFromPayload('claude', event, 'bad')).toEqual({ kind: 'subagent', id: 'subagent:claude:default' })
    }
  })

  it('validates origin kind, lengths and positive integral PIDs at the server boundary', () => {
    expect(checkedHookSubagentOrigin({ kind: 'nested', id: 'n', pid: 1, title: 'worker', extra: true }))
      .toEqual({ kind: 'nested', id: 'n', pid: 1, title: 'worker' })
    for (const value of [null, [], 'child', {}, { kind: 'root', id: 'n' },
      { kind: 'nested', id: ' ' }, { kind: 'subagent', id: 'x'.repeat(201) },
      { kind: 'nested', id: 'n', title: 1 }, { kind: 'nested', id: 'n', title: 'x'.repeat(81) },
      ...[0, -1, 1.2, NaN, Infinity, '1'].map((pid) => ({ kind: 'nested', id: 'n', pid }))]) {
      expect(checkedHookSubagentOrigin(value)).toBeUndefined()
    }
  })
})

function apply(roster: SubagentRoster, event: string, detail = '', nowMs = 10, id = 'child') {
  return roster.applyEvent({ agent: 'claude', event, detail, nowMs, origin: { kind: 'subagent', id } })
}

describe('SubagentRoster', () => {
  it.each(['SubagentStart', 'UserPromptSubmit', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SessionStart'])
    ('records %s as working', (event) => {
      const roster = new SubagentRoster()
      expect(apply(roster, event)).toMatchObject({ changed: true, subagents: [{ state: 'working', source: 'hook-subagent' }] })
      expect(apply(roster, event).changed).toBe(false)
      expect(apply(roster, 'unknown').changed).toBe(false)
    })

  it.each(['AskUserQuestion', 'request_user_input', 'ask_question'])('tracks %s as a question', (tool) => {
    expect(apply(new SubagentRoster(), 'PreToolUse', tool).subagents[0]).toMatchObject({ state: 'waiting', attention: 'question' })
  })

  it('keeps an outstanding permission while other tools finish and clears it on its matching tool', () => {
    const roster = new SubagentRoster()
    apply(roster, 'PermissionRequest', 'rm file')
    for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
      expect(apply(roster, event, 'read file').subagents[0]).toMatchObject({ state: 'waiting', attention: 'permission', detail: 'rm file' })
    }
    const entry = apply(roster, 'PostToolUse', 'rm file').subagents[0]
    expect(entry.state).toBe('working')
    expect(entry).not.toHaveProperty('attention')
  })

  it.each(['Stop', 'Interrupt', 'SessionEnd', 'SubagentStop'])('removes %s immediately', (event) => {
    const roster = new SubagentRoster()
    apply(roster, 'SubagentStart')
    expect(apply(roster, event)).toEqual({ changed: true, subagents: [] })
    expect(apply(roster, event).changed).toBe(false)
  })

  it('preserves identity metadata, sorts waiting first, and exposes independent snapshots', () => {
    const roster = new SubagentRoster()
    roster.applyEvent({ agent: 'codex', event: 'SessionStart', detail: '', nowMs: 1, origin: { kind: 'nested', id: 'a', title: 'Review', pid: 10 } })
    apply(roster, 'SubagentStart', '', 3, 'z')
    apply(roster, 'SubagentStart', '', 3, 'b')
    apply(roster, 'PermissionRequest', 'Bash', 4, 'wait')
    const entries = apply(roster, 'PreToolUse', 'Read', 5, 'a').subagents
    expect(entries.map((entry) => entry.id)).toEqual(['wait', 'a', 'b', 'z'])
    expect(entries[1]).toMatchObject({ title: 'Review', pid: 10, startedAtMs: 1, updatedAtMs: 5 })
    entries[1].title = 'modified'
    expect(roster.snapshot()[1].title).toBe('Review')
  })

  it('evicts the least recently updated entry at 64 and prunes only dead tracked PIDs', () => {
    const roster = new SubagentRoster()
    for (let n = 0; n < 64; n++) apply(roster, 'SubagentStart', '', n, String(n))
    apply(roster, 'PreToolUse', '', 100, '0')
    apply(roster, 'SubagentStart', '', 101, '64')
    expect(roster.snapshot()).toHaveLength(64)
    expect(roster.snapshot().some((entry) => entry.id === '0')).toBe(true)
    expect(roster.snapshot().some((entry) => entry.id === '1')).toBe(false)
    roster.applyEvent({ agent: 'codex', event: 'SessionStart', detail: '', nowMs: 200, origin: { kind: 'nested', id: 'pid', pid: 20 } })
    expect(roster.hasTrackedPids()).toBe(true)
    expect(roster.pruneDeadPids(() => true)).toBe(false)
    expect(roster.pruneDeadPids(() => false)).toBe(true)
    expect(roster.hasTrackedPids()).toBe(false)
    expect(roster.clear()).toBe(true)
    expect(roster.clear()).toBe(false)
  })

  it('treats EPERM as alive and missing processes as dead', () => {
    const roster = new SubagentRoster()
    roster.applyEvent({ agent: 'codex', event: 'SessionStart', detail: '', nowMs: 1, origin: { kind: 'nested', id: 'pid', pid: 20 } })
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }) })
    try {
      expect(roster.pruneDeadPids()).toBe(false)
      kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
      expect(roster.pruneDeadPids()).toBe(true)
    } finally { kill.mockRestore() }
  })
})

function setupSession() {
  let output!: (data: string) => void
  let exit!: () => void
  const onSubagents = vi.fn()
  const onProgramStatus = vi.fn()
  const pty = { pid: 9001, write: vi.fn(), onData: (cb: typeof output) => { output = cb },
    onExit: (cb: (event: { exitCode: number }) => void) => { exit = () => cb({ exitCode: 0 }) } } as unknown as IPty
  const session = new Session({ id: 'children', name: 'children', cols: 80, rows: 24, daemonSocketPath: '/unused', spawnPty: () => pty, onSubagents, onProgramStatus })
  const start = (pid?: number) => session.applySubagentHook({ agent: 'codex', event: 'SubagentStart', detail: '', nowMs: 1,
    origin: { kind: 'nested', id: 'worker', ...(pid ? { pid } : {}) } })
  return { session, output, exit, start, onSubagents, onProgramStatus, close: () => { exit(); session.dispose() } }
}

describe('Session subagent lifecycle and OSC child delivery', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

  it('prunes dead PIDs on reads and on the unref interval, then stops polling', () => {
    vi.useFakeTimers()
    const t = setupSession()
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true)
    try {
      t.start(20)
      expect(t.session.info().subagents).toHaveLength(1)
      expect(vi.getTimerCount()).toBe(1)
      kill.mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }) })
      vi.advanceTimersByTime(2_000)
      expect(t.onSubagents).toHaveBeenLastCalledWith([])
      expect(t.session.info()).not.toHaveProperty('subagents')
      expect(vi.getTimerCount()).toBe(0)
      t.start(21)
      expect(t.session.getSubagents()).toEqual([])
      expect(t.onSubagents).toHaveBeenCalledTimes(2)
      t.start(22)
      t.exit()
      expect(vi.getTimerCount()).toBe(0)
    } finally { t.close() }
  })

  it('clears on split OSC prompt, RIS reset and terminal exit', () => {
    const t = setupSession()
    try {
      t.start()
      t.output('\x1b]133;')
      expect(t.session.getSubagents()).toHaveLength(1)
      t.output('A\x07')
      expect(t.session.getSubagents()).toEqual([])
      t.start(); t.output('\x1b'); t.output('c')
      expect(t.session.getSubagents()).toEqual([])
      t.start(); t.exit()
      expect(t.session.getSubagents()).toEqual([])
      expect(t.onSubagents.mock.calls).toEqual([[[]], [[]], [[]]])
      expect(t.start()).toBe(false)
    } finally { t.close() }
  })

  it('broadcasts child-only changes while keeping parent evidence and sequence stable', () => {
    const t = setupSession()
    try {
      t.output('\x1b]7501;state=working:app=pi\x07')
      const root = t.session.info().programStatus!
      t.output('\x1b]7501;id=worker:state=working:title=RXhwbG9yZQ\x07')
      expect(t.onProgramStatus).toHaveBeenCalledTimes(2)
      expect(t.session.info().programStatus).toMatchObject({ seq: root.seq, hookSeq: root.hookSeq, observedAt: root.observedAt })
      t.output('\x1b]7501;id=worker:state=blocked:kind=question:title=RXhwbG9yZQ\x07')
      expect(t.onProgramStatus).toHaveBeenCalledTimes(3)
      t.output('\x1b]7501;id=worker:state=clear\x07')
      expect(t.onProgramStatus).toHaveBeenCalledTimes(4)
      expect(t.session.info().programStatus).not.toHaveProperty('children')
    } finally { t.close() }
  })

  it('rejects hooks after disposal while the PTY exit is still pending', () => {
    vi.useFakeTimers()
    const t = setupSession()
    vi.spyOn(process, 'kill').mockReturnValue(true)
    try {
      t.start(20)
      t.session.dispose()
      expect(t.session.getSubagents()).toEqual([])
      expect(t.start(21)).toBe(false)
      expect(t.session.getSubagents()).toEqual([])
      // Only the existing PTY kill escalation remains on POSIX (Windows kills immediately), never a new prune interval.
      expect(vi.getTimerCount()).toBe(process.platform === "win32" ? 0 : 1)
      t.exit()
      expect(vi.getTimerCount()).toBe(0)
    } finally { t.close() }
  })
})
