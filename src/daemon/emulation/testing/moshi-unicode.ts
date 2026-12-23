// Moshi: tests activate the width table the daemon emulator uses (src/shared/unicode-widths.ts)
// where Orca's activated Unicode11 plus its own provider.
import { modernUnicodeWidths } from '../../../shared/unicode-widths'
import type { Terminal } from '../xterm'

export function activateMoshiUnicodeWidths(terminal: Terminal): void {
  terminal.unicode.register(modernUnicodeWidths)
  terminal.unicode.activeVersion = modernUnicodeWidths.version
}
