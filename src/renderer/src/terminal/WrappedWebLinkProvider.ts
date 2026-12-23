import { canActivateTerminalLink, type TerminalLinkInteraction } from "./terminal-link-interaction";
import type {
  IBufferCell,
  IBufferLine,
  ILink,
  ILinkProvider,
  Terminal,
} from "@xterm/xterm";

const strictUrlRegex =
  /https?:\/\/[^\s"'<>`|\\\^\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/giu;
const urlBodyCharacter =
  /^[^\s"'<>`|\\\^\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const urlContinuationTokenRegex =
  /^[^\s"'<>`|\\\^\u3000-\u303F\uFF00-\uFFEF\u2018-\u201F\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u;
const urlStructuralDelimiter = /[\/?&#=%\-_.:+@~]/;
const urlStructureOrDigit = /[\/?&#=%\-_.:+@~0-9]/;
const uriSchemeStart = /^[a-z][a-z0-9+.-]*:\/\//i;
const markdownOrListPrefix = /^[-*+#>•●▪◦]\s/u;
const fileListBulletPrefix = /^[-*+>•●▪◦]\s/u;
const filePathEdgeCharacter =
  /^[^\s"'<>|`\u3000。，、；：！？（）【】《》「」『』“”‘’〈〉〔〕]$/u;
const trailingUrlPunctuation = new Set([".", ",", ";", ":", "!", "?"]);
const commonEnglishProseWords = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "click", "do", "done",
  "else", "end", "for", "from", "has", "have", "here", "if", "in", "into", "is",
  "it", "new", "next", "no", "not", "now", "of", "on", "open", "or", "please",
  "run", "see", "so", "that", "the", "then", "this", "to", "use", "was", "we",
  "when", "with", "yes", "you",
]);
const maxJoinedLines = 128;

export interface BufferLineSnapshot {
  index: number;
  line: IBufferLine;
  text: string;
  maxCols?: number;
}

export interface TextPosition {
  lineIndex: number;
  column: number;
  width: number;
}

export interface CombinedLineText {
  text: string;
  positions: TextPosition[];
  linesByIndex: Map<number, BufferLineSnapshot>;
  hardWrapOffsets: number[];
}

interface RowCellSpan {
  startCol: number;
  endCol: number;
}

interface WrappedWebLinkMatch {
  text: string;
  positions: TextPosition[];
  firstLineIndex: number;
  lastLineIndex: number;
  rowSegments: Map<number, RowCellSpan>;
  linesByIndex: Map<number, BufferLineSnapshot>;
}

export class WrappedWebLinkProvider implements ILinkProvider {
  constructor(
    private readonly terminal: Terminal,
    private readonly activate: (event: MouseEvent, uri: string) => void,
    private readonly interaction?: TerminalLinkInteraction,
  ) {}

  provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
    callback(findWrappedWebLinks(this.terminal, bufferLineNumber - 1, this.activate, this.interaction));
  }
}

export function normalizeCopiedWrappedUrl(value: string): string | undefined {
  const trimmed = value.trim();
  if (!/^https?:\/\//iu.test(trimmed) || !/[\r\n]/u.test(trimmed)) return undefined;
  if (/\r?\n[ \t]*\r?\n/u.test(trimmed)) return undefined;

  const rawLines = trimmed.split(/\r?\n/u);
  if (rawLines.length < 2) return undefined;

  const firstLine = rawLines[0].trimEnd();
  if (/\s/u.test(firstLine)) return undefined;

  let joined = firstLine;
  for (let i = 1; i < rawLines.length; i += 1) {
    const part = rawLines[i].trim();
    if (!part || /\s/u.test(part)) return undefined;
    if (uriSchemeStart.test(part) || /^file:/iu.test(part)) return undefined;
    if (
      part.startsWith("#") &&
      (joined.includes("#") || (!urlStructuralDelimiter.test(joined.at(-1) ?? "") && !joined.includes("?")))
    ) {
      return undefined;
    }
    const prevLast = joined.at(-1) ?? "";
    if (!looksLikeUrlContinuation(prevLast, part, part, i < rawLines.length - 1)) {
      return undefined;
    }
    joined += part;
  }

  strictUrlRegex.lastIndex = 0;
  const match = strictUrlRegex.exec(joined);
  if (!match || match.index !== 0) return undefined;
  const clean = trimTrailingUrlPunctuation(match[0]);
  if (clean !== joined) return undefined;
  return isHttpUrl(joined) ? joined : undefined;
}

export function resolveCopiedWebLink(
  terminal: Terminal,
  selectedText: string,
): string | undefined {
  const selection = terminal.getSelectionPosition();
  if (!selection) {
    return normalizeCopiedWrappedUrl(selectedText);
  }

  const matches = findWrappedWebLinkMatches(terminal, selection.start.y);
  if (!matches || matches.length === 0) return undefined;

  const selStart = selection.start;
  const selEnd = selection.end;
  const normalizedEnd =
    selEnd.x === 0 && selEnd.y > selStart.y
      ? { x: terminal.cols, y: selEnd.y - 1 }
      : selEnd;

  for (const match of matches) {
    if (match.firstLineIndex === match.lastLineIndex) continue;

    if (selStart.y === normalizedEnd.y) {
      const rowSegment = match.rowSegments.get(selStart.y);
      const snapshot = match.linesByIndex.get(selStart.y);
      if (!rowSegment || !snapshot) continue;
      if (
        selStart.x <= rowSegment.startCol &&
        normalizedEnd.x >= rowSegment.endCol &&
        !cellSliceHasNonWhitespace(snapshot, selStart.x, rowSegment.startCol) &&
        !cellSliceHasNonWhitespace(snapshot, rowSegment.endCol, normalizedEnd.x)
      ) {
        return match.text;
      }
      continue;
    }

    if (selStart.y === match.firstLineIndex && normalizedEnd.y === match.lastLineIndex) {
      const firstSeg = match.rowSegments.get(match.firstLineIndex);
      const lastSeg = match.rowSegments.get(match.lastLineIndex);
      const firstSnapshot = match.linesByIndex.get(match.firstLineIndex);
      const lastSnapshot = match.linesByIndex.get(match.lastLineIndex);
      if (!firstSeg || !lastSeg || !firstSnapshot || !lastSnapshot) continue;
      if (
        selStart.x <= firstSeg.startCol &&
        normalizedEnd.x >= lastSeg.endCol &&
        !cellSliceHasNonWhitespace(firstSnapshot, selStart.x, firstSeg.startCol) &&
        !cellSliceHasNonWhitespace(lastSnapshot, lastSeg.endCol, normalizedEnd.x)
      ) {
        return match.text;
      }
    }
  }

  return undefined;
}

function findWrappedWebLinkMatches(
  terminal: Terminal,
  requestedLineIndex: number,
): WrappedWebLinkMatch[] | undefined {
  const lines = collectLogicalLines(terminal, requestedLineIndex, "url");
  if (lines.length === 0) return undefined;

  const { text: combined, positions, linesByIndex } = buildCombinedLineText(lines);
  const matches: WrappedWebLinkMatch[] = [];
  strictUrlRegex.lastIndex = 0;

  for (const match of combined.matchAll(strictUrlRegex)) {
    const raw = match[0];
    const text = trimTrailingUrlPunctuation(raw);
    if (!text || !isHttpUrl(text)) continue;

    const startIndex = match.index;
    const endIndex = startIndex + text.length - 1;
    const start = positions[startIndex];
    const end = positions[endIndex];
    if (!start || !end) continue;
    if (requestedLineIndex < start.lineIndex || requestedLineIndex > end.lineIndex) continue;

    const linkPositions = positions.slice(startIndex, endIndex + 1);
    const rowSegments = new Map<number, RowCellSpan>();
    for (const pos of linkPositions) {
      const existing = rowSegments.get(pos.lineIndex);
      const colEnd = pos.column + pos.width;
      if (!existing) {
        rowSegments.set(pos.lineIndex, { startCol: pos.column, endCol: colEnd });
      } else {
        existing.startCol = Math.min(existing.startCol, pos.column);
        existing.endCol = Math.max(existing.endCol, colEnd);
      }
    }

    matches.push({
      text,
      positions: linkPositions,
      firstLineIndex: start.lineIndex,
      lastLineIndex: end.lineIndex,
      rowSegments,
      linesByIndex,
    });
  }

  return matches.length > 0 ? matches : undefined;
}

function findWrappedWebLinks(
  terminal: Terminal,
  requestedLineIndex: number,
  activate: (event: MouseEvent, uri: string) => void,
  interaction?: TerminalLinkInteraction,
): ILink[] | undefined {
  const matches = findWrappedWebLinkMatches(terminal, requestedLineIndex);
  if (!matches) return undefined;

  const links: ILink[] = [];
  for (const match of matches) {
    const range = resolveLinkRangeForLine(
      match.positions,
      requestedLineIndex,
      match.linesByIndex,
      terminal.cols,
    );
    if (!range) continue;

    links.push({
      range,
      text: match.text,
      decorations: { pointerCursor: true, underline: true },
      hover: () => interaction?.hover(),
      leave: () => interaction?.leave(),
      activate: (event, uri) => {
        if (canActivateTerminalLink(event, terminal, interaction)) activate(event, uri);
      },
    });
  }

  return links.length > 0 ? links : undefined;
}

export function collectSoftWrappedLines(
  terminal: Terminal,
  requestedLineIndex: number,
): BufferLineSnapshot[] {
  const buffer = terminal.buffer.active;
  const current = snapshotLine(terminal, buffer.getLine(requestedLineIndex), requestedLineIndex);
  if (!current) return [];

  let start = requestedLineIndex;
  let next = current;
  for (let count = 1; count < maxJoinedLines && start > 0; count += 1) {
    if (!next.line.isWrapped) break;
    const previous = snapshotLine(terminal, buffer.getLine(start - 1), start - 1);
    if (!previous) break;
    start -= 1;
    next = previous;
  }

  const result: BufferLineSnapshot[] = [];
  for (let index = start; result.length < maxJoinedLines; index += 1) {
    const snapshot = snapshotLine(terminal, buffer.getLine(index), index);
    if (!snapshot) break;
    if (result.length > 0 && !snapshot.line.isWrapped) break;
    result.push(snapshot);
  }
  return result;
}

export function collectLogicalLines(
  terminal: Terminal,
  requestedLineIndex: number,
  mode: "url" | "file" = "url",
): BufferLineSnapshot[] {
  const buffer = terminal.buffer.active;
  const current = snapshotLine(terminal, buffer.getLine(requestedLineIndex), requestedLineIndex);
  if (!current) return [];

  let start = requestedLineIndex;
  let next = current;
  for (let count = 1; count < maxJoinedLines && start > 0; count += 1) {
    const previous = snapshotLine(terminal, buffer.getLine(start - 1), start - 1);
    if (!previous || !joinsWithNext(terminal, previous, next, mode)) break;
    start -= 1;
    next = previous;
  }

  const result: BufferLineSnapshot[] = [];
  let previous: BufferLineSnapshot | undefined;
  for (let index = start; result.length < maxJoinedLines; index += 1) {
    const snapshot = snapshotLine(terminal, buffer.getLine(index), index);
    if (!snapshot) break;
    if (previous && !joinsWithNext(terminal, previous, snapshot, mode)) break;
    result.push(snapshot);
    previous = snapshot;
  }
  return result;
}

export function buildCombinedLineText(lines: BufferLineSnapshot[]): CombinedLineText {
  const positions: TextPosition[] = [];
  const linesByIndex = new Map<number, BufferLineSnapshot>();
  const hardWrapOffsets: number[] = [];
  let text = "";

  for (let i = 0; i < lines.length; i += 1) {
    const snapshot = lines[i];
    linesByIndex.set(snapshot.index, snapshot);
    const linePositions = mapTextPositions(snapshot);

    if (i > 0 && !snapshot.line.isWrapped) {
      hardWrapOffsets.push(text.length);
      const indent = countLeadingAsciiSpaces(snapshot.text);
      text += snapshot.text.slice(indent);
      positions.push(...linePositions.slice(indent));
    } else {
      text += snapshot.text;
      positions.push(...linePositions);
    }
  }

  return { text, positions, linesByIndex, hardWrapOffsets };
}

export function resolveLinkRangeForLine(
  linkPositions: TextPosition[],
  requestedLineIndex: number,
  linesByIndex: Map<number, BufferLineSnapshot>,
  visibleCols: number,
): { start: { x: number; y: number }; end: { x: number; y: number } } | undefined {
  if (linkPositions.length === 0) return undefined;
  const first = linkPositions[0];
  const last = linkPositions[linkPositions.length - 1];
  if (requestedLineIndex < first.lineIndex || requestedLineIndex > last.lineIndex) {
    return undefined;
  }

  if (isContiguousAcrossRows(linkPositions, linesByIndex, visibleCols)) {
    return {
      start: { x: first.column + 1, y: first.lineIndex + 1 },
      end: { x: Math.min(last.column + last.width, visibleCols), y: last.lineIndex + 1 },
    };
  }

  let segStart: TextPosition | undefined;
  let segEnd: TextPosition | undefined;
  for (const pos of linkPositions) {
    if (pos.lineIndex !== requestedLineIndex) continue;
    if (!segStart) segStart = pos;
    segEnd = pos;
  }
  if (!segStart || !segEnd) return undefined;
  return {
    start: { x: segStart.column + 1, y: segStart.lineIndex + 1 },
    end: { x: Math.min(segEnd.column + segEnd.width, visibleCols), y: segEnd.lineIndex + 1 },
  };
}

function isContiguousAcrossRows(
  linkPositions: TextPosition[],
  linesByIndex: Map<number, BufferLineSnapshot>,
  visibleCols: number,
): boolean {
  let prev = linkPositions[0];
  if (!prev) return true;
  for (let i = 1; i < linkPositions.length; i += 1) {
    const curr = linkPositions[i];
    if (curr.lineIndex !== prev.lineIndex) {
      if (curr.lineIndex !== prev.lineIndex + 1) return false;
      if (curr.column !== 0) return false;
      const currLine = linesByIndex.get(curr.lineIndex);
      if (!currLine?.line.isWrapped && prev.column + prev.width < visibleCols) {
        return false;
      }
    }
    prev = curr;
  }
  return true;
}

function snapshotLine(
  terminal: Terminal,
  line: IBufferLine | undefined,
  index: number,
): BufferLineSnapshot | undefined {
  if (!line) return undefined;
  const visibleCols = Math.max(0, Math.min(terminal.cols, line.length));
  return {
    index,
    line,
    text: line.translateToString(true, 0, visibleCols),
    maxCols: visibleCols,
  };
}

function joinsWithNext(
  terminal: Terminal,
  previous: BufferLineSnapshot,
  next: BufferLineSnapshot,
  mode: "url" | "file",
): boolean {
  if (next.line.isWrapped) return true;

  const visibleCols = Math.max(0, Math.min(terminal.cols, previous.line.length));
  if (visibleCols === 0) return false;

  const nextIndent = countLeadingAsciiSpaces(next.text);
  const nextStripped = next.text.slice(nextIndent);
  if (!nextStripped) return false;
  if (nextIndent > Math.min(16, Math.floor(visibleCols / 2))) return false;

  const prevEndCol = visibleContentEndColumn(previous);
  const nextFirstWidth = firstNonSpaceCellWidth(next, nextIndent);
  const marginAllowance = nextIndent > 0 ? Math.min(nextIndent, 4) : (nextFirstWidth > 1 ? 1 : 0);
  if (prevEndCol < visibleCols - marginAllowance) return false;

  const previousLast = previous.text.at(-1) ?? "";
  if (!previousLast) return false;

  if (mode === "file") {
    if (!filePathEdgeCharacter.test(previousLast)) return false;
    const nextFirst = nextStripped[0] ?? "";
    if (!filePathEdgeCharacter.test(nextFirst)) return false;
    if (uriSchemeStart.test(nextStripped) || fileListBulletPrefix.test(nextStripped)) return false;
    return true;
  }

  if (!urlBodyCharacter.test(previousLast)) return false;
  if (uriSchemeStart.test(nextStripped) || /^file:/iu.test(nextStripped)) return false;
  if (markdownOrListPrefix.test(nextStripped)) return false;

  const tokenMatch = urlContinuationTokenRegex.exec(nextStripped);
  if (!tokenMatch) return false;
  const firstToken = trimTrailingUrlPunctuation(tokenMatch[0]);
  if (!firstToken) return false;

  const nextEndCol = visibleContentEndColumn(next);
  const nextReachesRightEdge = nextEndCol >= visibleCols - marginAllowance;
  return looksLikeUrlContinuation(previousLast, firstToken, nextStripped, nextReachesRightEdge);
}

function looksLikeUrlContinuation(
  prevLast: string,
  firstToken: string,
  nextStripped: string,
  nextReachesRightEdge: boolean,
): boolean {
  if (urlStructuralDelimiter.test(prevLast)) return true;
  if (urlStructuralDelimiter.test(firstToken[0] ?? "")) return true;
  if (urlStructureOrDigit.test(firstToken)) return true;
  if (nextReachesRightEdge && !/\s/u.test(nextStripped)) return true;

  // Reject standalone TitleCase words like `Next` or `Done` that start a new sentence/line.
  if (/^[A-Z][a-z]+$/u.test(firstToken)) return false;

  // If followed by end-of-line, sentence punctuation, or whitespace, reject common standalone English prose words.
  const afterToken = nextStripped.slice(firstToken.length);
  if (/^(?:$|[.,;:!?]*[ \t]|[.,;:!?]+$)/u.test(afterToken) && commonEnglishProseWords.has(firstToken.toLowerCase())) {
    return false;
  }

  return true;
}

function trimTrailingUrlPunctuation(raw: string): string {
  let parentheses = 0;
  let brackets = 0;
  let braces = 0;
  for (const char of raw) {
    if (char === "(") parentheses -= 1;
    else if (char === ")") parentheses += 1;
    else if (char === "[") brackets -= 1;
    else if (char === "]") brackets += 1;
    else if (char === "{") braces -= 1;
    else if (char === "}") braces += 1;
  }

  let end = raw.length;
  while (end > 0) {
    const char = raw[end - 1];
    if (trailingUrlPunctuation.has(char)) {
      end -= 1;
      continue;
    }
    if (char === ")" && parentheses > 0) {
      parentheses -= 1;
      end -= 1;
      continue;
    }
    if (char === "]" && brackets > 0) {
      brackets -= 1;
      end -= 1;
      continue;
    }
    if (char === "}" && braces > 0) {
      braces -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

function countLeadingAsciiSpaces(text: string): number {
  let count = 0;
  while (count < text.length && text[count] === " ") {
    count += 1;
  }
  return count;
}

function visibleContentEndColumn(snapshot: BufferLineSnapshot): number {
  const limit = snapshot.maxCols !== undefined
    ? Math.min(snapshot.line.length, snapshot.maxCols)
    : snapshot.line.length;
  let reusableCell: IBufferCell | undefined;
  let endCol = 0;
  for (let col = 0; col < limit; col += 1) {
    reusableCell = snapshot.line.getCell(col, reusableCell);
    if (!reusableCell || reusableCell.getWidth() === 0) continue;
    const chars = reusableCell.getChars();
    if (chars !== "" && chars !== " ") {
      endCol = Math.min(col + reusableCell.getWidth(), limit);
    }
  }
  return endCol;
}

function firstNonSpaceCellWidth(snapshot: BufferLineSnapshot, indent: number): number {
  const limit = snapshot.maxCols !== undefined
    ? Math.min(snapshot.line.length, snapshot.maxCols)
    : snapshot.line.length;
  const cell = indent < limit ? snapshot.line.getCell(indent) : undefined;
  return cell && cell.getWidth() > 0 ? cell.getWidth() : 1;
}

function cellSliceHasNonWhitespace(
  snapshot: BufferLineSnapshot,
  fromCol: number,
  toCol: number,
): boolean {
  const limit = snapshot.maxCols !== undefined
    ? Math.min(snapshot.line.length, snapshot.maxCols)
    : snapshot.line.length;
  const start = Math.max(0, fromCol);
  const end = Math.min(toCol, limit);
  let reusableCell: IBufferCell | undefined;
  for (let col = start; col < end; col += 1) {
    reusableCell = snapshot.line.getCell(col, reusableCell);
    if (!reusableCell || reusableCell.getWidth() === 0) continue;
    const chars = reusableCell.getChars();
    if (chars !== "" && chars.trim() !== "") return true;
  }
  return false;
}

export function mapTextPositions(snapshot: BufferLineSnapshot): TextPosition[] {
  const positions: TextPosition[] = [];
  let consumed = 0;
  let reusableCell: IBufferCell | undefined;
  const limit = snapshot.maxCols !== undefined
    ? Math.min(snapshot.line.length, snapshot.maxCols)
    : snapshot.line.length;

  for (let column = 0; column < limit && consumed < snapshot.text.length; column += 1) {
    reusableCell = snapshot.line.getCell(column, reusableCell);
    if (!reusableCell || reusableCell.getWidth() === 0) continue;
    const characters = reusableCell.getChars() || " ";
    const width = Math.min(reusableCell.getWidth(), limit - column);
    for (let offset = 0; offset < characters.length && consumed < snapshot.text.length; offset += 1) {
      positions.push({
        lineIndex: snapshot.index,
        column,
        width,
      });
      consumed += 1;
    }
  }

  return positions;
}

function isHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
