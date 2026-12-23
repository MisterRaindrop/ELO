// Key names as `tmux send-keys` takes them, turned into the bytes a terminal sends. tmux did this
// for Moshi before (AgentTerminal: Up/Down/Space/Enter for menus, y/1/Escape/Enter for approvals,
// C-c before starting an Agent); the daemon writes to the PTY itself, so it must also follow the
// program's cursor-key mode (DECCKM): with it set, arrows are ESC O A rather than ESC [ A.

export type KeyEncodingModes = { applicationCursorKeys: boolean }

const CURSOR_KEYS: Record<string, string> = {
  Up: 'A',
  Down: 'B',
  Right: 'C',
  Left: 'D',
  Home: 'H',
  End: 'F'
}

const NAMED_KEYS: Record<string, string> = {
  Enter: '\r',
  Escape: '\x1b',
  Tab: '\t',
  BTab: '\x1b[Z',
  BSpace: '\x7f',
  Space: ' ',
  IC: '\x1b[2~',
  Insert: '\x1b[2~',
  DC: '\x1b[3~',
  Delete: '\x1b[3~',
  PPage: '\x1b[5~',
  PageUp: '\x1b[5~',
  PgUp: '\x1b[5~',
  NPage: '\x1b[6~',
  PageDown: '\x1b[6~',
  PgDn: '\x1b[6~',
  F1: '\x1bOP',
  F2: '\x1bOQ',
  F3: '\x1bOR',
  F4: '\x1bOS',
  F5: '\x1b[15~',
  F6: '\x1b[17~',
  F7: '\x1b[18~',
  F8: '\x1b[19~',
  F9: '\x1b[20~',
  F10: '\x1b[21~',
  F11: '\x1b[23~',
  F12: '\x1b[24~'
}

const CONTROL_SPECIALS: Record<string, string> = {
  '@': '\x00',
  Space: '\x00',
  '[': '\x1b',
  '\\': '\x1c',
  ']': '\x1d',
  '^': '\x1e',
  _: '\x1f',
  '?': '\x7f'
}

function encodeOne(key: string, modes: KeyEncodingModes): string {
  const cursor = CURSOR_KEYS[key]
  if (cursor) {
    return modes.applicationCursorKeys ? `\x1bO${cursor}` : `\x1b[${cursor}`
  }
  const named = NAMED_KEYS[key]
  if (named !== undefined) {
    return named
  }
  const meta = /^M-(.+)$/su.exec(key)
  if (meta) {
    return `\x1b${encodeOne(meta[1], modes)}`
  }
  const control = /^C-(.+)$/su.exec(key)
  if (control) {
    const target = control[1]
    const special = CONTROL_SPECIALS[target]
    if (special !== undefined) {
      return special
    }
    if (/^[A-Za-z]$/u.test(target)) {
      return String.fromCharCode(target.toLowerCase().charCodeAt(0) - 96)
    }
    throw new Error(`Unknown control key ${key}`)
  }
  // Anything else is sent as typed, like tmux does for a string that names no key.
  return key
}

/** Bytes for a sequence of tmux key names; unknown names are sent literally. */
export function encodeKeys(keys: readonly string[], modes: KeyEncodingModes): string {
  return keys.map((key) => encodeOne(key, modes)).join('')
}
