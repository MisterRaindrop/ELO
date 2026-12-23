// The Agent state a daemon terminal keeps in its option values, under the names of the tmux pane
// options the hook script sets (src/main/hooks/hook-script.ts), so readers see no difference:
//   @moshi_state    idle | working | waiting_permission | ended
//   @moshi_agent    codex | claude | antigravity
//   @moshi_event    last hook event name
//   @moshi_seq      per-terminal counter, incremented on every event
//   @moshi_permseq  @moshi_seq of the permission request still open, else empty
//   @moshi_ts       epoch seconds of the last event
//   @moshi_detail   permission command / tool name (single line, truncated)
//   @moshi_bind     12 hex digits ending Moshi's marked instructions ("[moshi:<bind>]")
// The daemon applies each change in one synchronous turn, which is what the hook script's lock
// file gave the tmux version.

export const STATE = '@moshi_state'
export const AGENT = '@moshi_agent'
export const EVENT = '@moshi_event'
export const SEQ = '@moshi_seq'
export const PERMSEQ = '@moshi_permseq'
export const TS = '@moshi_ts'
export const DETAIL = '@moshi_detail'
export const BIND = '@moshi_bind'

type Options = {
  getOption(key: string): string | undefined
  setOptions(set: Record<string, string | null>): boolean
}

/** The state a hook event leads to; undefined for events the hook ignores. */
export function stateForEvent(event: string): string | undefined {
  switch (event) {
    case 'SessionStart':
      return 'idle'
    case 'UserPromptSubmit':
    case 'PreInvocation':
    case 'PostInvocation':
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return 'working'
    case 'PermissionRequest':
      return 'waiting_permission'
    case 'Stop':
    case 'Interrupt':
      return 'idle'
    case 'SessionEnd':
      return 'ended'
    default:
      return undefined
  }
}

/** `case "$seq" in ''|*[!0-9]*) seq=0`. */
export function numericSeq(value: string | undefined): number {
  return value && /^[0-9]+$/u.test(value) ? Number(value) : 0
}

/**
 * The hook script's update: seq+1; a permission request opens permseq; another tool's event while
 * one is open keeps waiting_permission with the open request's detail; any other event closes it.
 * Returns the new seq, or undefined for an ignored event.
 */
export function applyHookEvent(
  terminal: Options,
  hook: { agent: string; event: string; detail: string; nowSec: number }
): number | undefined {
  let state = stateForEvent(hook.event)
  if (state === undefined) {
    return undefined
  }
  let detail = hook.detail
  const seq = numericSeq(terminal.getOption(SEQ)) + 1
  let permseq = terminal.getOption(PERMSEQ) ?? ''
  const permdetail = terminal.getOption(DETAIL) ?? ''
  switch (hook.event) {
    case 'PermissionRequest':
      permseq = String(seq)
      break
    case 'PreToolUse':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      // Another tool finishing while a permission prompt is open does not answer it.
      if (permseq !== '' && detail !== permdetail) {
        state = 'waiting_permission'
        detail = permdetail
      } else {
        permseq = ''
      }
      break
    default:
      permseq = ''
  }
  terminal.setOptions({
    [STATE]: state,
    [AGENT]: hook.agent,
    [EVENT]: hook.event,
    [SEQ]: String(seq),
    [PERMSEQ]: permseq,
    [TS]: String(hook.nowSec),
    [DETAIL]: detail
  })
  return seq
}

/** tmux markState: only if no event arrived since expectSeq; clears the open request. */
export function markState(
  terminal: Options,
  change: { state: 'idle' | 'working'; event: string; expectSeq: number }
): boolean {
  const seq = numericSeq(terminal.getOption(SEQ))
  if (seq !== change.expectSeq) {
    return false
  }
  terminal.setOptions({
    [STATE]: change.state,
    [EVENT]: change.event,
    [SEQ]: String(seq + 1),
    [PERMSEQ]: '',
    [DETAIL]: ''
  })
  return true
}

/** A @moshi_bind worth keeping: exactly 12 lowercase hex digits. */
export function isBindMark(value: string | undefined): value is string {
  return value !== undefined && /^[0-9a-f]{12}$/u.test(value)
}

/** The shells TmuxAgentTerminal's SHELLS pattern names (pane_current_command). */
const SHELLS = new Set(['bash', 'zsh', 'sh', 'fish', 'dash', 'ksh', 'tcsh', '-bash', '-zsh', '-sh'])

export function isShellCommand(name: string): boolean {
  return SHELLS.has(name)
}

/**
 * tmux pasteText's `*[Cc]laude*|*[Cc]odex*|[0-9]*.[0-9]*.[0-9]*`: Claude Code or Codex by name, or
 * Claude's native build, which runs as a file named by its version.
 */
export function isAgentCommand(name: string): boolean {
  return /[Cc]laude|[Cc]odex/u.test(name) || /^[0-9].*\.[0-9].*\.[0-9]/su.test(name)
}
