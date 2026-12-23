/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/links/terminal-osc-link-ranges.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
export type TerminalOscLinkRange = {
  row: number
  startCol: number
  endCol: number
  uri: string
}

export function isValidTerminalOscLinkRange(value: unknown): value is TerminalOscLinkRange {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  const entry = value as Partial<TerminalOscLinkRange>
  return (
    Number.isSafeInteger(entry.row) &&
    (entry.row as number) >= 0 &&
    Number.isSafeInteger(entry.startCol) &&
    (entry.startCol as number) >= 0 &&
    Number.isSafeInteger(entry.endCol) &&
    (entry.endCol as number) >= (entry.startCol as number) &&
    typeof entry.uri === 'string' &&
    entry.uri.length > 0
  )
}

export function isTerminalOscLinkRanges(value: unknown): value is TerminalOscLinkRange[] {
  return Array.isArray(value) && value.every(isValidTerminalOscLinkRange)
}
