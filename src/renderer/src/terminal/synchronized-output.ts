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
  if (typeof service?._renderRows !== "function" || typeof service.setRenderer !== "function" || !service._renderer) return;

  const renderRows = service._renderRows;
  const rendererSlot = service._renderer;
  const setRenderer = service.setRenderer;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let replayHolds = 0;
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
    terminal.refresh(0, terminal.rows - 1);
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

  function ensureRendererHeld(): void {
    if (!restoreRenderer && rendererSlot.value) holdRenderer(rendererSlot.value);
  }

  function holdDec2026(): void {
    if (disposed || deadline !== undefined) return;
    onHold?.();
    deadline = setTimeout(() => {
      releaseDec2026(true);
    }, synchronizedOutputTimeoutMs);
    ensureRendererHeld();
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
    terminal.parser.registerEscHandler({ final: "c" }, () => { releaseDec2026(); return false; }),
  ];

  return {
    get active() { return isHeld(); },
    holdReplay() {
      if (disposed) return () => undefined;
      onHold?.();
      replayHolds += 1;
      ensureRendererHeld();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (replayHolds > 0) replayHolds -= 1;
        flushIfReleased(true);
      };
    },
    dispose() {
      disposed = true;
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
