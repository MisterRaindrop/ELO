import type { Language } from "../../../../shared/contracts";

export interface MergeConflictBlock {
  startLine: number;
  sepLine: number;
  endLine: number;
  currentLabel: string;
  incomingLabel: string;
  currentText: string;
  incomingText: string;
}

export type MergeConflictChoice = "current" | "incoming" | "both";

// Keep each delimiter attached to its line so mixed EOLs survive a resolution.
function linesWithEndings(content: string): string[] {
  return content.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/gu) ?? [];
}

function withoutEnding(line: string): string {
  return line.replace(/(?:\r\n|\n|\r)$/u, "");
}

function scanConflicts(lines: string[]) {
  const conflicts: Array<{ block: MergeConflictBlock; currentEnd: number }> = [];
  let start = -1;
  let ancestor = -1;
  let separator = -1;
  let currentLabel = "";
  for (let i = 0; i < lines.length; i++) {
    const line = withoutEnding(lines[i]);
    const opening = /^<<<<<<<(?:[ \t]+(.*))?$/u.exec(line);
    if (opening) {
      start = i;
      currentLabel = opening[1]?.trim() ?? "";
      ancestor = separator = -1;
    } else if (start >= 0) {
      if (/^\|{7}(?:[ \t].*)?$/u.test(line) && separator < 0) {
        ancestor = i;
      } else if (/^=======[ \t]*$/u.test(line)) {
        if (separator >= 0) start = -1;
        separator = i;
      } else {
        const closing = /^>>>>>>>(?:[ \t]+(.*))?$/u.exec(line);
        if (!closing) continue;
        if (separator >= 0) {
          const currentEnd = ancestor >= 0 ? ancestor : separator;
          conflicts.push({ currentEnd, block: {
            startLine: start + 1, sepLine: separator + 1, endLine: i + 1,
            currentLabel, incomingLabel: closing[1]?.trim() ?? "",
            currentText: withoutEnding(lines.slice(start + 1, currentEnd).join("")),
            incomingText: withoutEnding(lines.slice(separator + 1, i).join("")),
          } });
        }
        start = -1;
      }
    }
  }
  return conflicts;
}

export function parseMergeConflicts(content: string): MergeConflictBlock[] {
  return scanConflicts(linesWithEndings(content)).map(({ block }) => block);
}

export function resolveMergeConflict(content: string, block: MergeConflictBlock, choice: MergeConflictChoice): string {
  const lines = linesWithEndings(content);
  const match = scanConflicts(lines).find(({ block: candidate }) =>
    candidate.startLine === block.startLine && candidate.sepLine === block.sepLine && candidate.endLine === block.endLine &&
    candidate.currentLabel === block.currentLabel && candidate.incomingLabel === block.incomingLabel &&
    candidate.currentText === block.currentText && candidate.incomingText === block.incomingText);
  if (!match) return content;
  const current = lines.slice(block.startLine, match.currentEnd).join("");
  const incoming = lines.slice(block.sepLine, block.endLine - 1).join("");
  let replacement = choice === "both" ? current + incoming : choice === "current" ? current : incoming;
  if (block.endLine === lines.length && !/[\r\n]$/u.test(content)) {
    replacement = withoutEnding(replacement);
  }
  return lines.slice(0, block.startLine - 1).join("") + replacement + lines.slice(block.endLine).join("");
}

export interface CodeMergeConflictBarProps {
  language: Language;
  conflicts: MergeConflictBlock[];
  activeIndex: number;
  onNavigate(index: number): void;
  onResolve(choice: MergeConflictChoice): void;
  onAskAgent?(block: MergeConflictBlock): void;
}

export function CodeMergeConflictBar({ language, conflicts, activeIndex, onNavigate, onResolve, onAskAgent }: CodeMergeConflictBarProps) {
  if (!conflicts.length) return null;
  const zh = language === "zh-CN";
  const count = conflicts.length;
  const index = Math.max(0, Math.min(activeIndex, count - 1));
  const active = conflicts[index];
  return <section className="code-conflicts" aria-label={zh ? "合并冲突" : "Merge conflicts"}>
    <style>{`
      .code-conflicts { display:flex; flex-wrap:wrap; flex:none; gap:5px; align-items:center; padding:5px 8px; color:var(--mac-text); background:var(--mac-orange-soft); border-bottom:1px solid var(--mac-separator); font:12px var(--mac-font); }
      .code-conflicts strong { color:var(--mac-orange-text); margin-right:4px; }
      .code-conflicts small { color:var(--mac-secondary); font-family:var(--mac-mono); }
      .code-conflicts button { border:1px solid var(--mac-field-border); background:var(--mac-control); color:var(--mac-text); border-radius:var(--mac-radius-xs); padding:2px 6px; font:inherit; }
      .code-conflicts button:hover:enabled { background:var(--mac-control-hover); }
    `}</style>
    <strong>{zh ? `发现 ${count} 处合并冲突` : `${count} merge conflict${count === 1 ? "" : "s"}`}</strong>
    <button type="button" disabled={count === 1} aria-label={zh ? "上一处冲突" : "Previous conflict"} title={zh ? "上一处冲突" : "Previous conflict"} onClick={() => onNavigate((index + count - 1) % count)}>↑</button>
    <small>{index + 1}/{count} · L{active.startLine}</small>
    <button type="button" disabled={count === 1} aria-label={zh ? "下一处冲突" : "Next conflict"} title={zh ? "下一处冲突" : "Next conflict"} onClick={() => onNavigate((index + 1) % count)}>↓</button>
    <button type="button" title={active.currentLabel} onClick={() => onResolve("current")}>{zh ? "采用当前" : "Accept current"}</button>
    <button type="button" title={active.incomingLabel} onClick={() => onResolve("incoming")}>{zh ? "采用传入" : "Accept incoming"}</button>
    <button type="button" onClick={() => onResolve("both")}>{zh ? "保留双方" : "Keep both"}</button>
    <button type="button" disabled={!onAskAgent} onClick={() => onAskAgent?.(active)}>{zh ? "交给 Agent 解决" : "Resolve with Agent"}</button>
  </section>;
}
