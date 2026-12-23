// Types for "@xterm/headless-daemon" (npm alias of @xterm/headless 6.1.0-beta.334), mapped here by
// tsconfig.node.json "paths". The package's own typings declare the ambient module
// '@xterm/headless', which would collide with the 5.5 typings the rest of Moshi uses, so the
// daemon describes 6.1 as the 5.5 surface plus the 6.1-only members it reads.
import type {
  IModes,
  ITerminalInitOnlyOptions,
  ITerminalOptions,
  Terminal as Terminal55
} from '@xterm/headless'

export interface DaemonTerminalOptions extends ITerminalOptions, ITerminalInitOnlyOptions {
  vtExtensions?: { kittyKeyboard?: boolean }
}

export interface DaemonTerminalModes extends IModes {
  readonly showCursor: boolean
  readonly synchronizedOutputMode: boolean
  readonly wraparoundMode: boolean
}

export declare class DaemonTerminal extends Terminal55 {
  constructor(options?: DaemonTerminalOptions)
  readonly modes: DaemonTerminalModes
}

declare const headless: { Terminal: typeof DaemonTerminal }
export default headless
