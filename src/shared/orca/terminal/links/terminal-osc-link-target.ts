/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/shared/terminal/links/terminal-osc-link-target.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
import { isWindowsAbsolutePathLike } from '../../file-access/cross-platform-path'
import {
  resolveTerminalFileUrlTarget,
  type TerminalFileUrlTarget
} from './terminal-file-url-target'
import { toParsedTerminalFileLink } from './terminal-file-link-detection-ranges'
import type { ParsedTerminalFileLink } from './terminal-links'

export type TerminalOscLinkTarget =
  | { kind: 'url'; url: string }
  | { kind: 'file-url'; target: TerminalFileUrlTarget }
  | { kind: 'path'; link: ParsedTerminalFileLink }

export type TerminalOscLinkTargetOptions = {
  /** URL parsing reads a drive letter as a scheme, so Windows hosts try the path reading first. */
  windowsPathsFirst: boolean
  allowUncHost: boolean
}

const UNSUPPORTED_NON_HIERARCHICAL_SCHEME =
  /^(?:mailto|tel|sms|geo|javascript|vbscript|data|blob|about|urn|magnet|news|irc):/i

/** What an OSC 8 hyperlink's URI points at; callers resolve paths against their own cwd. */
export function classifyTerminalOscLinkTarget(
  rawText: string,
  options: TerminalOscLinkTargetOptions
): TerminalOscLinkTarget | null {
  // Why: a hyperlink names its whole target, so the path is taken as written, never detected in it.
  const pathTarget = (): TerminalOscLinkTarget | null => {
    const link = rawText.includes('://')
      ? null
      : toParsedTerminalFileLink({ text: rawText, startIndex: 0, endIndex: rawText.length })
    return link ? { kind: 'path', link } : null
  }
  const windowsPath =
    options.windowsPathsFirst && isWindowsAbsolutePathLike(rawText) ? pathTarget() : null
  if (windowsPath) {
    return windowsPath
  }
  if (/^file:/i.test(rawText) || rawText.includes('://')) {
    let parsed: URL
    try {
      parsed = new URL(rawText)
    } catch {
      return null
    }
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return { kind: 'url', url: parsed.toString() }
    }
    if (parsed.protocol === 'file:') {
      const target = resolveTerminalFileUrlTarget(parsed, { allowUncHost: options.allowUncHost })
      return target ? { kind: 'file-url', target } : null
    }
    return null
  }
  if (UNSUPPORTED_NON_HIERARCHICAL_SCHEME.test(rawText)) {
    return null
  }
  return pathTarget()
}
