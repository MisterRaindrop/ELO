/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/emulation/terminal-snapshot-ansi-buffers.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { TerminalModes } from '../protocol/terminal-modes'
import { splitAtAlternateScreenEntry } from './terminal-alternate-screen-split'

export function splitTerminalSnapshotAnsi(
  snapshotAnsi: string,
  modes: TerminalModes
): { snapshotAnsi: string; scrollbackAnsi: string } {
  const split = modes.alternateScreen ? splitAtAlternateScreenEntry(snapshotAnsi) : null
  if (!split) {
    return { snapshotAnsi, scrollbackAnsi: '' }
  }
  // Keep normal-buffer replay separate; rehydrateSequences owns the alternate-screen transition.
  return { scrollbackAnsi: split.normalAnsi, snapshotAnsi: split.alternateAnsi }
}
