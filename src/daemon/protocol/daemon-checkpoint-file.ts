/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/protocol/daemon-checkpoint-file.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { TerminalOscLinkRange } from '../emulation/terminal-osc-link-ranges'
import type { TerminalModes } from './terminal-modes'

/** Shared checkpoint.json shape; generation pairs it with the matching output.log header. */
export type TerminalCheckpointFile = {
  snapshotAnsi: string
  scrollbackAnsi: string
  oscLinks?: TerminalOscLinkRange[]
  rehydrateSequences: string
  pendingEscapeTailAnsi?: string
  cwd: string | null
  cols: number
  rows: number
  modes: TerminalModes
  scrollbackLines: number
  lastTitle?: string
  /** Matches output.log generation; absent on checkpoints predating incremental logs. */
  generation?: number
  /** Last daemon pending-output batch included in this checkpoint. */
  pendingOutputSeq?: number
  checkpointedAt: string
}
