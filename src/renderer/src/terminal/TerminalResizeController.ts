interface ResizeTarget {
  readonly cols: number;
  readonly rows: number;
  refresh(start: number, end: number): void;
  resize(columns: number, rows: number): void;
}

interface ResizeOptions {
  container: Pick<HTMLElement, "clientWidth" | "clientHeight">;
  terminal: ResizeTarget;
  fit(): void;
  resetViewport?(): void;
  /** Renderer, cell metrics and other layout inputs independent of the container size. */
  metricsKey?(): string;
  connectionId(): string | null;
  onResize(connectionId: string, columns: number, rows: number): void;
  onReady(columns: number, rows: number): void;
}

const resizeQuietPeriodMs = 120;

/** Fit activations immediately, but let the PTY see only the settled layout. */
export class TerminalResizeController {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private refreshPending = false;
  private viewportPending = false;
  private resettingViewport = false;
  private fittedBounds?: { width: number; height: number; observed?: boolean };
  private lastFit?: { width: number; height: number; key: string; cols: number; rows: number };
  private disposed = false;
  private replayingSnapshot = false;
  private fitAfterSnapshot = false;
  private lastReport: { connectionId: string | null; columns: number; rows: number } | undefined;
  /** The initial grid, or the last snapshot grid kept while waiting for the first fit. */
  private unfittedSize: { columns: number; rows: number };

  constructor(private readonly options: ResizeOptions) {
    this.unfittedSize = { columns: options.terminal.cols, rows: options.terminal.rows };
  }

  private canFit(): boolean {
    const { container } = this.options;
    return container.clientWidth > 0 && container.clientHeight > 0;
  }

  /** Return false only when the cached pane and cell measurements are still valid. */
  private fitIfNeeded(): boolean {
    const { container, terminal } = this.options;
    const { clientWidth: width, clientHeight: height } = container;
    const key = this.options.metricsKey?.();
    const last = this.lastFit;
    if (last && width > 0 && height > 0 && last.width === width && last.height === height && last.key === key &&
      last.cols === terminal.cols && last.rows === terminal.rows) return false;
    this.options.fit();
    // Without a metrics provider, callers may be notifying a new font measurement.
    this.lastFit = key === undefined ? undefined : { width, height, key, cols: terminal.cols, rows: terminal.rows };
    return true;
  }

  /** Fit synchronously before activation paints, preserving the quiet period for PTY reports. */
  activate(width: number, height: number): void {
    if (this.disposed || this.replayingSnapshot) return;
    this.fitIfNeeded();
    this.reportAfterFit(width, height);
  }

  private hasPaneSize(): boolean {
    const { terminal } = this.options;
    // An explicit resize also establishes a pane grid, even if the container is hidden.
    return this.lastReport !== undefined
      || terminal.cols !== this.unfittedSize.columns
      || terminal.rows !== this.unfittedSize.rows;
  }

  /** A local fit is ready for paint. Opening a terminal needs its grid immediately. */
  reportAfterFit(width = this.options.container.clientWidth, height = this.options.container.clientHeight): void {
    if (this.disposed) return;
    this.fittedBounds = { width, height };
    this.armTimer();
    if (this.options.connectionId() === null && !this.replayingSnapshot && this.canFit()) this.report(false);
  }

  observe(width: number, height: number): void {
    if (this.fittedBounds?.width === width && this.fittedBounds.height === height) {
      this.fittedBounds.observed = true;
      return;
    }
    this.schedule();
  }

  schedule(refresh = false): void {
    if (this.disposed) return;
    this.fittedBounds = undefined;
    this.refreshPending ||= refresh;
    this.viewportPending ||= refresh;
    this.armTimer();
  }

  private armTimer(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      const fitted = this.fittedBounds;
      this.fittedBounds = undefined;
      if (this.replayingSnapshot) {
        this.fitAfterSnapshot = true;
        return;
      }
      if (!this.canFit()) return;
      // Recheck late cell and scrollbar measurements without repeating an unchanged fit.
      if (!fitted || this.refreshPending || this.lastFit) this.fitAndRefresh(false);
      this.report(false);
    }, resizeQuietPeriodMs);
  }

  /** Switching renderers can change cell metrics during a pane transition. Keep its trailing report. */
  rendererChanged(): void {
    // A shared atlas rebuild synchronously reattaches the renderer. The outer sync owns its fit.
    if (this.disposed || this.resettingViewport) return;
    if (this.replayingSnapshot) {
      this.schedule();
      this.refreshPending = true;
    } else if (this.canFit()) {
      this.fitAndRefresh(true);
      this.reportAfterFit();
    }
  }

  /** Replay the mirror's bytes on their source grid, then apply the pane's real geometry before
   * the next live write. The temporary geometry is local and is never reported to the PTY. */
  beginSnapshot(columns: number, rows: number): () => void {
    const { terminal } = this.options;
    const paneColumns = terminal.cols, paneRows = terminal.rows;
    const hasPaneSize = this.hasPaneSize();
    this.replayingSnapshot = true;
    if (columns !== paneColumns || rows !== paneRows) terminal.resize(columns, rows);
    return () => {
      if (this.disposed) return;
      this.replayingSnapshot = false;
      const fitAfterSnapshot = this.fitAfterSnapshot;
      this.fitAfterSnapshot = false;
      const canFit = this.canFit();
      if (canFit && (fitAfterSnapshot || this.timer !== undefined || !hasPaneSize)) {
        // Fit directly from the snapshot grid. An intermediate shrink clips alternate-screen rows.
        this.fitAndRefresh(false);
        if (this.timer !== undefined || !hasPaneSize) this.reportAfterFit();
        else this.report(false);
      } else if (hasPaneSize) {
        if (terminal.cols !== paneColumns || terminal.rows !== paneRows) terminal.resize(paneColumns, paneRows);
      } else {
        this.unfittedSize = { columns, rows };
      }
    };
  }

  /** Retry with the measured grid, or the last real pane grid if it is temporarily hidden. */
  retry(): void {
    if (this.disposed || this.replayingSnapshot) return;
    if (this.canFit()) this.sync(false, true);
    else if (this.hasPaneSize()) this.options.onReady(this.options.terminal.cols, this.options.terminal.rows);
  }

  /** Effects and font measurements need a synchronous local fit, even inside a quiet period. */
  sync(refresh = false, forceReport = false): void {
    if (this.disposed) return;
    if (this.replayingSnapshot) {
      this.fitAfterSnapshot = true;
      this.refreshPending ||= refresh;
      // Keep parsing on the source grid while a new font measurement settles.
      if (this.timer !== undefined || this.lastFit?.key !== this.options.metricsKey?.()) this.armTimer();
      return;
    }
    if (!this.canFit()) return;
    const refitted = this.fitAndRefresh(refresh);
    const connectionId = this.options.connectionId();
    // An explicit connect may reuse the original grid once both the observer and
    // a cached fit confirm it. A new measurement or changed grid still has to settle.
    const confirmedInitialGrid = this.fittedBounds?.observed && !refitted && !this.hasPaneSize();
    const settling = this.timer !== undefined || (refitted && this.lastReport?.connectionId === connectionId);
    if (!forceReport && connectionId && settling && !confirmedInitialGrid) {
      this.reportAfterFit();
      return;
    }
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.fittedBounds = undefined;
    this.report(forceReport);
  }

  private fitAndRefresh(refresh: boolean): boolean {
    refresh ||= this.refreshPending;
    this.refreshPending = false;
    const { terminal } = this.options;
    if (this.viewportPending) {
      this.viewportPending = false;
      this.resettingViewport = true;
      try {
        this.options.resetViewport?.();
      } finally {
        this.resettingViewport = false;
      }
    }
    const refitted = this.fitIfNeeded();
    if (refresh) terminal.refresh(0, Math.max(0, terminal.rows - 1));
    return refitted;
  }

  private report(forceReport: boolean): void {
    // A local repaint (DPI, focus, theme) is not a PTY resize. Only a new
    // connection or a changed cell grid should cause the shell to redraw.
    const connectionId = this.options.connectionId();
    const { cols: columns, rows } = this.options.terminal;
    const last = this.lastReport;
    if (!forceReport && last?.connectionId === connectionId && last.columns === columns && last.rows === rows) return;
    this.lastReport = { connectionId, columns, rows };
    if (connectionId) this.options.onResize(connectionId, columns, rows);
    else this.options.onReady(columns, rows);
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }
}
