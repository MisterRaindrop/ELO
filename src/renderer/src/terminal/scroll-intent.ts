import type { IBuffer, Terminal } from "@xterm/xterm";

interface ScrollAnchor {
  fromBottom: number;
  context: { offset: number; text: string }[];
}

export type ScrollIntent = { mode: "follow" } | { mode: "reading"; anchor: ScrollAnchor };

/** RIS discards markers. Take a small text fingerprint before it runs, including context
 * to distinguish a repeated prompt, separator or blank first row. */
export function captureScrollIntent(terminal: Terminal): ScrollIntent {
  const buffer = terminal.buffer.active;
  const top = buffer.viewportY;
  if (buffer.type !== "normal" || top >= buffer.baseY) return { mode: "follow" };
  const context: ScrollAnchor["context"] = [];
  for (const offset of [0, 1, 2, -1, -2]) {
    if (top + offset < 0) continue;
    const text = buffer.getLine(top + offset)?.translateToString(true);
    if (text) context.push({ offset, text });
  }
  return { mode: "reading", anchor: { fromBottom: buffer.baseY - top, context } };
}

/** A warm replay can contain just the last few hundred rows. If the page fell off the top,
 * stay at the oldest retained row. Repeated matches prefer the previous relative position. */
function findAnchor(buffer: IBuffer, { fromBottom, context }: ScrollAnchor): number {
  const expected = Math.max(0, buffer.baseY - fromBottom);
  if (!context.length) return expected;
  const [first, ...around] = context;
  let line = 0, score = 0;
  const match = (top: number): boolean => {
    if (top + first.offset < 0 || buffer.getLine(top + first.offset)?.translateToString(true) !== first.text) return false;
    let matches = 1;
    for (const { offset, text } of around) {
      if (top + offset >= 0 && buffer.getLine(top + offset)?.translateToString(true) === text) matches++;
    }
    if (matches > score) {
      score = matches;
      line = top;
    }
    return matches === context.length;
  };
  // Probe close to the old offset first. A replay with no incoming output should only need
  // the original five rows, regardless of how much scrollback is available.
  for (let distance = 0; distance <= Math.max(expected, buffer.baseY - expected); distance++) {
    if (expected >= distance && match(expected - distance)) break;
    if (distance > 0 && expected + distance <= buffer.baseY && match(expected + distance)) break;
  }
  return line;
}

export function restoreScrollIntent(terminal: Terminal, intent: ScrollIntent): void {
  const buffer = terminal.buffer.active;
  if (intent.mode === "reading" && buffer.type === "normal") {
    terminal.scrollToLine(findAnchor(buffer, intent.anchor));
  } else if (buffer.viewportY !== buffer.baseY) {
    terminal.scrollToBottom();
  }
}
