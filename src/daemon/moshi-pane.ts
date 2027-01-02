// moshi-pane: the Agent hook's tool for a Moshi daemon terminal, built next to daemon-entry.js
// (vite.daemon.config.ts) and run by the hook script with the daemon's own binary:
//
//   ELECTRON_RUN_AS_NODE=1 "$MOSHI_NODE" "$MOSHI_PANE_TOOL" hook <codex|claude> <Event> <hook's $PPID>
//
// It does for a daemon terminal what the hook script does for a tmux pane (hook-script.ts), with
// the same rules: the event counts only when the hook runs inside the terminal; the raw Stop /
// PermissionRequest / SessionStart payloads and the transcript identity go to
// ~/.moshi/state/moshi-<terminal id>.*; the state change goes to the daemon, which applies it in one
// turn (so no lock file). The terminal is MOSHI_PANE, the daemon's socket MOSHI_DAEMON and its
// token file MOSHI_DAEMON_TOKEN_FILE, all set by the daemon on each of its terminals.
//
// A Codex session served by a shared app-server is placed by the hook script's session binding,
// which covers tmux panes and the terminals of every Moshi daemon (an app-server started in a
// daemon terminal may serve a tmux pane's session, and the other way round): for that the script
// asks each daemon's moshi-pane, found through ~/.moshi/daemons (daemon-hook-registry.ts), to
// `find-bind` a marker and to record an event `--bound` to a terminal.
//
// It prints nothing (but find-bind's answer) and exits 0, or EXIT_NOT_PLACED for an event the
// script should place: a Moshi problem never blocks the Agent.
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { processTable, walkToRoot } from './agent/hook-owner'
import type { HookSubagentOrigin } from './protocol/daemon-protocol'
import { daemonStateKey, hookStateDir } from './agent/hook-files'
import { LAUNCH_ID_ENV, isLaunchId, sessionFactsFromPayload } from './agent/agent-resume'
import { openControl, type Request } from './endpoint/daemon-control-client'
import { subagentOriginFromPayload } from './agent/subagent-state'

export { runsAgent, walkToRoot } from './agent/hook-owner'
export { openControl } from './endpoint/daemon-control-client'

/**
 * An event that runs out of time is lost: the Agent looks busy after it stopped, or cannot be resumed.
 * On a busy machine 1.5 s was too short. Claude Code and Antigravity end a hook after 5 s, so stay below
 * that, together with the lookup that comes before a `--bound` event. Codex ignores the `timeoutSec` in
 * its hooks file. Keep in step with `time_limit` in crates/moshi-daemon/src/pane_cli.rs.
 */
export function timeLimitMs(argv: readonly string[]): number {
  // The hook script asks one daemon after another. One that hangs must leave time for the rest.
  if (argv[0] !== 'hook') return 1_500
  return argv.includes('--bound') ? 3_000 : 4_000
}
const PAYLOAD_TO_DAEMON_MAX_CHARS = 4 * 1024 * 1024

const STATES: Record<string, string> = {
  SubagentStart: 'working',
  SubagentStop: 'ended',
  SessionStart: 'idle',
  UserPromptSubmit: 'working',
  PreInvocation: 'working',
  PostInvocation: 'working',
  PreToolUse: 'working',
  PostToolUse: 'working',
  PostToolUseFailure: 'working',
  PermissionRequest: 'waiting_permission',
  Stop: 'idle',
  Interrupt: 'idle',
  SessionEnd: 'ended'
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    process.stdin.on('data', (chunk: Buffer) => chunks.push(chunk))
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    process.stdin.on('error', () => resolve(Buffer.concat(chunks).toString('utf8')))
  })
}

/** `sed -n 's/.*"command"[[:space:]]*:[[:space:]]*"\([^"]*\)".*\/\1/p' | cut -c1-300`, then tool_name. */
export function hookDetail(event: string, raw: string): string {
  if (!['PermissionRequest', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure'].includes(event)) {
    return ''
  }
  const flat = raw.replace(/\n/gu, ' ')
  const cut = (value: string | undefined, max: number): string => [...(value ?? '')].slice(0, max).join('')
  const command = cut(/.*"command"[ \t\r\v\f]*:[ \t\r\v\f]*"([^"]*)"/su.exec(flat)?.[1], 300)
  return (
    command ||
    cut(/.*"tool_name"[ \t\r\v\f]*:[ \t\r\v\f]*"([^"]*)"/su.exec(flat)?.[1], 120) ||
    cut(/"toolCall"[ \t\r\v\f]*:[ \t\r\v\f]*\{[^{}]*"name"[ \t\r\v\f]*:[ \t\r\v\f]*"([^"]*)"/su.exec(flat)?.[1], 120)
  )
}

function writeAtomic(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, content, { mode: 0o600 })
    renameSync(tmp, path)
  } catch {
    rmSync(tmp, { force: true })
  }
}

async function terminalPid(request: Request, id: string): Promise<number | undefined> {
  try {
    const info = (await request('info', { id })) as { pid?: unknown }
    return typeof info.pid === 'number' ? info.pid : undefined
  } catch {
    return undefined
  }
}

/** Exit status asking the hook script to place the event through the session binding. */
export const EXIT_NOT_PLACED = 3

const STATE_FILES: Record<string, string> = { Stop: 'stop', PermissionRequest: 'permission', SessionStart: 'start' }

/**
 * `hook <agent> <event> <hook's $PPID>`: an event of an Agent in the terminal MOSHI_PANE. Counts only
 * when the hook really runs inside that terminal. A Codex session served by a shared app-server
 * (which keeps the variables of the terminal it was started from, and serves sessions in other
 * terminals and tmux panes) answers EXIT_NOT_PLACED: the hook script finds its pane or terminal
 * through the session binding, for tmux and for every Moshi daemon alike.
 *
 * `hook <agent> <event> <ppid> --bound <terminal id> <root pid>`: the hook script found the
 * session bound to that terminal of this daemon; it counts if the terminal still has that root
 * process (a terminal id reused after a restart has another).
 */
export async function runHook(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<number> {
  const [agent, event, ppidText, flag, boundId, boundPid] = argv
  const raw = await readStdin()
  const payloadSubagent = subagentOriginFromPayload(agent, event, raw)
  const socketPath = env.MOSHI_DAEMON
  const tokenFile = env.MOSHI_DAEMON_TOKEN_FILE
  const bound = flag === '--bound'
  const paneId = bound ? boundId : env.MOSHI_PANE
  if ((agent !== 'codex' && agent !== 'claude' && agent !== 'antigravity') || !STATES[event] || !paneId || !socketPath || !tokenFile) {
    return 0
  }
  const control = await openControl(socketPath, readFileSync(tokenFile, 'utf8').trim(), { tokenPath: tokenFile })
  try {
    const { request } = control
    const dir = hookStateDir(env.HOME || homedir())
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // The Agent process the event came from, for the terminal's resume record. A bound event has
    // none: its hook runs in Codex's shared app-server, which serves sessions of several terminals
    // and tmux panes, so no process of the bound terminal is known to own the thread; such a Codex
    // gets no record and is not resumed after a crash.
    let agentPid: number | undefined
    let origin: HookSubagentOrigin | undefined = payloadSubagent
    if (bound) {
      if (!boundPid || String(await terminalPid(request, paneId)) !== boundPid) {
        return 0
      }
    } else if (env.MOSHI_HOOK_ANY_PROCESS !== '1') {
      // MOSHI_PANE is only trustworthy if this hook really runs inside that terminal; a shared
      // background process (Codex's app-server) keeps the terminal it was started from.
      const rootPid = await terminalPid(request, paneId)
      const walk = walkToRoot(await processTable(), Number(ppidText), rootPid, agent)
      if (!walk.inside) {
        return walk.served && agent === 'codex' && !payloadSubagent ? EXIT_NOT_PLACED : 0
      }
      agentPid = walk.agent
      if (walk.nested) {
        origin = payloadSubagent
          ? { ...payloadSubagent, ...(walk.agent ? { pid: walk.agent } : {}) }
          : { kind: 'nested', id: `nested:${agent}:${walk.agent ?? Number(ppidText)}`, pid: walk.agent ?? Number(ppidText) }
      }
    }
    if (origin) {
      const session = raw.length <= PAYLOAD_TO_DAEMON_MAX_CHARS ? sessionFactsFromPayload(raw) : undefined
      await request('hookEvent', {
        id: paneId, agent, event, detail: hookDetail(event, raw), nowSec: Date.now() / 1000,
        ...(agentPid ? { agentPid } : {}), ...(session ? { session } : {}), subagent: origin
      })
      return 0
    }
    await recordEvent(request, dir, paneId, agent, event, raw, agentPid, isLaunchId(env[LAUNCH_ID_ENV]) ? env[LAUNCH_ID_ENV] : undefined)
    return 0
  } finally {
    control.close()
  }
}

async function recordEvent(
  request: Request,
  dir: string,
  target: string,
  agent: string,
  event: string,
  raw: string,
  agentPid?: number,
  launchId?: string
): Promise<void> {
  let base: string | undefined
  try {
    base = join(dir, daemonStateKey(target))
  } catch {
    base = undefined
  }
  if (base) {
    // Keep the native transcript identity with the terminal process that produced it.
    if (['SessionStart', 'UserPromptSubmit', 'PreInvocation', 'Stop'].includes(event)) {
      const pid = await terminalPid(request, target)
      if (pid !== undefined) {
        writeAtomic(`${base}.transcript.json`, `{"panePid":${pid},"agent":"${agent}","payload":${raw}}\n`)
      }
    } else if (event === 'SessionEnd') {
      rmSync(`${base}.transcript.json`, { force: true })
    }
    const file = STATE_FILES[event]
    if (file) {
      writeAtomic(`${base}.${file}.json`, raw)
    }
  }
  const session = raw.length <= PAYLOAD_TO_DAEMON_MAX_CHARS ? sessionFactsFromPayload(raw) : undefined
  await request('hookEvent', {
    id: target,
    agent,
    event,
    detail: hookDetail(event, raw),
    nowSec: Date.now() / 1000,
    // For the terminal's resume record: which process the event came from and its conversation.
    ...(agentPid !== undefined ? { agentPid } : {}),
    ...(session ? { session } : {}),
    ...(launchId ? { launchId } : {}),
    ...((event === 'Stop' || event === 'PermissionRequest') && raw.length <= PAYLOAD_TO_DAEMON_MAX_CHARS
      ? { payload: raw }
      : {})
  })
}

/**
 * `find-bind <12 hex>`: prints "<terminal id> <root pid>" of this daemon's terminal whose
 * @moshi_bind is that marker (the hook script binds a Codex session to it), or nothing.
 */
export async function findBind(argv: readonly string[], env: NodeJS.ProcessEnv): Promise<string | undefined> {
  const [mark] = argv
  const socketPath = env.MOSHI_DAEMON
  const tokenFile = env.MOSHI_DAEMON_TOKEN_FILE
  if (!mark || !/^[0-9a-f]{12}$/u.test(mark) || !socketPath || !tokenFile) {
    return undefined
  }
  const control = await openControl(socketPath, readFileSync(tokenFile, 'utf8').trim(), { tokenPath: tokenFile })
  try {
    const ids = (await control.request('findByOption', { key: '@moshi_bind', value: mark })) as string[]
    const id = ids[0]
    const pid = id ? await terminalPid(control.request, id) : undefined
    return id && pid !== undefined ? `${id} ${pid}` : undefined
  } finally {
    control.close()
  }
}

export function main(argv: readonly string[]): void {
  // Never outlive the Agent's hook timeout, whatever hangs.
  setTimeout(() => process.exit(0), timeLimitMs(argv)).unref()
  const [command, ...rest] = argv
  if (command === 'find-bind') {
    findBind(rest, process.env)
      .then((found) => {
        if (found) process.stdout.write(`${found}\n`)
      })
      .catch(() => undefined)
      .finally(() => process.exit(0))
    return
  }
  if (command !== 'hook') {
    process.exit(0)
  }
  runHook(rest, process.env)
    .catch(() => 0)
    .then((code) => process.exit(code))
}
