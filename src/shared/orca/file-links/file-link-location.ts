/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/file-links/file-link-location.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
export type ParsedFileLinkLocation = {
  pathText: string
  line: number | null
  column: number | null
}

const LINE_HASH_PATTERN = /^(?:L|line-?)(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i
const TRAILING_LINE_HASH_PATTERN = /^(.*)#((?:L|line-?)\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/i

export function parseFileLinkLineHash(hash: string): { line: number; column: number | null } | null {
  const trimmed = hash.startsWith('#') ? hash.slice(1) : hash
  const match = LINE_HASH_PATTERN.exec(trimmed)
  if (!match) {
    return null
  }
  const line = Number.parseInt(match[1], 10)
  const column = match[2] ? Number.parseInt(match[2], 10) : null
  if (line < 1 || (column !== null && column < 1)) {
    return null
  }
  return { line, column }
}

export function parseFileLinkLocation(value: string): ParsedFileLinkLocation | null {
  let base = value
  let hashLocation: { line: number; column: number | null } | null = null
  const hashMatch = TRAILING_LINE_HASH_PATTERN.exec(value)
  if (hashMatch) {
    hashLocation = parseFileLinkLineHash(hashMatch[2])
    if (!hashLocation) {
      return null
    }
    base = hashMatch[1]
  }

  const match = /^(.*?)(?::(\d+))?(?::(\d+))?$/.exec(base)
  const pathText = match?.[1]
  if (!pathText) {
    return null
  }
  const colonLine = match[2] ? Number.parseInt(match[2], 10) : null
  const colonColumn = match[3] ? Number.parseInt(match[3], 10) : null
  if ((colonLine !== null && colonLine < 1) || (colonColumn !== null && colonColumn < 1)) {
    return null
  }
  const line = hashLocation ? hashLocation.line : colonLine
  const column = hashLocation ? hashLocation.column : colonColumn
  return { pathText, line, column }
}

/** Inverse of `parseFileLinkLocation`: `path`, `path:line`, or `path:line:column`. */
export function formatFileLinkLocation(location: {
  pathText: string
  line: number | null
  column?: number | null
}): string {
  if (location.line === null) {
    return location.pathText
  }
  const column = location.column == null ? '' : `:${location.column}`
  return `${location.pathText}:${location.line}${column}`
}
