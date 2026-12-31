import { lstat, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { isWithin, openContainedFile, resolveContainedPath } from '../../main/security/safe-file'
import { daemonStateKey, hookStateDir } from '../agent/hook-files'

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
const MAX_AGE_MS = 30 * 60_000
const MAX_CALLS = 64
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
  createdAtMs: number
  brainRoot: string
}

type Task = { id: string; command: string; startedAt: number }

// Both paths are constructed from trusted roots and validated identifiers. The hook's path
// is an identity check only. In particular, no URI from a tool result is ever followed.
async function readBounded(root: string, path: string, limit: number, tail: boolean): Promise<string | undefined> {
  if (await resolveContainedPath(root, path) !== path) return
  const expected = await lstat(path)
  if (!expected.isFile() || expected.nlink !== 1 || (process.getuid && expected.uid !== process.getuid())
    || (!tail && expected.size > limit)) return
  const file = await openContainedFile(root, path, expected)
  try {
    const size = Math.min(expected.size, limit)
    const buffer = Buffer.alloc(size)
    const { bytesRead } = await file.read(buffer, 0, size, expected.size - size)
    const after = await lstat(path)
    if (bytesRead !== size || expected.dev !== after.dev || expected.ino !== after.ino || after.nlink !== 1
      || expected.size !== after.size || expected.mtimeMs !== after.mtimeMs || await realpath(path) !== path) return
    if (expected.size === size) return buffer.toString('utf8')
    const newline = buffer.indexOf(10)
    return newline < 0 ? undefined : buffer.toString('utf8', newline + 1)
  } finally { await file.close() }
}

function commandLine(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 4096) return
  // Antigravity serializes string arguments individually in some Brain versions.
  if (value.startsWith('"')) {
    try { value = JSON.parse(value) } catch { return }
  }
  if (typeof value === 'string' && !/[\p{Cc}\p{Cf}]/u.test(value)) return value.trim()
}

function pendingTasks(text: string, session: string, since: number, now: number): Task[] {
  const calls = new Map<number, string>()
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
    const notice = brainMessage(row)
    if (notice) {
      if (notice.sender.startsWith(session + '/') && taskOutcome(notice)) tasks.delete(notice.sender.slice(session.length + 1))
      continue
    }
    if (row.source !== 'MODEL') continue
    if (row.type === 'PLANNER_RESPONSE') {
      calls.clear()
      if (!Array.isArray(row.tool_calls)) continue
      row.tool_calls.slice(0, MAX_CALLS).forEach((call, i) => {
        if (call?.name !== 'run_command') return
        const command = commandLine(call.args?.CommandLine)
        if (!command) return
        if (isDaemonCommand(call.args)) daemonCommands.add(command)
        else calls.set(index + i + 1, command)
      })
      continue
    }
    if (row.type !== 'GENERIC') continue
    const command = calls.get(index)
    calls.delete(index)
    if (!command || row.status !== 'RUNNING' || typeof row.content !== 'string'
      || typeof row.created_at !== 'string' || row.created_at.length > 40) continue
    const startedAt = Date.parse(row.created_at)
    if (!(startedAt >= since && startedAt <= now && now - startedAt < MAX_AGE_MS)) continue
    const id = 'task-' + index
    const heading = row.content.replace(/^Created At: [\dT:.+Z-]+\r?\n/u, '').split('\n', 1)[0].trimEnd()
    if (heading !== 'Tool is running as a background task with task id: ' + session + '/' + id) continue
    if (tasks.size >= MAX_CALLS || tasks.has(id)) return []
    tasks.set(id, { id, command, startedAt })
  }
  // A daemon launched with the very same command could be the surviving process.
  return [...tasks.values()].filter(task => !daemonCommands.has(task.command))
}

async function readTasks(scope: TerminalBrain, rootPid: number, now: number): Promise<Task[]> {
  const { homeDir, terminalId, brainRoot } = scope
  if (!isAbsolute(homeDir) || !isAbsolute(brainRoot) || basename(brainRoot) !== 'brain') return []
  const home = await realpath(homeDir)
  const metaPath = join(hookStateDir(home), daemonStateKey(terminalId) + '.transcript.json')
  const raw = await readBounded(home, metaPath, 64 * 1024, false)
  if (!raw) return []
  const meta = JSON.parse(raw)
  const session = meta?.payload?.session_id
  if (meta?.panePid !== rootPid || meta?.agent !== 'antigravity' || typeof session !== 'string' || !UUID.test(session)) return []
  const parts = [session, '.system_generated', 'logs', 'transcript.jsonl']
  if (meta.payload.transcript_path !== join(brainRoot, ...parts)) return []
  // Canonicalize the trusted home once (e.g. /var on macOS), reject links below it.
  const root = isWithin(homeDir, brainRoot) ? join(home, relative(homeDir, brainRoot)) : brainRoot
  if ((await realpath(root)) !== root) return []
  const text = await readBounded(root, join(root, ...parts), 256 * 1024, true)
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
