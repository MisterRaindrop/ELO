import type { Terminal } from "@xterm/xterm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachSynchronizedOutput,
  paintTerminalNow,
  resumeTerminalRenderer,
  synchronizedOutputTimeoutMs,
  syncTerminalViewport,
} from "./synchronized-output";

function fixture() {
  vi.useFakeTimers();
  const handlers = new Map<string, (params: number[]) => boolean>();
  const buffer = { viewportY: 10, baseY: 100 };
  const element = { scrollTop: 160 };
  const innerRefresh = vi.fn(() => { element.scrollTop = buffer.viewportY * 16; });
  const syncScrollArea = vi.fn((immediate?: boolean): void => {
    if (immediate && viewport._lastScrollTop !== buffer.viewportY * 16) viewport._innerRefresh();
  });
  const viewport = {
    syncScrollArea,
    _innerRefresh: innerRefresh,
    _refreshAnimationFrame: null as number | null,
    _viewportElement: element,
    _currentRowHeight: 16,
    _lastScrollTop: element.scrollTop,
  };
  const renderer = { clear: vi.fn(), renderRows: vi.fn() };
  const service = { _renderer: { value: renderer }, _renderRows: vi.fn(), setRenderer: vi.fn() };
  const terminal = {
    _core: { _renderService: service, viewport },
    buffer: { active: buffer },
    rows: 24,
    refresh: vi.fn(),
    parser: {
      registerCsiHandler({ final }: { final: string }, handler: (params: number[]) => boolean) {
        handlers.set(final, handler);
        return { dispose: () => handlers.delete(final) };
      },
      registerEscHandler: () => ({ dispose: vi.fn() }),
    },
  };
  const gate = attachSynchronizedOutput(terminal as unknown as Terminal)!;
  return {
    gate, terminal, buffer, viewport, element, syncScrollArea, innerRefresh,
    begin: () => handlers.get("h")!([2026]),
    end: () => handlers.get("l")!([2026]),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("synchronized output viewport", () => {
  it("freezes DEC 2026 scrolls and commits only the final viewport before painting", () => {
    const t = fixture();
    t.begin();
    t.buffer.viewportY = 0;
    t.viewport.syncScrollArea(true);
    t.viewport._innerRefresh();
    expect(t.gate.active).toBe(true);
    expect(t.syncScrollArea).not.toHaveBeenCalled();
    expect(t.innerRefresh).not.toHaveBeenCalled();
    expect(t.element.scrollTop).toBe(160);
    t.buffer.viewportY = 80;
    t.end();
    expect(t.gate.active).toBe(false);
    expect(t.syncScrollArea).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.innerRefresh).toHaveBeenCalledOnce();
    expect(t.innerRefresh).toHaveBeenCalledBefore(t.terminal.refresh);
    expect(t.element.scrollTop).toBe(80 * 16);
    t.gate.dispose();
  });

  it("keeps the viewport frozen when replay ends inside DEC 2026", () => {
    const t = fixture();
    const release = t.gate.holdReplay();
    t.begin();
    release();
    release();
    t.viewport.syncScrollArea(true);
    t.viewport._innerRefresh();
    expect(t.gate.active).toBe(true);
    expect(t.syncScrollArea).not.toHaveBeenCalled();
    expect(t.innerRefresh).not.toHaveBeenCalled();
    expect(t.terminal.refresh).not.toHaveBeenCalled();
    t.end();
    expect(t.syncScrollArea).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.viewport._innerRefresh).toBe(t.innerRefresh);
    t.gate.dispose();
  });

  it("waits for all replay holds even if DEC 2026 times out first", () => {
    const t = fixture();
    t.begin();
    const first = t.gate.holdReplay();
    const second = t.gate.holdReplay();
    vi.advanceTimersByTime(synchronizedOutputTimeoutMs);
    first();
    expect(t.syncScrollArea).not.toHaveBeenCalled();
    expect(t.gate.active).toBe(true);
    second();
    expect(t.syncScrollArea).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.gate.active).toBe(false);
    t.gate.dispose();
  });

  it.each(["replay", "DEC 2026"])("blocks a viewport frame already queued before %s", (mode) => {
    const t = fixture();
    const cancel = vi.fn();
    vi.stubGlobal("cancelAnimationFrame", cancel);
    const queued = () => t.viewport._innerRefresh();
    t.viewport._refreshAnimationFrame = 42;
    if (mode === "replay") t.gate.holdReplay();
    else t.begin();
    expect(cancel).toHaveBeenCalledExactlyOnceWith(42);
    expect(t.viewport._refreshAnimationFrame).toBeNull();
    queued(); // Simulate dispatch racing cancellation.
    expect(t.innerRefresh).not.toHaveBeenCalled();
    t.gate.dispose();
  });

  it("repairs a lost DOM scrollTop even when xterm's cache matches the reading position", () => {
    const t = fixture();
    const release = t.gate.holdReplay();
    t.element.scrollTop = 0;
    release();
    expect(t.syncScrollArea).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.innerRefresh).toHaveBeenCalledOnce();
    expect(t.element.scrollTop).toBe(160);
    t.gate.dispose();
  });

  it("restores both methods on disposal without a final sync or late paint", () => {
    const t = fixture();
    t.begin();
    const release = t.gate.holdReplay();
    t.gate.dispose();
    release();
    vi.advanceTimersByTime(synchronizedOutputTimeoutMs);
    expect(t.gate.active).toBe(false);
    expect(t.viewport.syncScrollArea).toBe(t.syncScrollArea);
    expect(t.viewport._innerRefresh).toBe(t.innerRefresh);
    expect(t.syncScrollArea).not.toHaveBeenCalled();
    expect(t.innerRefresh).not.toHaveBeenCalled();
    expect(t.terminal.refresh).not.toHaveBeenCalled();
  });

  it("unpauses a hidden RenderService, flushes deferred resize, and paints synchronously unless held", () => {
    const t = fixture();
    const flush = vi.fn();
    const service = t.terminal._core._renderService as unknown as {
      _isPaused?: boolean;
      _needsFullRefresh?: boolean;
      _pausedResizeTask?: { flush(): void };
      _renderRows: (start: number, end: number) => void;
    };
    const rawRenderRows = service._renderRows;
    service._isPaused = true;
    service._needsFullRefresh = true;
    service._pausedResizeTask = { flush };

    // While held, synchronous paint unpauses cleanly without bypassing the hold.
    const release = t.gate.holdReplay();
    expect(paintTerminalNow(t.terminal as unknown as Terminal)).toBe(true);
    expect(service._isPaused).toBe(false);
    expect(service._needsFullRefresh).toBe(false);
    expect(flush).toHaveBeenCalledOnce();
    expect(t.terminal.refresh).not.toHaveBeenCalled();

    // Once released, flushIfReleased syncs viewport and paints synchronously.
    t.element.scrollTop = 0;
    release();
    expect(t.element.scrollTop).toBe(160);
    expect(t.terminal.refresh).toHaveBeenCalledWith(0, 23);
    expect(rawRenderRows).toBeDefined();

    // Explicit syncTerminalViewport repairs lost DOM scrollTop outside a hold too.
    t.element.scrollTop = 0;
    syncTerminalViewport(t.terminal as unknown as Terminal);
    expect(t.element.scrollTop).toBe(160);

    // Calling resumeTerminalRenderer when already unpaused is a no-op.
    resumeTerminalRenderer(t.terminal as unknown as Terminal);
    expect(flush).toHaveBeenCalledOnce();
    t.gate.dispose();
  });
});
