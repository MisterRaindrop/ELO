/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/protocol/input-modes/terminal-mouse-encoding.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
/** Mouse report encoding armed by DECSET 1006 (SGR) or 1016 (SGR pixels); independent of the tracking protocol. */
export type TerminalMouseEncoding = 'default' | 'sgr' | 'sgr-pixels'

/** Private xterm surface read below; optional because an xterm upgrade can move or drop it. */
type TerminalWithMouseStateCore = {
  // Why: required public members keep this from being a weak type, so xterm Terminals assign uncast.
  readonly cols: number
  readonly rows: number
  // Moshi: xterm 6 (the daemon) names it mouseStateService; xterm 5 (the main process's mirror and
  // the window) coreMouseService. Read either, or a 5.x terminal always looks unencoded.
  _core?: {
    mouseStateService?: { activeEncoding?: unknown }
    coreMouseService?: { activeEncoding?: unknown }
  }
}

/** Public modes omit encoding and SerializeAddon loses it; read xterm’s parsed value to prevent ConPTY treating legacy reports as text (#23818). */
export function readTerminalMouseEncoding(
  terminal: TerminalWithMouseStateCore
): TerminalMouseEncoding {
  const core = terminal._core
  const encoding = (core?.mouseStateService ?? core?.coreMouseService)?.activeEncoding
  if (encoding === 'SGR') {
    return 'sgr'
  }
  if (encoding === 'SGR_PIXELS') {
    return 'sgr-pixels'
  }
  return 'default'
}

export function buildMouseEncodingRestoreSequence(encoding: TerminalMouseEncoding): string {
  switch (encoding) {
    case 'sgr':
      return '\x1b[?1006h'
    case 'sgr-pixels':
      return '\x1b[?1016h'
    case 'default':
      return ''
  }
}
