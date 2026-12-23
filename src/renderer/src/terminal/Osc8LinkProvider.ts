import type { IBufferCell, IBufferLine, IBufferRange, IDisposable, ILink, ILinkProvider, Terminal } from "@xterm/xterm";

const MAX_MERGED_LINES = 32;

interface XtermOscLinkService {
  getLinkData(linkId: number): { id?: string; uri?: string } | undefined;
  _dataByLinkId?: { size?: number };
}

interface XtermLinkProviderService {
  linkProviders?: ILinkProvider[];
}

type TerminalWithOscInternals = Terminal & {
  _core?: {
    _oscLinkService?: XtermOscLinkService;
    _linkProviderService?: XtermLinkProviderService;
  };
};

type CellWithOscLink = IBufferCell & {
  extended?: { urlId?: number };
  hasExtendedAttrs?: () => number | boolean;
};

interface OscLineRun {
  urlId: number;
  startCol: number;
  endCol: number;
}

export interface Osc8LinkProviderOptions {
  activate: (event: MouseEvent, uri: string, range: IBufferRange) => void;
  hover?: (event: MouseEvent, uri: string, range: IBufferRange) => void;
  leave?: (event: MouseEvent, uri: string, range: IBufferRange) => void;
  /** Return false to ignore unsupported/unsafe OSC 8 URIs so they never become clickable. */
  acceptUri?: (uri: string) => boolean;
}

function getCellUrlId(line: IBufferLine, col: number, scratchCell: IBufferCell | undefined): number {
  const cell = (scratchCell ? line.getCell(col, scratchCell) : line.getCell(col)) as CellWithOscLink | undefined;
  if (!cell?.extended?.urlId) return 0;
  if (typeof cell.hasExtendedAttrs === "function" && !cell.hasExtendedAttrs()) return 0;
  return cell.extended.urlId;
}

function scanLineOscRuns(line: IBufferLine, maxCols: number, scratchCell: IBufferCell | undefined): OscLineRun[] {
  const runs: OscLineRun[] = [];
  let currentUrlId = 0;
  let currentStart = -1;
  for (let col = 0; col <= maxCols; col += 1) {
    const urlId = col < maxCols ? getCellUrlId(line, col, scratchCell) : 0;
    if (urlId === currentUrlId) continue;
    if (currentUrlId && currentStart >= 0) {
      runs.push({ urlId: currentUrlId, startCol: currentStart, endCol: col });
    }
    currentUrlId = urlId;
    currentStart = urlId ? col : -1;
  }
  return runs;
}

/**
 * Replaces/supplements xterm 5.5's built-in OscLinkProvider, which drops 1-cell OSC 8 runs
 * at the end of a line (including 1-cell wrapped tails and trailing adjacent links), only
 * underlines one physical row at a time, and accepts arbitrary schemes when
 * `allowNonHttpProtocols` is enabled.
 */
export class Osc8LinkProvider implements ILinkProvider {
  constructor(
    private readonly terminal: Terminal,
    private readonly options: Osc8LinkProviderOptions,
  ) {}

  provideLinks(bufferLineNumber: number, callback: (links: ILink[] | undefined) => void): void {
    const service = (this.terminal as TerminalWithOscInternals)._core?._oscLinkService;
    if (!service || service._dataByLinkId?.size === 0 || this.terminal.cols <= 0) {
      callback(undefined);
      return;
    }

    const buffer = this.terminal.buffer.active;
    const row = bufferLineNumber - 1;
    const line = buffer.getLine(row);
    if (!line) {
      callback(undefined);
      return;
    }

    const cols = this.terminal.cols;
    const maxCols = Math.min(cols, line.length);
    const scratchCell = typeof buffer.getNullCell === "function" ? buffer.getNullCell() : undefined;
    const runs = scanLineOscRuns(line, maxCols, scratchCell);
    if (runs.length === 0) {
      callback(undefined);
      return;
    }

    const links: ILink[] = [];
    for (const run of runs) {
      const uri = service.getLinkData(run.urlId)?.uri;
      if (!uri) continue;
      if (this.options.acceptUri && !this.options.acceptUri(uri)) continue;

      let startRow = row;
      let startCol = run.startCol;
      let endRow = row;
      let endCol = run.endCol;

      // Merge contiguous wrapped segments sharing the same urlId upward.
      while (startCol === 0 && startRow > 0 && endRow - startRow + 1 < MAX_MERGED_LINES) {
        const prevLine = buffer.getLine(startRow - 1);
        if (!prevLine) break;
        const prevMaxCols = Math.min(cols, prevLine.length);
        if (prevMaxCols < cols) break;
        if (getCellUrlId(prevLine, prevMaxCols - 1, scratchCell) !== run.urlId) break;
        let col = prevMaxCols - 1;
        while (col > 0 && getCellUrlId(prevLine, col - 1, scratchCell) === run.urlId) {
          col -= 1;
        }
        startRow -= 1;
        startCol = col;
      }

      // Merge contiguous wrapped segments sharing the same urlId downward.
      while (endCol === cols && endRow + 1 < buffer.length && endRow - startRow + 1 < MAX_MERGED_LINES) {
        const nextLine = buffer.getLine(endRow + 1);
        if (!nextLine) break;
        const nextMaxCols = Math.min(cols, nextLine.length);
        if (nextMaxCols === 0 || getCellUrlId(nextLine, 0, scratchCell) !== run.urlId) break;
        let col = 1;
        while (col < nextMaxCols && getCellUrlId(nextLine, col, scratchCell) === run.urlId) {
          col += 1;
        }
        endRow += 1;
        endCol = col;
      }

      const range: IBufferRange = {
        start: { x: startCol + 1, y: startRow + 1 },
        end: { x: endCol, y: endRow + 1 },
      };

      links.push({
        range,
        text: uri,
        decorations: { pointerCursor: true, underline: true },
        activate: (event, text) => this.options.activate(event, text, range),
        hover: (event, text) => this.options.hover?.(event, text, range),
        leave: (event, text) => this.options.leave?.(event, text, range),
      });
    }

    callback(links.length > 0 ? links : undefined);
  }
}

export function getBuiltinOscLinkProvider(terminal: Terminal): ILinkProvider | undefined {
  const providers = (terminal as TerminalWithOscInternals)._core?._linkProviderService?.linkProviders;
  return Array.isArray(providers) ? providers[0] : undefined;
}

/**
 * Registers `provider` ahead of (and superseding when present) xterm 5.5's built-in
 * OscLinkProvider so OSC 8 links keep top priority without breaking mocked Terminals.
 */
export function registerOsc8LinkProvider(
  terminal: Terminal,
  provider: Osc8LinkProvider,
  builtinOscProvider?: ILinkProvider,
): IDisposable {
  const registration = terminal.registerLinkProvider(provider);
  const core = (terminal as TerminalWithOscInternals)._core;
  const providers = core?._linkProviderService?.linkProviders;
  if (!core?._oscLinkService || !Array.isArray(providers)) {
    return registration;
  }
  const index = providers.indexOf(provider);
  if (index <= 0) {
    return registration;
  }

  providers.splice(index, 1);
  const builtinIndex = builtinOscProvider ? providers.indexOf(builtinOscProvider) : -1;
  if (builtinIndex !== -1) {
    providers[builtinIndex] = provider;
  } else {
    providers.unshift(provider);
  }

  return {
    dispose: () => {
      const currentIndex = providers.indexOf(provider);
      if (currentIndex !== -1) {
        if (builtinIndex !== -1 && builtinOscProvider) {
          providers[currentIndex] = builtinOscProvider;
        } else {
          providers.splice(currentIndex, 1);
        }
      }
      registration.dispose();
    },
  };
}
