export interface ReviewDiffLine {
  kind: "add" | "del" | "context" | "hunk" | "meta";
  text: string;
  oldLine?: number;
  newLine?: number;
  noNewline?: boolean;
}
export function parseReviewDiff(source: string, limit = Infinity): ReviewDiffLine[] {
  let oldLine = 0;
  let newLine = 0;
  let oldRemaining = 0;
  let newRemaining = 0;
  const rows: ReviewDiffLine[] = [];
  // Stop at the preview boundary without allocating strings for the rest of a large patch.
  for (let start = 0; start < source.length && rows.length < limit;) {
    const end = source.indexOf("\n", start);
    const text = source.slice(start, end === -1 ? source.length : end);
    start = end === -1 ? source.length : end + 1;
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u.exec(text);
    if (hunk) {
      oldLine = Number(hunk[1]); newLine = Number(hunk[3]);
      oldRemaining = Number(hunk[2] ?? 1); newRemaining = Number(hunk[4] ?? 1);
      rows.push({ kind: "hunk", text });
    } else if (text.startsWith("diff --git ")) {
      oldRemaining = newRemaining = 0;
      rows.push({ kind: "meta", text });
    } else if (text === "\\ No newline at end of file") {
      const previous = rows.at(-1);
      if (previous && ["add", "del", "context"].includes(previous.kind)) previous.noNewline = true;
    } else if (newRemaining > 0 && text.startsWith("+")) {
      rows.push({ kind: "add", text: text.slice(1), newLine: newLine++ }); newRemaining--;
    } else if (oldRemaining > 0 && text.startsWith("-")) {
      rows.push({ kind: "del", text: text.slice(1), oldLine: oldLine++ }); oldRemaining--;
    } else if (oldRemaining > 0 && newRemaining > 0 && text.startsWith(" ")) {
      rows.push({ kind: "context", text: text.slice(1), oldLine: oldLine++, newLine: newLine++ });
      oldRemaining--; newRemaining--;
    } else if (text) rows.push({ kind: "meta", text });
  }
  return rows;
}
export interface SplitDiffLine { left?: ReviewDiffLine; right?: ReviewDiffLine; meta?: ReviewDiffLine }
export function splitReviewDiff(lines: readonly ReviewDiffLine[]): SplitDiffLine[] {
  const rows: SplitDiffLine[] = [];
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (line.kind === "del" || line.kind === "add") {
      const deleted: ReviewDiffLine[] = [];
      const added: ReviewDiffLine[] = [];
      while (i < lines.length && (lines[i].kind === "del" || lines[i].kind === "add")) {
        const next = lines[i++];
        (next.kind === "del" ? deleted : added).push(next);
      }
      for (let j = 0; j < Math.max(deleted.length, added.length); j++) rows.push({ left: deleted[j], right: added[j] });
    } else {
      rows.push(line.kind === "context" ? { left: line, right: line } : { meta: line });
      i++;
    }
  }
  return rows;
}
