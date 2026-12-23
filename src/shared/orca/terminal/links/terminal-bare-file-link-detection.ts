/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/links/terminal-bare-file-link-detection.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import {
  detectTerminalFileLinkRanges,
  terminalFileLinkRangesOverlap,
  toParsedTerminalFileLink
} from './terminal-file-link-detection-ranges'
import type { ParsedTerminalFileLink } from './terminal-links'

// Match VS Code separators except colon, which belongs to the existing line/column suffix parser,
// plus CJK sentence/bracket punctuation so prose like `查看README.md。` separates cleanly.
const WORD_TOKEN_REGEX =
  /[^\s()[\]{}'",;<>|`\u3000。，、；：！？（）【】《》「」『』“”‘’〈〉〔〕]+/g

const EXTENSIONLESS_FILENAMES = new Set([
  'Makefile',
  'Dockerfile',
  'Rakefile',
  'Gemfile',
  'Procfile',
  'Taskfile',
  'Justfile',
  'Brewfile',
  'Containerfile',
  'Jenkinsfile',
  'Vagrantfile',
  'Caddyfile',
  'Tiltfile',
  'Earthfile',
  'Snakefile',
  'Fastfile',
  'Podfile',
  'Cartfile',
  'LICENSE',
  'README',
  'CHANGELOG',
  'AUTHORS',
  'NOTICE',
  'CONTRIBUTING',
  'CODEOWNERS',
  'OWNERS',
  'BUILD',
  'WORKSPACE'
])

const ASCII_BARE_FILENAME_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/
const DOTFILE_PATTERN = /^\.[A-Za-z_][A-Za-z0-9._+-]*$/
const UNICODE_BARE_FILENAME_WITH_EXT_PATTERN =
  /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}._+-]*\.(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{1,16}$/u
const LEADING_CJK_BEFORE_ASCII_FILENAME =
  /^([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)(?=[A-Za-z0-9_][A-Za-z0-9._+-]*\.[A-Za-z0-9_+-]|(?:Makefile|Dockerfile|Rakefile|Gemfile|Procfile|Taskfile|Justfile|Brewfile|Containerfile|Jenkinsfile|Vagrantfile|Caddyfile|Tiltfile|LICENSE|README|CHANGELOG|AUTHORS|NOTICE|CONTRIBUTING|CODEOWNERS)\b)/u
const TRAILING_CJK_AFTER_ASCII_FILENAME =
  /^([A-Za-z0-9._+-]+(?:\.(?=[A-Za-z0-9_+-]*[A-Za-z])[A-Za-z0-9_+-]{1,16}|:\d+(?::\d+)?|#[Ll](?:ine-?)?\d+(?:[Cc]\d+)?(?:-[Ll]?\d+(?:[Cc]\d+)?)?))([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)$/u
const MAX_BARE_FILENAME_TOKEN_LENGTH = 120

function looksLikeFilename(token: string): boolean {
  if (token.length < 2 || token.length > 100) {
    return false
  }
  if (/^\d+$/.test(token) || /^\.+$/.test(token)) {
    return false
  }
  if (DOTFILE_PATTERN.test(token)) {
    return true
  }
  if (ASCII_BARE_FILENAME_PATTERN.test(token)) {
    if (token.includes('.')) {
      return true
    }
    return EXTENSIONLESS_FILENAMES.has(token)
  }
  return UNICODE_BARE_FILENAME_WITH_EXT_PATTERN.test(token)
}

// Reject obvious prose before filesystem probes while retaining common extensionless project filenames.
export function detectBareFilenameLinks(
  lineText: string,
  claimedRanges: readonly [number, number][]
): ParsedTerminalFileLink[] {
  const links: ParsedTerminalFileLink[] = []
  for (const rawRange of detectTerminalFileLinkRanges(lineText, WORD_TOKEN_REGEX)) {
    let range = rawRange
    const leadingCjk = LEADING_CJK_BEFORE_ASCII_FILENAME.exec(range.text)?.[1] ?? ''
    if (leadingCjk) {
      range = {
        text: range.text.slice(leadingCjk.length),
        startIndex: range.startIndex + leadingCjk.length,
        endIndex: range.endIndex
      }
    }
    const trailingCjk = TRAILING_CJK_AFTER_ASCII_FILENAME.exec(range.text)?.[2] ?? ''
    if (trailingCjk) {
      range = {
        text: range.text.slice(0, range.text.length - trailingCjk.length),
        startIndex: range.startIndex,
        endIndex: range.endIndex - trailingCjk.length
      }
    }
    if (terminalFileLinkRangesOverlap(range, claimedRanges)) {
      continue
    }
    // Bound bare-file candidates before parsing; unbroken terminal blobs must not block hover interaction.
    if (range.text.length > MAX_BARE_FILENAME_TOKEN_LENGTH) {
      continue
    }
    const link = toParsedTerminalFileLink(range)
    if (!link || !looksLikeFilename(link.pathText)) {
      continue
    }
    links.push(link)
  }
  return links
}
