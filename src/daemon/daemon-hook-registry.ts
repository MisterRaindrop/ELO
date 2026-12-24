// How the hook script reaches a Moshi daemon from outside its terminals. A Codex app-server
// started in a tmux pane (or in another daemon's terminal) carries none of a daemon's variables,
// yet may serve a session in one of its terminals; the hook script then looks the session's
// marker up in every daemon listed here, and records the bound terminal's events through that
// daemon's moshi-pane.
//
// One file per running daemon, ~/.moshi/daemons/<endpoint name>-<runtime dir hash>, mode 0600,
// four lines: the binary that runs moshi-pane (as Node), moshi-pane.js, the daemon's socket and
// its token file. The daemon writes it when it serves and removes it (only if still its own)
// when it stops; a crashed daemon's file is harmless (its socket refuses).
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PRIVATE_DIR_MODE, PRIVATE_FILE_MODE, tightenPathMode } from './endpoint/daemon-private-file-modes'
import { MOSHI_HOME_RELATIVE } from '../shared/moshi-paths'

export const HOOK_REGISTRY_RELATIVE_DIR = MOSHI_HOME_RELATIVE.daemons

export type HookRegistryEntry = { node: string; tool: string; socketPath: string; tokenPath: string }

/** The entry's file name: names [A-Za-z0-9._+-] only, as the hook script requires. */
export function hookRegistryPath(home: string, endpointName: string, runtimeDir: string): string {
  const hash = createHash('sha256').update(runtimeDir).digest('hex').slice(0, 8)
  return join(home, HOOK_REGISTRY_RELATIVE_DIR, `${endpointName.replace(/[^A-Za-z0-9._+-]/gu, '_')}-${hash}`)
}

export function hookRegistryContent(entry: HookRegistryEntry): string | null {
  const lines = [entry.node, entry.tool, entry.socketPath, entry.tokenPath]
  // One value per line; read back with `read -r`, which trims surrounding blanks.
  if (lines.some((line) => !line || /[\r\n]/u.test(line) || line.trim() !== line)) {
    return null
  }
  return `${lines.join('\n')}\n`
}

export function writeHookRegistry(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: PRIVATE_DIR_MODE })
  tightenPathMode(dirname(path), PRIVATE_DIR_MODE)
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, content, { mode: PRIVATE_FILE_MODE })
  renameSync(tmp, path)
}

/** Removes the entry only while it is still this daemon's (a successor may have replaced it). */
export function removeHookRegistry(path: string, content: string): void {
  try {
    if (readFileSync(path, 'utf8') === content) {
      rmSync(path, { force: true })
    }
  } catch {
    // Already gone.
  }
}
