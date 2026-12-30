import type { HookAgentName, HookSubagentOrigin } from '../protocol/daemon-protocol'
import type { SessionSubagent } from '../../shared/subagent-roster'

const MAX_SUBAGENTS = 64
const WORKING_EVENTS = new Set([
  'SubagentStart', 'UserPromptSubmit', 'PreInvocation', 'PostInvocation',
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SessionStart'
])
const END_EVENTS = new Set(['Stop', 'Interrupt', 'SessionEnd', 'SubagentStop'])
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure'])
const QUESTION_TOOLS = new Set(['AskUserQuestion', 'request_user_input', 'ask_question'])

function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return undefined
}

/** Antigravity children can share the parent's process and have no explicit agent_id. */
export function isSubagentPayload(record: Record<string, unknown>): boolean {
  if (record.subagent === true || firstString(record, ['agent_id', 'subagent_id'])) return true
  const conversation = firstString(record, ['conversationId'])
  const root = firstString(record, ['rootConversationId'])
  return conversation !== undefined && root !== undefined && conversation !== root
}

/** Only top-level native child identity counts; tool arguments can contain unrelated agent IDs. */
export function subagentOriginFromPayload(agent: string, event: string, raw: string): HookSubagentOrigin | undefined {
  let record: Record<string, unknown> = {}
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) record = value as typeof record
  } catch {
    // Event-only SubagentStart/Stop hooks still have a default identity.
  }
  if (event !== 'SubagentStart' && event !== 'SubagentStop' && !isSubagentPayload(record)) return undefined
  const agentId = firstString(record, ['agent_id', 'subagent_id', 'conversation_id', 'conversationId', 'session_id']) ?? 'default'
  const title = firstString(record, ['agent_type', 'subagent_type', 'agent_name', 'role', 'name', 'description'])
    ?.replace(/\s+/gu, ' ').slice(0, 80)
  return { kind: 'subagent', id: `subagent:${agent}:${agentId}`.slice(0, 200), ...(title ? { title } : {}) }
}

/** Validate every supplied field again at the daemon's trust boundary. */
export function checkedHookSubagentOrigin(value: unknown): HookSubagentOrigin | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const raw = value as Record<string, unknown>
  if (raw.kind !== 'nested' && raw.kind !== 'subagent') return undefined
  if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 200) return undefined
  if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.length > 80)) return undefined
  if (raw.pid !== undefined && (typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid <= 0)) return undefined
  return {
    kind: raw.kind, id: raw.id,
    ...(raw.title !== undefined ? { title: raw.title as string } : {}),
    ...(raw.pid !== undefined ? { pid: raw.pid as number } : {})
  }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true }
  catch (error) { return (error as NodeJS.ErrnoException)?.code === 'EPERM' }
}

export class SubagentRoster {
  // Reinsertion on each accepted update keeps the oldest update first for LRU eviction.
  private readonly entries = new Map<string, SessionSubagent>()

  applyEvent(input: { agent: HookAgentName; event: string; detail: string; nowMs: number; origin: HookSubagentOrigin }): { changed: boolean; subagents: SessionSubagent[] } {
    const { agent, event, nowMs, origin } = input
    if (END_EVENTS.has(event)) return { changed: this.entries.delete(origin.id), subagents: this.snapshot() }
    if (!WORKING_EVENTS.has(event) && event !== 'PermissionRequest') return { changed: false, subagents: this.snapshot() }
    const previous = this.entries.get(origin.id)
    let detail = input.detail.replace(/[\r\n]/gu, ' ')
    let attention: SessionSubagent['attention'] = event === 'PermissionRequest' ? 'permission'
      : event === 'PreToolUse' && QUESTION_TOOLS.has(detail) ? 'question' : undefined
    if (previous?.attention === 'permission' && previous.state === 'waiting'
      && TOOL_EVENTS.has(event) && detail !== (previous.detail ?? '')) {
      attention = 'permission'
      detail = previous.detail ?? ''
    }
    const title = origin.title ?? previous?.title
    const pid = origin.pid ?? previous?.pid
    const entry: SessionSubagent = {
      id: origin.id, source: origin.kind === 'nested' ? 'hook-nested' : 'hook-subagent', agent,
      state: attention ? 'waiting' : 'working', ...(attention ? { attention } : {}),
      ...(title !== undefined ? { title } : {}), ...(pid !== undefined ? { pid } : {}),
      ...(detail ? { detail } : {}), startedAtMs: previous?.startedAtMs ?? nowMs, updatedAtMs: nowMs
    }
    const changed = !previous || Object.keys({ ...previous, ...entry }).some(
      (key) => previous[key as keyof SessionSubagent] !== entry[key as keyof SessionSubagent]
    )
    this.entries.delete(origin.id)
    if (this.entries.size >= MAX_SUBAGENTS) this.entries.delete(this.entries.keys().next().value!)
    this.entries.set(origin.id, entry)
    return { changed, subagents: this.snapshot() }
  }

  pruneDeadPids(isPidAlive: (pid: number) => boolean = pidAlive): boolean {
    let changed = false
    for (const [id, entry] of this.entries) {
      if (entry.pid !== undefined && !isPidAlive(entry.pid)) { this.entries.delete(id); changed = true }
    }
    return changed
  }

  clear(): boolean {
    const changed = this.entries.size > 0
    this.entries.clear()
    return changed
  }

  snapshot(): SessionSubagent[] {
    return [...this.entries.values()].sort((a, b) =>
      Number(b.state === 'waiting') - Number(a.state === 'waiting')
      || (a.startedAtMs ?? a.updatedAtMs) - (b.startedAtMs ?? b.updatedAtMs) || a.id.localeCompare(b.id)
    ).map((entry) => ({ ...entry }))
  }

  hasTrackedPids(): boolean { return [...this.entries.values()].some((entry) => entry.pid !== undefined) }
}
