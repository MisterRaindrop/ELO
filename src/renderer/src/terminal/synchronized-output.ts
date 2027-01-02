import type { Terminal } from "@xterm/xterm";

// Bound a lost DEC 2026 end marker without buffering PTY data or blocking write acknowledgements.
export const synchronizedOutputTimeoutMs = 1_000;

interface ScreenRenderer {
  clear(): void;
  renderRows(start: number, end: number): void;
}

interface RenderService {
  _renderRows(start: number, end: number): void;
  _renderer: { value?: ScreenRenderer };
  setRenderer(renderer: ScreenRenderer): void;
  _isPaused?: boolean;
  _needsFullRefresh?: boolean;
  _pausedResizeTask?: { flush(): void };
}

// xterm 5.5 scrolls a native DOM viewport independently of renderRows.
// scrollToBottom() is synchronous, but the scrollbar normally follows on rAF.
interface ScrollViewport {
  syncScrollArea(immediate?: boolean): void;
  _innerRefresh?: () => void;
  _refreshAnimationFrame?: number | null;
  _viewportElement?: Pick<HTMLElement, "scrollTop">;
  _currentRowHeight?: number;
}

export function terminalViewport(terminal: Terminal): ScrollViewport | undefined {
  const viewport = (terminal as Terminal & { _core?: { viewport?: ScrollViewport } })._core?.viewport;
  return typeof viewport?.syncScrollArea === "function" ? viewport : undefined;
}

function terminalRenderService(terminal: Terminal): RenderService | undefined {
  return (terminal as Terminal & { _core?: { _renderService?: RenderService } })._core?._renderService;
}

/**
 * Synchronize xterm's DOM viewport scroll area and repair a DOM `scrollTop` lost
 * while hidden (`display: none`) even when xterm's cached `_lastScrollTop` matches.
 */
export function syncTerminalViewport(terminal: Terminal): void {
  const viewport = terminalViewport(terminal);
  if (!viewport) return;
  viewport.syncScrollArea(true);
  // A hidden viewport can lose its DOM scrollTop while xterm's cached
  // _lastScrollTop still matches. Let xterm suppress its own scroll event.
  const { _viewportElement: element, _currentRowHeight: rowHeight } = viewport;
  if (element && rowHeight && Math.abs(element.scrollTop - terminal.buffer.active.viewportY * rowHeight) >= 1) {
    viewport._innerRefresh?.();
  }
}

/**
 * xterm 5.5 pauses `RenderService` via an asynchronous `IntersectionObserver`
 * while a cached pane is `display: none`. When the tab activates, `_isPaused` is
 * still true during `useLayoutEffect`, deferring `handleResize` and `refreshRows`
 * until after the first paint. Resume it synchronously before fit and paint.
 */
export function resumeTerminalRenderer(terminal: Terminal): void {
  const service = terminalRenderService(terminal);
  if (!service?._isPaused) return;
  service._isPaused = false;
  try {
    service._pausedResizeTask?.flush();
  } catch {
    // Ignore if the renderer is already being torn down.
  }
  service._needsFullRefresh = false;
}

/**
 * Synchronously render all visible rows before the browser composites the next
 * frame, preventing 1-2 frame blank flashes on cached DOM or WebGL tab switches
 * and when unmasking a mirror replay. Respects any active hold installed by
 * `attachSynchronizedOutput` because `_renderRows` is wrapped there.
 */
export function paintTerminalNow(terminal: Terminal): boolean {
  const service = terminalRenderService(terminal);
  if (typeof service?._renderRows !== "function" || !service._renderer?.value) return false;
  resumeTerminalRenderer(terminal);
  try {
    service._renderRows(0, Math.max(0, terminal.rows - 1));
    return true;
  } catch {
    return false;
  }
}

function holdViewport(viewport: ScrollViewport): () => void {
  const { syncScrollArea, _innerRefresh: innerRefresh } = viewport;
  if (viewport._refreshAnimationFrame != null) {
    cancelAnimationFrame(viewport._refreshAnimationFrame);
    viewport._refreshAnimationFrame = null;
  }
  // RIS and parser scrolls can schedule a sync. A frame already being dispatched
  // calls _innerRefresh directly, bypassing syncScrollArea.
  viewport.syncScrollArea = () => undefined;
  if (innerRefresh) viewport._innerRefresh = () => undefined;
  return () => {
    viewport.syncScrollArea = syncScrollArea;
    if (innerRefresh) viewport._innerRefresh = innerRefresh;
  };
}

const snapshotMasks = new WeakMap<HTMLElement, { count: number; visibility: string }>();

/** Keep the native scrollbar hidden until the parser, marker restore and
 * synchronous paint have all finished. Warm replays keep the last painted
 * screen, even if restoring the mirror takes several display frames. */
export function holdSnapshotViewport(terminal: Pick<Terminal, "element">, gate?: SynchronizedOutputGate): () => void {
  const viewport = terminal.element?.querySelector<HTMLElement>(".xterm-viewport");
  const target = gate ? viewport : terminal.element;
  const release = gate?.holdReplay();
  if (!target) return release ?? (() => {});
  // When Chromium suspends animation frames, several queued resets may
  // enter xterm's asynchronous write buffer before the first callback.
  const mask = snapshotMasks.get(target) ?? { count: 0, visibility: target.style.visibility };
  snapshotMasks.set(target, mask);
  mask.count++;
  target.style.visibility = "hidden";
  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      release?.();
    } finally {
      if (--mask.count === 0) {
        snapshotMasks.delete(target);
        target.style.visibility = mask.visibility;
      }
    }
  };
}

export interface SynchronizedOutputGate {
  readonly active: boolean;
  /** Suppress intermediate paints across a multi-slice snapshot replay until the returned callback runs. */
  holdReplay(): () => void;
  dispose(): void;
}

/**
 * xterm 5.5 parses terminal output independently of its DOM/WebGL paints and has no DEC 2026
 * implementation. Gate its scheduled paint (including one queued before the begin marker).
 * The parser, flow control and input keep running, even across a large synchronized update.
 */
export function attachSynchronizedOutput(
  terminal: Terminal,
  onRelease?: () => void,
  onHold?: () => void,
): SynchronizedOutputGate | undefined {
  const service = (terminal as Terminal & { _core?: { _renderService?: RenderService } })._core?._renderService;
  if (typeof service?._renderRows !== "function" || typeof service.setRenderer !== "function" || !service._renderer)
    return;

  const renderRows = service._renderRows;
  const rendererSlot = service._renderer;
  const setRenderer = service.setRenderer;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let replayHolds = 0;
  const viewport = terminalViewport(terminal);
  let restoreViewport: (() => void) | undefined;
  let disposed = false;
  let restoreRenderer: (() => void) | undefined;
  let clearBeforePaint: (() => void) | undefined;
  const isHeld = (): boolean => deadline !== undefined || replayHolds > 0;
  service._renderRows = (start, end) => {
    if (isHeld()) return;
    clearBeforePaint?.();
    clearBeforePaint = undefined;
    renderRows.call(service, start, end);
  };

  function flushIfReleased(notify = false): void {
    if (disposed || isHeld()) return;
    restoreRenderer?.();
    restoreRenderer = undefined;
    restoreViewport?.();
    restoreViewport = undefined;
    syncTerminalViewport(terminal);
    terminal.refresh(0, terminal.rows - 1);
    paintTerminalNow(terminal);
    if (notify) onRelease?.();
  }

  function releaseDec2026(notify = false): void {
    if (deadline === undefined) return;
    clearTimeout(deadline);
    deadline = undefined;
    flushIfReleased(notify);
  }

  function holdRenderer(renderer: ScreenRenderer): void {
    restoreRenderer?.();
    const clear = renderer.clear;
    const draw = renderer.renderRows;
    // A buffer switch clears the screen immediately. DOM focus and selection changes can paint
    // rows directly too, bypassing the render service's scheduled paint.
    renderer.renderRows = () => {};
    renderer.clear = () => {
      clearBeforePaint = () => {
        if (rendererSlot.value === renderer) clear.call(renderer);
      };
    };
    restoreRenderer = () => {
      renderer.clear = clear;
      renderer.renderRows = draw;
    };
  }
  service.setRenderer = (renderer) => {
    if (isHeld() && renderer) holdRenderer(renderer);
    setRenderer.call(service, renderer);
  };

  function ensureHeld(): void {
    if (!restoreViewport && viewport) restoreViewport = holdViewport(viewport);
    if (!restoreRenderer && rendererSlot.value) holdRenderer(rendererSlot.value);
  }

  function holdDec2026(): void {
    if (disposed || deadline !== undefined) return;
    onHold?.();
    deadline = setTimeout(() => {
      releaseDec2026(true);
    }, synchronizedOutputTimeoutMs);
    ensureHeld();
  }

  const handlers = [
    terminal.parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      if (params.includes(2026)) holdDec2026();
      return false; // Other modes in the same CSI still belong to xterm.
    }),
    terminal.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (params.includes(2026)) releaseDec2026();
      return false;
    }),
    terminal.parser.registerCsiHandler({ prefix: "?", intermediates: "$", final: "p" }, (params) => {
      if (params[0] !== 2026) return false;
      terminal.input(`\x1b[?2026;${deadline === undefined ? 2 : 1}$y`, false);
      return true;
    }),
    terminal.parser.registerEscHandler({ final: "c" }, () => {
      releaseDec2026();
      return false;
    }),
  ];

  return {
    get active() {
      return isHeld();
    },
    holdReplay() {
      if (disposed) return () => undefined;
      onHold?.();
      replayHolds += 1;
      ensureHeld();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (replayHolds > 0) replayHolds -= 1;
        flushIfReleased(true);
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      restoreViewport?.();
      restoreViewport = undefined;
      replayHolds = 0;
      if (deadline !== undefined) clearTimeout(deadline);
      deadline = undefined;
      restoreRenderer?.();
      restoreRenderer = undefined;
      service.setRenderer = setRenderer;
      service._renderRows = renderRows;
      for (const handler of handlers) handler.dispose();
    },
  };
}
