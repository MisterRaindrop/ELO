/*
 * Paste framing adapted from Orca (https://github.com/stablyai/orca),
 * src/shared/terminal/input/terminal-bracketed-paste-text.ts.
 * Copyright (c) 2026 Lovecast Inc. Licensed under the MIT License; see THIRD_PARTY_NOTICES.md.
 */

const ESCAPE = "\u001b";
export const bracketedPasteStart = `${ESCAPE}[200~`;
export const bracketedPasteEnd = `${ESCAPE}[201~`;
/** Larger pastes are refused: the PTY and the program behind it would take minutes to swallow them. */
export const maxPasteBytes = 16 * 1024 * 1024;

/**
 * Embedded ESC becomes a printable ␛ (U+241B): pasted text carrying `ESC[201~` would otherwise
 * close the bracketed paste early, and the program would run what follows as typed keys.
 */
export function sanitizeBracketedPasteText(text: string): string {
  return text.includes(ESCAPE) ? text.replaceAll(ESCAPE, "\u241b") : text;
}

/** What a terminal sends for pasted text: CR line ends as xterm does, framed when the program asked for it. */
export function terminalPasteData(text: string, bracketedPasteMode: boolean): string {
  const lines = text.replace(/\r?\n/gu, "\r");
  // Without bracketed paste nothing frames the text, so ESC is taken out all the same: a pasted
  // escape sequence would otherwise drive the program as if typed.
  const safe = sanitizeBracketedPasteText(lines);
  return bracketedPasteMode ? `${bracketedPasteStart}${safe}${bracketedPasteEnd}` : safe;
}

export function pasteTooLarge(text: string): boolean {
  // UTF-16 length bounds UTF-8 bytes from below by at most 3x; count exactly only near the limit.
  if (text.length * 3 <= maxPasteBytes) return false;
  return new TextEncoder().encode(text).byteLength > maxPasteBytes;
}

/**
 * A file path as a shell word for pasting: as it is when it holds only safe characters (a remote
 * upload's `/tmp/image-….png`), else with each space and shell character backslash-escaped, the
 * way macOS Terminal pastes a dropped file, which Claude Code and Codex read back as the path.
 */
export function shellEscapePath(path: string): string {
  return path.replace(/[^\p{L}\p{N}\p{M}_./:@%+,=-]/gu, (character) => `\\${character}`);
}
