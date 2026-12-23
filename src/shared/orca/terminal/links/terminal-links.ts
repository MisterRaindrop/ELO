/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/links/terminal-links.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { normalizeAbsolutePath } from '../../file-links/file-link-path-normalization'
import {
  parseExplicitFileLinkTarget,
  resolveExplicitFileLinkTarget
} from '../../file-links/explicit-file-link-target'
import { detectBareFilenameLinks } from './terminal-bare-file-link-detection'
import {
  hasPathSeparator,
  mergeTerminalFileLinkRanges,
  toParsedTerminalFileLink,
  trimTerminalPathBoundaryPunctuation,
  type DetectedTerminalFileLinkRange
} from './terminal-file-link-detection-ranges'
import { growSpacedPathRanges } from './terminal-spaced-path-candidates'
import { detectTerminalFileUriLinks } from './terminal-file-uri-link'
import { detectTerminalMarkdownFileLinks } from './terminal-markdown-file-links'

export type ParsedTerminalFileLink = {
  pathText: string
  line: number | null
  column: number | null
  startIndex: number
  endIndex: number
  displayText: string
}

export type ResolvedTerminalFileLink = Pick<ParsedTerminalFileLink, 'line' | 'column'> & {
  absolutePath: string
}

// Ported from VSCode's terminal link detectors (MIT): local paths from
// `terminalLocalLinkDetector.ts`, bare words from `terminalWordLinkDetector.ts`.
// Two passes match VSCode's split: separator paths, plus conservative bare
// filename tokens that only become links if they resolve against the cwd.

// Match separator paths with optional :line:col or #L...; preserve route punctuation (app/(shop)/[id]), Japanese middle dots and tildes without swallowing prose.
const LOCAL_PATH_REGEX =
  /(?:~[\\/]|[\\/]|\.{1,2}[\\/]|(?<![A-Za-z0-9_])[A-Za-z]:[\\/]|[\p{L}\p{N}\p{M}._-]+[\\/])[\p{L}\p{N}\p{M}._~\-/%+@\\()[\]\u30FB\uFF65\u301C\uFF5E]*(?::\d+(?::\d+)?)?(?:#[Ll](?:ine-?)?\d+(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?)?/gu

const TRAILING_CJK_PROSE_AFTER_PATH =
  /^(.+[\\/][^\\/]*(?:\.(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{1,16}|:\d+(?::\d+)?|#[Ll](?:ine-?)?\d+(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?))([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)$/u

const QUOTED_PATH_REGEX = /(["'])([^"'\r\n]{2,512})\1/gu
const SHELL_ESCAPED_PATH_REGEX =
  /(?:~\/|\/|\.{1,2}\/|[\p{L}\p{N}\p{M}._-]+\/)(?:[^\s"'<>|`()[\]{}\\\u3000。，、；：！？（）【】《》「」『』“”‘’〈〉〔〕]|\\ )+/gu

const URI_TOKEN_CHAR_PATTERN =
  /^[^\s"'<>|`()[\]{}\u3000。，、；：！？（）【】《》「」『』“”‘’〈〉〔〕]$/u

function getImmediateUriTokenPrefix(lineText: string, endIndex: number): string {
  let start = endIndex
  while (start > 0 && URI_TOKEN_CHAR_PATTERN.test(lineText[start - 1])) {
    start -= 1
  }
  return lineText.slice(start, endIndex)
}

function isInsideUriScheme(lineText: string, range: DetectedTerminalFileLinkRange): boolean {
  const prefix = getImmediateUriTokenPrefix(lineText, range.startIndex)
  // Why: local-path matching can start at `//host/path`, inside query params (`?f=src/a.ts`), or after `file:`.
  return (
    range.text.includes('://') ||
    /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(prefix) ||
    (/^file:$/i.test(prefix) && range.text.startsWith('/')) ||
    (/[A-Za-z][A-Za-z0-9+.-]*:(?:\/\/)?$/.test(prefix) &&
      (prefix.endsWith('://') || range.text.startsWith('//')))
  )
}

/** Separator paths plus their spaced extensions, ported from VS Code TerminalLocalLinkDetector. */
function detectLocalPathLinks(lineText: string): {
  paths: ParsedTerminalFileLink[]
  spacedPaths: ParsedTerminalFileLink[]
} {
  const paths: ParsedTerminalFileLink[] = []
  const spacedPaths: ParsedTerminalFileLink[] = []
  if (!hasPathSeparator(lineText)) {
    return { paths, spacedPaths }
  }
  let grownWordEndIndex = 0
  for (const match of lineText.matchAll(LOCAL_PATH_REGEX)) {
    const rawStart = match.index ?? 0
    // Han prose often directly precedes an ASCII relative path. Explicit roots and
    // entirely Unicode directory names still retain their original spelling.
    const leadingProse = /^[\p{Script=Han}]+(?=[A-Za-z0-9._-]+[\\/])/u.exec(match[0])?.[0] ?? ''
    const afterLeading = match[0].slice(leadingProse.length)
    const trailingMatch = TRAILING_CJK_PROSE_AFTER_PATH.exec(afterLeading)
    const trailingProseLength = trailingMatch ? trailingMatch[2].length : 0
    const coreText = trailingProseLength > 0 ? afterLeading.slice(0, -trailingProseLength) : afterLeading
    const range = trimTerminalPathBoundaryPunctuation(coreText, rawStart + leadingProse.length)
    if (leadingProse || trailingProseLength > 0) {
      const original = trimTerminalPathBoundaryPunctuation(match[0], rawStart)
      const guess = original && !isInsideUriScheme(lineText, original) ? toParsedTerminalFileLink(original) : null
      if (guess) spacedPaths.push(guess)
    }
    if (!range || !hasPathSeparator(range.text) || isInsideUriScheme(lineText, range)) {
      continue
    }
    const link = toParsedTerminalFileLink(range)
    if (link) {
      paths.push(link)
    }
    // Why: a path inside an earlier path's word (`a!b/c`) shares its growth; regrowing would rescan the word.
    if (rawStart < grownWordEndIndex || trailingProseLength > 0) {
      continue
    }
    const grown = growSpacedPathRanges(lineText, range, rawStart + match[0].length)
    grownWordEndIndex = grown.wordEndIndex
    for (const spacedRange of grown.ranges) {
      const spacedLink = toParsedTerminalFileLink(spacedRange)
      if (spacedLink) {
        spacedPaths.push(spacedLink)
      }
    }
  }

  // Quoted paths containing spaces (e.g. `"My Folder/foo.ts"`) become host-verified guesses.
  if (lineText.includes('"') || lineText.includes("'")) {
    for (const match of lineText.matchAll(QUOTED_PATH_REGEX)) {
      const inner = match[2]
      if (!inner || !inner.includes(' ') || !hasPathSeparator(inner) || inner.includes('://')) {
        continue
      }
      const innerStart = (match.index ?? 0) + 1
      const parsed = parseExplicitFileLinkTarget(inner)
      if (parsed) {
        spacedPaths.push({
          pathText: parsed.pathText,
          line: parsed.line,
          column: parsed.column,
          startIndex: innerStart,
          endIndex: innerStart + inner.length,
          displayText: inner
        })
      }
    }
  }

  // Shell-escaped space paths (e.g. `/tmp/with\ space/a.ts`) become host-verified guesses with unescaped pathText.
  if (lineText.includes('\\ ')) {
    for (const match of lineText.matchAll(SHELL_ESCAPED_PATH_REGEX)) {
      const raw = match[0]
      if (!raw.includes('\\ ')) {
        continue
      }
      const rawStart = match.index ?? 0
      const trimmed = trimTerminalPathBoundaryPunctuation(raw, rawStart)
      if (!trimmed || !trimmed.text.includes('\\ ') || isInsideUriScheme(lineText, trimmed)) {
        continue
      }
      const unescaped = trimmed.text.replace(/\\ /g, ' ')
      const parsed = parseExplicitFileLinkTarget(unescaped)
      if (parsed) {
        spacedPaths.push({
          pathText: parsed.pathText,
          line: parsed.line,
          column: parsed.column,
          startIndex: trimmed.startIndex,
          endIndex: trimmed.endIndex,
          displayText: trimmed.text
        })
      }
    }
  }

  return { paths, spacedPaths }
}

export type TerminalFileLinkReadings = {
  /** Paths as written: markdown destinations, file URIs, unspaced paths, bare filenames. */
  links: ParsedTerminalFileLink[]
  /** A path continued across the following words; act on one only after the host finds it exists. */
  guesses: ParsedTerminalFileLink[]
}

export function extractTerminalFileLinkReadings(lineText: string): TerminalFileLinkReadings {
  const markdown = detectTerminalMarkdownFileLinks(lineText)
  const uriLinks = detectTerminalFileUriLinks(markdown.remainingText)
  const { paths, spacedPaths } = detectLocalPathLinks(markdown.remainingText)
  const claimingLinks = [...markdown.links, ...uriLinks, ...paths]
  const claimed = mergeTerminalFileLinkRanges(
    claimingLinks.map(({ startIndex, endIndex }): [number, number] => [startIndex, endIndex])
  )
  return {
    links: [...claimingLinks, ...detectBareFilenameLinks(markdown.remainingText, claimed)].sort(
      byStart
    ),
    guesses: spacedPaths
  }
}

export function extractTerminalFileLinks(lineText: string): ParsedTerminalFileLink[] {
  return extractTerminalFileLinkReadings(lineText).links
}

function byStart(a: ParsedTerminalFileLink, b: ParsedTerminalFileLink): number {
  return a.startIndex - b.startIndex || b.endIndex - a.endIndex
}

export function resolveTerminalFileLink(
  parsed: ParsedTerminalFileLink,
  cwd: string,
  homePath?: string | null
): ResolvedTerminalFileLink | null {
  return resolveExplicitFileLinkTarget(parsed, cwd, homePath)
}

export function isPathInsideWorktree(filePath: string, worktreePath: string): boolean {
  const normalizedFile = normalizeAbsolutePath(filePath)
  const normalizedWorktree = normalizeAbsolutePath(worktreePath)
  if (
    !normalizedFile ||
    !normalizedWorktree ||
    normalizedFile.rootKind !== normalizedWorktree.rootKind
  ) {
    return false
  }
  if (normalizedFile.comparisonKey === normalizedWorktree.comparisonKey) {
    return true
  }
  return normalizedFile.comparisonKey.startsWith(`${normalizedWorktree.comparisonKey}/`)
}

export function toWorktreeRelativePath(filePath: string, worktreePath: string): string | null {
  const normalizedFile = normalizeAbsolutePath(filePath)
  const normalizedWorktree = normalizeAbsolutePath(worktreePath)
  if (
    !normalizedFile ||
    !normalizedWorktree ||
    normalizedFile.rootKind !== normalizedWorktree.rootKind
  ) {
    return null
  }
  if (normalizedFile.comparisonKey === normalizedWorktree.comparisonKey) {
    return ''
  }
  if (!normalizedFile.comparisonKey.startsWith(`${normalizedWorktree.comparisonKey}/`)) {
    return null
  }
  return normalizedFile.normalized.slice(normalizedWorktree.normalized.length + 1)
}
