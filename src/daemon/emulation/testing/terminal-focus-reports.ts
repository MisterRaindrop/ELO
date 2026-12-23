/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/protocol/input-modes/terminal-focus-reports.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
export const TERMINAL_FOCUS_IN_SEQUENCE = '\x1b[I'

export const TERMINAL_FOCUS_OUT_SEQUENCE = '\x1b[O'

export const FOCUS_REPORTING_DISABLE_SEQUENCE = '\x1b[?1004l'
