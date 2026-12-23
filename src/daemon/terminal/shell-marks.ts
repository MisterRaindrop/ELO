// The marks a terminal's own shell writes with Moshi's shell integration (OSC 133, see
// src/main/terminal/shell-integration): A where a prompt starts, C where a command starts, D where
// one ended. Read from the raw output, also when a mark is split across chunks. These marks are
// unauthenticated: startup output can print plain OSC 133;A then block in a builtin `read`, passing
// resume readiness. A per-shell nonce alone is unreliable while .zshenv and other user startup
// files run first and can read its environment. Moshi's integration must run before them, via a
// ZDOTDIR / --rcfile wrapper, to fix that barrier.

export type ShellMarkKind = 'A' | 'C' | 'D'

const MARK = /\x1b\]133;([ACD])(?:;[^\x07\x1b]*)?(?:\x07|\x1b\\)/gu
const INTRODUCER = '\x1b]133;'
/** A mark is short; a longer unterminated tail is not one. */
const MAX_TAIL = 128

export class ShellMarks {
  private tail = ''
  /** The kind of the last mark seen; null before any. */
  last: ShellMarkKind | null = null
  /** When the last prompt (A) began, epoch ms; 0 before any. */
  lastPromptAtMs = 0
  /** Session activity sequence of the last prompt; 0 before any. Shares input's sequence clock. */
  lastPromptSeq = 0

  /** Reads one chunk of output; returns the marks it completed, in order. */
  scan(data: string, nowMs: number, activitySeq: number): ShellMarkKind[] {
    if (this.tail === '' && !data.includes('\x1b')) {
      return []
    }
    const input = this.tail + data
    const found: ShellMarkKind[] = []
    let end = 0
    for (const match of input.matchAll(MARK)) {
      const kind = match[1] as ShellMarkKind
      found.push(kind)
      this.last = kind
      if (kind === 'A') {
        this.lastPromptAtMs = nowMs
        this.lastPromptSeq = activitySeq
      }
      end = (match.index ?? 0) + match[0].length
    }
    // Keep an unfinished mark at the end for the next chunk.
    const escape = input.lastIndexOf('\x1b')
    const rest = escape >= end ? input.slice(escape) : ''
    this.tail =
      rest.length > 0 && rest.length <= MAX_TAIL && !/[\x07]|\x1b\\/u.test(rest) && (INTRODUCER.startsWith(rest) || rest.startsWith(INTRODUCER))
        ? rest
        : ''
    return found
  }
}
