/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/links/terminal-file-url-target.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { parseFileLinkLineHash } from '../../file-links/file-link-location'
import { fileUriToFilesystemPath } from '../../file-links/file-uri-path'

export type TerminalFileUrlTarget = {
  filePath: string
  line: number | null
  column: number | null
}

export type TerminalFileUrlTargetOptions = {
  allowUncHost?: boolean
}

function parseRawPathnameTrailingLineTarget(pathname: string): {
  pathname: string
  line: number
  column: number | null
} | null {
  // Parse literal `:line(:col)` before percent-decoding so `%3A42` stays part of the filename.
  const match = /^(.*?)(?::(\d+))(?::(\d+))?$/.exec(pathname)
  if (!match || !match[1] || match[1].endsWith('/') || match[1].endsWith('\\')) {
    return null
  }
  const line = Number.parseInt(match[2], 10)
  const column = match[3] ? Number.parseInt(match[3], 10) : null
  if (line < 1 || (column !== null && column < 1)) {
    return null
  }
  return {
    pathname: match[1],
    line,
    column
  }
}

export function resolveTerminalFileUrlTarget(
  parsed: URL,
  options: TerminalFileUrlTargetOptions = {}
): TerminalFileUrlTarget | null {
  if (parsed.protocol !== 'file:') {
    return null
  }
  if (parsed.hostname && parsed.hostname !== 'localhost' && !options.allowUncHost) {
    return null
  }

  const rawTrailing = parseRawPathnameTrailingLineTarget(parsed.pathname)
  let pathUrl = parsed
  if (rawTrailing) {
    pathUrl = new URL(parsed.toString())
    pathUrl.pathname = rawTrailing.pathname
  }

  const filePath = fileUriToFilesystemPath(pathUrl)
  if (!filePath) {
    return null
  }

  const hashTarget = parseFileLinkLineHash(parsed.hash)
  if (hashTarget) {
    return { filePath, line: hashTarget.line, column: hashTarget.column }
  }

  if (rawTrailing) {
    return { filePath, line: rawTrailing.line, column: rawTrailing.column }
  }

  return { filePath, line: null, column: null }
}
