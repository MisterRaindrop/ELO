import { canActivateTerminalLink, type TerminalLinkInteraction } from "./terminal-link-interaction";
import type { IBuffer, ILink, ILinkProvider, Terminal } from "@xterm/xterm";
import {
  extractTerminalFileLinkReadings,
  type ParsedTerminalFileLink,
} from "../../../shared/orca/terminal/links/terminal-links";
import { hasPathSeparator } from "../../../shared/orca/terminal/links/terminal-file-link-detection-ranges";
import {
  buildCombinedLineText,
  collectLogicalLines,
  collectSoftWrappedLines,
  resolveLinkRangeForLine,
  type BufferLineSnapshot,
  type CombinedLineText,
  type TextPosition,
} from "./WrappedWebLinkProvider";

/** A path the host found as a regular file, with where to open it. */
export interface ResolvedFileLink {
  absolutePath: string;
  line?: number;
  column?: number;
}

/**
 * Asks the host which of these paths (as written, relative ones against `cwd`) are files.
 * Returns the absolute path for each one that is, keyed by the text as written.
 */
export type FileLinkResolver = (paths: string[], cwd: string | undefined) => Promise<Record<string, string>>;

const absoluteCacheMs = 30_000;
const relativeCacheMs = 2_000;
const negativeCacheMs = 3_000;
const maxCacheEntries = 500;
/** Unique paths a single line can probe; a line of nothing but slashes should not flood the host. */
const maxPathsPerLine = 64;

interface CellCoord {
  lineIndex: number;
  column: number;
}

interface CandidateLink {
  link: ParsedTerminalFileLink;
  linkPositions: TextPosition[];
  linesByIndex: Map<number, BufferLineSnapshot>;
  startCell: CellCoord;
  endCell: CellCoord;
  charLength: number;
  crossesHardWrap: boolean;
  isExplicit: boolean;
  isGuess: boolean;
}

interface LineFreshnessSnapshot {
  index: number;
  text: string;
  isWrapped: boolean;
}

function isRootedPath(path: string): boolean {
  return /^(?:~[\\/]|[\\/]|[A-Za-z]:[\\/])/.test(path);
}

function compareCell(a: CellCoord, b: CellCoord): number {
  return a.lineIndex - b.lineIndex || a.column - b.column;
}

function cellRangesOverlap(
  a: { startCell: CellCoord; endCell: CellCoord },
  b: { startCell: CellCoord; endCell: CellCoord },
): boolean {
  return compareCell(a.startCell, b.endCell) < 0 && compareCell(b.startCell, a.endCell) < 0;
}

function collectCandidatesFromCombined(
  combined: CombinedLineText,
  requested: number,
  requireHardWrapCrossing: boolean,
): CandidateLink[] {
  const readings = extractTerminalFileLinkReadings(combined.text);
  const items: Array<{ link: ParsedTerminalFileLink; isGuess: boolean }> = [
    ...readings.links.map((link) => ({ link, isGuess: false })),
    ...readings.guesses.map((link) => ({ link, isGuess: true })),
  ];
  const result: CandidateLink[] = [];

  for (const { link, isGuess } of items) {
    const start = combined.positions[link.startIndex];
    const end = combined.positions[link.endIndex - 1];
    if (!start || !end) continue;
    if (requested < start.lineIndex || requested > end.lineIndex) continue;

    const crossesHardWrap = combined.hardWrapOffsets.some(
      (offset) => offset > link.startIndex && offset < link.endIndex,
    );
    if (requireHardWrapCrossing && !crossesHardWrap) continue;

    const linkPositions = combined.positions.slice(link.startIndex, link.endIndex);
    if (linkPositions.length === 0) continue;

    result.push({
      link,
      linkPositions,
      linesByIndex: combined.linesByIndex,
      startCell: { lineIndex: start.lineIndex, column: start.column },
      endCell: { lineIndex: end.lineIndex, column: end.column + end.width },
      charLength: link.endIndex - link.startIndex,
      crossesHardWrap,
      isExplicit: hasPathSeparator(link.pathText) || /^file:/i.test(link.displayText),
      isGuess,
    });
  }

  return result;
}

/**
 * File paths in the terminal (`src/a.ts`, `src/a.ts:42`, `src/a.ts:42:7`, `./x`, `~/x`, `/abs`,
 * file URIs, Markdown links) become links once the host confirms the file is there. Detection is
 * Orca's, ported from VS Code's terminal link detectors. A primary click opens the link;
 * dragging keeps selecting text.
 */
export class FileLinkProvider implements ILinkProvider {
  private readonly cache = new Map<string, { expiresAt: number; answer: Promise<Record<string, string>> }>();

  constructor(
    private readonly terminal: Terminal,
    private readonly resolve: FileLinkResolver,
    private readonly cwd: () => string | undefined,
    private readonly open: (link: ResolvedFileLink) => void,
    private readonly interaction?: TerminalLinkInteraction,
  ) {}

  provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
    const requested = bufferLineNumber - 1;
    const hardLines = collectLogicalLines(this.terminal, requested, "file");
    if (hardLines.length === 0) {
      callback(undefined);
      return;
    }

    const snapshotCols = this.terminal.cols;
    const snapshotBufferType = this.terminal.buffer.active.type;
    const snapshotLines: LineFreshnessSnapshot[] = hardLines.map((snapshot) => ({
      index: snapshot.index,
      text: snapshot.text,
      isWrapped: snapshot.line.isWrapped,
    }));

    const hardCombined = buildCombinedLineText(hardLines);
    const hasHardWrap = hardCombined.hardWrapOffsets.length > 0;
    const rawCandidates: CandidateLink[] = [];

    if (hasHardWrap) {
      rawCandidates.push(...collectCandidatesFromCombined(hardCombined, requested, true));
      const softLines = collectSoftWrappedLines(this.terminal, requested);
      if (softLines.length > 0) {
        const softCombined = buildCombinedLineText(softLines);
        rawCandidates.push(...collectCandidatesFromCombined(softCombined, requested, false));
      }
    } else {
      rawCandidates.push(...collectCandidatesFromCombined(hardCombined, requested, false));
    }

    // Deduplicate identical readings before prioritizing.
    const seenKeys = new Set<string>();
    const deduped: CandidateLink[] = [];
    for (const candidate of rawCandidates) {
      const key = `${candidate.startCell.lineIndex}:${candidate.startCell.column}:${candidate.endCell.lineIndex}:${candidate.endCell.column}:${candidate.link.pathText}:${candidate.link.line ?? ""}:${candidate.link.column ?? ""}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      deduped.push(candidate);
    }

    if (deduped.length === 0) {
      callback(undefined);
      return;
    }

    // Prioritize explicit/wrapped/longer candidates BEFORE capping unique host probes so
    // longer spaced paths and explicit paths are never dropped in favor of bare-word noise.
    const prioritized = [...deduped].sort((a, b) =>
      Number(b.crossesHardWrap) - Number(a.crossesHardWrap) ||
      Number(b.isExplicit) - Number(a.isExplicit) ||
      b.charLength - a.charLength ||
      compareCell(a.startCell, b.startCell),
    );

    const probePathSet = new Set<string>();
    const candidates: CandidateLink[] = [];
    for (const candidate of prioritized) {
      if (!probePathSet.has(candidate.link.pathText)) {
        if (probePathSet.size >= maxPathsPerLine) continue;
        probePathSet.add(candidate.link.pathText);
      }
      candidates.push(candidate);
    }

    const cwd = this.cwd();
    void this.lookup([...probePathSet], cwd).then((found) => {
      if (!this.isSnapshotFresh(snapshotCols, snapshotBufferType, snapshotLines)) {
        callback(undefined);
        return;
      }

      const links: ILink[] = [];
      const taken: Array<{ startCell: CellCoord; endCell: CellCoord }> = [];
      // Longer readings first: a spaced or hard-wrapped reading the host confirmed beats shorter sub-paths.
      const ordered = [...candidates].sort((a, b) =>
        b.charLength - a.charLength ||
        Number(b.crossesHardWrap) - Number(a.crossesHardWrap) ||
        Number(a.isGuess) - Number(b.isGuess) ||
        compareCell(a.startCell, b.startCell),
      );

      for (const candidate of ordered) {
        const absolutePath = found[candidate.link.pathText];
        if (!absolutePath || taken.some((existing) => cellRangesOverlap(candidate, existing))) {
          continue;
        }
        const range = resolveLinkRangeForLine(
          candidate.linkPositions,
          requested,
          candidate.linesByIndex,
          snapshotCols,
        );
        if (!range) continue;
        taken.push({ startCell: candidate.startCell, endCell: candidate.endCell });
        links.push(this.toLink(candidate.link, absolutePath, range));
      }
      callback(links.length > 0 ? links : undefined);
    }, () => callback(undefined));
  }

  private isSnapshotFresh(
    expectedCols: number,
    expectedBufferType: IBuffer["type"],
    expectedLines: LineFreshnessSnapshot[],
  ): boolean {
    if (this.terminal.cols !== expectedCols) return false;
    const active = this.terminal.buffer.active;
    if (active.type !== expectedBufferType) return false;
    for (const expected of expectedLines) {
      const current = active.getLine(expected.index);
      if (!current || current.isWrapped !== expected.isWrapped) return false;
      const visibleCols = Math.max(0, Math.min(this.terminal.cols, current.length));
      if (current.translateToString(true, 0, visibleCols) !== expected.text) return false;
    }
    return true;
  }

  private toLink(
    link: ParsedTerminalFileLink,
    absolutePath: string,
    range: { start: { x: number; y: number }; end: { x: number; y: number } },
  ): ILink {
    const target: ResolvedFileLink = {
      absolutePath,
      ...(link.line ? { line: link.line } : {}),
      ...(link.column ? { column: link.column } : {}),
    };
    return {
      range,
      text: link.displayText,
      decorations: { pointerCursor: true, underline: true },
      hover: () => this.interaction?.hover(),
      leave: () => this.interaction?.leave(),
      activate: (event) => {
        if (!canActivateTerminalLink(event, this.terminal, this.interaction)) return;
        event.preventDefault();
        this.open(target);
      },
    };
  }

  private lookup(paths: string[], cwd: string | undefined): Promise<Record<string, string>> {
    const now = Date.now();
    if (this.cache.size > maxCacheEntries) {
      for (const [key, entry] of this.cache) {
        if (now >= entry.expiresAt) this.cache.delete(key);
      }
    }
    const unique = [...new Set(paths)];
    const missing = unique.filter((path) => {
      const cached = this.cache.get(`${cwd ?? ""}\0${path}`);
      return !cached || now >= cached.expiresAt;
    });
    if (missing.length > 0) {
      const answer = this.resolve(missing, cwd).catch(() => ({} as Record<string, string>));
      for (const path of missing) {
        const entry = { expiresAt: Infinity, answer };
        this.cache.set(`${cwd ?? ""}\0${path}`, entry);
        void answer.then((found) => {
          const ttl = found[path]
            ? (isRootedPath(path) ? absoluteCacheMs : relativeCacheMs)
            : negativeCacheMs;
          entry.expiresAt = Date.now() + ttl;
        });
      }
    }
    return Promise.all(unique.map(async (path) => {
      const answer = await this.cache.get(`${cwd ?? ""}\0${path}`)!.answer;
      return [path, answer[path]] as const;
    })).then((entries) => Object.fromEntries(entries.filter(([, value]) => value)));
  }
}
