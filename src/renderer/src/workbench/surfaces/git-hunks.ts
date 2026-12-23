import { buildDiffHunks } from "./MonacoInlineAiBox";

/** Build one contextual Git patch between two snapshots for a specific hunk near `cursor`. */
export function buildContextualHunkPatch(
  relativePath: string,
  fromText: string,
  toText: string,
  cursor: number,
  flags: { isNew?: boolean; isDeleted?: boolean } = {},
): string | null {
  if (!relativePath) return null;
  const lines = (text: string) => text.match(/[^\n]*\n|[^\n]+$/gu) ?? [];
  const original = lines(fromText);
  const modified = lines(toText);
  // Encode physical lines to distinguish CRLF, LF and a missing final newline.
  // The shared sentinel represents an empty side without a fictitious empty line.
  const encode = (values: string[]) => [...values.map(value => JSON.stringify(value)), "end"].join("\n");
  let delta = 0;
  const hunks = buildDiffHunks(encode(original), encode(modified)).map(hunk => {
    const nextStart = hunk.start + delta;
    delta += hunk.added.length - hunk.removed.length;
    return { start: hunk.start, nextStart, removed: hunk.removed.length, added: hunk.added.length };
  });
  if (!hunks.length) return null;
  const distance = (h: typeof hunks[number]) => Math.max(h.nextStart + 1 - cursor, cursor - h.nextStart - Math.max(1, h.added), 0);
  const nearest = hunks.reduce((best, hunk) => distance(hunk) < distance(best) ? hunk : best);
  const index = hunks.indexOf(nearest);
  const previous = hunks[index - 1];
  const leading = Math.min(3, nearest.start - (previous ? previous.start + previous.removed : 0));
  const oldEnd = nearest.start + nearest.removed;
  const trailing = Math.min(3, (hunks[index + 1]?.start ?? original.length) - oldEnd);
  const span = (start: number, length: number) => (start + (length ? 1 : 0)) + "," + length;
  const oldSpan = span(nearest.start - leading, leading + nearest.removed + trailing);
  const newSpan = span(nearest.nextStart - leading, leading + nearest.added + trailing);
  const quotePath = (value: string) => '"' + Array.from(new TextEncoder().encode(value), byte => {
    const char = String.fromCharCode(byte);
    if (char === '"' || char === "\\") return "\\" + char;
    return byte >= 32 && byte < 127 ? char : "\\" + byte.toString(8).padStart(3, "0");
  }).join("") + '"';
  const body = (prefix: string, values: string[]) => values.map(value => prefix + value +
    (value.endsWith("\n") ? "" : "\n\\ No newline at end of file\n")).join("");
  return "--- " + (flags.isNew ? "/dev/null" : quotePath("a/" + relativePath)) + "\n+++ " +
    (flags.isDeleted ? "/dev/null" : quotePath("b/" + relativePath)) + "\n@@ -" + oldSpan + " +" + newSpan + " @@\n" +
    body(" ", original.slice(nearest.start - leading, nearest.start)) +
    body("-", original.slice(nearest.start, oldEnd)) +
    body("+", modified.slice(nearest.nextStart, nearest.nextStart + nearest.added)) +
    body(" ", original.slice(oldEnd, oldEnd + trailing));
}

/** Map a working-tree cursor into the index before choosing a staged hunk. */
export function originalLineForModifiedLine(original: string, modified: string, line: number): number {
  let shift = 0;
  const target = Math.max(0, line - 1);
  for (const hunk of buildDiffHunks(original.replace(/\r\n/gu, "\n"), modified.replace(/\r\n/gu, "\n"))) {
    const start = hunk.start + shift;
    if (target < start) break;
    if (target < start + hunk.added.length) return hunk.start + 1;
    shift += hunk.added.length - hunk.removed.length;
  }
  return Math.max(1, line - shift);
}
