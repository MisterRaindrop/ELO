// Names of the hook state files of a daemon terminal. The tmux hook keeps ~/.moshi/state/pane-<N>.*
// for pane %N; a daemon terminal uses moshi-<terminal id>.*, which no tmux pane can produce.
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { MOSHI_HOME_RELATIVE } from '../../shared/moshi-paths'

/** HOOK_STATE_RELATIVE_DIR of src/main/hooks/hook-script.ts. */
export const HOOK_STATE_RELATIVE_DIR = MOSHI_HOME_RELATIVE.state

const STATE_KEY_ID = /^[A-Za-z0-9_-]{1,64}$/u

/**
 * `moshi-<id>` for a daemon terminal id. The transcript reader takes keys of
 * [A-Za-z0-9][A-Za-z0-9_-]{0,79}, so an id with a dot (allowed by the daemon) has no state files.
 */
export function daemonStateKey(terminalId: string): string {
  if (!STATE_KEY_ID.test(terminalId)) {
    throw new Error(`Invalid daemon terminal id for hook state: ${JSON.stringify(terminalId)}`)
  }
  return `moshi-${terminalId}`
}

export function hookStateDir(home: string): string {
  return join(home, HOOK_STATE_RELATIVE_DIR)
}

export function hookPayloadPath(home: string, terminalId: string, kind: 'stop' | 'permission'): string {
  return join(hookStateDir(home), `${daemonStateKey(terminalId)}.${kind}.json`)
}

/**
 * The files kept for a terminal: what moshi-pane writes (payloads and the transcript identity) and
 * the daemon's record of the terminal's Agent for a resume (agent-resume.ts).
 */
export const HOOK_STATE_FILE_KINDS = ['stop', 'permission', 'start', 'transcript', 'resume'] as const

/** A terminal ended for good: its hook files go with it (a later terminal may reuse the id). */
export function removeHookStateFiles(home: string, terminalId: string): void {
  let key: string
  try {
    key = daemonStateKey(terminalId)
  } catch {
    return
  }
  for (const kind of HOOK_STATE_FILE_KINDS) {
    rmSync(join(hookStateDir(home), `${key}.${kind}.json`), { force: true })
  }
}
