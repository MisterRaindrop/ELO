// The daemon and desktop output mirror share this headless parser and its patched snapshot serializer.
// npm aliases keep them independent of the desktop view's xterm version.
import './xterm-env-polyfill'
import headless from '@xterm/headless-daemon'
import serialize from '@xterm/addon-serialize-daemon'

export type {
  IBuffer,
  IBufferCell,
  IBufferLine,
  IDisposable
} from '@xterm/headless'
export type {
  DaemonTerminalOptions as ITerminalOptions,
  DaemonTerminalModes
} from '@xterm/headless-daemon'

export const Terminal = headless.Terminal
export type Terminal = import('@xterm/headless-daemon').DaemonTerminal
export const SerializeAddon = serialize.SerializeAddon
export type SerializeAddon = import('@xterm/addon-serialize-daemon').DaemonSerializeAddon
