import { activeLanguage } from "../locale";
import { textCells } from "./terminal-cells";

export type ScreenMovement = "up" | "down" | "update";

const GAP_LINE_ZH = "⋯ 页面之间有未捕获的内容 ⋯";
const GAP_LINE_EN = "⋯ Uncaptured content between pages ⋯";
const TRUNCATED_LINE_ZH = "⋯ 更早内容已超过本地缓存上限 ⋯";
const TRUNCATED_LINE_EN = "⋯ Earlier output exceeded the local buffer limit ⋯";

function gapLine(): string {
  return activeLanguage() === "en" ? GAP_LINE_EN : GAP_LINE_ZH;
}

function truncatedLine(): string {
  return activeLanguage() === "en" ? TRUNCATED_LINE_EN : TRUNCATED_LINE_ZH;
}

function isGapLine(line: string): boolean {
  return line === GAP_LINE_ZH || line === GAP_LINE_EN;
}

function shiftBetween(previous: readonly string[], current: readonly string[], exact: boolean): number | undefined {
  // Index non-empty rows in `previous` so we only evaluate candidate shifts with >= 2 row hits
  // instead of O(R^2) brute-force scanning every possible offset on every write parse.
  const rowsByText = new Map<string, number[]>();
  for (let oldRow = 0; oldRow < previous.length; oldRow += 1) {
    const text = previous[oldRow];
    if (!text) continue;
    const bucket = rowsByText.get(text);
    if (bucket) bucket.push(oldRow);
    else rowsByText.set(text, [oldRow]);
  }
  if (rowsByText.size === 0) return undefined;

  const votes = new Map<number, number>();
  const frequent = new Map<string, number>();
  const vote = (shift: number): void => {
    votes.set(shift, (votes.get(shift) ?? 0) + 1);
  };
  for (let newRow = 0; newRow < current.length; newRow += 1) {
    const text = current[newRow];
    if (!text) continue;
    const oldRows = rowsByText.get(text);
    if (!oldRows) continue;
    // Repeated separators contribute very little evidence. On ordinary redraws use nearby
    // matches, then verify whole candidate pages (including shifts suggested by unique rows).
    // Paging and cross-screen selection retain exhaustive matching.
    if (!exact && oldRows.length > 8) {
      let index = frequent.get(text) ?? 0;
      while (index < oldRows.length && oldRows[index] < newRow) index++;
      frequent.set(text, index);
      for (let i = Math.max(0, index - 2); i < Math.min(oldRows.length, index + 3); i++) vote(oldRows[i] - newRow);
    } else {
      for (const oldRow of oldRows) vote(oldRow - newRow);
    }
  }

  let best: { shift: number; matches: number; compared: number } | undefined;
  const candidates = frequent.size && votes.size > 16
    ? [...votes].sort((a, b) => b[1] - a[1] || Math.abs(a[0]) - Math.abs(b[0])).slice(0, 16)
    : votes;
  for (const [shift, hitCount] of candidates) {
    if (hitCount < 2 && !frequent.size) continue;
    let matches = 0;
    let compared = 0;
    let characters = 0;
    const startOld = Math.max(0, shift);
    const endOld = Math.min(previous.length, current.length + shift);
    for (let oldRow = startOld; oldRow < endOld; oldRow += 1) {
      const oldText = previous[oldRow];
      const newText = current[oldRow - shift];
      if (!oldText && !newText) continue;
      compared += 1;
      if (oldText && oldText === newText) {
        matches += 1;
        characters += oldText.length;
      }
    }
    if (matches < 2 || characters < 12 || matches / compared < 0.6) continue;
    if (!best || matches > best.matches ||
      (matches === best.matches && compared > best.compared) ||
      (matches === best.matches && compared === best.compared && Math.abs(shift) < Math.abs(best.shift))) {
      best = { shift, matches, compared };
    }
  }
  return best?.shift;
}

function existingPageStart(lines: readonly string[], page: readonly string[]): number | undefined {
  if (page.length === 0 || page.length > lines.length) return undefined;
  // Pick the longest non-empty line as a fast anchor filter before full-page comparison.
  let anchorIndex = 0;
  let anchorText = page[0];
  for (let i = 1; i < page.length; i += 1) {
    if (page[i].length > anchorText.length) {
      anchorIndex = i;
      anchorText = page[i];
    }
  }
  const limit = lines.length - page.length;
  for (let start = 0; start <= limit; start += 1) {
    if (lines[start + anchorIndex] !== anchorText) continue;
    let matched = true;
    for (let index = 0; index < page.length; index += 1) {
      if (lines[start + index] !== page[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return start;
  }
  return undefined;
}

/** Keeps only screen text actually rendered in this connection. Gaps are explicit. */
export class ScreenHistory {
  private lines: string[] = [];
  private cellLines: (readonly string[] | undefined)[] = [];
  private previousPage: string[] = [];
  private currentStart = 0;
  private pendingMovement: ScreenMovement = "update";
  private trimmed = false;

  constructor(private readonly maxLines = 5_000) {}

  expectMovement(direction: ScreenMovement): void {
    this.pendingMovement = direction;
  }

  /** Returns the displacement of a selection in archive coordinates. On an unrequested
   * redraw an unchanged anchor row can follow the live page without joining across a gap. */
  record(rows: readonly string[], cells?: readonly (readonly string[])[], anchorRow?: number): number {
    return this.recordTrimmed(rows.map((row) => row.trimEnd()), cells, anchorRow);
  }

  /** Input rows already have trailing whitespace removed and may be reused by the capture cache. */
  recordTrimmed(rows: readonly string[], cells?: readonly (readonly string[])[], anchorRow?: number, full = false): number {
    let indexShift = 0;
    let length = rows.length;
    while (length && !rows[length - 1]) length--;
    if (!length) return 0;
    const page = rows.slice(0, length);
    if (page.length === this.previousPage.length && page.every((line, index) => line === this.previousPage[index])) {
      return 0;
    }
    if (this.previousPage.length === 0) {
      this.lines = [...page];
      this.cellLines = page.map((_, index) => cells?.[index]);
      this.previousPage = page;
      this.pendingMovement = "update";
      return 0;
    }

    const shift = shiftBetween(this.previousPage, page, full || this.pendingMovement !== "update" || anchorRow !== undefined);
    if (shift === undefined) {
      const oldStart = this.currentStart;
      const existing = existingPageStart(this.lines, page);
      if (existing !== undefined) {
        this.currentStart = existing;
      } else if (this.pendingMovement === "up") {
        this.lines.unshift(...page, gapLine());
        this.cellLines.unshift(...page.map((_, index) => cells?.[index]), undefined);
        indexShift += page.length + 1;
        this.currentStart = 0;
      } else {
        this.currentStart = this.lines.length + 1;
        this.lines.push(gapLine(), ...page);
        this.cellLines.push(undefined, ...page.map((_, index) => cells?.[index]));
      }
      if (this.pendingMovement === "update" && anchorRow !== undefined &&
        page[anchorRow] && page[anchorRow] === this.previousPage[anchorRow]) {
        indexShift += this.currentStart - oldStart;
      }
    } else {
      let start = this.currentStart + shift;
      if (start < 0) {
        this.lines.unshift(...page.slice(0, -start));
        this.cellLines.unshift(...page.slice(0, -start).map((_, index) => cells?.[index]));
        indexShift += -start;
        start = 0;
      }
      for (let index = 0; index < page.length; index += 1) {
        this.lines[start + index] = page[index];
        this.cellLines[start + index] = cells?.[index];
      }
      this.currentStart = start;
    }
    this.previousPage = page;
    this.pendingMovement = "update";
    if (this.lines.length > this.maxLines) {
      this.trimmed = true;
      const remove = this.lines.length - this.maxLines;
      this.lines.splice(0, remove);
      this.cellLines.splice(0, remove);
      indexShift -= remove;
      this.currentStart = Math.max(0, this.currentStart - remove);
    }
    return indexShift;
  }

  get text(): string {
    const content = this.lines.join("\n");
    return this.trimmed ? `${truncatedLine()}\n${content}` : content;
  }
  get lineCount(): number { return this.lines.length; }
  get hasGaps(): boolean { return this.trimmed || this.lines.some(isGapLine); }
  get currentPageStart(): number { return this.currentStart; }
  get currentPageLength(): number { return this.previousPage.length; }

  selectedText(anchorLine: number, anchorColumn: number, cursorLine: number, cursorColumn: number): string {
    if (anchorLine === cursorLine && anchorColumn === cursorColumn) return "";
    const forward = anchorLine < cursorLine || (anchorLine === cursorLine && anchorColumn <= cursorColumn);
    const firstLine = forward ? anchorLine : cursorLine;
    const firstColumn = forward ? anchorColumn : cursorColumn;
    const lastLine = forward ? cursorLine : anchorLine;
    const lastColumn = forward ? cursorColumn : anchorColumn;
    const selected: string[] = [];
    if (firstLine < 0 && this.trimmed) selected.push(truncatedLine());
    for (let line = firstLine; line <= lastLine; line += 1) {
      const content = this.lines[line];
      if (content === undefined) break;
      if (isGapLine(content)) {
        selected.push(content);
        continue;
      }
      const characters = this.cellLines[line] ?? textCells(content);
      let from = line === firstLine ? Math.max(0, firstColumn) : 0;
      let to = line === lastLine ? Math.max(0, lastColumn) : characters.length;
      if (characters[from] === "") from -= 1;
      if (characters[to] === "") to += 1;
      const segment = characters.slice(from, to).join("");
      selected.push(segment.replace(/ +$/u, ""));
    }
    return selected.join("\n");
  }
}
