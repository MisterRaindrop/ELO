/*
 * From Orca (https://github.com/stablyai/orca) 0f25432f, src/main/daemon/emulation/osc7-file-uri.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */
// Moshi: the WSL translation is dropped; escapeLiteralPercent and hasNulCharacter are inlined from
// Orca's src/shared/terminal/output/osc7-path-text.ts.

/** A `%` not followed by two hex digits is a literal `%` (nushell sends folder names unencoded). */
function escapeLiteralPercent(text: string): string {
  return text.replace(/%(?![0-9A-Fa-f]{2})/g, '%25')
}

/** No path can contain NUL; refusing keeps the last good folder. */
function hasNulCharacter(path: string): boolean {
  return path.includes('\0')
}

export type ParsedFileUriPath = {
  path: string
  hostname: string
}

export type ParseFileUriPathOptions = {
  pathFlavor?: 'posix' | 'win32'
  remotePosixAuthority?: boolean
}

export function parseFileUriPath(
  uri: string,
  options: ParseFileUriPathOptions = {}
): string | null {
  return parseFileUriPathParts(uri, options)?.path ?? null
}

const FILE_URI_AUTHORITY = /^file:\/\/[^/]*/i

// oxlint-disable-next-line no-control-regex -- a URL parser strips or trims raw C0 bytes, so they are encoded.
const RAW_C0_OR_SPACE = /[\u0000-\u0020]/g

/**
 * Some shells (nushell) send `#`, `?`, a lone `%`, spaces and control bytes raw in the path. A URL
 * parser would cut the path at `#`/`?`, reject the `%`, and strip or trim the rest, naming another
 * folder. A properly encoded URI from a sender that never sends a query or fragment has none of
 * them there, so its result is unchanged. A raw `%41` stays ambiguous and decodes to `A`.
 */
function encodeRawPathDelimiters(uri: string): string {
  const authority = FILE_URI_AUTHORITY.exec(uri)
  if (!authority) {
    return uri
  }
  const path = escapeLiteralPercent(uri.slice(authority[0].length))
    .replace(/#/g, '%23')
    .replace(/\?/g, '%3F')
    .replace(
      RAW_C0_OR_SPACE,
      (char) => `%${char.charCodeAt(0).toString(16).padStart(2, '0').toUpperCase()}`
    )
  return authority[0] + path
}

export function parseFileUriPathParts(
  uri: string,
  options: ParseFileUriPathOptions = {}
): ParsedFileUriPath | null {
  try {
    const pathFlavor = options.pathFlavor ?? (process.platform === 'win32' ? 'win32' : 'posix')
    // Some Windows shells send native separators before URI escaping. Normalize before
    // splitting authority and path so raw delimiters in the Windows path are escaped.
    const input = pathFlavor === 'win32' ? uri.replace(/\\/g, '/') : uri
    const url = new URL(encodeRawPathDelimiters(input))
    if (url.protocol !== 'file:') {
      return null
    }

    const decodedPath = decodeURIComponent(url.pathname)
    if (hasNulCharacter(decodedPath)) {
      return null
    }
    const hostname = url.hostname.toLowerCase()
    if (pathFlavor !== 'win32') {
      return { path: decodedPath, hostname }
    }

    if (/^\/[A-Za-z]:(?:[/\\]|$)/.test(decodedPath)) {
      const path = decodedPath.length === 3 ? `${decodedPath.slice(1)}\\` : decodedPath.slice(1).replace(/\//g, '\\')
      return { path, hostname }
    }
    // Local and remote-POSIX authorities keep POSIX paths; other nonlocal Windows authorities become UNC.
    if (hostname && hostname !== 'localhost' && !options.remotePosixAuthority) {
      return { path: `\\\\${url.hostname}${decodedPath.replace(/\//g, '\\')}`, hostname }
    }
    return { path: decodedPath, hostname }
  } catch {
    return null
  }
}
