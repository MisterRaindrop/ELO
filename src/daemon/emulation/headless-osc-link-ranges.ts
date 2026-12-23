/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/emulation/headless-osc-link-ranges.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import type { IBuffer, IBufferCell, IBufferLine, Terminal } from './xterm'
import {
  isValidTerminalOscLinkRange,
  type TerminalOscLinkRange
} from './terminal-osc-link-ranges'

type ExtendedAttrsLike = {
  urlId: number
  clone: () => ExtendedAttrsLike
}

type MutableCellData = IBufferCell & {
  extended?: ExtendedAttrsLike
  hasExtendedAttrs?: () => number | boolean
  updateExtended?: () => void
}

type InternalBufferLine = {
  length: number
  loadCell: (index: number, cell: MutableCellData) => MutableCellData
  setCell: (index: number, cell: MutableCellData) => void
}

type TerminalWithOscLinks = Terminal & {
  _core?: {
    _oscLinkService?: {
      getLinkData: (linkId: number) => { uri?: string } | undefined
      registerLink?: (data: { id?: string; uri: string }) => number
      addLineToLink?: (linkId: number, y: number) => void
      // An empty private registry rules out live links; fall back to scanning if xterm changes it.
      _dataByLinkId?: { size?: number }
    }
    _bufferService?: {
      buffer?: {
        lines?: {
          length: number
          get: (index: number) => InternalBufferLine | undefined
        }
      }
    }
  }
}

type CellWithOscLink = {
  extended?: { urlId?: number }
  hasExtendedAttrs?: () => number | boolean
}

function hasNoRegisteredOscLinks(service: { _dataByLinkId?: { size?: number } }): boolean {
  return service._dataByLinkId?.size === 0
}

/**
 * Applies restored OSC 8 metadata directly onto headless xterm buffer cells so ANSI
 * serialization, overwrites, scrollback shifts, alternate-buffer switches, and resize
 * reflow all stay consistent with the cell grid.
 */
export function applyRestoredOscLinksToBuffer(
  terminal: Terminal,
  links: readonly TerminalOscLinkRange[] | undefined
): boolean {
  const core = (terminal as TerminalWithOscLinks)._core
  const service = core?._oscLinkService
  const lines = core?._bufferService?.buffer?.lines
  if (!service || typeof service.registerLink !== 'function' || !lines) {
    return false
  }
  const nullCell = terminal.buffer.active.getNullCell() as MutableCellData | undefined
  const emptyExtended = nullCell?.extended
  if (!nullCell || !emptyExtended || typeof emptyExtended.clone !== 'function') {
    return false
  }
  if (!links || links.length === 0) {
    return true
  }

  const ordered = links
    .filter((entry) => isValidTerminalOscLinkRange(entry) && entry.startCol < entry.endCol)
    .sort((left, right) => left.row - right.row || left.startCol - right.startCol)

  const scratchCell = terminal.buffer.active.getNullCell() as MutableCellData
  let previousApplied: { row: number; endCol: number; uri: string; linkId: number } | undefined

  for (const link of ordered) {
    if (link.row < 0 || link.row >= lines.length) {
      continue
    }
    const line = lines.get(link.row)
    if (!line || typeof line.loadCell !== 'function' || typeof line.setCell !== 'function') {
      continue
    }
    const lineCols = Math.min(terminal.cols, line.length)
    const startCol = Math.max(0, Math.min(lineCols, link.startCol))
    const endCol = Math.max(0, Math.min(lineCols, link.endCol))
    if (startCol >= endCol) {
      continue
    }

    // Skip ranges whose cells already carry live ANSI OSC 8 metadata.
    let needsApply = false
    for (let col = startCol; col < endCol; col += 1) {
      line.loadCell(col, scratchCell)
      if (!(scratchCell.hasExtendedAttrs?.() && scratchCell.extended?.urlId)) {
        needsApply = true
        break
      }
    }
    if (!needsApply) {
      continue
    }

    const canReusePrevious = Boolean(
      previousApplied &&
      previousApplied.row + 1 === link.row &&
      previousApplied.endCol === terminal.cols &&
      startCol === 0 &&
      previousApplied.uri === link.uri
    )
    const linkId = canReusePrevious
      ? previousApplied!.linkId
      : service.registerLink({ uri: link.uri })
    service.addLineToLink?.(linkId, link.row)

    for (let col = startCol; col < endCol; col += 1) {
      line.loadCell(col, scratchCell)
      if (scratchCell.hasExtendedAttrs?.() && scratchCell.extended?.urlId) {
        continue
      }
      scratchCell.extended =
        scratchCell.hasExtendedAttrs?.() && scratchCell.extended
          ? scratchCell.extended.clone()
          : emptyExtended.clone()
      scratchCell.extended.urlId = linkId
      scratchCell.updateExtended?.()
      line.setCell(col, scratchCell)
    }

    previousApplied = { row: link.row, endCol, uri: link.uri, linkId }
  }

  return true
}

export function collectHeadlessOscLinkRanges(
  terminal: Terminal,
  scrollbackRows: number | undefined,
  restoredLinks: TerminalOscLinkRange[] = []
): TerminalOscLinkRange[] {
  const buffer = terminal.buffer.active
  const startRow =
    scrollbackRows === undefined ? 0 : Math.max(0, buffer.length - terminal.rows - scrollbackRows)
  return collectOscLinkRangesInRows(terminal, buffer, startRow, buffer.length, restoredLinks)
}

/** Read normal-buffer rows [0, endRow), even while the alternate buffer is active. */
export function collectNormalBufferOscLinkRanges(
  terminal: Terminal,
  endRow: number
): TerminalOscLinkRange[] {
  const buffer = terminal.buffer.normal
  return collectOscLinkRangesInRows(terminal, buffer, 0, Math.min(endRow, buffer.length), [])
}

function collectOscLinkRangesInRows(
  terminal: Terminal,
  buffer: IBuffer,
  startRow: number,
  endRow: number,
  restoredLinks: TerminalOscLinkRange[]
): TerminalOscLinkRange[] {
  // Headless xterm exposes OSC 8 metadata only through this private service.
  const service = (terminal as TerminalWithOscLinks)._core?._oscLinkService
  if (!service) {
    return []
  }
  // Skip the per-cell walk only if neither xterm nor restored metadata holds links.
  if (hasNoRegisteredOscLinks(service) && restoredLinks.length === 0) {
    return []
  }
  const ranges: TerminalOscLinkRange[] = []
  // Reuse a cell to avoid allocating for every scrollback position.
  const scratchCell = buffer.getNullCell()
  for (let row = startRow; row < endRow; row += 1) {
    const line = buffer.getLine(row)
    if (!line) {
      continue
    }
    const lineLength = Math.min(terminal.cols, line.length)
    let currentUrlId = 0
    let currentStart = -1
    for (let col = 0; col <= lineLength; col += 1) {
      const urlId = col < lineLength ? getOscLinkIdAtCell(line, col, scratchCell) : 0
      if (urlId === currentUrlId) {
        continue
      }
      if (currentUrlId && currentStart >= 0) {
        const uri = service.getLinkData(currentUrlId)?.uri
        if (uri) {
          ranges.push({ row: row - startRow, startCol: currentStart, endCol: col, uri })
        }
      }
      currentUrlId = urlId
      currentStart = urlId ? col : -1
    }
  }
  for (const link of restoredLinks) {
    if (!isValidTerminalOscLinkRange(link) || link.row < startRow || link.row >= endRow) {
      continue
    }
    const startCol = Math.max(0, Math.min(terminal.cols, link.startCol))
    const endCol = Math.max(0, Math.min(terminal.cols, link.endCol))
    if (startCol >= endCol) {
      continue
    }
    const relativeRow = link.row - startRow
    const overlapsLive = ranges.some(
      (existing) =>
        existing.row === relativeRow && existing.startCol < endCol && startCol < existing.endCol
    )
    if (overlapsLive) {
      continue
    }
    ranges.push({
      row: relativeRow,
      startCol,
      endCol,
      uri: link.uri
    })
  }
  return dedupeOscLinkRanges(ranges)
}

function dedupeOscLinkRanges(ranges: TerminalOscLinkRange[]): TerminalOscLinkRange[] {
  const seen = new Set<string>()
  return ranges.filter((range) => {
    const key = `${range.row}:${range.startCol}:${range.endCol}:${range.uri}`
    if (seen.has(key)) {
      return false
    }
    seen.add(key)
    return true
  })
}

function getOscLinkIdAtCell(line: IBufferLine, col: number, scratchCell: IBufferCell): number {
  const cell = line.getCell(col, scratchCell) as (IBufferCell & CellWithOscLink) | undefined
  return cell?.hasExtendedAttrs?.() && cell.extended?.urlId ? cell.extended.urlId : 0
}
