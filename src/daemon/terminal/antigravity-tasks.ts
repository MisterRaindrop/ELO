import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { isWithin, openContainedFile, resolveContainedPath } from '../../main/security/safe-file'
import { daemonStateKey, hookStateDir } from '../agent/hook-files'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
const MAX_AGE_MS = 30 * 60_000
const MAX_CALLS = 64
const TAIL_LIMIT = 256 * 1024
const MAX_COMMAND_BYTES = 64 * 1024
const TRANSCRIPT = 'transcript.jsonl'
const FULL_TRANSCRIPT = 'transcript_full.jsonl'

// Only an absent compact file permits fallback. A link, bad owner or changed file
// must fail the read even when a valid full transcript exists alongside it.
export async function transcriptName(logs: string): Promise<string> {
  try {
    await lstat(join(logs, TRANSCRIPT))
    return TRANSCRIPT
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return FULL_TRANSCRIPT
    throw error
  }
}
const reading = new Set<string>()
type Fields = Record<string, unknown>

export function antigravityBrainRoot(env: NodeJS.ProcessEnv): string | undefined {
  const gemini = env.GEMINI_CLI_HOME || env.GEMINI_CONFIG_DIR || join(env.HOME || homedir(), '.gemini')
  const home = env.ANTIGRAVITY_HOME || join(gemini, 'antigravity-cli')
  return isAbsolute(home) && !home.includes('\0') ? join(home, 'brain') : undefined
}

export function isDaemonCommand(args: unknown): boolean {
  if (!args || typeof args !== 'object') return false
  const flag = (args as Fields).IsDaemon
  return flag === true || flag === 'true'
}

export function brainMessage(row: Fields): { sender: string; body: string } | undefined {
  if (row.type !== 'SYSTEM_MESSAGE' || row.source !== 'SYSTEM' || typeof row.content !== 'string') return
  // Only the envelope sender, never a message quoted further down in command output.
  const match = /^(?:The following is a <SYSTEM_MESSAGE>[^\n]*\n\s*<SYSTEM_MESSAGE>\s*)?\[Message\] timestamp=\S+ sender=([\w/-]{1,80}) priority=\w+ content=([\s\S]*)$/u.exec(row.content)
  if (match) return { sender: match[1], body: match[2] }
}

export function taskOutcome(notice: { sender: string; body: string }): 'cancelled' | 'failed' | 'completed' | undefined {
  const prefix = 'Task id "' + notice.sender + '" '
  if (!notice.body.startsWith(prefix)) return
  const body = notice.body.slice(prefix.length)
  if (/^was cancel(?:l)?ed(?: with result:|\.|$)/u.test(body)) return 'cancelled'
  if (!body.startsWith('finished with result:')) return
  const code = /^finished with result:\s*(?:Duration: [^\n]+\n)?Command exited with code (-?\d+)\./u.exec(body)
  return code && Number(code[1]) !== 0 ? 'failed' : 'completed'
}

export interface TerminalBrain {
  homeDir: string
  terminalId: string
  tmux?: boolean
  createdAtMs: number
  brainRoot: string
}

type Task = { id: string; command: string; startedAt: number; waitMs: number }

// Results use the tool's ordinal (including unrelated tools). Explicit non-tool
// steps consume a step index without consuming a call. Never guess between calls.
export class BrainCalls<T> {
  private first = 0
  private calls: (T | undefined)[] = []

  get pending(): boolean { return this.calls.some(call => call !== undefined) }

  clear(): void { this.calls = [] }

  plan(index: number, calls: (T | undefined)[]): void {
    this.first = index + 1
    this.calls = calls
  }

  skip(index: number): void {
    if (index >= this.first && index < this.first + this.calls.length) {
      this.calls.splice(0, index - this.first)
      this.first = index + 1
    }
  }

  take(index: number): T | undefined {
    const offset = index - this.first
    if (offset < 0) return
    const call = this.calls.length === 1 && offset <= MAX_CALLS ? this.calls[0] : this.calls[offset]
    this.calls.splice(0, offset + 1)
    this.first = index + 1
    return call
  }
}

// Both paths are constructed from trusted roots and validated identifiers. The hook's path
// is an identity check only. In particular, no URI from a tool result is ever followed.
async function readBounded(root: string, path: string, limit: number, tail: boolean): Promise<string | undefined> {
  if (await resolveContainedPath(root, path) !== path) return
  const expected = await lstat(path)
  if (!expected.isFile() || expected.nlink !== 1 || (process.getuid && expected.uid !== process.getuid())
    || (!tail && expected.size > limit)) return
  const file = await openContainedFile(root, path, expected)
  try {
    // Start with 256 KiB. If a long output hides the planner, backfill at most
    // three older pages on this same descriptor, including all intervening notices.
    const pages: Buffer[] = []
    let offset = expected.size
    do {
      const size = Math.min(offset, limit)
      const page = Buffer.alloc(size)
      offset -= size
      const { bytesRead } = await file.read(page, 0, size, offset)
      if (bytesRead !== size) return
      pages.unshift(page)
      // A later unrelated planner alone says nothing about a long-running command.
      const planner = page.indexOf('PLANNER_RESPONSE', page.indexOf(10) + 1)
      if (planner >= 0 && page.includes('Tool is running as a background task', planner)) break
    } while (tail && offset > 0 && pages.length < 4)
    const previous = Buffer.alloc(1)
    if (offset && (await file.read(previous, 0, 1, offset - 1)).bytesRead !== 1) return
    const after = await lstat(path)
    if (expected.dev !== after.dev || expected.ino !== after.ino || after.nlink !== 1 || after.uid !== expected.uid
      || expected.size !== after.size || expected.mtimeMs !== after.mtimeMs || await realpath(path) !== path) return
    const buffer = Buffer.concat(pages)
    if (!offset || previous[0] === 10) return buffer.toString('utf8')
    const newline = buffer.indexOf(10)
    return newline < 0 ? undefined : buffer.toString('utf8', newline + 1)
  } finally { await file.close() }
}

export function validTaskCommand(command: string): boolean {
  return Buffer.byteLength(command) <= MAX_COMMAND_BYTES && !/(?![\n\r\t])[\p{Cc}\p{Cf}]/u.test(command)
}

function commandLine(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  // The compact transcript encodes strings as JSON. In the full one a quoted
  // executable followed by arguments is already a raw command.
  let command = value
  if (value.startsWith('"')) {
    try { command = JSON.parse(value) } catch { /* raw shell quoting */ }
  }
  if (validTaskCommand(command)) return command.trim()
}

function asyncWait(value: unknown): number {
  const ms = typeof value === 'string' && /^\d{1,5}$/u.test(value) ? Number(value) : value
  return typeof ms === 'number' && Number.isInteger(ms) && ms > 0 && ms <= 60_000 ? ms : 0
}

function pendingTasks(text: string, session: string, since: number, now: number): Task[] {
  const calls = new BrainCalls<Pick<Task, 'command' | 'waitMs'>>()
  const tasks = new Map<string, Task>()
  const daemonCommands = new Set<string>()
  const lines = text.split('\n', 2049)
  if (lines.length > 2048) return []
  for (const line of lines) {
    if (!line.trim()) continue
    // Fail closed on a torn tail: the missing portion could be a completion or cancellation.
    const row = JSON.parse(line) as Fields
    if (!Number.isSafeInteger(row?.step_index) || (row.step_index as number) < 0) continue
    const index = row.step_index as number
    if (row.type === 'CHECKPOINT' || (row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM')) calls.skip(index)
    const notice = brainMessage(row)
    if (notice) {
      if (notice.sender.startsWith(session + '/') && taskOutcome(notice)) tasks.delete(notice.sender.slice(session.length + 1))
      continue
    }
    if (row.source !== 'MODEL') continue
    if (row.type === 'PLANNER_RESPONSE') {
      if (!Array.isArray(row.tool_calls) || row.tool_calls.length > MAX_CALLS) { calls.clear(); continue }
      calls.plan(index, row.tool_calls.map(call => {
        if (call?.name !== 'run_command') return
        const command = commandLine(call.args?.CommandLine)
        if (!command) return
        if (isDaemonCommand(call.args)) { daemonCommands.add(command); return }
        return { command, waitMs: asyncWait(call.args?.WaitMsBeforeAsync) }
      }))
      continue
    }
    if (row.type !== 'GENERIC') continue
    const call = calls.take(index)
    if (!call || row.status !== 'RUNNING' || typeof row.content !== 'string'
      || typeof row.created_at !== 'string' || row.created_at.length > 40) continue
    const startedAt = Date.parse(row.created_at)
    if (!(startedAt >= since && startedAt <= now && now - startedAt < MAX_AGE_MS)) continue
    const id = 'task-' + index
    const heading = row.content.replace(/^Created At: [\dT:.+Z-]+\r?\n/u, '').split('\n', 1)[0].trimEnd()
    if (heading !== 'Tool is running as a background task with task id: ' + session + '/' + id) continue
    if (tasks.size >= MAX_CALLS || tasks.has(id)) return []
    tasks.set(id, { id, ...call, startedAt })
  }
  // A daemon launched with the very same command could be the surviving process.
  return [...tasks.values()].filter(task => !daemonCommands.has(task.command))
}

async function readTasks(scope: TerminalBrain, rootPid: number, now: number): Promise<Task[]> {
  const { homeDir, terminalId, brainRoot } = scope
  if (!isAbsolute(homeDir) || !isAbsolute(brainRoot) || basename(brainRoot) !== 'brain') return []
  const home = await realpath(homeDir)
  if (scope.tmux && !/^%\d{1,12}$/u.test(terminalId)) return []
  const key = scope.tmux ? 'pane-' + terminalId.slice(1) : daemonStateKey(terminalId)
  const metaPath = join(hookStateDir(home), key + '.transcript.json')
  const raw = await readBounded(home, metaPath, 64 * 1024, false)
  if (!raw) return []
  const meta = JSON.parse(raw)
  const payload = meta?.payload
  const session = payload?.session_id ?? payload?.conversationId
  const path = payload?.transcript_path ?? payload?.transcriptPath
  if (meta?.panePid !== rootPid || meta?.agent !== 'antigravity' || typeof session !== 'string' || !UUID.test(session)) return []
  // Fail closed on conflicting aliases or child-conversation metadata.
  if (['session_id', 'conversationId', 'rootConversationId'].some(key => key in payload && payload[key] !== session)
    || ['transcript_path', 'transcriptPath'].some(key => key in payload && payload[key] !== path)) return []
  const parts = [session, '.system_generated', 'logs']
  if (path !== join(brainRoot, ...parts, TRANSCRIPT) && path !== join(brainRoot, ...parts, FULL_TRANSCRIPT)) return []
  // Canonicalize the trusted home once (e.g. /var on macOS), reject links below it.
  const root = isWithin(homeDir, brainRoot) ? join(home, relative(homeDir, brainRoot)) : brainRoot
  if ((await realpath(root)) !== root) return []
  const logs = join(root, ...parts)
  const text = await readBounded(root, join(logs, await transcriptName(logs)), TAIL_LIMIT, true)
  if (await readBounded(home, metaPath, 64 * 1024, false) !== raw) return []
  return text ? pendingTasks(text, session, scope.createdAtMs - 1000, now) : []
}

/** Optional evidence for a single live process snapshot. Never queue disk work behind a stuck read. */
export async function terminalBrainTasks(scope: TerminalBrain, rootPid: number, now: number): Promise<Task[]> {
  const key = scope.terminalId
  if (reading.size >= 6 || reading.has(key)) return []
  reading.add(key)
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      readTasks(scope, rootPid, now).catch(() => []).finally(() => reading.delete(key)),
      new Promise<Task[]>(resolve => { timer = setTimeout(() => resolve([]), 150) })
    ])
  } finally { clearTimeout(timer) }
}
