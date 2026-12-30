import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalResizeController } from "./TerminalResizeController";

function fixture(metricsKey?: () => string) {
  const container = { clientWidth: 800, clientHeight: 480 };
  const terminal = { cols: 80, rows: 24, refresh: vi.fn(), resize(columns: number, rows: number) { this.cols = columns; this.rows = rows; } };
  let connectionId: string | null = "connection-1";
  const fit = vi.fn(() => {
    terminal.cols = Math.floor(container.clientWidth / 10);
    terminal.rows = Math.floor(container.clientHeight / 20);
  });
  const onResize = vi.fn(), onReady = vi.fn(), resetViewport = vi.fn();
  const controller = new TerminalResizeController({
    container, terminal, fit, resetViewport, metricsKey, connectionId: () => connectionId, onResize, onReady,
  });
  return { container, terminal, fit, resetViewport, onResize, onReady, controller,
    setConnection(id: string | null) { connectionId = id; } };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("TerminalResizeController", () => {
  it("shares fits across activation, observer echoes and reconnects, invalidating on new metrics or a reset grid", () => {
    let metrics = "dom/font1/1x";
    const test = fixture(() => metrics);
    test.controller.activate(800, 480);
    test.controller.observe(800, 480);
    test.controller.sync(true);
    test.setConnection("connection-2");
    test.controller.sync();
    expect(test.fit).toHaveBeenCalledOnce();
    expect(test.onResize).toHaveBeenCalledTimes(2);
    for (const key of ["dom/font2/1x", "dom/font2/2x", "webgl/font2/2x"]) {
      metrics = key;
      test.controller.rendererChanged();
      test.controller.sync(true);
    }
    expect(test.fit).toHaveBeenCalledTimes(4);
    const finish = test.controller.beginSnapshot(120, 40);
    test.controller.sync();
    finish();
    expect(test.fit).toHaveBeenCalledTimes(5);
    expect(test.terminal).toMatchObject({ cols: 80, rows: 24 });
    expect(test.onResize).toHaveBeenCalledTimes(2);
  });
  it("coalesces a continuous drag and fits xterm and the PTY to only its final dimensions", () => {
    const test = fixture();
    test.controller.sync();
    test.fit.mockClear(); test.onResize.mockClear();
    for (const width of [780, 720, 680, 540, 430]) {
      test.container.clientWidth = width;
      test.controller.schedule();
      test.controller.schedule(true); // ResizeObserver plus window / visualViewport
      vi.advanceTimersByTime(30);
    }
    expect(test.fit).not.toHaveBeenCalled();
    expect(test.onResize).not.toHaveBeenCalled();
    expect(test.terminal.cols).toBe(80);
    vi.advanceTimersByTime(90);
    expect(test.fit).toHaveBeenCalledOnce();
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 43, 24);
    expect(test.terminal.refresh).toHaveBeenCalledExactlyOnceWith(0, 23);
  });

  it("resets a shared renderer once before fitting, even if the reset reattaches it", () => {
    const test = fixture();
    test.resetViewport.mockImplementation(() => test.controller.rendererChanged());
    test.controller.schedule(true);
    test.controller.schedule(true);
    test.controller.observe(800, 480);
    vi.advanceTimersByTime(120);
    expect(test.resetViewport).toHaveBeenCalledOnce();
    expect(test.resetViewport).toHaveBeenCalledBefore(test.fit);
    expect(test.fit).toHaveBeenCalledOnce();
    expect(test.terminal.refresh).toHaveBeenCalledExactlyOnceWith(0, 23);
  });

  it("checks cached metrics after a viewport reset and still repaints when the grid is reusable", () => {
    let metrics = "webgl/1x";
    const test = fixture(() => metrics);
    test.controller.sync();
    test.resetViewport.mockImplementation(() => {
      metrics = "webgl/2x";
      test.controller.rendererChanged();
    });
    test.controller.schedule(true);
    vi.advanceTimersByTime(120);
    expect(test.fit).toHaveBeenCalledTimes(2);
    test.controller.schedule(true);
    vi.advanceTimersByTime(120);
    expect(test.resetViewport).toHaveBeenCalledTimes(2);
    expect(test.fit).toHaveBeenCalledTimes(2);
    expect(test.terminal.refresh).toHaveBeenCalledTimes(2);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 80, 24);
  });

  it("replays at the snapshot width and applies a concurrent pane resize once, without reporting the temporary grid", () => {
    const test = fixture();
    test.controller.sync();
    const resize = vi.spyOn(test.terminal, "resize");
    test.onResize.mockClear();
    const finish = test.controller.beginSnapshot(120, 40);
    test.container.clientWidth = 430;
    test.controller.schedule(true);
    vi.advanceTimersByTime(120);
    expect(test.terminal).toMatchObject({ cols: 120, rows: 40 });
    expect(test.onResize).not.toHaveBeenCalled();
    expect(test.resetViewport).not.toHaveBeenCalled();
    finish();
    expect(test.resetViewport).toHaveBeenCalledOnce();
    expect(resize.mock.calls).toEqual([[120, 40]]);
    expect(test.terminal).toMatchObject({ cols: 43, rows: 24 });
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 43, 24);
  });

  it("fits straight to the final 120×40 from a wide snapshot even when the pane was 80×24", () => {
    const test = fixture();
    test.controller.sync();
    const resize = vi.spyOn(test.terminal, "resize");
    const finish = test.controller.beginSnapshot(120, 40);
    Object.assign(test.container, { clientWidth: 1_200, clientHeight: 800 });
    test.controller.sync(true);
    expect(test.onResize.mock.calls).toEqual([["connection-1", 80, 24]]);
    finish();
    expect(resize.mock.calls).toEqual([[120, 40]]);
    expect(test.fit).toHaveBeenCalledTimes(2);
    expect(test.onResize.mock.calls).toEqual([["connection-1", 80, 24], ["connection-1", 120, 40]]);
  });

  it("keeps each snapshot's grid while the pane is hidden and waits for its first fit", () => {
    const test = fixture();
    const resize = vi.spyOn(test.terminal, "resize");
    Object.assign(test.container, { clientWidth: 0, clientHeight: 0 });
    const finish = test.controller.beginSnapshot(120, 40);
    test.controller.sync(true);
    finish();
    expect(test.terminal).toMatchObject({ cols: 120, rows: 40 });
    test.controller.beginSnapshot(125, 41)();
    expect(resize.mock.calls).toEqual([[120, 40], [125, 41]]);
    expect(test.terminal).toMatchObject({ cols: 125, rows: 41 });
    expect(test.fit).not.toHaveBeenCalled();
    expect(test.onResize).not.toHaveBeenCalled();
    Object.assign(test.container, { clientWidth: 1_200, clientHeight: 800 });
    test.controller.sync();
    expect(test.terminal).toMatchObject({ cols: 120, rows: 40 });
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 120, 40);
  });

  it("does not notify the shell when a drag returns to the same cell grid", () => {
    const test = fixture();
    test.controller.sync(); test.onResize.mockClear();
    test.container.clientWidth = 450; test.controller.schedule();
    vi.advanceTimersByTime(60);
    test.container.clientWidth = 800; test.controller.schedule(true);
    vi.advanceTimersByTime(120);
    expect(test.onResize).not.toHaveBeenCalled();
    expect(test.terminal.refresh).toHaveBeenCalled();
  });

  it("repaints DPI, focus and theme changes without reporting unchanged dimensions", () => {
    const test = fixture();
    test.controller.sync(); test.onResize.mockClear();
    test.controller.sync(true);
    test.controller.schedule(true);
    vi.advanceTimersByTime(120);
    expect(test.terminal.refresh).toHaveBeenCalledTimes(2);
    expect(test.onResize).not.toHaveBeenCalled();
  });

  it("reports the locally fitted activation grid without fitting it again for the observer echo", () => {
    const test = fixture();
    test.fit();
    test.controller.reportAfterFit(800, 480);
    test.controller.observe(800, 480);
    vi.advanceTimersByTime(119);
    expect(test.onResize).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 80, 24);
    expect(test.fit).toHaveBeenCalledOnce();
  });

  it("keeps the trailing PTY report when a renderer attaches during an activation transition", () => {
    const test = fixture();
    test.controller.reportAfterFit(800, 480);
    test.container.clientWidth = 700;
    test.controller.observe(700, 480);
    test.controller.rendererChanged();
    expect(test.terminal.cols).toBe(70);
    expect(test.onResize).not.toHaveBeenCalled();
    test.container.clientWidth = 600;
    test.controller.observe(600, 480);
    vi.advanceTimersByTime(120);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 60, 24);
  });

  it("fits 92×64 on activation but reports only 92×65 after the renderer, observer and font callbacks settle", () => {
    let metrics = "dom/font1";
    const test = fixture(() => metrics);
    Object.assign(test.container, { clientWidth: 920, clientHeight: 1_280 });
    test.controller.activate(920, 1_280);
    expect(test.terminal).toMatchObject({ cols: 92, rows: 64 });
    test.controller.observe(920, 1_280);
    test.controller.sync(true); // The connection effect runs before the mirror request.
    vi.advanceTimersByTime(60);
    metrics = "webgl/font1";
    test.controller.rendererChanged();
    test.controller.sync(true); // The preferences effect runs on the next animation frame.
    expect(test.fit).toHaveBeenCalledTimes(2);
    expect(test.onResize).not.toHaveBeenCalled();

    vi.advanceTimersByTime(40);
    test.container.clientHeight = 1_300;
    test.controller.observe(920, 1_300);
    vi.advanceTimersByTime(30);
    metrics = "webgl/font2";
    test.controller.sync();
    expect(test.terminal).toMatchObject({ cols: 92, rows: 65 });
    vi.advanceTimersByTime(119);
    expect(test.onResize).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 92, 65);
    expect(test.fit).toHaveBeenCalledTimes(3);
  });

  it("waits for layout even when activation initially fits xterm's default grid", () => {
    const test = fixture(() => "dom");
    test.controller.activate(800, 480);
    test.controller.sync(true);
    test.container.clientHeight = 500;
    test.controller.observe(800, 500);
    vi.advanceTimersByTime(120);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 80, 25);
  });

  it("starts a quiet period for a renderer change even outside activation", () => {
    const test = fixture();
    Object.assign(test.container, { clientWidth: 920, clientHeight: 1_280 });
    test.controller.rendererChanged();
    expect(test.terminal.rows).toBe(64);
    vi.advanceTimersByTime(90);
    test.container.clientHeight = 1_300;
    test.controller.observe(920, 1_300);
    vi.advanceTimersByTime(119);
    expect(test.onResize).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 92, 65);
  });

  it.each([true, false])("rechecks font metrics at fixed bounds (during replay %s)", (replaying) => {
    let cellHeight = 21;
    const test = fixture(() => String(cellHeight));
    Object.assign(test.container, { clientWidth: 920, clientHeight: 1_300 });
    test.fit.mockImplementation(() => test.terminal.resize(92, Math.floor(test.container.clientHeight / cellHeight)));
    test.controller.sync();
    test.onResize.mockClear();

    const finish = replaying ? test.controller.beginSnapshot(120, 40) : undefined;
    cellHeight = 20.25;
    test.controller.sync();
    finish?.();
    expect(test.terminal.rows).toBe(64);
    vi.advanceTimersByTime(119);
    expect(test.onResize).not.toHaveBeenCalled();
    cellHeight = 20;
    vi.advanceTimersByTime(1);
    expect(test.terminal.rows).toBe(65);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 92, 65);
  });

  it.each([true, false])("fits the latest pane before restoring scroll without flushing the activation report (sync during replay %s)", (sync) => {
    const test = fixture();
    Object.assign(test.container, { clientWidth: 920, clientHeight: 1_280 });
    test.controller.activate(920, 1_280);
    const finish = test.controller.beginSnapshot(120, 40);
    vi.advanceTimersByTime(90);
    test.container.clientHeight = 1_300;
    test.controller.observe(920, 1_300);
    if (sync) test.controller.sync(true);
    expect(test.terminal).toMatchObject({ cols: 120, rows: 40 });
    finish();
    expect(test.terminal).toMatchObject({ cols: 92, rows: 65 });
    vi.advanceTimersByTime(119);
    expect(test.onResize).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 92, 65);
  });

  it("opens immediately on activation and lets an explicit retry bypass a pending report", () => {
    const test = fixture();
    test.setConnection(null);
    test.controller.activate(800, 480);
    expect(test.onReady).toHaveBeenCalledExactlyOnceWith(80, 24);
    test.setConnection("connection-1");
    test.container.clientWidth = 920;
    test.controller.activate(920, 480);
    test.controller.retry();
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 92, 24);
    vi.advanceTimersByTime(120);
    expect(test.onResize).toHaveBeenCalledTimes(1);
  });

  it("notifies a replacement connection even when the grid is unchanged", () => {
    const test = fixture();
    test.setConnection(null); test.controller.sync(); test.controller.sync();
    expect(test.onReady).toHaveBeenCalledExactlyOnceWith(80, 24);
    test.setConnection("new-connection"); test.controller.sync();
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("new-connection", 80, 24);
  });

  it("skips hidden containers and synchronizes when shown", () => {
    const test = fixture();
    test.container.clientWidth = 0;
    test.controller.schedule(true); vi.advanceTimersByTime(120);
    expect(test.fit).not.toHaveBeenCalled();
    expect(test.onResize).not.toHaveBeenCalled();
    test.container.clientWidth = 800; test.controller.sync(true);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 80, 24);
  });

  it("cancels pending work on disposal", () => {
    const test = fixture();
    test.controller.schedule(true); test.controller.dispose();
    vi.advanceTimersByTime(500);
    test.controller.schedule(); test.controller.sync();
    expect(test.fit).not.toHaveBeenCalled();
    expect(test.onResize).not.toHaveBeenCalled();
  });

  it("uses the latest connection when a pending resize settles", () => {
    const test = fixture();
    test.controller.schedule(); test.setConnection("new-connection");
    vi.advanceTimersByTime(120);
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("new-connection", 80, 24);
  });

  it("cancels a pending resize when activation or a font change fits immediately", () => {
    const test = fixture();
    test.controller.schedule(true); test.container.clientWidth = 600;
    test.controller.sync(); vi.advanceTimersByTime(500);
    expect(test.fit).toHaveBeenCalledOnce();
    expect(test.onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 60, 24);
    expect(test.terminal.refresh).toHaveBeenCalledOnce();
  });
});
