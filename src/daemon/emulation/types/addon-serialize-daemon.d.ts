// Types for "@xterm/addon-serialize-daemon" (npm alias of @xterm/addon-serialize 0.15.0-beta.330
// with Orca's patch, see scripts/patch-xterm-daemon.cjs), mapped by tsconfig.node.json "paths".
// The package's typings declare the ambient module '@xterm/addon-serialize', which belongs to the
// 0.13 front-end copy; the options the daemon uses are unchanged between the two.
import type { ISerializeOptions } from '@xterm/addon-serialize'

export declare class DaemonSerializeAddon {
  constructor()
  activate(terminal: unknown): void
  dispose(): void
  serialize(options?: ISerializeOptions): string
}

declare const serialize: { SerializeAddon: typeof DaemonSerializeAddon }
export default serialize
