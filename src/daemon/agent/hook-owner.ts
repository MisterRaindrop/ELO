// Hook ownership is determined from the live ancestry, never from inherited MOSHI_PANE alone.
import { execFile } from 'node:child_process'
import { basename, commandAgent, commandWords, sharedCodexServer, SHELLS } from '../terminal/agent-command'
import { stateForEvent } from './agent-state'

type ProcessRow = { ppid: number; command: string }
let pendingTable: Promise<Map<number, ProcessRow>> | undefined

export function processTable(): Promise<Map<number, ProcessRow>> {
  // Parallel tool hooks share one live probe, without caching exited/reused PIDs.
  return pendingTable ??= new Promise<Map<number, ProcessRow>>((resolve) => {
    execFile('ps', ['-A', '-ww', '-o', 'pid=,ppid=,command='], { maxBuffer: 16 * 1024 * 1024, timeout: 1_000 }, (error, stdout) => {
      const rows = new Map<number, ProcessRow>()
      if (!error) {
        for (const line of stdout.split('\n')) {
          const match = /^\s*(\d+)\s+(\d+)\s?(.*)$/u.exec(line)
          if (match) rows.set(Number(match[1]), { ppid: Number(match[2]), command: match[3] })
        }
      }
      resolve(rows)
    })
  }).finally(() => { pendingTable = undefined })
}

/**
 * Whether a command line runs the Agent: its program (argv[0], or the script in argv[1]) is named
 * after it, as `ps` shows it: claude (also a version-named native build), Claude Code's npm cli,
 * codex, or Codex's npm launcher.
 */
export function runsAgent(command: string, agent: string): boolean {
  const argv = command.trim().split(/\s+/u)
  const program = argv[0]?.split('/').at(-1) ?? ''
  const words = /^(?:node|nodejs|bun|deno|npm|npx|sh|bash|zsh|dash|ksh|fish)$/u.test(program) ? argv.slice(0, 2) : argv.slice(0, 1)
  return words.some((word) => {
    const name = word.slice(word.lastIndexOf('/') + 1)
    if (agent === 'claude') {
      return name === 'claude' || /(?:^|\/)@anthropic-ai\/claude-code\/cli\.js$/u.test(word)
        || /(?:^|\/)claude\/versions\/\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/u.test(word)
    }
    if (agent === 'antigravity') {
      return name === 'agy' || name === 'antigravity'
    }
    return agent === 'codex' && (name === 'codex' || name === 'codex.js' || /(?:^|\/)@openai\/codex\/bin\/codex\.js$/u.test(word))
  })
}

function hookProcess(command: string) {
  const identity = commandAgent(command)
  const agent = !identity.hint && identity.agent && ['claude', 'codex', 'antigravity'].includes(identity.agent) ? identity.agent
    : ['claude', 'codex', 'antigravity'].find(name => runsAgent(command, name))
  // A hook wrapper can be "sh <script> [event] app-server". Never search
  // through shell -c bodies or exec prompts for the server name.
  if ((!agent || agent === 'codex') && command.includes('app-server')) {
    const words = commandWords(command)
    const program = basename(words[0])
    if (words[1] && !words[1].startsWith('-') && (SHELLS.has(program) || program === 'fish')) {
      return { ...identity, agent, served: sharedCodexServer(words, stateForEvent(words[2]) ? 3 : 2) }
    }
  }
  return { ...identity, agent }
}

/**
 * The hook script's walk: from the hook's parent up to the terminal's root process, at most 30
 * steps. Shared Codex servers end the walk, dedicated stdio children belong to the terminal.
 * `top`: the last process before the root, the program the terminal's shell runs. `agent`: the
 * Agent process the hook came from, its nearest ancestor that runs the Agent (an Agent started by
 * another one's tools is its own process), else `top`.
 */
export function walkToRoot(
  rows: ReadonlyMap<number, ProcessRow>,
  start: number,
  rootPid: number | undefined,
  agentName?: string
): { inside: boolean; served: boolean; top?: number; agent?: number; nested?: boolean } {
  let p: number | undefined = start
  let below: number | undefined
  let nearest: number | undefined
  let previousAgent: string | undefined
  let nested = false
  for (let n = 0; p !== undefined && p !== rootPid && p > 1 && n < 30; n += 1) {
    const row = rows.get(p)
    const identity = row && hookProcess(row.command)
    if (identity?.served) {
      return { inside: false, served: true }
    }
    const activeAgent = identity?.agent
    if (agentName && activeAgent && activeAgent !== agentName) nested = true
    const launcher = identity?.wrapper
    if (nearest !== undefined && activeAgent && (activeAgent !== agentName || previousAgent !== activeAgent || !launcher)) nested = true
    if (nearest === undefined && agentName && activeAgent === agentName) nearest = p
    // A package manager inserts a shell between its launcher and the binary.
    const packageShell = row && !activeAgent && /^(?:\S*\/)?(?:sh|bash|zsh|dash|ksh)\s/u.test(row.command)
      && /^(?:\S*\/)?(?:npm|npx)\s/u.test(rows.get(row.ppid)?.command ?? '')
    if (!packageShell) previousAgent = activeAgent
    below = p
    p = row?.ppid
  }
  const inside = rootPid !== undefined && p === rootPid
  if (!inside) {
    return { inside, served: false }
  }
  const root = rootPid === undefined ? undefined : rows.get(rootPid)
  const identity = root && hookProcess(root.command)
  if (identity?.served) return { inside: false, served: true }
  const rootAgent = identity?.agent
  if (rootAgent && (rootAgent !== agentName || (nearest !== undefined && !identity.wrapper))) nested = true
  const top = below ?? (rootAgent ? rootPid : undefined)
  const owner = nearest ?? (rootAgent === agentName ? rootPid : below)
  return { inside, served: false, ...(top !== undefined ? { top } : {}), ...(agentName && owner !== undefined ? { agent: owner } : {}), ...(nested ? { nested: true } : {}) }
}

