// @vitest-environment jsdom

// A real xterm in the view and the main process's real mirror behind it: the wheel after a view
// is redrawn from the mirror, which a mocked xterm cannot show.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import headless from "@xterm/headless";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";
import { ipcChannels } from "../../../shared/contracts";
import { synchronizedOutputTimeoutMs, terminalViewport } from "./synchronized-output";
import type { TerminalChunk, TerminalExitListener, TerminalHistoryPageRequest } from "../../../shared/contracts";
import { TerminalDelivery, TerminalMirrors } from "../../../main/terminal/terminal-mirror";

const xterm = vi.hoisted(() => {
  // jsdom has no canvas; xterm falls back without one but jsdom reports every attempt as an error.
  HTMLCanvasElement.prototype.getContext = (() => null) as typeof HTMLCanvasElement.prototype.getContext;
  return { instances: [] as unknown[] };
});
vi.mock("@xterm/xterm", async (importOriginal) => {
  const real = await importOriginal<typeof import("@xterm/xterm")>();
  class RecordedTerminal extends real.Terminal {
    constructor(...args: ConstructorParameters<typeof real.Terminal>) {
      super(...args);
      xterm.instances.push(this);
    }
  }
  return { ...real, Terminal: RecordedTerminal };
});
vi.mock("./terminal-gpu", () => ({
  showGpuRenderer: () => undefined,
  hideGpuRenderer: () => undefined,
  dropGpuRenderer: () => undefined,
  markGpuRendererShown: () => false,
  gpuCanvasDevicePixels: () => undefined,
  gpuRendererState: () => "none",
  repaint: () => undefined,
}));
vi.mock("./terminal-addons", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./terminal-addons")>()),
  attachInlineImages: () => () => undefined,
  attachLigatures: () => () => undefined,
}));

import { TerminalView } from "./TerminalView";
import { linesPerWheelReport } from "./WheelReportPacer";

const cellWidth = 8;
const cellHeight = 16;

beforeEach(() => {
  xterm.instances.length = 0;
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined), send: vi.fn() });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
  }));
  // jsdom lays nothing out; give xterm's character measure a size so it can place the pointer.
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? cellWidth * 32 : 0;
  });
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("xterm-char-measure-element") ? cellHeight : 0;
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

type XtermWithCore = Terminal & { _core: { coreMouseService: { activeEncoding: string } } };

/** A session's view fed through the main process's mirror, as App wires it. */
async function mountSession(
  props: Pick<
    React.ComponentProps<typeof TerminalView>,
    "historySource" | "scrollback" | "parkedScroll" | "restoreFromMirror"
  > = {},
) {
  const mirrors = new TerminalMirrors();
  let listener: ((chunk: TerminalChunk) => void) | undefined;
  mirrors.open("c1", 80, 24);
  const onInput = vi.fn();
  const onResize = vi.fn();
  let context: (() => string) | null = null;
  const tab = (active: boolean) => (
    <TerminalView
      connectionId="c1"
      active={active}
      {...props}
      onContextReader={(reader) => {
        context = reader;
      }}
      subscribeData={(next) => {
        listener = next;
        return () => {
          listener = undefined;
        };
      }}
      onInput={onInput}
      onResize={onResize}
    />
  );
  const view = render(tab(true));
  const setActive = (active: boolean) => view.rerender(tab(active));
  const terminal = xterm.instances[0] as XtermWithCore;
  const screen = view.container.querySelector<HTMLElement>(".xterm-screen")!;
  screen.style.padding = "0px";
  const binary: string[] = [];
  terminal.onBinary((data) => binary.push(data));
  let epoch = 100;
  type Receipt = { connectionId: string; chars: number; epoch: number };
  let onReceipt: ((ack: Receipt) => void) | undefined;
  vi.mocked(window.moshi.send).mockImplementation((channel, payload) => {
    if (channel === ipcChannels.terminalAck) onReceipt?.(payload as Receipt);
  });
  // A direct xterm.write sentinel could run before a renderer frame. Wait for delivery credit
  // on the final packet, which is released after both frame scheduling and xterm parsing.
  const receive = async (...chunks: TerminalChunk[]): Promise<void> => {
    const last = chunks[chunks.length - 1];
    const ack = last.ack ?? { chars: last.data.length, epoch: ++epoch };
    await act(async () => {
      const drawn = new Promise<void>((resolve) => {
        onReceipt = (receipt) => {
          if (receipt.connectionId === last.connectionId && receipt.epoch === ack.epoch && receipt.chars === ack.chars)
            resolve();
        };
      });
      for (const chunk of chunks.slice(0, -1)) listener?.(chunk);
      listener?.({ ...last, ack });
      await drawn;
      onReceipt = undefined;
    });
  };
  const print = async (data: string): Promise<void> => {
    mirrors.write("c1", data);
    await receive({ connectionId: "c1", data });
  };
  /** A trackpad scroll up over the cell at 0-based `column`, `row`, long enough for one report. */
  const wheelUp = (column: number, row: number): void => {
    screen.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: -cellHeight * linesPerWheelReport,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
        bubbles: true,
        cancelable: true,
        clientX: column * cellWidth + cellWidth / 2,
        clientY: row * cellHeight + cellHeight / 2,
      }),
    );
  };
  /** Switch to another session and back after the hidden session printed something. */
  const switchAwayAndBack = async (printedWhileHidden: string): Promise<void> => {
    mirrors.write("c1", printedWhileHidden);
    const snapshot = (await mirrors.snapshotChunk("c1"))!;
    await receive(snapshot);
  };
  const painted = async (): Promise<string[]> => {
    await act(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    );
    return [...screen.querySelectorAll(".xterm-rows > div")].map((row) =>
      (row.textContent ?? "").replace(/\u00a0/gu, " ").trimEnd(),
    );
  };
  return {
    terminal,
    mirrors,
    onInput,
    onResize,
    binary,
    print,
    receive,
    painted,
    wheelUp,
    switchAwayAndBack,
    setActive,
    unmount: view.unmount,
    context: () => context?.(),
  };
}

const historyLine = (index: number) => `record-${String(index).padStart(4, "0")} ${"x".repeat(56)}`;
const coloredHistory = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => `\x1b[38;5;${100 + (i % 100)}m${historyLine(start + i)}\x1b[0m`).join("\r\n");

function trackViewportRefreshes(terminal: Terminal): number[] {
  const viewport = terminalViewport(terminal)!;
  const refresh = viewport._innerRefresh!.bind(viewport);
  const positions: number[] = [];
  vi.spyOn(viewport, "_innerRefresh").mockImplementation(() => {
    positions.push(terminal.buffer.active.viewportY);
    refresh();
  });
  return positions;
}

function serveHistory(mirrors: TerminalMirrors): void {
  vi.mocked(window.moshi.invoke).mockImplementation(async (channel, payload) =>
    channel === ipcChannels.terminalHistoryPage
      ? mirrors.readHistoryPage(payload as TerminalHistoryPageRequest)
      : undefined,
  );
}

describe("terminal parking", () => {
  it("leaves a new connection visible when its ID arrives after mount", () => {
    const tab = (id: string | null) => (
      <TerminalView
        connectionId={id}
        restoreFromMirror="park-first"
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />
    );
    const view = render(tab(null));
    expect(view.container.querySelector(".terminal-view--restoring")).toBeNull();
    view.rerender(tab("new"));
    expect(view.container.querySelector(".terminal-view--restoring")).toBeNull();
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.terminalPark, expect.anything());
  });

  it("hides a cold remount through the first mirror replay and reveals the final bottom viewport", async () => {
    const invoke = vi.mocked(window.moshi.invoke).mockResolvedValue(true);
    const session = await mountSession({ restoreFromMirror: "park-first" });
    const { terminal } = session;
    const pane = terminal.element!.parentElement!;
    const masked = () => pane.classList.contains("terminal-view--restoring");
    try {
      expect(masked()).toBe(true);
      await session.painted();
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalPark, { connectionId: "c1" });
      expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalRestore, { connectionId: "c1", redraw: true });
      expect(masked()).toBe(true);
      const positions = trackViewportRefreshes(terminal);
      const maskedDuringParse: boolean[] = [];
      const write = terminal.write.bind(terminal);
      vi.spyOn(terminal, "write").mockImplementation((data, callback) =>
        write(data, () => {
          if (data.length) maskedDuringParse.push(masked());
          callback?.();
        }),
      );
      await session.switchAwayAndBack(coloredHistory(0, 420));
      const buffer = terminal.buffer.active;
      expect(maskedDuringParse.length).toBeGreaterThan(1);
      expect(maskedDuringParse.every(Boolean)).toBe(true);
      expect(masked()).toBe(false);
      expect(buffer.baseY).toBeGreaterThan(0);
      expect(buffer.viewportY).toBe(buffer.baseY);
      expect(positions).toEqual([buffer.baseY]);
      expect((await session.painted()).at(-1)).toBe(historyLine(419));
    } finally {
      session.mirrors.dispose();
    }
  });

  it.each(["degraded", "exit", "replacement", "disconnect", "timeout"])(
    "unmasks a cold remount on %s without a snapshot",
    async (reason) => {
      vi.useFakeTimers();
      const invoke = vi.mocked(window.moshi.invoke).mockImplementation(async (channel) => {
        if (channel === ipcChannels.terminalRestore && reason === "degraded") throw new Error("restore failed");
        return true;
      });
      let exit!: TerminalExitListener;
      const tab = (id: string | null) => (
        <TerminalView
          connectionId={id}
          restoreFromMirror="park-first"
          subscribeData={() => () => undefined}
          subscribeExit={(listener) => {
            exit = listener;
            return () => undefined;
          }}
          onInput={vi.fn()}
          onResize={vi.fn()}
        />
      );
      const view = render(tab("c1"));
      const pane = view.getByLabelText("Terminal");
      const masked = () => pane.classList.contains("terminal-view--restoring");
      expect(masked()).toBe(true);
      if (reason === "degraded") {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(600);
        });
        expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalRestore)).toHaveLength(3);
        expect(view.getByRole("alert").textContent).toContain("终端画面可能不完整");
      } else if (reason === "timeout") {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(4_999);
        });
        expect(masked()).toBe(true);
        act(() => vi.advanceTimersByTime(1));
      } else if (reason === "exit") {
        act(() => exit("c1", "process-exit"));
      } else {
        view.rerender(tab(reason === "replacement" ? "c2" : null));
      }
      expect(masked()).toBe(false);
    },
  );

  it("restores a reader directly on the first snapshot after the hidden grid was evicted", async () => {
    const parkedScroll = { current: undefined };
    const previous = await mountSession({ parkedScroll });
    const data = Array.from({ length: 300 }, (_, i) => `record ${i}`).join("\r\n");
    try {
      await previous.print(data);
      act(() => previous.terminal.scrollToLine(120));
      previous.setActive(false);
      previous.unmount();
      const next = await mountSession({ parkedScroll });
      try {
        await next.receive({ connectionId: "c1", reset: true, data: data + "\r\nnew output" });
        expect((await next.painted())[0]).toBe("record 120");
        expect(parkedScroll.current).toBeUndefined();
      } finally {
        next.mirrors.dispose();
      }
    } finally {
      previous.mirrors.dispose();
    }
  });

  it.each([true, false])(
    "retains the same reading anchor across a truncated mirror replay (after activation %s)",
    async (late) => {
      const session = await mountSession();
      try {
        const { terminal } = session;
        const pane = terminal.element!.parentElement!;
        vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 655, 384));
        Object.assign(pane.style, { width: "655px", height: "384px" });
        terminal.element!.style.padding = "0px";
        await session.print(
          Array.from({ length: 420 }, (_, i) => (i % 2 ? "repeated prompt" : `record ${i}`)).join("\r\n"),
        );
        act(() => terminal.scrollToLine(171));
        session.setActive(false);
        if (late) session.setActive(true);
        await session.switchAwayAndBack("\r\nmore output".repeat(20));
        if (!late) session.setActive(true);
        const buffer = terminal.buffer.active;
        expect(buffer.length).toBe(350);
        expect(buffer.getLine(buffer.viewportY)?.translateToString(true)).toBe("repeated prompt");
        expect(buffer.getLine(buffer.viewportY + 1)?.translateToString(true)).toBe("record 172");
        await session.print("\r\nlatest output");
        expect(buffer.getLine(buffer.viewportY + 1)?.translateToString(true)).toBe("record 172");
      } finally {
        session.mirrors.dispose();
      }
    },
  );

  it("respects one row of scrollback and resumes following after a deliberate return to bottom", async () => {
    const session = await mountSession();
    try {
      await session.print("line\r\n".repeat(60));
      const { terminal } = session;
      const buffer = terminal.buffer.active;
      act(() => terminal.scrollLines(-1));
      const top = buffer.viewportY;
      expect(top).toBe(buffer.baseY - 1);
      await session.print("new\r\n");
      expect(buffer.viewportY).toBe(top);
      act(() => terminal.scrollToBottom());
      await session.print("newer\r\n");
      expect(buffer.viewportY).toBe(buffer.baseY);
    } finally {
      session.mirrors.dispose();
    }
  });

  it("keeps the oldest available line when the mirror tail no longer contains the reading anchor", async () => {
    const session = await mountSession();
    try {
      await session.print(Array.from({ length: 420 }, (_, i) => `record ${i}`).join("\r\n"));
      act(() => session.terminal.scrollToLine(10));
      await session.switchAwayAndBack("\r\nmore output");
      const buffer = session.terminal.buffer.active;
      expect(buffer.getLine(0)?.translateToString(true)).toBe("record 71");
      expect(buffer.viewportY).toBe(0);
    } finally {
      session.mirrors.dispose();
    }
  });

  it("replays only the viewport tail and restores CommandMarks before live output arrives", async () => {
    const session = await mountSession();
    try {
      await session.switchAwayAndBack(
        "old\r\n".repeat(400) + "\x1b[?2004h\x1b]133;A\x07$ test\r\n\x1b]133;C\x07最新🙂\r\n\x1b]133;D;0\x07$ ",
      );
      const buffer = session.terminal.buffer.active;
      expect(buffer.length).toBe(350);
      expect(buffer.getLine(348)?.translateToString(true)).toBe("最新🙂");
      expect(session.terminal.modes.bracketedPasteMode).toBe(true);
      fireEvent.keyDown(session.terminal.textarea!, { key: "c", metaKey: true, shiftKey: true });
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "最新🙂" });
      await session.print("live");
      expect(buffer.getLine(349)?.translateToString(true)).toBe("$ live");
    } finally {
      session.mirrors.dispose();
    }
  });

  it("includes post-restore live output in the paged history and Cmd+F full-history results", async () => {
    const session = await mountSession();
    serveHistory(session.mirrors);
    const history = ["  match  中-old", ...Array.from({ length: 1_400 }, (_, i) => `before restore ${i}`)];
    const live = ["match  中-new", "second live line", "third live line"];
    try {
      await session.switchAwayAndBack(history.join("\r\n"));
      expect(session.terminal.buffer.normal.length).toBe(350);
      await session.print("\r\n" + live.join("\r\n"));

      fireEvent.click(screen.getByRole("button", { name: "查看完整历史" }));
      const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "终端历史内容" });
      expect(textarea.value.split("\n")).toEqual([...history.slice(51), ...live]);
      fireEvent.click(screen.getByRole("button", { name: "加载更早的记录" }));
      await waitFor(() => expect(textarea.value.split("\n")).toEqual([...history, ...live]));
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "关闭历史" }));

      fireEvent.keyDown(session.terminal.textarea!, { key: "f", metaKey: true });
      fireEvent.change(screen.getByRole("textbox", { name: "在终端中查找" }), { target: { value: "match  中" } });
      fireEvent.click(screen.getByRole("button", { name: "在完整历史中搜索" }));
      const result = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "终端历史内容" });
      expect(result.value.slice(result.selectionStart)).toMatch(/^match  中-new/u);
      fireEvent.click(screen.getByRole("button", { name: "上一个" }));
      expect(result.value.slice(result.selectionStart)).toMatch(/^match  中-old/u);
    } finally {
      session.mirrors.dispose();
    }
  });

  it("shows a gap above the history when xterm has trimmed away the restore cut", async () => {
    const session = await mountSession();
    serveHistory(session.mirrors);
    try {
      await session.switchAwayAndBack("mirror-only\r\n" + "replayed\r\n".repeat(400));
      await session.print("discarded-live\r\n" + "later\r\n".repeat(10_050) + "latest-live");
      fireEvent.click(screen.getByRole("button", { name: "查看完整历史" }));
      const warning = screen.getByRole("alert");
      expect(warning.textContent).toContain("保存的历史与当前输出之间有缺失");
      const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "终端历史内容" });
      expect(textarea.value).toMatch(/^mirror-only\n/u);
      expect(textarea.value).toMatch(/\nlatest-live$/u);
      expect(textarea.value).not.toContain("discarded-live");
    } finally {
      session.mirrors.dispose();
    }
  });

  it("shows a gap when the renderer's scrollback is too small for the initial replay", async () => {
    const session = await mountSession({ scrollback: 100 });
    serveHistory(session.mirrors);
    try {
      await session.switchAwayAndBack("old\r\n".repeat(400) + "replayed");
      expect(session.terminal.buffer.normal.length).toBe(124);
      await session.print("\r\nlive");
      fireEvent.click(screen.getByRole("button", { name: "查看完整历史" }));
      expect(screen.getByRole("alert").textContent).toContain("保存的历史与当前输出之间有缺失");
      const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "终端历史内容" });
      expect(textarea.value).toMatch(/\nreplayed\nlive$/u);
    } finally {
      session.mirrors.dispose();
    }
  });

  it("disposes old OSC 133 markers on a warm reset and steps only between restored prompts", async () => {
    // Keep the old prompts at their original indices until the warm reset.
    const session = await mountSession({ scrollback: 10_000 });
    const { terminal } = session;
    const command = (prompt: string) => `\x1b]133;A\x07${prompt}\r\n\x1b]133;C\x07answer\r\n\x1b]133;D;0\x07\r\n`;
    try {
      await session.print("old output\r\n".repeat(9_700) + command("old prompt"));
      const oldMarkers = [...terminal.markers];
      expect(oldMarkers.map((marker) => marker.line)).toEqual([9_700, 9_701, 9_702]);

      await session.switchAwayAndBack(
        "hidden output\r\n".repeat(400) +
          command("new prompt one") +
          "between\r\n".repeat(45) +
          command("new prompt two") +
          "after\r\n".repeat(60),
      );
      expect(oldMarkers.every((marker) => marker.isDisposed)).toBe(true);
      const buffer = terminal.buffer.normal;
      const lines = Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true));
      const firstPrompt = lines.indexOf("new prompt one");
      const secondPrompt = lines.indexOf("new prompt two");
      expect(firstPrompt).toBeGreaterThan(0);
      expect(secondPrompt).toBeGreaterThan(firstPrompt);
      const step = (key: "ArrowUp" | "ArrowDown", line: number) => {
        fireEvent.keyDown(terminal.textarea!, { key, metaKey: true });
        expect(buffer.viewportY).toBe(line);
      };
      step("ArrowUp", secondPrompt);
      step("ArrowUp", firstPrompt);
      step("ArrowDown", secondPrompt);
      step("ArrowDown", buffer.baseY);
    } finally {
      session.mirrors.dispose();
    }
  });

  it("requests the generation's mirror after attaching the rebuilt view's listeners", () => {
    const attached: string[] = [];
    const invoke = vi.fn(async () => {
      attached.push("restore");
    });
    vi.stubGlobal("moshi", { invoke, send: vi.fn() });
    render(
      <TerminalView
        connectionId="c1"
        restoreFromMirror
        subscriptionGeneration={3}
        subscribeData={() => {
          attached.push("data");
          return () => undefined;
        }}
        subscribeExit={() => {
          attached.push("exit");
          return () => undefined;
        }}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    expect(attached).toEqual(["data", "exit", "restore"]);
    expect(invoke).toHaveBeenCalledWith(ipcChannels.terminalRestore, {
      connectionId: "c1",
      generation: 3,
      redraw: true,
    });
  });

  it.each(["open", "reset"])("unmounts with pending xterm viewport callbacks after %s", (action) => {
    vi.useFakeTimers();
    const { unmount } = render(
      <TerminalView
        connectionId="c1"
        active={false}
        takeFocus={false}
        closeOnUnmount={false}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = xterm.instances[0] as Terminal;
    if (action === "reset") {
      // Drain the constructor's timer while the view is mounted to isolate the reset frame.
      act(() => {
        vi.runAllTimers();
      });
      act(() => terminal.reset());
    }
    // Sync the buffer length while leaving the queued viewport callbacks pending.
    terminal.options.scrollback = (terminal.options.scrollback ?? 0) + 1;

    unmount();
    expect(() => vi.runAllTimers()).not.toThrow();
  });
});

describe("the wheel after a view is redrawn from the main process's mirror", () => {
  it("keeps sending tmux its SGR wheel reports", async () => {
    const session = await mountSession({ historySource: { hostId: "h", sessionId: "s" } });
    // tmux with `mouse on` asks the outer terminal for button tracking with SGR encoding.
    await session.print("$ tmux attach\r\n\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[Hpane");
    session.wheelUp(10, 2);
    expect(session.onInput).toHaveBeenLastCalledWith("c1", "\x1b[<64;11;3M");
    session.onInput.mockClear();

    await session.switchAwayAndBack("\x1b[2;1Hprinted while hidden");
    expect(session.terminal.modes.mouseTrackingMode).toBe("drag");
    expect(session.terminal._core.coreMouseService.activeEncoding).toBe("SGR");
    session.wheelUp(10, 2);
    expect(session.binary).toEqual([]);
    expect(session.onInput).toHaveBeenCalledWith("c1", "\x1b[<64;11;3M");
  });

  it("leaves the console aid and the redraw line out of a production build", async () => {
    vi.stubEnv("DEV", false);
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const session = await mountSession({ historySource: { hostId: "h", sessionId: "s" } });
    await session.print("\x1b[?1049h\x1b[?1002h\x1b[?1006h");
    await session.switchAwayAndBack("x");
    expect(window.__moshiTerminals).toBeUndefined();
    expect(debug).not.toHaveBeenCalled();
  });

  it("tells the console what the redraw left the mouse with", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const session = await mountSession({ historySource: { hostId: "h", sessionId: "s" } });
    await session.print("\x1b[?1049h\x1b[?1002h\x1b[?1006h");
    await session.switchAwayAndBack("x");
    expect(debug).toHaveBeenCalledWith("[terminal] redrawn from the main process's mirror", {
      connectionId: "c1",
      mouseTracking: "drag",
      mouseEncoding: "SGR",
    });
    expect(window.__moshiTerminals?.()).toEqual([
      expect.objectContaining({
        connectionId: "c1",
        buffer: "alternate",
        mouseTracking: "drag",
        mouseEncoding: "SGR",
        pagesOnWheel: false,
        terminal: session.terminal,
      }),
    ]);
  });
});

describe("large scrollback redraws in a real xterm viewport", () => {
  const clear = "\x1b[2J\x1b[3J\x1b[H";
  // Rebuild 660 rows (> 50 KB) across IPC packets, dropping the first 70 old rows.
  // The first packet alone exceeds a full 32 KB scheduler frame.
  const first = clear + coloredHistory(70, 400);
  const middle = "\r\n" + coloredHistory(470, 130);
  const last = "\r\n" + coloredHistory(600, 130);
  const packet = (data: string): TerminalChunk => ({ connectionId: "c1", data });

  async function activateAndResize(session: Awaited<ReturnType<typeof mountSession>>, reading: boolean) {
    const { terminal } = session;
    await session.receive({ ...packet(coloredHistory(0, 420)), reset: true });
    if (reading) act(() => terminal.scrollToLine(119));
    session.setActive(false);
    const pane = terminal.element!.parentElement!;
    const width = 96 * cellWidth + 15,
      height = 30 * cellHeight;
    Object.defineProperties(pane, { clientWidth: { value: width }, clientHeight: { value: height } });
    Object.assign(pane.style, { width: `${width}px`, height: `${height}px` });
    terminal.element!.style.padding = "0px";
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, height));
    session.setActive(true);
    if (reading) {
      // Supersede activation's protection. Only the trailing PTY resize can rearm it.
      expect(terminal.buffer.active.viewportY).toBe(119);
      act(() => terminal.scrollLines(1));
    }
    await waitFor(() => expect(session.onResize).toHaveBeenCalledExactlyOnceWith("c1", 96, 30));
    await session.painted();
    expect(terminal.buffer.active.baseY).toBe(390);
    expect(terminal.buffer.active.viewportY).toBe(reading ? 120 : 390);
  }

  it.each([false, true])(
    "commits an unmarked live redraw only after the queue goes quiet (reading = %s)",
    async (reading) => {
      const session = await mountSession();
      const { terminal } = session;
      try {
        await activateAndResize(session, reading);
        const buffer = terminal.buffer.active;
        const element = terminal.element!.querySelector<HTMLElement>(".xterm-viewport")!;
        const originalTop = element.scrollTop;
        expect(originalTop).toBe(buffer.viewportY * cellHeight);
        const positions = trackViewportRefreshes(terminal);
        const writes = vi.spyOn(terminal, "write");
        await session.receive(packet(first));
        expect(buffer.baseY).toBe(370);
        expect(positions).toEqual([]);
        expect(element.scrollTop).toBe(originalTop);
        await session.receive(packet(middle), packet(last));
        expect(writes.mock.calls.length).toBeGreaterThan(3);
        expect(buffer.baseY).toBe(630);
        expect(positions).toEqual([]);
        expect(element.scrollTop).toBe(originalTop);

        const target = reading ? 50 : buffer.baseY;
        await waitFor(() => expect(positions).toEqual([target]));
        expect(buffer.viewportY).toBe(target);
        expect(element.scrollTop).toBe(target * cellHeight);
        const rows = await session.painted();
        expect(rows[0]).toBe(historyLine(reading ? 120 : 700));
        expect(positions.every((position) => position === target)).toBe(true);
        expect(!!screen.queryByRole("button", { name: "滚动到最新输出" })).toBe(reading);
      } finally {
        session.mirrors.dispose();
      }
    },
  );

  it("keeps the reading anchor when a second redraw finishes in the background", async () => {
    const session = await mountSession();
    const { terminal } = session;
    try {
      await activateAndResize(session, true);
      await session.receive(packet(first));
      await waitFor(() => expect(terminal.buffer.active.viewportY).toBe(50));
      // Restoring the first anchor should not count as a gesture and disarm the window.
      await session.receive(packet(clear + coloredHistory(90, 200)));
      session.setActive(false);
      await waitFor(() => expect(terminal.buffer.active.viewportY).toBe(30));
      session.setActive(true);
      expect((await session.painted())[0]).toBe(historyLine(120));
    } finally {
      session.mirrors.dispose();
    }
  });

  it("arms on activation without a PTY resize and hands an interrupted redraw to reset replay", async () => {
    const session = await mountSession();
    try {
      await session.receive({ ...packet(coloredHistory(0, 420)), reset: true });
      session.setActive(false);
      session.setActive(true);
      await session.painted();
      expect(session.onResize).not.toHaveBeenCalled();
      const positions = trackViewportRefreshes(session.terminal);
      await session.receive(packet(first));
      expect(positions).toEqual([]);
      await session.receive({ ...packet("replacement"), reset: true });
      expect(positions.at(-1)).toBe(0);
      expect((await session.painted())[0]).toBe("replacement");
    } finally {
      session.mirrors.dispose();
    }
  });

  it.each(["scrollbar", "wheel", "input"])(
    "lets %s interrupt a live redraw before its remaining packets arrive",
    async (gesture) => {
      const session = await mountSession();
      const { terminal } = session;
      try {
        await activateAndResize(session, gesture === "input");
        const element = terminal.element!.querySelector<HTMLElement>(".xterm-viewport")!;
        // jsdom has no layout or scroll events. Deliver the event for xterm's last
        // scrollTop assignment before moving the thumb, just as Chromium would.
        Object.defineProperty(element, "offsetParent", { value: terminal.element });
        fireEvent.scroll(element);
        const positions = trackViewportRefreshes(terminal);
        await session.receive(packet(first));
        expect(positions).toEqual([]);
        if (gesture === "input") {
          fireEvent.input(terminal.textarea!, { data: "a" });
        } else {
          if (gesture === "wheel") act(() => session.wheelUp(5, 2));
          else element.scrollTop = 75 * cellHeight;
          fireEvent.scroll(element);
        }
        expect(positions).toHaveLength(1);
        const target = gesture === "wheel" ? 370 - linesPerWheelReport : gesture === "scrollbar" ? 75 : 370;
        expect(terminal.buffer.active.viewportY).toBe(target);
        await session.receive(packet(middle), packet(last));
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 150)));
        const final = gesture === "input" ? 630 : target;
        expect(terminal.buffer.active.viewportY).toBe(final);
        expect((await session.painted())[0]).toBe(historyLine(70 + final));
      } finally {
        session.mirrors.dispose();
      }
    },
  );

  it("keeps the live redraw guard armed when an initial attach/restore reset snapshot is immediately followed by a SIGWINCH ESC[3J redraw", async () => {
    const session = await mountSession();
    const { terminal } = session;
    try {
      await session.receive({ ...packet(coloredHistory(0, 420)), reset: true });
      await session.painted();
      const positions = trackViewportRefreshes(terminal);
      // Simulate a daemon session whose openDaemonPty resized a stale grid right before attach:
      // the CLI's unmarked ESC[2J ESC[3J ESC[H redraw arrives right after the initial reset snapshot.
      await session.receive(packet(first), packet(middle), packet(last));
      expect(positions).toEqual([]);
      await act(() => new Promise<void>((resolve) => setTimeout(resolve, 150)));
      const bottom = terminal.buffer.active.baseY;
      expect(bottom).toBeGreaterThan(500);
      expect(terminal.buffer.active.viewportY).toBe(bottom);
      expect(positions).toEqual([bottom]);
      expect((await session.painted()).at(-1)).toBe(historyLine(729));
    } finally {
      session.mirrors.dispose();
    }
  });

  it("keeps the native scrollbar frozen until DEC 2026 ends even with no live guard armed", async () => {
    const session = await mountSession();
    const { terminal } = session;
    const realNow = performance.now.bind(performance);
    let clockOffset = 0;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => realNow() + clockOffset);
    try {
      await session.receive({ ...packet(coloredHistory(0, 420)), reset: true });
      await session.painted();
      // Expire the post-reset armed window so only the DEC 2026 markers own this hold.
      clockOffset = 3_000;
      const positions = trackViewportRefreshes(terminal);
      const element = terminal.element!.querySelector<HTMLElement>(".xterm-viewport")!;
      const originalTop = element.scrollTop;
      await session.receive(packet("\x1b[?2026h" + first));
      expect(terminal.buffer.active.baseY).toBe(376);
      await session.receive(packet(middle), packet(last));
      expect((await session.painted()).at(-1)).toBe(historyLine(419));
      expect(positions).toEqual([]);
      expect(element.scrollTop).toBe(originalTop);
      await session.receive(packet("\x1b[?2026l"));
      const bottom = terminal.buffer.active.baseY;
      expect(bottom).toBe(636);
      expect(positions).toEqual([bottom]);
      expect(element.scrollTop).toBe(bottom * cellHeight);
      expect((await session.painted()).at(-1)).toBe(historyLine(729));
    } finally {
      nowSpy.mockRestore();
      session.mirrors.dispose();
    }
  });
});

describe("terminal grid and synchronized repaint", () => {
  const row = (y: number, text: string) => `\x1b[${y};1H\x1b[2K${text}`;

  it("retains unique alternate-screen lines before a CSI 13S scroll over repeated separators", async () => {
    const session = await mountSession({ historySource: { hostId: "h", sessionId: "s" } });
    const separator = "----------------";
    const old = Array.from({ length: 24 }, (_, i) => (i >= 3 && i < 13 ? `old-content-${i - 3}` : separator));
    const added = Array.from({ length: 13 }, (_, i) => `new-content-${i}`);
    try {
      await session.print("\x1b[?1049h" + old.map((text, i) => row(i + 1, text)).join(""));
      await session.print("\x1b[13S" + added.map((text, i) => row(i + 12, text)).join(""));
      expect(session.context()?.split("\n")).toEqual([...old, ...added]);
    } finally {
      session.mirrors.dispose();
    }
  });

  it("reads only parser-dirty rows between full captures and validates synchronized pages", async () => {
    const session = await mountSession({ historySource: { hostId: "h", sessionId: "s" } });
    try {
      await session.print("\x1b[?1049h" + row(1, "first header") + row(2, "second header") + row(3, "old"));
      const read = vi.spyOn(session.terminal.buffer.active, "getLine");
      await session.print(row(3, "changed"));
      expect(read.mock.calls.map(([line]) => line)).toEqual([2]);
      expect(session.context()).toBe("first header\nsecond header\nchanged");
      await session.print("\x1b[?2026h" + row(1, "synchronized"));
      expect(session.context()).not.toContain("synchronized");
      read.mockClear();
      await session.print(row(2, "body") + "\x1b[?2026l");
      expect(read).toHaveBeenCalledTimes(session.terminal.rows);
      expect(session.context()).toContain("synchronized\nbody\nchanged");
    } finally {
      session.mirrors.dispose();
    }
  });

  it.each([false, true])(
    "keeps 120-column CJK and ASCII rows when a restored view starts hidden (alternate = %s)",
    async (alternate) => {
      const mirrors = new TerminalMirrors();
      let receive: ((chunk: TerminalChunk) => void) | undefined;
      const delivery = new TerminalDelivery("c1", mirrors, 120, 40, vi.fn());
      const viewer = { output: { dirty: true }, outputSeq: 0 };
      delivery.subscribers.set(1, viewer);
      const first = "中".repeat(42) + "ASCII through the right margin".padEnd(36, "!");
      const second = "mixed ASCII and 中文".padEnd(99, "a") + "到了目标 END";
      delivery.write(
        {
          connectionId: "c1",
          data: (alternate ? "\x1b[?1049h" : "") + row(1, first) + row(2, second) + row(35, "第 35 行"),
        },
        undefined,
        vi.fn(),
      );
      let restored: Promise<boolean> | undefined;
      vi.mocked(window.moshi.invoke).mockImplementation(async (channel) => {
        if (channel === ipcChannels.terminalRestore) {
          return (restored = Promise.resolve(
            delivery.restoreSubscriber(viewer, true, {
              current: () => true,
              flush: vi.fn(),
              deliver: vi.fn(),
              goLive: vi.fn(),
              setProducerPaused: vi.fn(),
              sendRecovery: (chunk) => {
                receive?.(chunk);
                return true;
              },
            }),
          ));
        }
        return undefined;
      });
      const onResize = vi.fn();
      const props = {
        connectionId: "c1",
        restoreFromMirror: true,
        onResize,
        onInput: vi.fn(),
        subscribeData: (listener: (chunk: TerminalChunk) => void) => {
          receive = listener;
          return () => {
            receive = undefined;
          };
        },
      };
      try {
        const view = render(<TerminalView {...props} active={false} />);
        const terminal = xterm.instances[0] as Terminal;
        expect(terminal.cols).toBe(80);
        expect(terminal.rows).toBe(24);
        const expectRows = (): void => {
          const buffer = terminal.buffer.active;
          expect(buffer.type).toBe(alternate ? "alternate" : "normal");
          expect(buffer.getLine(buffer.viewportY)?.translateToString(true)).toBe(first);
          expect(buffer.getLine(buffer.viewportY + 1)?.translateToString(true)).toBe(second);
          expect(buffer.getLine(buffer.viewportY + 34)?.translateToString(true)).toBe("第 35 行");
        };
        await act(async () => {
          expect(await restored).toBe(true);
          // A background snapshot waits for its shared frame before xterm sees
          // it. A direct xterm.write sentinel can jump ahead of that frame.
          await vi.waitFor(expectRows);
        });
        expect(terminal).toMatchObject({ cols: 120, rows: 40 });
        expect(onResize).not.toHaveBeenCalled();
        expectRows();

        const pane = view.container.querySelector<HTMLElement>(".terminal-view")!;
        // FitAddon subtracts xterm's default 15px scrollbar.
        Object.defineProperties(pane, { clientWidth: { value: 975 }, clientHeight: { value: 640 } });
        Object.assign(pane.style, { width: "975px", height: "640px" });
        terminal.element!.style.padding = "0px";
        vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 975, 640));
        view.rerender(<TerminalView {...props} active />);
        await vi.waitFor(() => expect(onResize).toHaveBeenCalledExactlyOnceWith("c1", 120, 40));
        expectRows();
      } finally {
        mirrors.dispose();
      }
    },
  );

  it("refreshes xterm's cached 15px fallback scrollbar width to the live CSS scrollbar width on first visible fit", async () => {
    const onResize = vi.fn();
    const view = render(
      <TerminalView
        connectionId="c1"
        active={false}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={onResize}
      />,
    );
    const terminal = xterm.instances[0] as Terminal & {
      _core: { viewport: { scrollBarWidth: number; _viewportElement: HTMLElement; _scrollArea: HTMLElement } };
    };
    // Mounted hidden (display: none): xterm falls back to 15px.
    expect(terminal._core.viewport.scrollBarWidth).toBe(15);

    const pane = view.container.querySelector<HTMLElement>(".terminal-view")!;
    // 970px width: with 15px scrollbar -> floor(955 / 8) = 119 cols; with 10px CSS scrollbar -> floor(960 / 8) = 120 cols.
    Object.defineProperties(pane, { clientWidth: { value: 970 }, clientHeight: { value: 640 } });
    Object.assign(pane.style, { width: "970px", height: "640px" });
    terminal.element!.style.padding = "0px";
    vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 970, 640));
    Object.defineProperty(terminal._core.viewport._viewportElement, "offsetWidth", {
      configurable: true,
      get: () => 970,
    });
    Object.defineProperty(terminal._core.viewport._scrollArea, "offsetWidth", { configurable: true, get: () => 960 });

    view.rerender(
      <TerminalView
        connectionId="c1"
        active
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={onResize}
      />,
    );
    await vi.waitFor(() => expect(onResize).toHaveBeenCalledExactlyOnceWith("c1", 120, 40));
    expect(terminal._core.viewport.scrollBarWidth).toBe(10);
  });

  it("measures and fits a real xterm opened while hidden as soon as its tab activates", () => {
    let shown = false;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return shown && this.classList.contains("xterm-char-measure-element") ? cellWidth * 32 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
      return shown && this.classList.contains("xterm-char-measure-element") ? cellHeight : 0;
    });
    const onResize = vi.fn();
    const tab = (active: boolean) => (
      <TerminalView
        connectionId="c1"
        active={active}
        scrollback={0}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={onResize}
      />
    );
    const view = render(tab(false));
    const terminal = xterm.instances[0] as Terminal;
    const container = view.getByLabelText("Terminal");
    const width = 96 * cellWidth;
    const height = 30 * cellHeight;
    container.style.width = `${width}px`;
    container.style.height = `${height}px`;
    terminal.element!.style.padding = "0px";
    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, height));
    shown = true;

    view.rerender(tab(true));

    expect(terminal.cols).toBe(96);
    expect(terminal.rows).toBe(30);
    expect(document.activeElement).toBe(terminal.textarea);
    expect(onResize).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "replays wide cells at their saved width then fits the split before live text (alternate = %s)",
    async (alternate) => {
      const session = await mountSession();
      const continuous = new headless.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
      continuous.unicode.register(modernUnicodeWidths);
      continuous.unicode.activeVersion = modernUnicodeWidths.version;
      const write = (data: string): Promise<void> => new Promise((resolve) => continuous.write(data, resolve));
      const grid = (term: Pick<Terminal, "buffer" | "cols" | "rows">) => {
        const buffer = term.buffer.active;
        return Array.from({ length: buffer.length }, (_, y) => {
          const line = buffer.getLine(y);
          return Array.from({ length: term.cols }, (_, x) => {
            const cell = line?.getCell(x);
            return [cell?.getChars(), cell?.getWidth()];
          });
        });
      };
      try {
        const frame =
          (alternate ? "\x1b[?1049h" : "") +
          row(1, "一 " + "A".repeat(65)) +
          row(2, "二 中文✅ " + "B".repeat(62)) +
          row(3, "三 Done");
        await write(frame);
        continuous.resize(18, 24);
        act(() => session.terminal.resize(18, 24));
        await session.switchAwayAndBack(frame);
        expect(session.terminal.cols).toBe(18);
        expect(grid(session.terminal)).toEqual(grid(continuous));
        const tail = row(2, "完成 updated");
        await session.print(tail);
        await write(tail);
        expect(grid(session.terminal)).toEqual(grid(continuous));
      } finally {
        continuous.dispose();
      }
    },
  );

  it("cancels the retained view's partial OSC before replay, including the mirror's own unfinished CSI", async () => {
    const session = await mountSession();
    await session.print("旧 text\x1b]0;unfinished title");
    await session.switchAwayAndBack("\x07\r\x1b[");
    await session.print("2K新");
    expect((await session.painted())[0]).toBe("新");
  });

  it("resets after queued old output and before queued live output", async () => {
    const session = await mountSession();
    await session.receive(
      { connectionId: "c1", data: "stale long line" },
      { connectionId: "c1", data: "新", reset: true },
      { connectionId: "c1", data: " live" },
    );
    expect((await session.painted())[0]).toBe("新 live");
  });

  it("acknowledges parsed chunks while showing only completed synchronized frames and keeps other modes", async () => {
    const session = await mountSession();
    await session.print("\x1b[?1049h" + row(1, "A 旧标题") + row(2, "A old body"));
    expect((await session.painted()).slice(0, 2)).toEqual(["A 旧标题", "A old body"]);
    await session.print("\x1b[?20");
    await session.receive({ connectionId: "c1", data: "26;2004h" + row(1, "B 新标题"), ack: { chars: 27, epoch: 2 } });
    expect(window.moshi.send).toHaveBeenCalledWith(ipcChannels.terminalAck, {
      connectionId: "c1",
      chars: 27,
      epoch: 2,
    });
    expect(session.terminal.modes.bracketedPasteMode).toBe(true);
    expect((await session.painted()).slice(0, 2)).toEqual(["A 旧标题", "A old body"]);
    await session.print("\x1b[?2026$p");
    expect(session.onInput).toHaveBeenCalledWith("c1", "\x1b[?2026;1$y");
    await session.print(row(2, "B new body") + "\x1b[?2026l");
    expect((await session.painted()).slice(0, 2)).toEqual(["B 新标题", "B new body"]);
    await session.print("\x1b[?2026$p");
    expect(session.onInput).toHaveBeenCalledWith("c1", "\x1b[?2026;2$y");
  });

  it("releases an incomplete synchronized frame on disconnect/reset or timeout and renders unmarked bytes normally", async () => {
    const session = await mountSession();
    await session.print("old");
    expect((await session.painted())[0]).toBe("old");
    await session.print("\x1b[?2026h\x1b[?1049h" + row(1, "pending"));
    expect((await session.painted())[0]).toBe("old");
    await session.receive({ connectionId: "c1", reset: true, data: "reconnected" });
    expect((await session.painted())[0]).toBe("reconnected");
    await session.print("\x1b[?2026h" + row(1, "last update"));
    await new Promise((resolve) => setTimeout(resolve, synchronizedOutputTimeoutMs + 30));
    expect((await session.painted())[0]).toBe("last update");
  });

  it("holds intermediate paints across a multi-slice reset replay so switching sessions lands directly at the bottom", async () => {
    const session = await mountSession();
    await session.print("before switch");
    expect((await session.painted())[0]).toBe("before switch");

    const positions = trackViewportRefreshes(session.terminal);
    const screen = session.terminal.element!.querySelector<HTMLElement>(".xterm-screen")!;
    const seenFirstRows: string[] = [];
    const observer = new MutationObserver(() => {
      const firstRow = (screen.querySelector(".xterm-rows > div")?.textContent ?? "")
        .replace(/\u00a0/gu, " ")
        .trimEnd();
      if (firstRow) seenFirstRows.push(firstRow);
    });
    observer.observe(screen, { childList: true, subtree: true, characterData: true });
    try {
      // > 40 KB spans multiple TerminalFrameWriter slices (initial slice limit is 16 KB).
      const lines = Array.from(
        { length: 600 },
        (_, index) => `history-line-${String(index).padStart(4, "0")} ${"x".repeat(60)}`,
      );
      const payload = lines.join("\r\n");
      await session.receive({ connectionId: "c1", reset: true, data: payload });
      // The native scrollbar must already be at the bottom at parse completion,
      // before a later animation frame can display the restored rows.
      const bottom = session.terminal.buffer.active.baseY;
      expect(bottom).toBeGreaterThan(0);
      expect(positions).toEqual([bottom]);
      const rows = await session.painted();
      expect(positions.every((position) => position === bottom)).toBe(true);
      const buffer = session.terminal.buffer.active;
      expect(buffer.viewportY).toBe(buffer.baseY);
      expect(rows.some((line) => line.startsWith("history-line-0599"))).toBe(true);
      // No intermediate replay slice should have painted before the final bottom viewport.
      const finalFirstRow = rows[0];
      expect(finalFirstRow).toMatch(/^history-line-05/u);
      expect(seenFirstRows.filter((line) => line !== "before switch" && line !== finalFirstRow)).toEqual([]);
    } finally {
      observer.disconnect();
    }
  });

  it("unpauses a hidden RenderService, repairs scrollTop, and paints rows synchronously on activation", async () => {
    const session = await mountSession();
    const { terminal } = session;
    try {
      const pane = terminal.element!.parentElement!;
      const width = 80 * cellWidth + 15,
        height = 24 * cellHeight;
      Object.defineProperties(pane, { clientWidth: { value: width }, clientHeight: { value: height } });
      Object.assign(pane.style, { width: `${width}px`, height: `${height}px` });
      terminal.element!.style.padding = "0px";
      vi.spyOn(pane, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, width, height));

      await session.print(coloredHistory(0, 420));
      await session.painted();
      const buffer = terminal.buffer.active;
      const expectedTop = buffer.baseY * cellHeight;
      const viewportEl = terminal.element!.querySelector<HTMLElement>(".xterm-viewport")!;
      const rowsEl = terminal.element!.querySelector<HTMLElement>(".xterm-rows")!;
      expect(viewportEl.scrollTop).toBe(expectedTop);

      session.setActive(false);
      // Simulate Blink hiding (`display: none`): scrollTop drops to 0, xterm's
      // IntersectionObserver pauses RenderService, and DOM rows are cleared.
      viewportEl.scrollTop = 0;
      const service = (
        terminal as unknown as {
          _core: { _renderService: { _isPaused: boolean; _needsFullRefresh: boolean } };
        }
      )._core._renderService;
      service._isPaused = true;
      service._needsFullRefresh = true;
      for (const row of [...rowsEl.children]) row.replaceChildren();

      // Re-activating must restore scrollTop and render DOM rows synchronously before any rAF.
      session.setActive(true);
      expect(service._isPaused).toBe(false);
      expect(service._needsFullRefresh).toBe(false);
      expect(viewportEl.scrollTop).toBe(expectedTop);
      const immediateRows = [...rowsEl.children].map((row) =>
        (row.textContent ?? "").replace(/\u00a0/gu, " ").trimEnd(),
      );
      expect(immediateRows.at(-1)).toBe(historyLine(419));
    } finally {
      session.mirrors.dispose();
    }
  });
});

describe("a program that asks for X10-encoded mouse reports", () => {
  it("gets them, marked as bytes so a column past 95 is not UTF-8 encoded on the way", async () => {
    const session = await mountSession();
    act(() => session.terminal.resize(130, 24));
    await session.print("\x1b[?1000h");
    session.wheelUp(120, 2);
    // Button 64 + 32, column 121 + 32 = 0x99, row 3 + 32.
    expect(session.onInput).toHaveBeenCalledWith("c1", "\x1b[M`\x99#", { binary: true });
  });
});

describe("real xterm mouse-tracking selection preservation", () => {
  it("keeps a local selection when a TUI re-asserts mouse tracking or the pointer hovers away", async () => {
    const session = await mountSession();
    await session.print("\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[Hline zero\r\nhello world copy here\r\nspinner 1");
    session.terminal.select(6, 1, 10);
    expect(session.terminal.getSelection()).toBe("world copy");

    // Re-asserting 1003h while already in mouse mode must not clear the local selection.
    await session.print("\x1b[?1003h\x1b[3;1Hspinner 2");
    expect(session.terminal.hasSelection()).toBe(true);
    expect(session.terminal.getSelection()).toBe("world copy");

    // Moving the mouse over the terminal must keep the selection without firing onOptionChange.
    const optionChanges = vi.fn();
    const core = session.terminal._core as unknown as {
      optionsService: { onOptionChange: (fn: () => void) => { dispose(): void } };
    };
    const sub = core.optionsService.onOptionChange(optionChanges);
    session.onInput.mockClear();
    const screen = session.terminal.element!.querySelector<HTMLElement>(".xterm-screen")!;
    screen.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, buttons: 0, clientX: 80, clientY: 20 }));
    expect(session.terminal.hasSelection()).toBe(true);
    expect(session.terminal.getSelection()).toBe("world copy");
    expect(session.onInput).not.toHaveBeenCalled();
    expect(optionChanges).not.toHaveBeenCalled();
    sub.dispose();
  });

  it("preserves focus-in reports when clicking a hovered link in mouse-tracking mode", async () => {
    const session = await mountSession();
    await session.print("\x1b[?1003h\x1b[?1004h\x1b[?1006hvisit https://example.com");
    session.terminal.blur();
    session.onInput.mockClear();
    const screen = session.terminal.element!.querySelector<HTMLElement>(".xterm-screen")!;
    session.terminal.options.linkHandler?.hover?.(new MouseEvent("mousemove"), "https://example.com", {
      start: { x: 7, y: 1 },
      end: { x: 25, y: 1 },
    });
    screen.dispatchEvent(
      new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, buttons: 1, clientX: 60, clientY: 8 }),
    );
    session.terminal.focus();
    expect(session.onInput).toHaveBeenCalledWith("c1", "\x1b[I");
    expect(session.onInput.mock.calls.some(([, data]) => String(data).startsWith("\x1b[<"))).toBe(false);
  });
});

it("masks the native viewport through the last history slice and appends live bytes after the reading anchor", async () => {
  const session = await mountSession();
  const { terminal } = session;
  try {
    const viewport = terminal.element!.querySelector<HTMLElement>(".xterm-viewport")!;
    const writes: string[] = [];
    const visibility: string[] = [];
    const write = terminal.write.bind(terminal);
    vi.spyOn(terminal, "write").mockImplementation((data, done) => {
      if (typeof data === "string" && data) {
        writes.push(data);
        visibility.push(viewport.style.visibility);
      }
      write(data, done);
    });
    await session.receive(
      { connectionId: "c1", data: coloredHistory(0, 420), reset: true },
      { connectionId: "c1", data: "\r\nlive tail" },
    );
    expect(writes.length).toBeGreaterThan(2);
    expect(writes.at(-1)).toBe("\r\nlive tail");
    expect(visibility.slice(0, -1).every((v) => v === "hidden")).toBe(true);
    expect(visibility.at(-1)).toBe("");
    expect(viewport.style.visibility).toBe("");
    expect((await session.painted()).slice(-2)).toEqual([historyLine(419), "live tail"]);
    expect(terminal.buffer.active.viewportY).toBe(terminal.buffer.active.baseY);
  } finally {
    session.mirrors.dispose();
  }
});
