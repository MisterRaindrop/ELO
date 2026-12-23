/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/protocol/terminal-snapshot.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { TerminalOscLinkRange } from '../emulation/terminal-osc-link-ranges'
import type { TerminalModes } from './terminal-modes'

export type TerminalSnapshot = {
  snapshotAnsi: string
  /** Parser tail is already counted by the snapshot sequence and must restore last. */
  pendingEscapeTailAnsi?: string
  /** Normal buffer captured separately while snapshotAnsi holds an alternate buffer. */
  scrollbackAnsi: string
  oscLinks?: TerminalOscLinkRange[]
  rehydrateSequences: string
  /** The running application is partway through a DEC 2026 frame. */
  synchronizedOutputMode?: boolean
  /** Live modes and cursor state that can be restored without the alt frame. */
  frameRestoreAnsi?: string
  cwd: string | null
  modes: TerminalModes
  cols: number
  rows: number
  scrollbackLines: number
  /** The daemon omitted older rows to fit the control reply. */
  scrollbackTruncated?: boolean
  lastTitle?: string
  /** Optional because persisted snapshots and older v19 daemons lack it. */
  outputSequence?: number
}
