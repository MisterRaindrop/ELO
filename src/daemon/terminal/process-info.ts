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
  const rows: PsRow[] = []
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)(?:\s+(\S+))?/u.exec(line)
    if (!match) {
      continue
    }
    const base = (word: string | undefined): string => (word ? word.slice(word.lastIndexOf('/') + 1) : '')
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), names: `${base(match[3])} ${base(match[4])}` })
  }
  return rows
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

let pendingProcessArgs: Promise<string> | undefined

function processArgs(): Promise<string> {
  if (process.platform === 'win32') return Promise.resolve('')
  // processInfo asks both questions concurrently; share that live probe without caching PIDs.
  return pendingProcessArgs ??= run('ps', ['-A', '-o', 'pid=,ppid=,args='], {
    timeout: 3_000,
    maxBuffer: 16 * 1024 * 1024
  }).then(({ stdout }) => stdout, () => '').finally(() => { pendingProcessArgs = undefined })
}

export async function agentInProcessTree(rootPid: number): Promise<boolean> {
  return treeHasAgent(parsePsRows(await processArgs()), rootPid)
}

export type DetailedPsRow = { pid: number; ppid: number; command: string }

export function parseDetailedPsRows(stdout: string): DetailedPsRow[] {
  const rows: DetailedPsRow[] = []
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/u.exec(line)
    if (match) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3].trim() })
  }
  return rows
}

const RUNTIMES = new Set(['node', 'nodejs', 'bun', 'deno', 'npm', 'npx'])
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh'])
const AGENT_NAMES = new Set(['claude', 'codex', 'antigravity', 'agy', 'gemini', 'opencode', 'goose', 'aider', 'pi', 'kimi', 'qwen'])
const AGENT_PACKAGES: [string, RegExp][] = [
  ['codex', /(?:^|\/)@openai\/codex(?:\/bin\/codex\.js)?$/u],
  ['antigravity', /(?:^|\/)(?:@[^/]+\/)?antigravity-cli(?:\/(?:bin|dist)\/(?:agy|index|cli)(?:\.js)?)?$/u],
  ['gemini', /(?:^|\/)@google\/gemini-cli(?:\/dist\/index\.js)?$/u],
  ['opencode', /(?:^|\/)opencode-ai(?:\/bin\/opencode)?$/u],
  ['pi', /(?:^|\/)@mariozechner\/pi-coding-agent(?:\/dist\/(?:index|cli)\.js)?$/u],
  ['qwen', /(?:^|\/)@qwen-code\/qwen-code(?:\/(?:cli\.js|dist\/index\.js))?$/u],
  ['kimi', /(?:^|\/)kimi-cli(?:\/[^\s]+)?$/u]
]
const basename = (word: string): string => word.slice(word.lastIndexOf('/') + 1)

function commandWords(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map((match) => match[1] ?? match[2] ?? match[3])
}

function namedAgent(word: string): string | undefined {
  const name = basename(word)
  if (AGENT_NAMES.has(name)) return name === 'agy' ? 'antigravity' : name
  if (name === 'codex.js') return 'codex'
  if (/(?:^|\/)@anthropic-ai\/claude-code(?:\/cli\.js)?$/u.test(word)
    || /(?:^|\/)claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(word)) return 'claude'
  return AGENT_PACKAGES.find(([, pattern]) => pattern.test(word))?.[0]
}

function commandAgent(command: string): { agent?: string; wrapper: boolean; served?: boolean } {
  const words = commandWords(command)
  const identity = (agent: string | undefined, wrapper: boolean, index: number) => {
    // The first subcommand identifies Codex's shared server, not words in an exec prompt.
    const valueFlags = new Set(['-c', '--config', '-p', '--profile', '-C', '--cd', '-m', '--model', '-s', '--sandbox', '-a', '--ask-for-approval', '--enable', '--disable'])
    let subcommand: string | undefined
    for (let n = index + 1; n < words.length; n++) {
      if (valueFlags.has(words[n])) { n++; continue }
      if (words[n].startsWith('-')) continue
      subcommand = words[n]; break
    }
    return { agent, wrapper, served: agent === 'codex' && subcommand === 'app-server' }
  }
  const program = basename(words[0] ?? '')
  const direct = namedAgent(words[0] ?? '')
  if (direct) return identity(direct, false, 0)
  if (!RUNTIMES.has(program)) return { wrapper: false }
  // Inspect only the executed script/package, never a later prompt or filename argument.
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index]
    const packageRunner = program === 'npm' || program === 'npx'
    if (['-e', '--eval', '--print'].includes(word) || (word === '-p' && !packageRunner)) break
    if (['-r', '--require', '--loader', '--import', '--package'].includes(word) || (word === '-p' && packageRunner)) { index += 1; continue }
    if (word.startsWith('-')) continue
    if ((program === 'npm' && word === 'exec') || (program === 'bun' && (word === 'x' || word === 'run'))
      || (program === 'deno' && word === 'run')) continue
    return identity(namedAgent(word), true, index)
  }
  return { wrapper: true }
}

/** An agent is nested only beneath another logical agent, excluding adjacent runtime launchers. */
export function findNestedAgents(rows: readonly DetailedPsRow[], rootPid: number): NestedAgentProcess[] {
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
  while (stack.length) {
    const { row, ancestor } = stack.pop()!
    if (visited.has(row.pid)) continue
    visited.add(row.pid)
    const identity = commandAgent(row.command)
    // A shared app-server can serve other terminals; none of its descendants belong here.
    if (identity.served) continue
    let next = ancestor
    if (identity.agent) {
      const sameLaunch = ancestor?.chainPid === row.ppid && ancestor.wrapper && ancestor.agent === identity.agent
      const isNested = sameLaunch ? ancestor.nested : ancestor !== undefined
      if (sameLaunch) nested.delete(ancestor.pid)
      if (isNested) nested.set(row.pid, { pid: row.pid, agent: identity.agent, command: row.command.trim().replace(/\s+/gu, ' ').slice(0, 80) })
      next = { pid: row.pid, chainPid: row.pid, agent: identity.agent, wrapper: identity.wrapper,
        packageRunner: ['npm', 'npx'].includes(basename(commandWords(row.command)[0] ?? '')), nested: isNested }
    } else if (ancestor?.packageRunner && ancestor.chainPid === row.ppid && SHELLS.has(basename(commandWords(row.command)[0] ?? ''))) {
      // npm/npx insert a shell between the package runner and the actual executable.
      next = { ...ancestor, chainPid: row.pid }
    }
    for (const child of children.get(row.pid) ?? []) stack.push({ row: child, ancestor: next })
  }
  return [...nested.values()].sort((a, b) => a.pid - b.pid)
}

export async function nestedAgentsInProcessTree(rootPid: number): Promise<NestedAgentProcess[]> {
  return findNestedAgents(parseDetailedPsRows(await processArgs()), rootPid)
}
