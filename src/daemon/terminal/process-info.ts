// What tmux reports about a pane's processes, read from the OS for a daemon terminal:
// - foreground: tmux's pane_current_command, the foreground process group's program name as
//   parse_window_name (tmux names.c) leaves it: no leading '-', first word, basename. node-pty
//   reads the same kernel name tmux does (p_comm on macOS, /proc cmdline on Linux), so Claude
//   Code's native build, which runs ~/.local/share/claude/versions/<x.y.z>, comes out as the bare
//   version just as BotSupervisor's CLAUDE_NATIVE expects;
// - cwd: tmux's pane_current_path, the foreground process's working directory;
// - agentInTree: AgentTerminal.pasteText's ps walk, a claude or codex program under the root.
import { execFile } from 'node:child_process'
import { readlink } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { NestedAgentProcess } from '../../shared/subagent-roster'
import { basename, commandAgent, commandWords, SHELLS } from './agent-command'
import { parseElapsed } from '../history/history-owner'
import { terminalBrainTasks, type TerminalBrain, validTaskCommand } from './antigravity-tasks'

const run = promisify(execFile)

export function normaliseCommandName(raw: string | undefined | null): string {
  if (!raw) {
    return ''
  }
  let name = raw
  if (name.startsWith('"')) {
    name = name.slice(1)
  }
  const quote = name.indexOf('"')
  if (quote !== -1) {
    name = name.slice(0, quote)
  }
  if (name.startsWith('exec ')) {
    name = name.slice(5)
  }
  name = name.replace(/^[ -]+/u, '')
  const space = name.indexOf(' ')
  if (space !== -1) {
    name = name.slice(0, space)
  }
  if (name.startsWith('/')) {
    name = name.slice(name.lastIndexOf('/') + 1)
  }
  return name
}

/** Foreground process group of the terminal whose session leader is `rootPid`. */
export async function foregroundProcessGroup(rootPid: number): Promise<number | null> {
  if (process.platform === 'win32') return null
  try {
    const { stdout } = await run('ps', ['-o', 'tpgid=', '-p', String(rootPid)], { timeout: 3_000 })
    const value = Number.parseInt(stdout.trim(), 10)
    return Number.isSafeInteger(value) && value > 0 ? value : null
  } catch {
    return null
  }
}

/**
 * For a terminal's shell `pid`: its own process group and the terminal's foreground process
 * group (pgid and tpgid), from one `ps`; nulls when ps cannot tell. Background jobs do not matter.
 */
export async function shellProcessState(pid: number): Promise<{ foregroundGroup: number | null; shellGroup: number | null }> {
  if (process.platform === 'win32') return { foregroundGroup: null, shellGroup: null }
  try {
    const { stdout } = await run('ps', ['-o', 'pgid=,tpgid=', '-p', String(pid)], { timeout: 3_000 })
    const match = /^\s*(\d+)\s+(-?\d+)\s*$/u.exec(stdout)
    return { shellGroup: match && Number(match[1]) > 0 ? Number(match[1]) : null,
      foregroundGroup: match && Number(match[2]) > 0 ? Number(match[2]) : null }
  } catch {
    return { foregroundGroup: null, shellGroup: null }
  }
}

export async function processCwd(pid: number): Promise<string | null> {
  if (process.platform === 'win32') return null
  if (process.platform === 'linux') {
    try {
      return await readlink(`/proc/${pid}/cwd`)
    } catch {
      return null
    }
  }
  try {
    const { stdout } = await run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      timeout: 3_000
    })
    const line = stdout.split('\n').find((entry) => entry.startsWith('n'))
    return line ? line.slice(1) : null
  } catch {
    return null
  }
}

type PsRow = { pid: number; ppid: number; names: string }

/** Program names only (argv[0] and a script in argv[1]), never paths elsewhere in the line. */
export function parsePsRows(stdout: string): PsRow[] {
  return parseDetailedPsRows(stdout).map(programNames)
}

function programNames({ pid, ppid, command }: DetailedPsRow): PsRow {
  const [program, script = ''] = command.split(/\s+/u, 2)
  return { pid, ppid, names: basename(program) + ' ' + basename(script) }
}

export function treeHasAgent(rows: readonly PsRow[], rootPid: number): boolean {
  const keep = new Set<number>([rootPid])
  let grew = true
  while (grew) {
    grew = false
    for (const row of rows) {
      if (keep.has(row.ppid) && !keep.has(row.pid)) {
        keep.add(row.pid)
        grew = true
      }
    }
  }
  return rows.some((row) => keep.has(row.pid) && /(^| )(claude|codex)([-.@]|$| )/u.test(row.names))
}

let pendingProcessRows: Promise<DetailedPsRow[]> | undefined

function processRows(): Promise<DetailedPsRow[]> {
  if (process.platform === 'win32') return Promise.resolve([])
  // One snapshot for both processInfo queries, including liveness and launch time.
  const options = { timeout: 3_000, maxBuffer: 16 * 1024 * 1024 }
  return pendingProcessRows ??= run('ps', ['-A', '-ww', '-o', 'pid=,ppid=,stat=,etime=,args='], options)
    .then(({ stdout }) => parseDetailedPsRows(stdout, Date.now()), async (error: { code?: unknown }) => {
      // An older ps may lack the extra columns. Keep normal agent detection in that case.
      if (typeof error.code !== 'number') return []
      return run('ps', ['-A', '-o', 'pid=,ppid=,args='], options).then(({ stdout }) => parseDetailedPsRows(stdout), () => [])
    }).finally(() => { pendingProcessRows = undefined })
}

export async function agentInProcessTree(rootPid: number): Promise<boolean> {
  return treeHasAgent((await processRows()).map(programNames), rootPid)
}

export type DetailedPsRow = { pid: number; ppid: number; command: string; startedAtMs?: number }

export function parseDetailedPsRows(stdout: string, observedAtMs?: number): DetailedPsRow[] {
  const rows: DetailedPsRow[] = []
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line)
    if (!match) continue
    const row = { pid: Number(match[1]), ppid: Number(match[2]), command: match[3].trim() }
    if (observedAtMs === undefined) { rows.push(row); continue }
    const fields = /^(\S+)\s+(\S+)\s+(.+)$/u.exec(row.command)
    if (!fields || /^[ZX]/u.test(fields[1])) continue
    const elapsed = parseElapsed(fields[2])
    rows.push({ ...row, command: fields[3], ...(elapsed !== null ? { startedAtMs: observedAtMs - elapsed * 1000 } : {}) })
  }
  return rows
}

/** An agent is nested only beneath another logical agent, excluding adjacent runtime launchers. */
export function findNestedAgents(rows: readonly DetailedPsRow[], rootPid: number): NestedAgentProcess[] {
  return scanAgents(rows, rootPid).nested
}

const MAX_SKEW_MS = 3000
const AGY_INFRASTRUCTURE = /^(?:\S*\/)?(?:(?:node|nodejs|bun|deno|npx)\s+(?:-\S+\s+)*(?:\S*\/)?)?(?:[\w.-]*mcp-stdio(?:\.js)?|daemon-entry\.js|gemini-api-docs)(?:\s|$)/iu
const ROUTER = /^(?:\S*\/)?(?:(?:node|nodejs|bun|deno|npx)\s+(?:-\S+\s+)*(?:\S*\/)?)?agent-router(?:\s|$)/iu

function scanAgents(rows: readonly DetailedPsRow[], rootPid: number) {
  const children = new Map<number, DetailedPsRow[]>()
  const byPid = new Map(rows.map((row) => [row.pid, row]))
  for (const row of byPid.values()) {
    const siblings = children.get(row.ppid)
    if (siblings) siblings.push(row)
    else children.set(row.ppid, [row])
  }
  type Ancestor = { pid: number; chainPid: number; agent: string; wrapper: boolean; packageRunner: boolean; nested: boolean }
  const stack: { row: DetailedPsRow; ancestor?: Ancestor }[] = [
    { row: byPid.get(rootPid) ?? { pid: rootPid, ppid: 0, command: '' } }
  ]
  const visited = new Set<number>()
  const nested = new Map<number, NestedAgentProcess>()
  const agy = new Set<number>()
  while (stack.length) {
    const { row, ancestor } = stack.pop()!
    if (visited.has(row.pid)) continue
    visited.add(row.pid)
    const identity = commandAgent(row.command)
    // A shared app-server can serve other terminals; none of its descendants belong here.
    if (identity.served) {
      if (ancestor?.chainPid === row.ppid && ancestor.wrapper && ancestor.agent === 'codex') nested.delete(ancestor.pid)
      continue
    }
    // MCP infrastructure and its descendants are not user work.
    if (ancestor?.agent === 'antigravity' && AGY_INFRASTRUCTURE.test(row.command)) continue
    let next = ancestor
    if (identity.agent) {
      const sameLaunch = ancestor?.chainPid === row.ppid && ancestor.wrapper && ancestor.agent === identity.agent
      const isNested = sameLaunch ? ancestor.nested : ancestor !== undefined
      if (identity.agent === 'antigravity' && !isNested) {
        if (sameLaunch) agy.delete(ancestor.pid)
        agy.add(row.pid)
      }
      if (sameLaunch) nested.delete(ancestor.pid)
      if (isNested) nested.set(row.pid, { pid: row.pid, agent: identity.agent, command: identity.hint ?? row.command.trim().replace(/\s+/gu, ' ').slice(0, 80) })
      next = { pid: row.pid, chainPid: row.pid, agent: identity.agent, wrapper: identity.wrapper,
        packageRunner: ['npm', 'npx'].includes(basename(commandWords(row.command)[0] ?? '')), nested: isNested }
    } else if (ancestor?.packageRunner && ancestor.chainPid === row.ppid && SHELLS.has(basename(commandWords(row.command)[0] ?? ''))) {
      // npm/npx insert a shell between the package runner and the actual executable.
      next = { ...ancestor, chainPid: row.pid }
    }
    for (const child of children.get(row.pid) ?? []) stack.push({ row: child, ancestor: next })
  }
  const parent = agy.size === 1 ? agy.values().next().value : undefined
  return { nested: [...nested.values()].sort((a, b) => a.pid - b.pid), children: parent ? children.get(parent) : undefined }
}

// macOS ps uses vis(3) escaping. Consume escaped backslashes in the same pass
// so a literal "\\012" in a script cannot turn into a line break.
function taskCommands(command: string): Set<string> {
  const result = new Set<string>()
  const decoded = /[\r\n\t]/u.test(command) ? command : command.replace(/\\(\\|012|015|011)/gu, (_, value: string) =>
    value === '\\' ? '\\' : String.fromCharCode(Number.parseInt(value, 8)))
  if (!validTaskCommand(decoded)) return result
  const wrapped = /^(?:\S*\/)?(?:sh|bash|zsh|dash|ksh)\s+-[a-z]*c\s+(.+)$/su.exec(decoded)
  const body = (wrapped?.[1] ?? decoded).trim()
  // Quotes around two separate words belong to the command itself.
  const actual = wrapped ? body.replace(/^(?:"([^"]*)"|'([^']*)')$/u, '$1$2').trim() : body
  if (!actual || AGY_INFRASTRUCTURE.test(actual) || ROUTER.test(actual) || commandAgent(actual).agent) return result
  for (const form of [decoded, body, actual]) {
    const normalized = form.replace(/^(?:\S*\/)?node\s+\S*\/npm(?:-cli\.js)?\s+/u, 'npm ')
    result.add(normalized)
    result.add(normalized.replace(/^\/\S*\//u, ''))
  }
  return result
}

export async function terminalAgents(rows: readonly DetailedPsRow[], rootPid: number, scope?: TerminalBrain, now = Date.now()): Promise<NestedAgentProcess[]> {
  const { nested, children } = scanAgents(rows, rootPid)
  if (nested.length) {
    // An agent can carry prompts or tokens in argv even before the parent stops
    // and Brain probing is enabled. Only fixed launcher hints may leave the daemon.
    return nested.map(({ pid, agent, command }) => ({
      pid, agent, command: command === 'codex app-server --stdio' || command === 'agent-router run ' + agent ? command : agent
    }))
  }
  if (!scope || !children?.length || children.length > 64) return []
  const candidates = children.flatMap(({ pid, command, startedAtMs }) => {
    const commands = taskCommands(command)
    return commands.size && startedAtMs !== undefined && pid > 1 ? [{ pid, commands, startedAtMs }] : []
  })
  if (!candidates.length) return []
  const tasks = await terminalBrainTasks(scope, rootPid, now)
  const matches = new Map<number, NestedAgentProcess | undefined>()
  for (const task of tasks) {
    // A surviving log, an unrelated child or a reused PID cannot establish liveness.
    // ps and Brain report whole seconds. Allow a small skew around command creation.
    // An async result may be recorded after the child has run for WaitMsBeforeAsync.
    const live = candidates.filter(({ commands, startedAtMs }) => startedAtMs >= scope.createdAtMs - 1000
      && startedAtMs >= task.startedAt - task.waitMs - MAX_SKEW_MS && startedAtMs <= task.startedAt + MAX_SKEW_MS
      && commands.has(task.command))
    // Only one-to-one matches. Never copy a user command, description or output into the roster.
    for (const { pid } of live) {
      matches.set(pid, live.length === 1 && !matches.has(pid) ? { pid, agent: 'antigravity', command: task.id } : undefined)
    }
  }
  return [...matches.values()].filter(item => item !== undefined)
}

export async function nestedAgentsInProcessTree(rootPid: number, scope?: TerminalBrain): Promise<NestedAgentProcess[]> {
  return terminalAgents(await processRows(), rootPid, scope)
}
