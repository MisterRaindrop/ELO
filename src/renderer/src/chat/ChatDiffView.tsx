import { useMemo } from "react";

export interface InlineDiffInput {
  path?: string;
  patch?: string;
  oldText?: string;
  newText?: string;
}

interface DiffBlock {
  kind: "hunk" | "add" | "remove" | "context";
  lines: string[];
}

const MAX_DIFF_LINES = 240;

function parseUnifiedPatch(patch: string): { blocks: DiffBlock[]; truncated: boolean } {
  const rawLines = patch.split("\n");
  const truncated = rawLines.length > MAX_DIFF_LINES;
  const lines = truncated ? rawLines.slice(0, MAX_DIFF_LINES) : rawLines;
  const blocks: DiffBlock[] = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("@@")) inHunk = true;
    const kind: DiffBlock["kind"] = line.startsWith("@@")
      ? "hunk"
      : inHunk && line.startsWith("+")
        ? "add"
        : inHunk && line.startsWith("-")
          ? "remove"
          : "context";
    const previous = blocks.at(-1);
    if (previous?.kind === kind) previous.lines.push(line);
    else blocks.push({ kind, lines: [line] });
  }
  return { blocks, truncated };
}

function splitDiffLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines;
}

function buildBeforeAfterBlocks(oldText: string, newText: string): { blocks: DiffBlock[]; truncated: boolean } {
  const oldLines = splitDiffLines(oldText);
  const newLines = splitDiffLines(newText);
  // Trim shared prefix & suffix lines to keep inline tool diffs focused.
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix += 1;
  }
  let oldEnd = oldLines.length;
  let newEnd = newLines.length;
  while (oldEnd > prefix && newEnd > prefix && oldLines[oldEnd - 1] === newLines[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  const removed = oldLines.slice(prefix, oldEnd).map((line) => `-${line}`);
  const added = newLines.slice(prefix, newEnd).map((line) => `+${line}`);
  const contextBefore = oldLines.slice(Math.max(0, prefix - 2), prefix).map((line) => ` ${line}`);
  const contextAfter = oldLines.slice(oldEnd, Math.min(oldLines.length, oldEnd + 2)).map((line) => ` ${line}`);
  const combined: Array<{ kind: DiffBlock["kind"]; line: string }> = [
    ...contextBefore.map((line) => ({ kind: "context" as const, line })),
    ...removed.map((line) => ({ kind: "remove" as const, line })),
    ...added.map((line) => ({ kind: "add" as const, line })),
    ...contextAfter.map((line) => ({ kind: "context" as const, line })),
  ];
  const truncated = combined.length > MAX_DIFF_LINES;
  const sliced = truncated ? combined.slice(0, MAX_DIFF_LINES) : combined;
  const blocks: DiffBlock[] = [];
  for (const item of sliced) {
    const previous = blocks.at(-1);
    if (previous?.kind === item.kind) previous.lines.push(item.line);
    else blocks.push({ kind: item.kind, lines: [item.line] });
  }
  return { blocks, truncated };
}

export function ChatDiffView({
  diff,
  className = "chat-code",
}: {
  diff: InlineDiffInput;
  className?: string;
}): React.JSX.Element | null {
  const parsed = useMemo(() => {
    if (diff.patch) return parseUnifiedPatch(diff.patch);
    if (diff.oldText !== undefined || diff.newText !== undefined) {
      return buildBeforeAfterBlocks(diff.oldText ?? "", diff.newText ?? "");
    }
    return undefined;
  }, [diff.patch, diff.oldText, diff.newText]);

  if (!parsed || parsed.blocks.length === 0) return null;

  return (
    <div className="chat-diff">
      <pre
        className={className}
        tabIndex={0}
        aria-label={diff.path ? `Diff · ${diff.path}` : "Diff"}
      >
        {parsed.blocks.map((block, index) => (
          <span key={index} className={`chat-turn-patch--${block.kind}`}>
            {index > 0 ? "\n" : ""}
            {block.lines.join("\n")}
          </span>
        ))}
      </pre>
      {parsed.truncated ? <small className="chat-diff__truncated">…</small> : null}
    </div>
  );
}
