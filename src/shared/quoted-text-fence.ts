// Adapted from Orca (https://github.com/stablyai/orca), MIT License, Copyright (c) 2026 Lovecast Inc.
//
// Someone else's text for a Bot (a webhook's body, a PR comment): fenced between markers it cannot
// close, so nothing inside can end the quote early and pose as Moshi's own words.

/** Text between markers it cannot close: the closing marker is one longer than the text's longest run of '>' (at least three). */
export function fenceQuotedText(text: string): string {
  let longest = 0;
  let run = 0;
  for (let index = 0; index < text.length; index += 1) {
    run = text.charCodeAt(index) === 62 ? run + 1 : 0;
    longest = Math.max(longest, run);
  }
  const length = Math.max(3, longest + 1);
  return ["<".repeat(length), text, ">".repeat(length)].join("\n");
}

/** Someone else's words on one line (a name, a subject), unable to end Moshi's line or pose as one. */
export function inlineUntrusted(text: string, max = 200): string {
  return text
    .replace(/[[\]\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, max);
}

/** Cuts text to `max` characters, saying it was cut. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（后面还有 ${text.length - max} 个字符，已截断）`;
}
