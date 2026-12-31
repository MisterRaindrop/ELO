// Types for "@xterm/headless-daemon" (npm alias of @xterm/headless 6.1.0-beta.334), mapped here by
// tsconfig.node.json "paths". The package's own typings declare the ambient module
// '@xterm/headless'. Extend the stable typings with only the daemon-specific members.
import type {
  IModes,
  ITerminalInitOnlyOptions,
  ITerminalOptions,
  Terminal
} from '@xterm/headless'

export interface DaemonTerminalOptions extends ITerminalOptions, ITerminalInitOnlyOptions {
  vtExtensions?: { kittyKeyboard?: boolean }
}

export interface DaemonTerminalModes extends IModes {
  readonly showCursor: boolean
}

export declare class DaemonTerminal extends Terminal {
  constructor(options?: DaemonTerminalOptions)
  readonly modes: DaemonTerminalModes
}

declare const headless: { Terminal: typeof DaemonTerminal }
export default headless
