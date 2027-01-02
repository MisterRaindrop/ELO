// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels, type TerminalChunk, type TerminalExitListener } from "../../../shared/contracts";
import { notifyTerminalRestoreFailure } from "./terminal-recovery";

const terminalMock = vi.hoisted(() => ({
  fit: vi.fn(),
  instance: undefined as
    | {
        cols: number;
        rows: number;
        buffer: {
          active: {
            type: "normal" | "alternate";
            viewportY: number;
            baseY: number;
            length: number;
            getLine(row: number):
              | {
                  translateToString(trimRight?: boolean, start?: number, end?: number): string;
                  getCell(column: number): { getChars(): string; getWidth(): number } | undefined;
                }
              | undefined;
          };
        };
        modes: { mouseTrackingMode: "none" | "x10" | "vt200" | "drag" | "any"; bracketedPasteMode: boolean };
        input: ReturnType<typeof vi.fn>;
        scrollToBottom: ReturnType<typeof vi.fn>;
        scrollToLine: ReturnType<typeof vi.fn>;
        scrollLines: ReturnType<typeof vi.fn>;
        trimScrollback(lines: number): void;
        paste: ReturnType<typeof vi.fn>;
        refresh: ReturnType<typeof vi.fn>;
        clearSelection: ReturnType<typeof vi.fn>;
        select: ReturnType<typeof vi.fn>;
        getSelectionPosition(): import("@xterm/xterm").IBufferRange | undefined;
        clear: ReturnType<typeof vi.fn>;
        selectAll: ReturnType<typeof vi.fn>;
        focus: ReturnType<typeof vi.fn>;
        options: {
          fontFamily?: string;
          fontSize?: number;
          scrollback?: number;
          macOptionClickForcesSelection?: boolean;
          allowTransparency?: boolean;
          disableStdin?: boolean;
          minimumContrastRatio?: number;
          theme?: unknown;
          linkHandler?: {
            allowNonHttpProtocols?: boolean;
            activate(event: MouseEvent, uri: string): void;
            hover?(event: MouseEvent, uri: string): void;
            leave?(): void;
          };
        };
        linkProvider?: {
          provideLinks(line: number, callback: (links: unknown[] | undefined) => void): void;
        };
        selection: string;
        write(data: string, callback?: () => void): void;
        writes: string[];
        screenLines: string[];
        element: HTMLElement | undefined;
        screenElement: HTMLElement | undefined;
        mouseDownEvents: MouseEvent[];
        remoteMouseUps: number;
        remoteMouseMoves: number;
        textarea: HTMLTextAreaElement | undefined;
      }
    | undefined,
  scrollListener: undefined as (() => void) | undefined,
  dataListener: undefined as ((chunk: TerminalChunk) => void) | undefined,
  inputListener: undefined as ((data: string) => void) | undefined,
  keyListener: undefined as (() => void) | undefined,
  binaryListener: undefined as ((data: string) => void) | undefined,
  wheelEventHandler: undefined as ((event: WheelEvent) => boolean) | undefined,
  parsedListener: undefined as (() => void) | undefined,
  renderListener: undefined as (() => void) | undefined,
  /** When set, xterm "draws" a write only when the test runs its callback. */
  deferWrites: false,
  pendingWrites: [] as (() => void)[],
}));

vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    screenLines: string[] = [];
    buffer = {
      get normal() {
        return this.active;
      },
      active: {
        type: "normal" as "normal" | "alternate",
        viewportY: 0,
        baseY: 0,
        cursorY: 0,
        getNullCell: () => ({}),
        get length() {
          return terminalMock.instance?.screenLines.length ?? 0;
        },
        getLine: (row: number) =>
          this.screenLines[row] === undefined
            ? undefined
            : {
                translateToString: (_trimRight?: boolean, start = 0, end?: number) =>
                  this.screenLines[row].slice(start, end),
                getCell: (column: number) => ({
                  getChars: () => this.screenLines[row]?.[column] ?? "",
                  getWidth: () => 1,
                }),
              },
      },
    };
    modes = { mouseTrackingMode: "none" as "none" | "x10" | "vt200" | "drag" | "any", bracketedPasteMode: false };
    input = vi.fn((data: string) => terminalMock.inputListener?.(data));
    writes: string[] = [];
    element: HTMLElement | undefined;
    screenElement: HTMLElement | undefined;
    mouseDownEvents: MouseEvent[] = [];
    remoteMouseUps = 0;
    remoteMouseMoves = 0;
    options: {
      fontFamily?: string;
      fontSize?: number;
      scrollback?: number;
      macOptionClickForcesSelection?: boolean;
      allowTransparency?: boolean;
      disableStdin?: boolean;
      minimumContrastRatio?: number;
      theme?: unknown;
      linkHandler?: {
        allowNonHttpProtocols?: boolean;
        activate(event: MouseEvent, uri: string): void;
        hover?(event: MouseEvent, uri: string): void;
        leave?(): void;
      };
    };
    linkProvider?: {
      provideLinks(line: number, callback: (links: unknown[] | undefined) => void): void;
    };
    selection = "";
    textarea: HTMLTextAreaElement | undefined;
    refresh = vi.fn();
    unicode = { register: vi.fn(), activeVersion: "6" };
    clearSelection = vi.fn(() => {
      this.selection = "";
    });
    select = vi.fn();
    clear = vi.fn();
    selectAll = vi.fn();
    scrollToBottom = vi.fn(() => {
      this.buffer.active.viewportY = this.buffer.active.baseY;
    });
    scrollLines = vi.fn();
    scrollToLine = vi.fn((line: number) => {
      this.buffer.active.viewportY = line;
    });
    resize(columns: number, rows: number): void {
      this.cols = columns;
      this.rows = rows;
    }
    paste = vi.fn();
    reset = vi.fn(() => {
      this.writes.push("<reset>");
    });
    parser = {
      registerOscHandler: vi.fn(() => ({ dispose: () => undefined })),
      registerEscHandler: vi.fn(() => ({ dispose: () => undefined })),
    };
    markers: { line: number; isDisposed: boolean; dispose(): void }[] = [];
    registerMarker = vi.fn((cursorYOffset = 0) => {
      const marker = {
        line: this.buffer.active.baseY + this.buffer.active.cursorY + cursorYOffset,
        isDisposed: false,
        dispose() {
          this.isDisposed = true;
        },
      };
      this.markers.push(marker);
      return marker;
    });
    /** Old lines fall off the top of a full scrollback: markers move up, as xterm's do. */
    trimScrollback(lines: number): void {
      for (const marker of this.markers) {
        marker.line -= lines;
        if (marker.line < 0) marker.dispose();
      }
    }

    constructor(options: {
      fontFamily?: string;
      fontSize?: number;
      scrollback?: number;
      macOptionClickForcesSelection?: boolean;
      allowTransparency?: boolean;
      disableStdin?: boolean;
      minimumContrastRatio?: number;
      theme?: unknown;
      linkHandler?: {
        allowNonHttpProtocols?: boolean;
        activate(event: MouseEvent, uri: string): void;
        hover?(event: MouseEvent, uri: string): void;
        leave?(): void;
      };
    }) {
      this.options = options;
      terminalMock.instance = this;
    }

    loadAddon(): void {}
    registerLinkProvider(provider: {
      provideLinks(line: number, callback: (links: unknown[] | undefined) => void): void;
    }): { dispose(): void } {
      // The web link provider registers first; tests drive that one.
      this.linkProvider ??= provider;
      return { dispose: () => undefined };
    }
    open(container: HTMLElement): void {
      this.element = document.createElement("div");
      this.element.className = "xterm";
      this.screenElement = document.createElement("div");
      this.screenElement.className = "xterm-screen";
      this.textarea = document.createElement("textarea");
      this.screenElement.append(this.textarea);
      this.element.append(this.screenElement);
      container.append(this.element);
      this.element.addEventListener("mousedown", (event) => {
        this.mouseDownEvents.push(event);
        if (this.modes.mouseTrackingMode !== "none" && !event.altKey) {
          document.addEventListener("mouseup", this.handleRemoteMouseUp, { once: true });
        }
      });
      this.element.addEventListener("mousemove", (event) => {
        if (this.modes.mouseTrackingMode !== "any" || event.buttons || this.options.disableStdin) return;
        this.remoteMouseMoves += 1;
        this.selection = "";
      });
    }
    handleRemoteMouseUp = (): void => {
      if (!this.options.disableStdin) this.remoteMouseUps += 1;
    };
    focus = vi.fn(() => this.textarea?.focus());
    getSelection(): string {
      return this.selection;
    }
    getSelectionPosition(): import("@xterm/xterm").IBufferRange | undefined {
      return undefined;
    }
    hasSelection(): boolean {
      return this.selection.length > 0;
    }
    dispose(): void {
      document.removeEventListener("mouseup", this.handleRemoteMouseUp);
    }
    write(data: string, callback?: () => void): void {
      this.writes.push(data);
      if (terminalMock.deferWrites) terminalMock.pendingWrites.push(() => callback?.());
      else callback?.();
    }
    onData(listener: (data: string) => void): { dispose(): void } {
      terminalMock.inputListener = listener;
      return { dispose: () => undefined };
    }
    onKey(listener: () => void): { dispose(): void } {
      terminalMock.keyListener = listener;
      return {
        dispose: () => {
          terminalMock.keyListener = undefined;
        },
      };
    }
    onBinary(listener: (data: string) => void): { dispose(): void } {
      terminalMock.binaryListener = listener;
      return { dispose: () => undefined };
    }
    onScroll(listener: () => void): { dispose(): void } {
      terminalMock.scrollListener = listener;
      return { dispose: () => undefined };
    }
    onRender(listener: () => void): { dispose(): void } {
      terminalMock.renderListener = listener;
      return {
        dispose: () => {
          terminalMock.renderListener = undefined;
        },
      };
    }
    onWriteParsed(listener: () => void): { dispose(): void } {
      terminalMock.parsedListener = listener;
      return {
        dispose: () => {
          terminalMock.parsedListener = undefined;
        },
      };
    }
    attachCustomWheelEventHandler(listener: (event: WheelEvent) => boolean): void {
      terminalMock.wheelEventHandler = listener;
    }
  },
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {
      terminalMock.fit();
    }
    dispose(): void {}
  },
}));

const gpuMock = vi.hoisted(() => ({ calls: [] as string[], claim: vi.fn(), hide: vi.fn(), attach: vi.fn() }));
vi.mock("./terminal-gpu", () => ({
  showGpuRenderer: () => {
    gpuMock.calls.push("show");
    gpuMock.attach();
  },
  hideGpuRenderer: () => {
    gpuMock.calls.push("hide");
    gpuMock.hide();
  },
  dropGpuRenderer: () => {
    gpuMock.calls.push("drop");
  },
  markGpuRendererShown: gpuMock.claim,
  gpuCanvasDevicePixels: () => undefined,
  gpuRendererState: () => "none",
  repaint: () => undefined,
}));

const addonMock = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("./terminal-addons", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./terminal-addons")>()),
  attachInlineImages: () => {
    addonMock.calls.push("images");
    return () => {
      addonMock.calls.push("images-off");
    };
  },
  attachLigatures: () => {
    addonMock.calls.push("ligatures");
    return () => {
      addonMock.calls.push("ligatures-off");
    };
  },
}));

const searchMock = vi.hoisted(() => ({
  instance: undefined as
    | undefined
    | {
        findNext: ReturnType<typeof vi.fn>;
        findPrevious: ReturnType<typeof vi.fn>;
        clearDecorations: ReturnType<typeof vi.fn>;
        emit(index: number, count: number): void;
      },
}));
vi.mock("@xterm/addon-search", () => ({
  SearchAddon: class {
    private listener: ((event: { resultIndex: number; resultCount: number }) => void) | undefined;
    findNext = vi.fn(() => true);
    findPrevious = vi.fn(() => true);
    clearDecorations = vi.fn();
    constructor() {
      searchMock.instance = this;
    }
    onDidChangeResults(listener: (event: { resultIndex: number; resultCount: number }) => void) {
      this.listener = listener;
      return {
        dispose: () => {
          this.listener = undefined;
        },
      };
    }
    emit(index: number, count: number): void {
      this.listener?.({ resultIndex: index, resultCount: count });
    }
    activate(): void {}
    dispose(): void {}
  },
}));

import { findHistoryLineOffset, pasteErrorMs, TerminalView } from "./TerminalView";
import { modernUnicodeWidths } from "../../../shared/unicode-widths";

beforeEach(() => {
  terminalMock.instance = undefined;
  terminalMock.scrollListener = undefined;
  terminalMock.dataListener = undefined;
  terminalMock.inputListener = undefined;
  terminalMock.binaryListener = undefined;
  terminalMock.wheelEventHandler = undefined;
  terminalMock.parsedListener = undefined;
  terminalMock.deferWrites = false;
  terminalMock.pendingWrites = [];
  terminalMock.fit.mockReset();
  vi.stubGlobal("moshi", { invoke: vi.fn().mockResolvedValue(undefined), send: vi.fn() });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      disconnect(): void {}
    },
  );
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    callback(performance.now());
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function showTerminalPane(container: HTMLElement): void {
  Object.defineProperties(container.querySelector(".terminal-view")!, {
    clientWidth: { value: 960 },
    clientHeight: { value: 640 },
  });
}

function mockTerminalBounds(container: HTMLElement, width = 0, height = 0) {
  const bounds = { width, height };
  Object.defineProperties(container, {
    clientWidth: { configurable: true, get: () => bounds.width },
    clientHeight: { configurable: true, get: () => bounds.height },
  });
  container.getBoundingClientRect = () => new DOMRect(0, 0, bounds.width, bounds.height);
  return bounds;
}

function recordResizeObservers() {
  type RecordedObserver = { disconnect: ReturnType<typeof vi.fn>; emit(width: number, height: number): void };
  const observers: RecordedObserver[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      private target?: Element;
      disconnect = vi.fn();
      observe(target: Element): void {
        this.target = target;
      }

      constructor(callback: ResizeObserverCallback) {
        observers.push({
          disconnect: this.disconnect,
          emit: (width, height) => {
            // Keep delivery possible after disconnect to exercise callbacks already queued by the browser.
            callback(
              [{ target: this.target, contentRect: new DOMRect(0, 0, width, height) } as ResizeObserverEntry],
              this as unknown as ResizeObserver,
            );
          },
        });
      }
    },
  );
  return observers;
}

describe("TerminalView activation", () => {
  const props = { connectionId: "connection-1", subscribeData: () => () => undefined, onInput: () => undefined };

  it.each([0, 120])(
    "reuses the same grid, restores scroll (line %s) and focuses in the activation layout effect",
    (line) => {
      const onResize = vi.fn();
      const afterLayout = vi.fn();
      function LayoutProbe({ active }: { active: boolean }) {
        useLayoutEffect(() => {
          if (active) afterLayout();
        }, [active]);
        return null;
      }
      const tab = (active: boolean) => (
        <>
          <TerminalView {...props} active={active} onResize={onResize} />
          <LayoutProbe active={active} />
        </>
      );
      const view = render(tab(false));
      mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
      const terminal = terminalMock.instance!;
      view.rerender(tab(true));
      expect(terminalMock.fit).toHaveBeenCalledOnce();
      terminal.buffer.active.baseY = 500;
      terminal.buffer.active.viewportY = line || 500;
      view.rerender(tab(false));
      terminal.textarea?.blur();
      terminal.buffer.active.baseY = 540;
      terminal.buffer.active.viewportY = 0;
      afterLayout.mockClear();
      terminal.scrollToBottom.mockClear();
      terminalMock.fit.mockClear();
      const requestFrame = vi.fn(() => 1);
      vi.stubGlobal("requestAnimationFrame", requestFrame);
      afterLayout.mockImplementation(() => {
        expect(terminalMock.fit).not.toHaveBeenCalled();
        expect(terminal.scrollToBottom).toHaveBeenCalledTimes(line ? 0 : 1);
        expect(terminal.buffer.active.viewportY).toBe(line || 540);
        expect(terminal.textarea).toHaveFocus();
        expect(onResize).not.toHaveBeenCalled();
      });

      view.rerender(tab(true));

      expect(afterLayout).toHaveBeenCalledTimes(1);
      expect(requestFrame).not.toHaveBeenCalled();
    },
  );

  it("waits for both dimensions, then restores the marker and focus and disconnects immediately", () => {
    const observers = recordResizeObservers();
    const onResize = vi.fn();
    const view = render(<TerminalView {...props} active={false} takeFocus={false} onResize={onResize} />);
    const bounds = mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    const terminal = terminalMock.instance!;
    view.rerender(<TerminalView {...props} active takeFocus={false} onResize={onResize} />);
    terminal.buffer.active.baseY = 500;
    terminal.buffer.active.viewportY = 120;
    view.rerender(<TerminalView {...props} active={false} takeFocus={false} onResize={onResize} />);
    terminalMock.fit.mockClear();
    terminal.scrollToBottom.mockClear();
    bounds.width = bounds.height = 0;
    view.rerender(<TerminalView {...props} active takeFocus onResize={onResize} />);
    expect(observers).toHaveLength(2);
    const activation = observers[1];

    act(() => activation.emit(900, 0));
    expect(activation.disconnect).not.toHaveBeenCalled();
    expect(terminalMock.fit).not.toHaveBeenCalled();
    expect(terminal.scrollToBottom).not.toHaveBeenCalled();
    expect(terminal.focus).not.toHaveBeenCalled();

    bounds.width = 880;
    bounds.height = 600;
    act(() => activation.emit(bounds.width, bounds.height));
    expect(activation.disconnect).toHaveBeenCalledTimes(1);
    expect(observers[0].disconnect).not.toHaveBeenCalled();
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(terminal.buffer.active.viewportY).toBe(120);
    expect(terminal.textarea).toHaveFocus();
    expect(onResize).not.toHaveBeenCalled();

    act(() => activation.emit(920, 600));
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(terminal.focus).toHaveBeenCalledTimes(1);
  });

  it("ignores stale observers across six tabs, even when reactivating an earlier tab", () => {
    const observers = recordResizeObservers();
    const tabs = Array.from({ length: 6 }, (_, index) => `tab-${index}`);
    const desk = (current: string) =>
      tabs.map((id) => (
        <TerminalView
          key={id}
          {...props}
          connectionId={id}
          active={id === current}
          takeFocus={id === current}
          onResize={() => undefined}
        />
      ));
    const view = render(desk(""));
    const containers = screen.getAllByLabelText("Terminal");
    const bounds = containers.map((container) => mockTerminalBounds(container));
    for (const id of tabs) view.rerender(desk(id));
    const activations = observers.slice(tabs.length);
    expect(activations).toHaveLength(6);
    expect(document.body).toHaveFocus();
    for (const previous of activations.slice(0, -1)) {
      expect(previous.disconnect).toHaveBeenCalledTimes(1);
    }

    bounds[5].width = 900;
    bounds[5].height = 600;
    act(() => activations[5].emit(900, 600));
    const focused = containers[5].querySelector("textarea");
    expect(focused).toHaveFocus();
    terminalMock.fit.mockClear();
    act(() => activations.slice(0, -1).forEach((observer) => observer.emit(900, 600)));
    expect(terminalMock.fit).not.toHaveBeenCalled();
    expect(focused).toHaveFocus();

    view.rerender(desk(tabs[0]));
    act(() => activations[0].emit(900, 600));
    expect(terminalMock.fit).not.toHaveBeenCalled();
    expect(focused).toHaveFocus();
    bounds[0].width = 900;
    bounds[0].height = 600;
    act(() => observers.at(-1)!.emit(900, 600));
    expect(containers[0].querySelector("textarea")).toHaveFocus();
  });

  it("keeps the pending observer across a connection change and disconnects it on unmount", () => {
    const observers = recordResizeObservers();
    const onResize = vi.fn();
    const view = render(<TerminalView {...props} onResize={onResize} />);
    const terminal = terminalMock.instance!;
    view.rerender(<TerminalView {...props} connectionId="replacement" onResize={onResize} />);
    expect(observers).toHaveLength(2);
    const activation = observers[1];
    expect(activation.disconnect).not.toHaveBeenCalled();
    view.unmount();
    expect(activation.disconnect).toHaveBeenCalledTimes(1);
    act(() => activation.emit(900, 600));
    expect(terminalMock.fit).not.toHaveBeenCalled();
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it("keeps the scrollback position and sidebar focus when the connection is cleared", () => {
    const onResize = vi.fn();
    const viewWithConnection = (connectionId: string | null, active: boolean) => (
      <>
        <input aria-label="Sidebar" />
        <TerminalView {...props} connectionId={connectionId} active={active} onResize={onResize} />
      </>
    );
    const view = render(viewWithConnection(props.connectionId, false));
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    view.rerender(viewWithConnection(props.connectionId, true));
    const terminal = terminalMock.instance!;
    terminal.buffer.active.baseY = 500;
    terminal.buffer.active.viewportY = 120;
    terminal.scrollToBottom.mockClear();
    const sidebar = screen.getByRole("textbox", { name: "Sidebar" });
    sidebar.focus();

    view.rerender(viewWithConnection(null, true));

    expect(terminal.scrollToBottom).not.toHaveBeenCalled();
    expect(terminal.buffer.active.viewportY).toBe(120);
    expect(sidebar).toHaveFocus();
  });

  it.each([false, true])("focuses a pane with an unfocused Find bar (both panes stay active: %s)", (bothActive) => {
    const onResize = vi.fn();
    const panes = (focused: "a" | "b" | null) => (
      <>
        <TerminalView
          {...props}
          connectionId="a"
          active={focused !== null && (bothActive || focused === "a")}
          takeFocus={focused === "a"}
          onResize={onResize}
        />
        <TerminalView
          {...props}
          connectionId="b"
          active={focused !== null && (bothActive || focused === "b")}
          takeFocus={focused === "b"}
          onResize={onResize}
          language="en"
        />
      </>
    );
    const view = render(panes(null));
    const [paneA, paneB] = screen.getAllByLabelText("Terminal");
    mockTerminalBounds(paneA, 900, 600);
    mockTerminalBounds(paneB, 900, 600);
    const shellA = paneA.querySelector("textarea")!;
    const shellB = paneB.querySelector("textarea")!;
    view.rerender(panes("b"));
    expect(shellB).toHaveFocus();
    fireEvent.keyDown(shellB, { key: "f", metaKey: true });
    const find = screen.getByRole("textbox", { name: "Find in terminal" });
    expect(find).toHaveFocus();

    view.rerender(panes("a"));
    expect(shellA).toHaveFocus();
    view.rerender(panes("b"));

    expect(find).toBeInTheDocument();
    expect(shellB).toHaveFocus();
  });

  it("keeps Find's focus if it opens while activation is waiting for size", () => {
    const observers = recordResizeObservers();
    render(<TerminalView {...props} language="en" onResize={() => undefined} />);
    const terminal = terminalMock.instance!;
    const bounds = mockTerminalBounds(screen.getByLabelText("Terminal"));
    fireEvent.keyDown(terminal.textarea!, { key: "f", metaKey: true });
    const find = screen.getByRole("textbox", { name: "Find in terminal" });
    expect(find).toHaveFocus();

    bounds.width = 900;
    bounds.height = 600;
    act(() => observers[1].emit(900, 600));
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(find).toHaveFocus();
  });

  it("keeps focus in a dialog during activation", () => {
    const tab = (active: boolean) => (
      <>
        <TerminalView {...props} active={active} onResize={() => undefined} />
        <section role="dialog" aria-modal="true">
          <input aria-label="Dialog field" autoFocus />
        </section>
      </>
    );
    const view = render(tab(false));
    const field = screen.getByRole("textbox", { name: "Dialog field" });
    expect(field).toHaveFocus();
    screen.getByRole("dialog").getClientRects = () => [new DOMRect(0, 0, 300, 200)] as unknown as DOMRectList;
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);

    view.rerender(tab(true));
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(terminalMock.instance!.focus).not.toHaveBeenCalled();
    expect(field).toHaveFocus();
  });

  it("focuses the terminal when an open dialog is unfocused", () => {
    const onResize = vi.fn();
    const panes = (active: boolean) => (
      <>
        <input aria-label="Other pane" autoFocus />
        <dialog open>
          <input aria-label="Dialog field" />
        </dialog>
        <TerminalView {...props} active={active} takeFocus={active} onResize={onResize} />
      </>
    );
    const view = render(panes(false));
    expect(screen.getByRole("textbox", { name: "Other pane" })).toHaveFocus();
    const dialog = screen.getByRole("dialog");
    dialog.getClientRects = () => [new DOMRect(0, 0, 300, 200)] as unknown as DOMRectList;
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);

    view.rerender(panes(true));

    expect(dialog).toHaveAttribute("open");
    expect(terminalMock.instance!.textarea).toHaveFocus();
  });

  it("keeps focus in this pane's context menu while restoring the terminal", () => {
    const observers = recordResizeObservers();
    render(<TerminalView {...props} language="en" onResize={() => undefined} />);
    const terminal = terminalMock.instance!;
    const bounds = mockTerminalBounds(screen.getByLabelText("Terminal"));
    fireEvent.contextMenu(terminal.screenElement!, { button: 2 });
    const item = screen.getByRole("menuitem", { name: "Paste" });
    expect(item).toHaveFocus();

    bounds.width = 900;
    bounds.height = 600;
    act(() => observers[1].emit(900, 600));

    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(item).toHaveFocus();
  });

  it("fits on activation without taking focus when takeFocus is false", () => {
    const onResize = vi.fn();
    const panes = (active: boolean) => (
      <>
        <input aria-label="Other pane" autoFocus />
        <TerminalView {...props} active={active} takeFocus={false} onResize={onResize} />
      </>
    );
    const view = render(panes(false));
    const other = screen.getByRole("textbox", { name: "Other pane" });
    expect(other).toHaveFocus();
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);

    view.rerender(panes(true));

    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(terminalMock.instance!.focus).not.toHaveBeenCalled();
    expect(other).toHaveFocus();
  });

  it("fits at activation and reports only the final grid after a 130 ms panel transition", () => {
    vi.useFakeTimers();
    const observers = recordResizeObservers();
    const onResize = vi.fn();
    const view = render(<TerminalView {...props} active={false} onResize={onResize} />);
    act(() => vi.advanceTimersByTime(32)); // Let the hidden tab finish mounting before the hot switch.
    const bounds = mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    const terminal = terminalMock.instance!;
    terminalMock.fit.mockImplementation(() => {
      terminal.cols = bounds.width / 10;
    });

    view.rerender(<TerminalView {...props} active onResize={onResize} />);
    expect(terminal.cols).toBe(90);
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(onResize).not.toHaveBeenCalled();
    for (const width of [840, 780, 720, 660, 600]) {
      act(() => {
        vi.advanceTimersByTime(26);
        bounds.width = width;
        observers[0].emit(width, bounds.height);
      });
    }
    act(() => vi.advanceTimersByTime(119));
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(onResize).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1));
    expect(terminalMock.fit).toHaveBeenCalledTimes(2);
    expect(terminal.cols).toBe(60);
    expect(onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 60, 24);
  });

  it("waits for an in-progress mirror write before fitting locally", () => {
    const onResize = vi.fn();
    const subscribeData = (listener: (chunk: TerminalChunk) => void) => {
      terminalMock.dataListener = listener;
      return () => undefined;
    };
    const tab = (active: boolean) => (
      <TerminalView {...props} active={active} subscribeData={subscribeData} onResize={onResize} />
    );
    const view = render(tab(false));
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    const terminal = terminalMock.instance!;
    terminalMock.fit.mockImplementation(() => {
      terminal.cols = 90;
      terminal.rows = 24;
    });
    terminalMock.deferWrites = true;
    act(() => {
      terminalMock.dataListener?.({
        connectionId: "connection-1",
        reset: true,
        snapshotSize: { columns: 120, rows: 40 },
        data: "snapshot",
      });
      terminalMock.pendingWrites.shift()?.();
    });
    expect(terminal.cols).toBe(120);

    view.rerender(tab(true));
    expect(terminal.cols).toBe(120);
    expect(terminalMock.fit).not.toHaveBeenCalled();
    act(() => terminalMock.pendingWrites.shift()?.());
    expect(terminal.cols).toBe(90);
    expect(terminal.rows).toBe(24);
    expect(onResize).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps a user scroll made while xterm is parsing (reset %s)", (reset) => {
    const subscribeData = (listener: (chunk: TerminalChunk) => void) => {
      terminalMock.dataListener = listener;
      return () => undefined;
    };
    render(<TerminalView {...props} subscribeData={subscribeData} onResize={vi.fn()} />);
    const terminal = terminalMock.instance!;
    Object.assign(terminal.buffer.active, { baseY: 100, viewportY: 100 });
    terminalMock.deferWrites = true;
    act(() => terminalMock.dataListener?.({ connectionId: "connection-1", reset, data: "output" }));
    expect(terminalMock.pendingWrites).toHaveLength(1);
    terminal.buffer.active.viewportY = 99;
    act(() => terminalMock.scrollListener?.());
    act(() => terminalMock.pendingWrites.shift()?.());
    expect(terminal.buffer.active.viewportY).toBe(99);
    expect(screen.getByRole("button", { name: "滚动到最新输出" })).toBeInTheDocument();
  });
});

describe("TerminalView context menu", () => {
  function setup(overrides: Partial<Parameters<typeof TerminalView>[0]> = {}) {
    const props = {
      connectionId: "c",
      subscribeData: () => () => undefined,
      onInput: vi.fn(),
      onResize: vi.fn(),
      language: "en" as const,
      ...overrides,
    };
    const view = render(<TerminalView {...props} />);
    const terminal = terminalMock.instance!;
    const open = (shiftKey = false): void => {
      fireEvent.mouseDown(terminal.screenElement!, { button: 2, buttons: 2, shiftKey });
      fireEvent.mouseUp(terminal.screenElement!, { button: 2, shiftKey });
      fireEvent.contextMenu(terminal.screenElement!, { button: 2, clientX: 120, clientY: 160, shiftKey });
    };
    return { ...view, props, terminal, open };
  }

  it.each([undefined, false])(
    "opens by default or when right-click paste is %s, with Copy disabled without selection",
    (terminalRightClickPaste) => {
      const { open } = setup({ terminalSettings: { terminalRightClickPaste } });
      open();
      expect(screen.getByRole("menu", { name: "Terminal menu" })).toBeInTheDocument();
      expect(screen.getByRole("menuitem", { name: "Copy" })).toBeDisabled();
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
      expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.clipboardWriteText, expect.anything());
      expect(screen.queryByRole("menuitem", { name: "Split Right" })).not.toBeInTheDocument();
    },
  );

  it.each([false, true])(
    "copies through Electron with terminalTrimGutter=%s, then closes and refocuses",
    (terminalTrimGutter) => {
      const { terminal, open } = setup({ terminalSettings: { terminalTrimGutter } });
      terminal.selection = "   alpha\n\tbeta";
      open();
      terminal.focus.mockClear();
      expect(screen.getByRole("menuitem", { name: "Copy" })).toBeEnabled();
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
        text: terminalTrimGutter ? "alpha\nbeta" : "   alpha\n\tbeta",
      });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
      expect(terminal.focus).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "preserves selection and keeps right-click local in mouse-tracking apps (Shift=%s)",
    (shiftKey) => {
      const { terminal, open } = setup();
      terminal.modes.mouseTrackingMode = "any";
      terminal.selection = "selected in tmux";
      const xtermContextMenu = vi.fn(() => {
        terminal.selection = "";
      });
      terminal.element!.addEventListener("contextmenu", xtermContextMenu);
      open(shiftKey);
      expect(terminal.mouseDownEvents).toHaveLength(0);
      expect(terminal.remoteMouseUps).toBe(0);
      expect(xtermContextMenu).not.toHaveBeenCalled();
      expect(terminal.selection).toBe("selected in tmux");
      fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "selected in tmux" });
    },
  );

  it("preserves selection on macOS Control-click and enables Copy in the context menu", () => {
    const { terminal } = setup();
    terminal.modes.mouseTrackingMode = "any";
    terminal.screenLines = ["status", "read COPY here"];
    vi.spyOn(terminal, "getSelectionPosition").mockImplementation(() =>
      terminal.selection ? { start: { x: 5, y: 1 }, end: { x: 9, y: 1 } } : undefined,
    );
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1 });
    terminal.selection = "COPY";
    fireEvent.mouseUp(document, { button: 0 });
    terminal.mouseDownEvents.length = 0;

    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, ctrlKey: true });
    fireEvent.mouseUp(terminal.screenElement!, { button: 0, ctrlKey: true });
    fireEvent.contextMenu(terminal.screenElement!, { button: 0, ctrlKey: true, clientX: 120, clientY: 160 });

    expect(terminal.mouseDownEvents).toHaveLength(0);
    expect(terminal.selection).toBe("COPY");
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeEnabled();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "COPY" });
  });

  it("copies a full-screen selection through the same path as Command-C after right-click", async () => {
    const { terminal, open } = setup({
      historySource: { hostId: "h", sessionId: "s" },
      onPageWheelProbe: async () => true,
      terminalSettings: { terminalTrimGutter: true },
    });
    await act(async () => Promise.resolve());
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["   first full-screen line", "  second full-screen line", "third full-screen line"];
    act(() => terminalMock.parsedListener?.());
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 120,
      left: 0,
      right: 800,
      width: 800,
      height: 120,
    } as DOMRect);
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 0, clientY: 2 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 800, clientY: 118 });
    fireEvent.mouseUp(document, { button: 0 });
    fireEvent.keyDown(terminal.screenElement!, { key: "c", metaKey: true });
    const invoke = vi.mocked(window.moshi.invoke);
    const copied = invoke.mock.calls.find(([channel]) => channel === ipcChannels.clipboardWriteText)?.[1];
    expect(copied).toEqual({ text: "first full-screen line\nsecond full-screen line\nthird full-screen line" });
    invoke.mockClear();
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy" }));
    expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, copied);
  });

  it("pastes clipboard text through sanitized bracketed paste", async () => {
    const readText = vi.fn().mockResolvedValue("a\x1b[201~\nb");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
    const { terminal, open, props } = setup();
    terminal.modes.bracketedPasteMode = true;
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
    await waitFor(() => expect(props.onInput).toHaveBeenCalledWith("c", "\x1b[200~a␛[201~\rb\x1b[201~"));
    expect(readText).toHaveBeenCalledOnce();
    expect(terminal.paste).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("does not paste a pending clipboard read into a replacement connection", async () => {
    let resolveClipboard!: (text: string) => void;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        readText: () =>
          new Promise<string>((resolve) => {
            resolveClipboard = resolve;
          }),
      },
    });
    const { open, props, rerender } = setup();
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Paste" }));
    rerender(<TerminalView {...props} connectionId="replacement" />);
    await act(async () => resolveClipboard("old clipboard"));
    expect(props.onInput).not.toHaveBeenCalled();
  });

  it.each([
    ["Select All", "selectAll"],
    ["Clear Buffer", "clear"],
  ] as const)("runs %s and returns focus to the terminal", (label, action) => {
    const { terminal, open } = setup();
    open();
    terminal.focus.mockClear();
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    expect(terminal[action]).toHaveBeenCalledOnce();
    expect(terminal.focus).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("opens Find with the search input focused, including when the search bar was already open", () => {
    const { terminal, open } = setup();
    for (let i = 0; i < 2; i += 1) {
      open();
      terminal.focus.mockClear();
      fireEvent.click(screen.getByRole("menuitem", { name: "Find…" }));
      expect(screen.getByRole("textbox", { name: "Find in terminal" })).toHaveFocus();
      expect(terminal.focus).not.toHaveBeenCalled();
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    }
  });

  it.each([
    ["Split Right", "onSplitRight"],
    ["Split Down", "onSplitDown"],
  ] as const)("runs %s without taking focus back from the new pane", (label, callback) => {
    const split = vi.fn();
    const { terminal, open } = setup({ [callback]: split });
    open();
    terminal.focus.mockClear();
    fireEvent.click(screen.getByRole("menuitem", { name: label }));
    expect(split).toHaveBeenCalledOnce();
    expect(terminal.focus).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it.each([false, true])("opens a selected URL using the web-link callback when available (%s)", (hasCallback) => {
    const onOpenWebLink = vi.fn();
    const { terminal, open } = setup({ onOpenWebLink: hasCallback ? onOpenWebLink : undefined });
    terminal.selection = " https://example.com/path?q=hello ";
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link" }));
    if (hasCallback) {
      expect(onOpenWebLink).toHaveBeenCalledWith("https://example.com/path?q=hello");
      expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.externalOpen, expect.anything());
    } else
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, {
        url: "https://example.com/path?q=hello",
      });
  });

  it("searches regular text externally with trimmed, encoded selection limited to 500 characters", () => {
    const onOpenWebLink = vi.fn();
    const { terminal, open } = setup({ onOpenWebLink });
    terminal.selection = `   hello & 世界 ${"x".repeat(600)}   `;
    open();
    fireEvent.click(screen.getByRole("menuitem", { name: "Search Web for Selection" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.externalOpen, {
      url: `https://www.google.com/search?q=${encodeURIComponent(terminal.selection.trim().slice(0, 500))}`,
    });
    expect(onOpenWebLink).not.toHaveBeenCalled();
  });

  it("closes on Escape and outside press without stealing another control's focus", () => {
    const { terminal, open } = setup();
    open();
    terminal.focus.mockClear();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(terminal.focus).toHaveBeenCalledOnce();
    open();
    terminal.focus.mockClear();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(terminal.focus).not.toHaveBeenCalled();
  });

  it("closes when its pane is hidden or its connection changes", () => {
    const { open, props, rerender } = setup();
    open();
    rerender(<TerminalView {...props} active={false} />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    rerender(<TerminalView {...props} />);
    open();
    rerender(<TerminalView {...props} connectionId="replacement" />);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });
});

describe("TerminalView latest-output control", () => {
  it("keeps Option-drag as a fallback for terminal selection", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );

    expect(terminalMock.instance?.options.macOptionClickForcesSelection).toBe(true);
    expect(terminalMock.instance?.options).toMatchObject({ rescaleOverlappingGlyphs: true });
  });

  it("keeps 2,000 lines of local scrollback by default", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );

    expect(terminalMock.instance?.options.scrollback).toBe(2_000);
  });

  it("keeps requesting a connection after a transport exit until one succeeds", () => {
    vi.useFakeTimers();
    let exitListener: ((connectionId: string) => void) | undefined;
    const onReady = vi.fn();
    const view = render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        subscribeExit={(listener) => {
          exitListener = listener;
          return () => undefined;
        }}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );

    showTerminalPane(view.container);
    act(() => vi.advanceTimersByTime(100));
    act(() => exitListener?.("connection-1"));
    view.rerender(
      <TerminalView
        connectionId={null}
        subscribeData={() => () => undefined}
        subscribeExit={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );
    onReady.mockClear();

    act(() => vi.advanceTimersByTime(1_200));
    expect(onReady).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(10_000));
    expect(onReady).toHaveBeenCalledTimes(3);
    vi.useRealTimers();
  });

  it("pauses local terminal retries after an open failure and resumes on request", () => {
    vi.useFakeTimers();
    const onReady = vi.fn();
    const view = render(
      <TerminalView
        connectionId={null}
        reconnectPaused
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );

    act(() => vi.advanceTimersByTime(20_000));
    expect(onReady).not.toHaveBeenCalled();

    showTerminalPane(view.container);
    view.rerender(
      <TerminalView
        connectionId={null}
        reconnectPaused={false}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );
    act(() => vi.advanceTimersByTime(5_000));
    expect(onReady).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });

  it("waits for layout before retrying a hidden terminal that has never been fitted", () => {
    vi.useFakeTimers();
    const onReady = vi.fn();
    const view = render(
      <TerminalView
        connectionId={null}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );
    act(() => vi.advanceTimersByTime(10_000));
    expect(onReady).not.toHaveBeenCalled();
    showTerminalPane(view.container);
    terminalMock.fit.mockImplementation(() => Object.assign(terminalMock.instance!, { cols: 120, rows: 40 }));
    act(() => vi.advanceTimersByTime(5_000));
    expect(onReady).toHaveBeenCalledExactlyOnceWith(120, 40);
  });

  const renderFlooded = () => {
    terminalMock.deferWrites = true;
    const view = render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const send = (chars: number, epoch = 0): void =>
      act(() => {
        terminalMock.dataListener?.({ connectionId: "connection-1", data: "y".repeat(chars), ack: { chars, epoch } });
      });
    const acks = (): unknown[] =>
      vi
        .mocked(window.moshi.send)
        .mock.calls.filter(([channel]) => channel === ipcChannels.terminalAck)
        .map(([, payload]) => payload);
    return { view, send, acks };
  };

  it("reports each piece of output back only once xterm has drawn it", () => {
    const { send, acks } = renderFlooded();
    send(16_384);
    send(100, 2);
    expect(acks()).toEqual([]);
    act(() => terminalMock.pendingWrites.shift()?.());
    expect(acks()).toEqual([{ connectionId: "connection-1", chars: 16_384, epoch: 0 }]);
    act(() => terminalMock.pendingWrites.shift()?.());
    expect(acks()).toEqual([
      { connectionId: "connection-1", chars: 16_384, epoch: 0 },
      { connectionId: "connection-1", chars: 100, epoch: 2 },
    ]);
  });

  it.each([
    ["daemon-disconnected", "[Connection interrupted. Reconnecting…]"],
    ["rpc-timeout", "[Connection interrupted. Reconnecting…]"],
    ["route-changed", "[Switching connection route…]"],
    ["process-exit", "[Terminal session ended]"],
  ] as const)("announces %s only for the current attachment", (reason, message) => {
    let exit!: TerminalExitListener;
    const onExit = vi.fn();
    render(
      <TerminalView
        connectionId="active"
        onInput={vi.fn()}
        onResize={vi.fn()}
        onExit={onExit}
        subscribeData={() => () => undefined}
        subscribeExit={(listener) => {
          exit = listener;
          return () => undefined;
        }}
      />,
    );
    act(() => exit("old", reason));
    expect(onExit).not.toHaveBeenCalled();
    act(() => exit("active", reason));
    const text = terminalMock.instance!.writes.join("");
    expect(text).toContain(message);
    if (reason !== "process-exit") expect(text).not.toContain("[Terminal session ended]");
    else expect(text).not.toContain("[Connection interrupted.");
    expect(onExit).toHaveBeenCalledExactlyOnceWith("active");
  });

  it("keeps the exit notice behind queued live bytes and credits the combined parse", () => {
    let exit: ((id: string) => void) | undefined;
    render(
      <TerminalView
        connectionId="c"
        onInput={vi.fn()}
        onResize={vi.fn()}
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        subscribeExit={(listener) => {
          exit = listener;
          return () => undefined;
        }}
      />,
    );
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const writes = terminalMock.instance!.writes;
    act(() => {
      for (const data of ["a", "b", "c"])
        terminalMock.dataListener?.({ connectionId: "c", data, ack: { chars: 1, epoch: 1 } });
      exit?.("c");
    });
    expect(writes).toEqual(["a"]);
    act(() => frames.shift()?.(performance.now()));
    expect(writes).toEqual(["a", "bc"]);
    expect(window.moshi.send).toHaveBeenCalledWith(ipcChannels.terminalAck, { connectionId: "c", chars: 2, epoch: 1 });
    act(() => frames.shift()?.(performance.now()));
    expect(writes[2]).toContain("[Terminal session ended]");
  });

  it("acknowledges a discarded chunk after the view changes connection or is torn down", () => {
    const { view, send, acks } = renderFlooded();
    act(() => terminalMock.dataListener?.({ connectionId: "previous", data: "old", ack: { chars: 3, epoch: 2 } }));
    expect(terminalMock.pendingWrites).toHaveLength(0);
    view.unmount();
    send(4, 3);
    expect(acks()).toEqual([
      { connectionId: "previous", chars: 3, epoch: 2 },
      { connectionId: "connection-1", chars: 4, epoch: 3 },
    ]);
  });

  it("returns credit on arrival while the window is hidden, so a background build is not held back", () => {
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const { send, acks } = renderFlooded();
    send(500);
    expect(acks()).toEqual([{ connectionId: "connection-1", chars: 500, epoch: 0 }]);
    act(() => {
      for (const draw of terminalMock.pendingWrites.splice(0)) draw();
    });
    expect(acks()).toHaveLength(1);
    hidden.mockRestore();
  });

  it("releases ACK for rejected xterm writes and coalesces a generation-scoped redraw", async () => {
    const connectionId = "failed";
    const subscription = { connectionId, generation: 4 };
    vi.mocked(window.moshi.invoke).mockResolvedValue(true);
    render(
      <TerminalView
        connectionId={connectionId}
        subscriptionGeneration={4}
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const write = vi.spyOn(terminalMock.instance!, "write").mockImplementation(() => {
      throw new Error("watermark");
    });
    await act(async () => {
      for (const outputSeq of [5, 10, 15]) {
        terminalMock.dataListener?.({ connectionId, data: "hello", outputSeq, ack: { chars: 5, epoch: 3 } });
      }
    });
    expect(vi.mocked(window.moshi.send).mock.calls.filter(([ch]) => ch === ipcChannels.terminalAck)).toEqual(
      Array(3).fill([ipcChannels.terminalAck, { connectionId, chars: 5, epoch: 3 }]),
    );
    expect(vi.mocked(window.moshi.invoke).mock.calls).toEqual([
      [ipcChannels.terminalPark, subscription],
      [ipcChannels.terminalRestore, { ...subscription, redraw: true }],
    ]);
    write.mockRestore();
    act(() => terminalMock.dataListener?.({ connectionId, data: "recovered", reset: true, outputSeq: 15 }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps a 1.52M-character reset live through more than ten seconds of late 60 Hz frames", async () => {
    vi.useFakeTimers();
    const invoke = vi.mocked(window.moshi.invoke).mockResolvedValue(true);
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    render(
      <TerminalView
        connectionId="large"
        restoreFromMirror
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    const data = "s".repeat(1_520_115);
    act(() => {
      terminalMock.dataListener?.({
        connectionId: "large",
        reset: true,
        data,
        outputSeq: data.length,
        ack: { chars: 512 * 1024, epoch: 4 },
      });
      for (let frame = 0; frames.length && frame < 1_000; frame++) {
        vi.advanceTimersByTime(17);
        for (const draw of frames.splice(0)) draw(performance.now() - 6);
      }
    });
    expect(terminalMock.instance!.writes.length).toBeGreaterThan(700);
    expect(terminalMock.instance!.writes.join("")).toEqual("\x18\x1bc" + data);
    const receipts = vi
      .mocked(window.moshi.send)
      .mock.calls.filter(([channel]) => channel === ipcChannels.terminalAck)
      .map(([, payload]) => payload as { chars: number; epoch: number });
    expect(receipts.length).toBeGreaterThan(1);
    expect(receipts.every(({ chars, epoch }) => chars > 0 && epoch === 4)).toBe(true);
    expect(receipts.reduce((total, ack) => total + ack.chars, 0)).toBe(512 * 1024);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(invoke).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("parks a lost live view after subscribing and cancels its pending restore while obscured", async () => {
    vi.useFakeTimers();
    let resolve!: (result: boolean) => void;
    const pending = new Promise<boolean>((done) => {
      resolve = done;
    });
    const events: string[] = [];
    const invoke = vi.mocked(window.moshi.invoke).mockImplementation(async (channel) => {
      events.push(channel);
      return channel === ipcChannels.terminalRestore ? pending : undefined;
    });
    const pane = (foreground: boolean) => (
      <TerminalView
        connectionId="live"
        active
        recoveryActive={foreground}
        restoreFromMirror="park-first"
        subscriptionGeneration={3}
        subscribeData={(listener) => {
          events.push("subscribe");
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />
    );
    const view = render(pane(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(events).toEqual(["subscribe", ipcChannels.terminalPark, ipcChannels.terminalRestore]);
    view.rerender(pane(false));
    resolve(false);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    invoke.mockResolvedValue(true);
    view.rerender(pane(true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(invoke.mock.calls.slice(2)).toEqual([
      [ipcChannels.terminalPark, { connectionId: "live", generation: 3 }],
      [ipcChannels.terminalRestore, { connectionId: "live", generation: 3, redraw: true }],
    ]);
    act(() => terminalMock.dataListener?.({ connectionId: "live", reset: true, data: "output during failure" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(terminalMock.instance!.writes.at(-1)).toContain("output during failure");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(4);
  });

  it("bounds floating reattachments across changing connection IDs and retries through the same runtime", async () => {
    vi.useFakeTimers();
    const reattach = vi.fn(async () => {});
    const pane = (id: string) => (
      <TerminalView
        connectionId={id}
        onReattach={reattach}
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />
    );
    const view = render(pane("initial"));
    const write = vi.spyOn(terminalMock.instance!, "write").mockImplementation(() => {
      throw new Error("watermark");
    });
    const receive = async (connectionId: string, delay: number) => {
      view.rerender(pane(connectionId));
      await act(async () => {
        terminalMock.dataListener?.({ connectionId, reset: true, data: "daemon screen" });
        await vi.advanceTimersByTimeAsync(delay + 16);
      });
    };
    await receive("initial", 0);
    await receive("new-1", 200);
    await receive("new-2", 400);
    await receive("new-3", 0);
    expect(reattach).toHaveBeenCalledTimes(3);
    write.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "重新同步" }));
    expect(reattach).toHaveBeenCalledTimes(4);
    await receive("new-4", 0);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(window.moshi.invoke).not.toHaveBeenCalled();
  });

  it("offers a manual retry after three failed remount attempts and clears it only after parsing", async () => {
    vi.useFakeTimers();
    const connectionId = "remount";
    const invoke = vi
      .mocked(window.moshi.invoke)
      .mockImplementation(async (channel) => (channel === ipcChannels.terminalRestore ? false : undefined));
    invoke.mockRejectedValueOnce(new Error("disconnected"));
    render(
      <TerminalView
        connectionId={connectionId}
        restoreFromMirror
        subscriptionGeneration={4}
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(invoke.mock.calls.filter(([ch]) => ch === ipcChannels.terminalRestore)).toHaveLength(3);
    expect(screen.getByRole("alert")).toHaveTextContent("终端画面可能不完整");
    invoke.mockResolvedValue(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "重新同步" }));
    });
    expect(invoke).toHaveBeenLastCalledWith(ipcChannels.terminalRestore, { connectionId, generation: 4, redraw: true });
    terminalMock.deferWrites = true;
    act(() => terminalMock.dataListener?.({ connectionId, reset: true, outputSeq: 31, data: "full" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(16);
    });
    expect(terminalMock.pendingWrites).toHaveLength(1);
    expect(screen.getByRole("button", { name: "正在同步…" })).toBeDisabled();
    act(() => terminalMock.pendingWrites.shift()?.());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("targets hot restore warnings to the current attachment and removes them on disconnect", () => {
    let exit!: TerminalExitListener;
    render(
      <TerminalView
        connectionId="current"
        language="en"
        subscribeData={() => () => undefined}
        subscribeExit={(listener) => {
          exit = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    act(() => notifyTerminalRestoreFailure("old"));
    expect(screen.queryByRole("alert")).toBeNull();
    act(() => notifyTerminalRestoreFailure("current"));
    expect(screen.getByRole("button", { name: "Resync" })).toBeEnabled();
    act(() => exit("current", "daemon-disconnected"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("stops automatic reconnect for an invalid key and a missing tmux session", () => {
    vi.useFakeTimers();
    let exitListener: ((connectionId: string) => void) | undefined;
    const onReady = vi.fn();
    const view = render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        subscribeExit={(listener) => {
          exitListener = listener;
          return () => undefined;
        }}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );

    act(() => {
      terminalMock.dataListener?.({
        connectionId: "connection-1",
        data: "WARNING: UNPROTECTED PRIVATE KEY FILE!\r\nLoad key id_rsa: bad permissions\r\ncan't find session: 0\r\n",
      });
      exitListener?.("connection-1");
    });
    view.rerender(
      <TerminalView
        connectionId={null}
        subscribeData={() => () => undefined}
        subscribeExit={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
        onReady={onReady}
      />,
    );
    onReady.mockClear();

    act(() => vi.advanceTimersByTime(20_000));
    expect(onReady).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("已停止自动重连");
    expect(screen.getByRole("alert")).toHaveTextContent("tmux 会话已经不存在");

    showTerminalPane(view.container);
    fireEvent.click(screen.getByRole("button", { name: "手动重试" }));
    expect(onReady).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("clears the paused-reconnect notice once a new connection arrives", () => {
    let exitListener: ((connectionId: string) => void) | undefined;
    const props = {
      subscribeData: (listener: (chunk: { connectionId: string; data: string }) => void) => {
        terminalMock.dataListener = listener;
        return () => undefined;
      },
      subscribeExit: (listener: (connectionId: string) => void) => {
        exitListener = listener;
        return () => undefined;
      },
      onInput: () => undefined,
      onResize: () => undefined,
    };
    const view = render(<TerminalView connectionId="connection-1" {...props} />);
    act(() => {
      terminalMock.dataListener?.({ connectionId: "connection-1", data: "can't find session: 0\r\n" });
      exitListener?.("connection-1");
    });
    view.rerender(<TerminalView connectionId={null} {...props} />);
    expect(screen.getByRole("alert")).toHaveTextContent("已停止自动重连");

    view.rerender(<TerminalView connectionId="connection-2" {...props} />);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("measures characters the way tmux does instead of xterm's Unicode 6 table", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const { unicode } = terminalMock.instance as unknown as {
      unicode: { register: ReturnType<typeof vi.fn>; activeVersion: string };
    };
    expect(unicode.register).toHaveBeenCalledWith(modernUnicodeWidths);
    expect(unicode.activeVersion).toBe(modernUnicodeWidths.version);
  });

  it("appears only after scrolling away from the bottom and returns to latest output", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );

    expect(screen.queryByRole("button", { name: "滚动到最新输出" })).toBeNull();
    const terminal = terminalMock.instance!;
    terminal.buffer.active.baseY = 20;
    terminal.buffer.active.viewportY = 5;
    act(() => terminalMock.scrollListener?.());

    fireEvent.click(screen.getByRole("button", { name: "滚动到最新输出" }));

    expect(terminal.scrollToBottom).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "滚动到最新输出" })).toBeNull();
  });

  it("temporarily reveals the terminal scrollbar while the user scrolls", () => {
    vi.useFakeTimers();
    const { container } = render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const shell = container.querySelector(".terminal-view-shell")!;
    const buffer = terminalMock.instance!.buffer.active;

    expect(shell).not.toHaveClass("terminal-view-shell--scrollbar-active");
    // Output appending at the bottom moves the view, but the user did not scroll.
    // Fake timers drive animation frames too: scroll reports are handled on the next one.
    const scrollThenFrame = (): void =>
      act(() => {
        terminalMock.scrollListener?.();
        vi.advanceTimersByTime(16);
      });
    buffer.baseY = 10;
    buffer.viewportY = 10;
    scrollThenFrame();
    expect(shell).not.toHaveClass("terminal-view-shell--scrollbar-active");
    // Scrolling back into history does.
    buffer.viewportY = 4;
    scrollThenFrame();
    expect(shell).toHaveClass("terminal-view-shell--scrollbar-active");

    act(() => vi.advanceTimersByTime(999));
    expect(shell).toHaveClass("terminal-view-shell--scrollbar-active");
    act(() => vi.advanceTimersByTime(1));
    expect(shell).not.toHaveClass("terminal-view-shell--scrollbar-active");
    vi.useRealTimers();
  });

  it("handles a flood of per-line scroll reports once a frame", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
    const { container } = render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const flush = (): void =>
      act(() => {
        while (frames.length) frames.shift()!(0);
      });
    flush();
    const buffer = terminalMock.instance!.buffer.active;
    const timers = vi.spyOn(window, "setTimeout");

    act(() => {
      for (let line = 1; line <= 1_000; line += 1) {
        buffer.baseY = line;
        buffer.viewportY = line;
        terminalMock.scrollListener?.();
      }
    });
    expect(frames).toHaveLength(1);
    expect(timers).not.toHaveBeenCalled();
    flush();
    expect(container.querySelector(".terminal-view-shell")).not.toHaveClass("terminal-view-shell--scrollbar-active");
    expect(screen.queryByRole("button", { name: "滚动到最新输出" })).toBeNull();
    timers.mockRestore();
  });

  it("reveals the terminal scrollbar when the pointer approaches its right edge", () => {
    vi.useFakeTimers();
    const { container } = render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const shell = container.querySelector<HTMLElement>(".terminal-view-shell")!;
    vi.spyOn(shell, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 1_000,
      bottom: 700,
      width: 1_000,
      height: 700,
      toJSON: () => undefined,
    });

    fireEvent.mouseMove(shell, { clientX: 500 });
    expect(shell).not.toHaveClass("terminal-view-shell--scrollbar-active");
    fireEvent.mouseMove(shell, { clientX: 980 });
    expect(shell.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect(shell).toHaveClass("terminal-view-shell--scrollbar-active");
  });

  it("comes back to the line it was left at up in the scrollback, and to the end when it was there", () => {
    const props = {
      connectionId: "connection-1",
      subscribeData: () => () => undefined,
      onInput: () => undefined,
      onResize: () => undefined,
    };
    const view = render(<TerminalView {...props} active />);
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    const terminal = terminalMock.instance!;
    terminal.buffer.active.baseY = 500;
    terminal.buffer.active.viewportY = 120;
    view.rerender(<TerminalView {...props} active={false} />);
    // Output arrives while the tab is in the background.
    terminal.buffer.active.baseY = 540;
    view.rerender(<TerminalView {...props} active />);
    expect(terminal.buffer.active.viewportY).toBe(120);
    expect(terminal.scrollToLine).toHaveBeenCalledWith(120);
    expect(screen.getByRole("button", { name: /latest output|最新输出/ })).toBeInTheDocument();

    terminal.scrollToLine.mockClear();
    terminal.buffer.active.viewportY = 540;
    view.rerender(<TerminalView {...props} active={false} />);
    view.rerender(<TerminalView {...props} active />);
    expect(terminal.scrollToLine).not.toHaveBeenCalled();
    expect(terminal.buffer.active.viewportY).toBe(540);
    expect(screen.queryByRole("button", { name: /latest output|最新输出/ })).toBeNull();
  });

  it("comes back to the same text when old lines fell off a full scrollback in the background", () => {
    const props = {
      connectionId: "connection-1",
      subscribeData: () => () => undefined,
      onInput: () => undefined,
      onResize: () => undefined,
    };
    const view = render(<TerminalView {...props} active />);
    mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    const terminal = terminalMock.instance!;
    terminal.buffer.active.baseY = 10_000;
    terminal.buffer.active.viewportY = 120;
    view.rerender(<TerminalView {...props} active={false} />);
    // A build keeps printing: the scrollback is full, so 30 old lines drop off and baseY stays put.
    terminal.trimScrollback(30);
    view.rerender(<TerminalView {...props} active />);
    expect(terminal.scrollToLine).toHaveBeenCalledWith(90);

    // Everything the user was reading is gone: show the oldest line left.
    terminal.buffer.active.viewportY = 20;
    view.rerender(<TerminalView {...props} active={false} />);
    terminal.trimScrollback(50);
    view.rerender(<TerminalView {...props} active />);
    expect(terminal.scrollToLine).toHaveBeenLastCalledWith(0);
  });

  it("refits and invalidates cached glyphs on DPR changes without a CSS resize", () => {
    vi.useFakeTimers();
    const queries: EventTarget[] = [];
    const match = vi.fn(() => {
      const query = new EventTarget();
      queries.push(query);
      return query;
    });
    vi.stubGlobal("devicePixelRatio", 2);
    vi.stubGlobal("matchMedia", match);
    const onResize = vi.fn();
    const view = render(
      <TerminalView connectionId="c" subscribeData={() => () => undefined} onInput={vi.fn()} onResize={onResize} />,
    );
    mockTerminalBounds(screen.getByLabelText("Terminal"), 720, 480);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(200);
    });
    terminalMock.fit.mockClear();
    onResize.mockClear();
    const clearTextureAtlas = vi.fn();
    Object.assign(terminalMock.instance!, { clearTextureAtlas });
    for (const scale of [1, 2]) {
      vi.stubGlobal("devicePixelRatio", scale);
      act(() => {
        queries.at(-1)!.dispatchEvent(new Event("change"));
        vi.advanceTimersByTime(120);
      });
      expect(match).toHaveBeenLastCalledWith(`(resolution: ${scale}dppx)`);
    }
    // A viewport override may not deliver a resize or a matchMedia change.
    vi.stubGlobal("devicePixelRatio", 1.5);
    act(() => {
      terminalMock.renderListener!();
      vi.advanceTimersByTime(120);
      terminalMock.renderListener!();
      vi.advanceTimersByTime(120);
    });
    expect(clearTextureAtlas).toHaveBeenCalledTimes(3);
    expect(terminalMock.fit).toHaveBeenCalledTimes(3);
    expect(onResize).not.toHaveBeenCalled();
    view.unmount();
    expect(terminalMock.renderListener).toBeUndefined();
    act(() => {
      queries.at(-1)!.dispatchEvent(new Event("change"));
      vi.advanceTimersByTime(200);
    });
    expect(clearTextureAtlas).toHaveBeenCalledTimes(3);
  });

  it("repairs late backing-store resizes at the previous display scale without a redraw loop", async () => {
    const canvas = document.createElement("canvas");
    const dimensions = { device: { canvas: { width: 800, height: 480 } } };
    const handleResize = vi.fn(() => Object.assign(canvas, dimensions.device.canvas));
    gpuMock.attach.mockImplementationOnce(() => {
      Object.assign(canvas, dimensions.device.canvas);
      terminalMock.instance!.screenElement!.append(canvas);
      Object.assign(terminalMock.instance!, { _core: { _renderService: { dimensions, handleResize } } });
    });
    render(
      <TerminalView
        active
        connectionId="c"
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    canvas.width = 400;
    canvas.height = 240;
    await waitFor(() => expect(canvas.width).toBe(800));
    expect(canvas.height).toBe(480);
    expect(handleResize).toHaveBeenCalledExactlyOnceWith(80, 24);
  });

  it("refits after viewport changes settle and reports only a changed grid", () => {
    vi.useFakeTimers();
    const onResize = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={onResize}
      />,
    );
    const container = screen.getByLabelText("Terminal");
    Object.defineProperties(container, {
      clientWidth: { configurable: true, value: 720 },
      clientHeight: { configurable: true, value: 500 },
    });
    act(() => vi.advanceTimersByTime(50));
    terminalMock.fit.mockClear();
    terminalMock.instance!.refresh.mockClear();
    onResize.mockClear();
    terminalMock.fit.mockImplementationOnce(() => {
      terminalMock.instance!.cols = 96;
      terminalMock.instance!.rows = 28;
    });

    Object.defineProperty(container, "clientWidth", { configurable: true, value: 800 });
    act(() => {
      window.dispatchEvent(new Event("resize"));
      vi.advanceTimersByTime(20);
    });

    expect(terminalMock.fit).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(100));
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(terminalMock.instance!.refresh).toHaveBeenCalled();
    expect(onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 96, 28);
    act(() => {
      window.dispatchEvent(new Event("resize"));
      window.dispatchEvent(new Event("focus"));
      vi.advanceTimersByTime(120);
    });
    expect(terminalMock.fit).toHaveBeenCalledTimes(1);
    expect(onResize).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("toggles a skin without replacing the terminal, selection or input handler", () => {
    const props = {
      connectionId: "connection-1",
      terminalTheme: "tokyo-night" as const,
      terminalFont: "jetbrains-mono" as const,
      terminalFontSize: 17,
      subscribeData: () => () => undefined,
      onInput: vi.fn(),
      onResize: vi.fn(),
    };
    const view = render(<TerminalView {...props} />);
    const terminal = terminalMock.instance!;
    const originalTheme = terminal.options.theme;
    terminal.selection = "existing output";
    const appearance = { base: "#20131f", foreground: "#f6f4fa", accent: "#efb5d5", surface: "rgba(32,19,31,0.6)" };
    view.rerender(<TerminalView {...props} skinAppearance={appearance} />);
    expect(terminalMock.instance).toBe(terminal);
    expect(terminal.options.allowTransparency).toBe(true);
    expect(terminal.options.theme).toMatchObject({ background: "#20131f00", foreground: "#f6f4fa" });
    expect(terminal.options.minimumContrastRatio).toBe(4.5);
    expect(screen.getByLabelText("Terminal").parentElement).toHaveClass("terminal-view-shell--skin");
    terminalMock.inputListener?.("echo hello\r");
    expect(props.onInput).toHaveBeenCalledWith("connection-1", "echo hello\r");
    view.rerender(<TerminalView {...props} />);
    expect(terminalMock.instance).toBe(terminal);
    expect(terminal.options.theme).toEqual(originalTheme);
    expect(terminal.options.minimumContrastRatio).toBe(3);
    expect(terminal.selection).toBe("existing output");
    expect(screen.getByLabelText("Terminal").parentElement).not.toHaveClass("terminal-view-shell--skin");
  });

  it("draws with WebGL in front, keeps it in the background, and drops it for a skin, GPU off or closing", () => {
    gpuMock.calls = [];
    const props = {
      connectionId: "connection-1",
      subscribeData: () => () => undefined,
      onInput: vi.fn(),
      onResize: vi.fn(),
    };
    const appearance = { base: "#20131f", foreground: "#f6f4fa", accent: "#efb5d5", surface: "rgba(32,19,31,0.6)" };
    const view = render(<TerminalView {...props} active />);
    expect(gpuMock.calls).toEqual(["show"]);
    // The skin clears cell backgrounds in the DOM renderer.
    view.rerender(<TerminalView {...props} active skinAppearance={appearance} />);
    expect(gpuMock.calls).toEqual(["show", "hide", "drop"]);
    view.rerender(<TerminalView {...props} active={false} />);
    expect(gpuMock.calls).toEqual(["show", "hide", "drop"]);
    view.rerender(<TerminalView {...props} active />);
    // A tab in the background keeps its renderer for a quick way back.
    view.rerender(<TerminalView {...props} active={false} />);
    expect(gpuMock.calls.slice(3)).toEqual(["show", "hide"]);
    view.rerender(<TerminalView {...props} active terminalGpu="off" />);
    expect(gpuMock.calls.slice(5)).toEqual(["drop"]);
    view.rerender(<TerminalView {...props} active />);
    gpuMock.calls = [];
    view.unmount();
    expect(gpuMock.calls).toEqual(["drop", "hide"]);
  });

  it("claims the incoming GPU context before charging the outgoing canvas to the hidden budget", () => {
    const tabs = (active: number) =>
      [0, 1].map((i) => (
        <TerminalView
          key={i}
          connectionId={String(i)}
          active={i === active}
          subscribeData={() => () => undefined}
          onInput={vi.fn()}
          onResize={vi.fn()}
        />
      ));
    const view = render(<>{tabs(0)}</>);
    view.rerender(<>{tabs(1)}</>);
    gpuMock.claim.mockClear();
    gpuMock.hide.mockClear();
    view.rerender(<>{tabs(0)}</>);
    expect(gpuMock.claim).toHaveBeenCalledOnce();
    expect(gpuMock.hide).toHaveBeenCalledOnce();
    expect(gpuMock.claim).toHaveBeenCalledBefore(gpuMock.hide);
  });

  it("turns ligatures on for a ligature font in auto, and inline images by the setting", () => {
    addonMock.calls = [];
    const props = {
      connectionId: "connection-1",
      subscribeData: () => () => undefined,
      onInput: vi.fn(),
      onResize: vi.fn(),
    };
    const view = render(<TerminalView {...props} />);
    expect(addonMock.calls).toEqual(["images"]);
    view.rerender(<TerminalView {...props} terminalFont="jetbrains-mono" />);
    expect(addonMock.calls).toEqual(["images", "ligatures"]);
    view.rerender(
      <TerminalView {...props} terminalFont="jetbrains-mono" terminalLigatures="off" terminalInlineImages={false} />,
    );
    expect(addonMock.calls.slice(2).sort()).toEqual(["images-off", "ligatures-off"]);
    // "on" holds even for a font without known ligatures.
    view.rerender(<TerminalView {...props} terminalLigatures="on" />);
    expect(addonMock.calls.slice(4)).toEqual(["ligatures", "images"]);
  });

  it("finds in the terminal with Command-F: Enter goes on, Shift-Enter back, Escape closes", async () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    fireEvent.keyDown(screen.getByLabelText("Terminal"), { key: "f", metaKey: true });
    const input = await screen.findByRole("textbox", { name: "在终端中查找" });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: "error" } });
    const search = searchMock.instance!;
    expect(search.findNext).toHaveBeenLastCalledWith(
      "error",
      expect.objectContaining({ incremental: true, caseSensitive: false, regex: false }),
    );
    act(() => search.emit(1, 7));
    expect(screen.getByText("2/7")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(search.findNext).toHaveBeenLastCalledWith("error", expect.objectContaining({ incremental: false }));
    fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
    expect(search.findPrevious).toHaveBeenCalledWith("error", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "区分大小写" }));
    expect(search.findNext).toHaveBeenLastCalledWith("error", expect.objectContaining({ caseSensitive: true }));
    fireEvent.change(input, { target: { value: "(" } });
    fireEvent.click(screen.getByRole("button", { name: "正则表达式" }));
    expect(screen.getByText("正则有误")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("search")).toBeNull();
    expect(search.clearDecorations).toHaveBeenCalled();
  });

  it("keeps remote mouse tracking enabled for full-screen programs", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";

    act(() => {
      terminalMock.dataListener?.({
        connectionId: "connection-1",
        data: "\x1b[?1000hfull-screen terminal output",
      });
    });

    expect(terminal.writes).not.toContain(
      "\x1b[?9l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?1016l",
    );
  });

  it("starts local selection on the first drag without forwarding the press to tmux", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";

    const target = terminal.screenElement!;
    let forcedSelectionAlreadyStartedOnMove = false;
    const inspectMove = (): void => {
      forcedSelectionAlreadyStartedOnMove = terminal.mouseDownEvents.some((event) => event.altKey);
    };
    document.addEventListener("mousemove", inspectMove);
    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 10, clientY: 10 });
    expect(terminal.mouseDownEvents).toHaveLength(0);

    fireEvent.mouseMove(document, { buttons: 0, clientX: 25, clientY: 10 });
    expect(forcedSelectionAlreadyStartedOnMove).toBe(true);
    expect(terminal.mouseDownEvents).toHaveLength(1);
    expect(terminal.mouseDownEvents[0].altKey).toBe(true);
    fireEvent.mouseUp(document, { button: 0, buttons: 0 });
    expect(terminal.remoteMouseUps).toBe(0);
    document.removeEventListener("mousemove", inspectMove);
  });

  it("keeps a buttonless drag local, preserves selection on hover, and copies it", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    const target = terminal.screenElement!;
    const selectOnMove = (): void => {
      terminal.selection = "selected text";
    };
    terminal.element!.addEventListener("mousedown", (event) => {
      if (event.altKey) document.addEventListener("mousemove", selectOnMove);
    });

    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(target, { buttons: 0, clientX: 25, clientY: 10 });
    expect(terminal.selection).toBe("selected text");
    expect(terminal.remoteMouseMoves).toBe(0);
    fireEvent.mouseUp(document, { button: 0, buttons: 0 });
    document.removeEventListener("mousemove", selectOnMove);

    fireEvent.mouseMove(target, { buttons: 0, clientX: 40, clientY: 10 });
    expect(terminal.selection).toBe("selected text");
    expect(terminal.remoteMouseMoves).toBe(0);
    fireEvent.keyDown(terminal.textarea!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "selected text" });
  });

  it("keeps stdin muted through xterm's hover listener even when microtasks flush between capture and bubble", () => {
    const queued: (() => void)[] = [];
    vi.stubGlobal("queueMicrotask", (cb: () => void) => {
      queued.push(cb);
    });
    render(
      <TerminalView
        connectionId="c"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    terminal.selection = "keep me";
    const container = terminal.element!.parentElement!;
    // Simulate Chromium's trusted-event microtask checkpoint right after capture listeners.
    container.addEventListener(
      "mousemove",
      () => {
        while (queued.length) queued.shift()!();
      },
      true,
    );

    fireEvent.mouseMove(terminal.screenElement!, { buttons: 0, clientX: 40, clientY: 10 });
    expect(terminal.remoteMouseMoves).toBe(0);
    expect(terminal.selection).toBe("keep me");
    expect(terminal.options.disableStdin).toBe(false);
  });

  it("keeps a multi-line selection ending at column 0 of the next line anchored across redraws", () => {
    render(
      <TerminalView
        connectionId="c"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["header", "copy this whole line", "next line"];
    let pos: import("@xterm/xterm").IBufferRange | undefined = { start: { x: 5, y: 1 }, end: { x: 0, y: 2 } };
    vi.spyOn(terminal, "getSelectionPosition").mockImplementation(() => (terminal.selection ? pos : undefined));
    terminal.select.mockImplementation((col: number, y: number, len: number) => {
      // Mirrors xterm 5.5 SelectionModel.finalSelectionEnd when col + len === cols.
      pos = { start: { x: col, y }, end: { x: col + len, y } };
      terminal.selection = terminal.screenLines[y].slice(col);
    });

    fireEvent.mouseDown(terminal.screenElement!, { button: 0 });
    terminal.selection = "this whole line\n";
    fireEvent.mouseUp(document, { button: 0 });

    // Redraw without clearing native selection does not corrupt it.
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).not.toHaveBeenCalled();

    // Redraw that clears native selection restores it and still matches on subsequent redraws.
    terminal.selection = "";
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).toHaveBeenCalledWith(5, 1, 75);
    act(() => terminalMock.parsedListener?.());
    fireEvent.keyDown(terminal.textarea!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "this whole line\n" });

    // An unrelated Find match on another row with the same column span must invalidate the saved selection.
    vi.mocked(window.moshi.invoke).mockClear();
    pos = { start: { x: 5, y: 2 }, end: { x: 80, y: 2 } };
    terminal.selection = "line";
    fireEvent.keyDown(terminal.textarea!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "line" });
  });

  it("keeps the matching remote mouse release after Command-dragging ordinary text", () => {
    render(
      <TerminalView
        connectionId="c"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    const target = terminal.screenElement!;
    fireEvent.mouseDown(target, { button: 0, buttons: 1, clientX: 10, clientY: 10, metaKey: true });
    fireEvent.mouseMove(target, { buttons: 1, clientX: 25, clientY: 10, metaKey: true });
    fireEvent.mouseUp(target, { button: 0, clientX: 25, clientY: 10, metaKey: true });
    expect(terminal.remoteMouseUps).toBe(1);
  });

  it("restores a released mouse selection cleared by a repaint only on matching cells of its own screen", () => {
    render(
      <TerminalView
        connectionId="c"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.screenLines = ["status", "read COPY here"];
    vi.spyOn(terminal, "getSelectionPosition").mockImplementation(() =>
      terminal.selection ? { start: { x: 5, y: 1 }, end: { x: 9, y: 1 } } : undefined,
    );
    fireEvent.mouseDown(terminal.screenElement!, { button: 0 });
    terminal.selection = "COPY";
    fireEvent.mouseUp(document, { button: 0 });
    terminal.selection = "";
    terminal.buffer.active.type = "alternate";
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).not.toHaveBeenCalled();
    terminal.buffer.active.type = "normal";
    terminal.screenLines[1] = "read LOSS here";
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).not.toHaveBeenCalled();
    terminal.screenLines[1] = "read COPY here";
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).toHaveBeenCalledWith(5, 1, 4);
    terminal.select.mockClear();
    act(() => terminalMock.keyListener?.());
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).not.toHaveBeenCalled();
  });

  it("moves the highlight with the original line and keeps its text when a streaming TUI scrolls it away", () => {
    render(
      <TerminalView
        connectionId="c"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["status", "read COPY here", "working"];
    let row = 1;
    vi.spyOn(terminal, "getSelectionPosition").mockImplementation(() =>
      terminal.selection ? { start: { x: 5, y: row }, end: { x: 9, y: row } } : undefined,
    );
    terminal.select.mockImplementation((_column: number, y: number) => {
      row = y;
      terminal.selection = terminal.screenLines[y].slice(5, 9);
    });
    fireEvent.mouseDown(terminal.screenElement!, { button: 0 });
    terminal.selection = "COPY";
    fireEvent.mouseUp(document, { button: 0 });

    terminal.screenLines = ["read COPY here", "more output", "working"];
    terminal.selection = "outp";
    act(() => terminalMock.parsedListener?.());
    expect(terminal.select).toHaveBeenCalledWith(5, 0, 4);
    expect(terminal.selection).toBe("COPY");

    terminal.screenLines = ["more output", "still streaming", "working"];
    act(() => terminalMock.parsedListener?.());
    expect(terminal.selection).toBe("");
    fireEvent.keyDown(terminal.textarea!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "COPY" });
  });

  it("copies ordinary selections through the native clipboard bridge but leaves Control-C alone", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.selection = "Claude Code";
    fireEvent.keyDown(terminal.textarea!, { key: "c", ctrlKey: true });
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.clipboardWriteText, expect.anything());

    const setData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { setData } });
    terminal.element!.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith("text/plain", "Claude Code");
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "Claude Code" });
  });

  it("keeps selecting across normal-buffer pages while dragging at an edge, then stops on release", () => {
    vi.useFakeTimers();
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    const selectionOnScroll = (event: MouseEvent): void => {
      if (event.target === document) terminal.selection = "first page\nsecond page";
    };
    document.addEventListener("mousemove", selectionOnScroll);
    terminal.scrollLines.mockImplementation(() => terminalMock.scrollListener?.());
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 100,
      left: 0,
      right: 100,
      width: 100,
      height: 100,
    } as DOMRect);
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, clientX: 50, clientY: 50 });
    fireEvent.mouseMove(terminal.screenElement!, { buttons: 1, clientX: 50, clientY: 98 });
    act(() => vi.advanceTimersByTime(140));
    expect(terminal.scrollLines).toHaveBeenCalledWith(1);
    expect(terminal.selection).toBe("first page\nsecond page");
    const calls = terminal.scrollLines.mock.calls.length;
    expect(calls).toBe(2);
    fireEvent.mouseMove(document, { buttons: 1, clientX: 50, clientY: 130 });
    act(() => vi.advanceTimersByTime(140));
    // Beyond the screen, xterm's own drag scroller takes over.
    expect(terminal.scrollLines).toHaveBeenCalledTimes(calls);
    fireEvent.mouseUp(document, { button: 0 });
    act(() => vi.advanceTimersByTime(210));
    expect(terminal.scrollLines).toHaveBeenCalledTimes(calls);

    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, clientX: 50, clientY: 50 });
    fireEvent.mouseMove(terminal.screenElement!, { buttons: 1, clientX: 50, clientY: 2 });
    act(() => vi.advanceTimersByTime(70));
    expect(terminal.scrollLines).toHaveBeenLastCalledWith(-1);
    fireEvent.mouseUp(document, { button: 0 });
    document.removeEventListener("mousemove", selectionOnScroll);
  });

  it("places history in the owning pane toolbar outside xterm and still opens that session", async () => {
    render(
      <section className="terminal-workspace">
        <header>
          <span data-terminal-history-slot="" />
        </header>
        <TerminalView
          connectionId="c"
          historySource={{ hostId: "host", sessionId: "lower" }}
          language="en"
          subscribeData={() => () => undefined}
          onInput={vi.fn()}
          onResize={vi.fn()}
        />
      </section>,
    );
    const button = screen.getByRole("button", { name: "Copy history" });
    expect(button.closest("header")).toBeInTheDocument();
    expect(button.closest(".terminal-view-shell")).toBeNull();
    await act(async () => {
      fireEvent.click(button);
    });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, {
      hostId: "host",
      sessionId: "lower",
    });
  });

  it("copies a selected span of retained tmux history", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? "first\nsecond\nthird" : undefined,
    );
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = await screen.findByRole("textbox", { name: "tmux 历史内容" });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, {
      hostId: "host-1",
      sessionId: "session-1",
    });
    (textarea as HTMLTextAreaElement).setSelectionRange(6, 12);
    fireEvent.click(screen.getByRole("button", { name: "复制选中 / 全部" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "second" });
    expect(await screen.findByText("已复制到剪贴板")).toBeInTheDocument();
    vi.mocked(window.moshi.invoke).mockRejectedValueOnce(new Error("clipboard busy"));
    fireEvent.click(screen.getByRole("button", { name: "复制选中 / 全部" }));
    expect(await screen.findByText("复制失败，请重试")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "关闭历史" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("prepends older mirror pages in the history dialog and keeps the current selection", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel, payload) => {
      if (channel !== ipcChannels.terminalHistoryPage) return undefined;
      return {
        snapshotId: "cut",
        ...((payload as { cursor?: string }).cursor
          ? { lines: ["oldest"], startLine: 0, nextCursor: null, done: true }
          : { lines: ["older"], startLine: 1, nextCursor: "prev", done: false }),
      };
    });
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    terminalMock.instance!.screenLines = ["recent"];
    act(() =>
      terminalMock.dataListener?.({
        connectionId: "connection-1",
        data: "recent",
        reset: true,
        restoreLayer: "viewport",
        snapshotId: "cut",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "查看完整历史" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "终端历史内容" });
    expect(textarea.value).toBe("older\nrecent");
    textarea.setSelectionRange(6, 12);
    fireEvent.click(screen.getByRole("button", { name: "加载更早的记录" }));
    await waitFor(() => expect(textarea.value).toBe("oldest\nolder\nrecent"));
    expect(window.moshi.invoke).toHaveBeenNthCalledWith(2, ipcChannels.terminalHistoryPage, {
      connectionId: "connection-1",
      snapshotId: "cut",
      cursor: "prev",
      lines: 1000,
    });
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("recent");
    expect(screen.queryByRole("button", { name: "加载更早的记录" })).toBeNull();
    act(() =>
      terminalMock.dataListener?.({ connectionId: "connection-1", data: "fresh", reset: true, restoreLayer: "full" }),
    );
    expect(screen.queryByRole("button", { name: "查看完整历史" })).toBeNull();
  });

  it("searches every mirror page on a live-buffer miss and keeps the tmux history entry", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.tmuxCaptureHistory) return "tmux history";
      if (channel !== ipcChannels.terminalHistoryPage) return undefined;
      return {
        snapshotId: "cut",
        ...((payload as { cursor?: string }).cursor
          ? { lines: ["secret one", "Secret two"], startLine: 0, nextCursor: null, done: true }
          : { lines: ["newer"], startLine: 2, nextCursor: "older", done: false }),
      };
    });
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "h", sessionId: "s" }}
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    terminalMock.instance!.screenLines = ["recent"];
    act(() =>
      terminalMock.dataListener?.({
        connectionId: "connection-1",
        data: "recent",
        reset: true,
        restoreLayer: "viewport",
        snapshotId: "cut",
      }),
    );
    fireEvent.keyDown(screen.getByLabelText("Terminal"), { key: "f", metaKey: true });
    const input = screen.getByRole("textbox", { name: "在终端中查找" });
    expect(screen.queryByRole("button", { name: "在完整历史中搜索" })).toBeNull();
    searchMock.instance!.findNext.mockReturnValue(false);
    fireEvent.change(input, { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "在完整历史中搜索" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "终端历史内容" });
    expect(textarea.value).toBe("secret one\nSecret two\nnewer\nrecent");
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("Secret");
    fireEvent.click(screen.getByRole("button", { name: "上一个" }));
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("secret");
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    expect(await screen.findByRole("textbox", { name: "tmux 历史内容" })).toHaveValue("tmux history");
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, { hostId: "h", sessionId: "s" });
  });

  it("clears the full-history search query when the terminal reconnects", () => {
    const subscribeData = (listener: (chunk: TerminalChunk) => void) => {
      terminalMock.dataListener = listener;
      return () => undefined;
    };
    const pane = (connectionId: string) => (
      <TerminalView connectionId={connectionId} subscribeData={subscribeData} onInput={vi.fn()} onResize={vi.fn()} />
    );
    const view = render(pane("old"));
    const restore = (connectionId: string) =>
      act(() =>
        terminalMock.dataListener?.({
          connectionId,
          data: "recent",
          reset: true,
          restoreLayer: "viewport",
          snapshotId: connectionId,
        }),
      );
    restore("old");
    fireEvent.keyDown(screen.getByLabelText("Terminal"), { key: "f", metaKey: true });
    searchMock.instance!.findNext.mockReturnValue(false);
    fireEvent.change(screen.getByRole("textbox", { name: "在终端中查找" }), { target: { value: "old query" } });
    expect(screen.getByRole("button", { name: "在完整历史中搜索" })).toBeInTheDocument();
    view.rerender(pane("new"));
    restore("new");
    expect(screen.getByRole("button", { name: "查看完整历史" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "在完整历史中搜索" })).toBeNull();
  });

  it("ignores a pending history page from the previous connection", async () => {
    let resolvePage: (text: string) => void = () => undefined;
    const oldPage = new Promise<string>((resolve) => {
      resolvePage = resolve;
    });
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? oldPage : undefined,
    );
    const pane = (connectionId: string) => (
      <TerminalView
        connectionId={connectionId}
        historySource={{ hostId: "h", sessionId: "s" }}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />
    );
    const view = render(pane("old"));
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    await waitFor(() =>
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, { hostId: "h", sessionId: "s" }),
    );
    view.rerender(pane("new"));
    await act(async () => {
      resolvePage("stale output");
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "tmux 历史内容" })).toHaveValue("");
  });

  it("keeps keyboard navigation inside the history dialog", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? "read me" : undefined,
    );
    render(
      <TerminalView
        connectionId="c"
        historySource={{ hostId: "h", sessionId: "s" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    expect(await screen.findByRole("textbox", { name: "tmux 历史内容" })).toHaveFocus();
    const first = screen.getByRole("button", { name: "关闭历史" });
    const last = screen.getByRole("button", { name: "复制选中 / 全部" });
    last.focus();
    fireEvent.keyDown(last, { key: "Tab" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Tab", shiftKey: true });
    expect(last).toHaveFocus();
  });

  it("does not take focus back from another pane when its history finishes loading", async () => {
    let resolveHistory!: (text: string) => void;
    const history = new Promise<string>((resolve) => {
      resolveHistory = resolve;
    });
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? history : undefined,
    );
    const view = (takeFocus: boolean) => (
      <>
        <input aria-label="Other pane" />
        <TerminalView
          connectionId="c"
          historySource={{ hostId: "h", sessionId: "s" }}
          takeFocus={takeFocus}
          subscribeData={() => () => undefined}
          onInput={() => undefined}
          onResize={() => undefined}
        />
      </>
    );
    const { rerender } = render(view(true));
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    rerender(view(false));
    const other = screen.getByRole("textbox", { name: "Other pane" });
    other.focus();
    await act(async () => resolveHistory("read me"));
    const reader = await screen.findByRole("textbox", { name: "tmux 历史内容" });
    expect(other).toHaveFocus();
    rerender(view(true));
    expect(reader).toHaveFocus();
  });

  it("shows a full-screen Agent's own record instead of tmux history, and loads earlier pages above it", async () => {
    const pages = [
      {
        available: true,
        agent: "claude",
        identity: "rec",
        start: 300,
        events: [
          { kind: "user", text: "跑一下测试", at: "2026-11-05T06:23:54.000Z" },
          { kind: "tool", name: "Bash", text: JSON.stringify({ command: "npm test", description: "Run tests" }) },
          { kind: "result", text: "12 passed\n0 failed" },
          { kind: "assistant", text: "测试全部通过。" },
        ],
      },
      {
        available: true,
        agent: "claude",
        identity: "rec",
        start: 0,
        events: [
          { kind: "user", text: "先看看代码" },
          { kind: "assistant", text: "看完了。" },
        ],
      },
    ];
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.agentHistory
        ? pages.shift()
        : channel === ipcChannels.tmuxCaptureHistory
          ? "tmux text"
          : undefined,
    );
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = (await screen.findByRole("textbox", { name: "Agent 对话记录内容" })) as HTMLTextAreaElement;
    expect(screen.getByText("Agent 对话记录")).toBeInTheDocument();
    expect(textarea.value).toContain("❯ 跑一下测试");
    expect(textarea.value).toContain("⏺ Bash(npm test)\n  ⎿ 12 passed\n    0 failed");
    expect(textarea.value).toContain("测试全部通过。");
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, expect.anything());

    const selectedStart = textarea.value.indexOf("测试全部通过");
    textarea.setSelectionRange(selectedStart, selectedStart + 6, "backward");
    fireEvent.click(screen.getByRole("button", { name: "加载更早的记录" }));
    await waitFor(() => expect(textarea.value.startsWith("❯ 先看看代码\n\n看完了。\n\n")).toBe(true));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.agentHistory, {
      hostId: "host-1",
      sessionId: "session-1",
      end: 300,
      identity: "rec",
    });
    expect(screen.queryByRole("button", { name: "加载更早的记录" })).not.toBeInTheDocument();
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("测试全部通过");
    expect(textarea.selectionDirection).toBe("backward");
    fireEvent.click(screen.getByRole("button", { name: "复制选中 / 全部" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "测试全部通过" });
    textarea.setSelectionRange(0, 0);
    fireEvent.click(screen.getByRole("button", { name: "复制选中 / 全部" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: textarea.value });
  });

  it("falls back to tmux history when no Agent record can be read", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.agentHistory
        ? { available: false, reason: "no agent" }
        : channel === ipcChannels.tmuxCaptureHistory
          ? "$ ls\nREADME.md"
          : undefined,
    );
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = (await screen.findByRole("textbox", { name: "tmux 历史内容" })) as HTMLTextAreaElement;
    expect(textarea.value).toBe("$ ls\nREADME.md");
    expect(screen.getByText("终端历史")).toBeInTheDocument();
  });

  const renderTmuxDrag = (history: string) => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? history : undefined,
    );
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.rows = 3;
    terminal.buffer.active.type = "alternate";
    terminal.modes.mouseTrackingMode = "any";
    terminal.screenLines = ["first line", "middle line", "last line"];
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 120,
      left: 0,
      right: 200,
      width: 200,
      height: 120,
    } as DOMRect);
    return { terminal, onInput };
  };

  it.each([
    { direction: "up", x: -30, y: -20, selected: "first line\n" },
    { direction: "down", x: 230, y: 150, selected: "middle line\nlast line" },
  ])(
    "continues a tmux drag past the $direction edge, even diagonally, in history without sending input",
    async ({ x, y, selected }) => {
      const { terminal, onInput } = renderTmuxDrag("older output\nfirst line\nmiddle line\nlast line\n");
      fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 0, clientY: 60 });
      fireEvent.mouseMove(document, { buttons: 1, clientX: x, clientY: y });

      const history = await screen.findByRole("textbox", { name: "tmux 历史内容" });
      expect(history.tagName).toBe("PRE");
      expect(history.closest("section")).toHaveAttribute("role", "region");
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, {
        hostId: "host-1",
        sessionId: "session-1",
      });
      await waitFor(() => expect(window.getSelection()?.toString()).toBe(selected));
      fireEvent.mouseUp(document, { button: 0 });
      fireEvent.click(screen.getByRole("button", { name: "复制选中" }));
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: selected });
      expect(onInput).not.toHaveBeenCalled();
      expect(terminal.writes).toEqual([]);
      expect(terminal.remoteMouseMoves).toBe(0);

      fireEvent.click(screen.getByRole("button", { name: "返回实时终端" }));
      expect(screen.queryByRole("region", { name: "终端历史复制" })).not.toBeInTheDocument();
    },
  );

  it("anchors a drag in tmux's history, not in the full-screen pages that repeat the same screen after it", async () => {
    const { terminal } = renderTmuxDrag("older output\nfirst line\nmiddle line\nlast line\n");
    act(() => terminalMock.parsedListener?.());
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 0, clientY: 60 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: -30, clientY: -20 });

    const history = await screen.findByRole("textbox", { name: "tmux 历史内容" });
    const pagesAt = history.textContent!.indexOf("── 本次连接显示过的全屏页面 ──");
    expect(pagesAt).toBeGreaterThan(0);
    const selection = window.getSelection()!;
    expect(selection.toString()).toBe("first line\n");
    expect(Math.max(selection.anchorOffset, selection.focusOffset)).toBeLessThan(pagesAt);
    fireEvent.mouseUp(document, { button: 0 });
  });

  it("leaves history unselected when the screen the drag started on was never kept by tmux", async () => {
    const { terminal } = renderTmuxDrag("unrelated output\n");
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 0, clientY: 60 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 20, clientY: 2 });
    await screen.findByRole("textbox", { name: "tmux 历史内容" });
    expect(window.getSelection()?.toString()).toBe("");
    fireEvent.mouseUp(document, { button: 0 });
    const outer = document.createElement("p");
    outer.textContent = "another pane";
    document.body.appendChild(outer);
    window.getSelection()?.selectAllChildren(outer);
    fireEvent.click(screen.getByRole("button", { name: "复制选中" }));
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.clipboardWriteText, expect.anything());
    outer.remove();
  });

  it("keeps a small wobble on a row near the edge on the live terminal, and continues once the drag leaves the screen", async () => {
    const { terminal } = renderTmuxDrag("older output\nfirst line\nmiddle line\nlast line\n");
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 20, clientY: 110 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 40, clientY: 104 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 40, clientY: 116 });
    expect(screen.queryByRole("region", { name: "终端历史复制" })).not.toBeInTheDocument();
    fireEvent.mouseMove(document, { buttons: 1, clientX: 40, clientY: 130 });
    expect(await screen.findByRole("region", { name: "终端历史复制" })).toBeInTheDocument();
    fireEvent.mouseUp(document, { button: 0 });
  });

  it("keeps a tmux drag inside one screen on the live terminal", () => {
    const { terminal } = renderTmuxDrag("");
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 0, clientY: 60 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 100, clientY: 70 });
    fireEvent.mouseUp(document, { button: 0 });
    expect(screen.queryByRole("region", { name: "终端历史复制" })).not.toBeInTheDocument();
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.tmuxCaptureHistory, expect.anything());
  });

  it("finds a screen line's position in history, preferring the latest copy", () => {
    expect(findHistoryLineOffset("a\nsame  \nb\nsame\n", "same   ", 2)).toBe(13);
    expect(findHistoryLineOffset("a\nb", "c", 0)).toBeUndefined();
    expect(findHistoryLineOffset("a\n\nb", "   ", 0)).toBeUndefined();
  });

  it("adds full-screen pages seen during this connection to copyable history", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? "tmux retained output" : undefined,
    );
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = [
      "first line of full-screen output",
      "second line of full-screen output",
      "third line of full-screen output",
    ];
    act(() => terminalMock.parsedListener?.());
    terminal.screenLines = [
      "second line of full-screen output",
      "third line of full-screen output",
      "fourth line of full-screen output",
    ];
    act(() => terminalMock.parsedListener?.());
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = (await screen.findByRole("textbox", { name: "tmux 历史内容" })) as HTMLTextAreaElement;
    expect(textarea.value).toBe("tmux retained output");
    fireEvent.click(screen.getByRole("button", { name: "查看本次全屏画面" }));
    expect(screen.getByRole("textbox", { name: "全屏画面内容" })).toHaveValue(
      "first line of full-screen output\nsecond line of full-screen output\nthird line of full-screen output\nfourth line of full-screen output",
    );
    fireEvent.click(screen.getByRole("button", { name: "返回历史记录" }));
    expect(screen.getByRole("textbox", { name: "tmux 历史内容" })).toHaveValue("tmux retained output");
  });

  it("keeps an open tmux history and the captured screen archive when only the connection changes", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? "tmux retained output" : undefined,
    );
    const pane = (connectionId: string | null) => (
      <TerminalView
        connectionId={connectionId}
        historySource={{ hostId: "h", sessionId: "s" }}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />
    );
    const view = render(pane("old"));
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["captured before reconnect"];
    act(() => terminalMock.parsedListener?.());

    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "tmux 历史内容" });
    textarea.setSelectionRange(5, 13);
    view.rerender(pane(null));
    view.rerender(pane("new"));
    expect(screen.getByRole("textbox", { name: "tmux 历史内容" })).toBe(textarea);
    expect(textarea).toHaveValue("tmux retained output");
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("retained");

    fireEvent.click(screen.getByRole("button", { name: "关闭历史" }));
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    await screen.findByRole("textbox", { name: "tmux 历史内容" });
    fireEvent.click(screen.getByRole("button", { name: "查看本次全屏画面" }));
    expect(screen.getByRole("textbox", { name: "全屏画面内容" })).toHaveValue("captured before reconnect");
  });

  it("captures full-screen text without eagerly reading any cells on scroll", async () => {
    vi.mocked(window.moshi.invoke).mockImplementation(async (channel) =>
      channel === ipcChannels.tmuxCaptureHistory ? "tmux retained output" : undefined,
    );
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    const reads = new Map<string, number>();
    const getLine = terminal.buffer.active.getLine;
    terminal.buffer.active.getLine = (row) => {
      const line = getLine(row);
      return (
        line && {
          ...line,
          getCell: (column: number) => {
            const text = line.translateToString(true);
            reads.set(text, (reads.get(text) ?? 0) + 1);
            return line.getCell(column);
          },
        }
      );
    };
    terminal.screenLines = ["first line of the stream", "second line of the stream"];
    act(() => terminalMock.parsedListener?.());
    terminal.screenLines = ["second line of the stream", "third line of the stream"];
    act(() => terminalMock.parsedListener?.());
    expect(reads.size).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    fireEvent.click(await screen.findByRole("button", { name: "查看本次全屏画面" }));
    expect(screen.getByRole<HTMLTextAreaElement>("textbox", { name: "全屏画面内容" }).value).toContain(
      "third line of the stream",
    );
  });

  it("includes retained full-screen pages in the terminal context reader", () => {
    const context = { reader: null as (() => string) | null };
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        onContextReader={(value) => {
          context.reader = value;
        }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["old full-screen content", "middle full-screen content", "recent full-screen content"];
    act(() => terminalMock.parsedListener?.());
    terminal.screenLines = ["middle full-screen content", "recent full-screen content", "newest full-screen content"];
    act(() => terminalMock.parsedListener?.());
    expect(context.reader?.()).toContain("old full-screen content");
    expect(context.reader?.()).toContain("newest full-screen content");
  });

  it("keeps locally captured full-screen history available if remote history fails", async () => {
    vi.mocked(window.moshi.invoke).mockRejectedValue(new Error("tmux unavailable"));
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["retained local full-screen line"];
    act(() => terminalMock.parsedListener?.());
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = (await screen.findByRole("textbox", { name: "tmux 历史内容" })) as HTMLTextAreaElement;
    expect(textarea.value).toContain("retained local full-screen line");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("does not carry captured screen text into another session", async () => {
    vi.mocked(window.moshi.invoke).mockResolvedValue("");
    const props = {
      connectionId: "connection-1",
      subscribeData: () => () => undefined,
      onInput: () => undefined,
      onResize: () => undefined,
    };
    const view = render(<TerminalView {...props} historySource={{ hostId: "host-1", sessionId: "session-1" }} />);
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["private page from session one"];
    act(() => terminalMock.parsedListener?.());
    view.rerender(<TerminalView {...props} historySource={{ hostId: "host-1", sessionId: "session-2" }} />);
    fireEvent.click(screen.getByRole("button", { name: "历史复制" }));
    const textarea = (await screen.findByRole("textbox", { name: "tmux 历史内容" })) as HTMLTextAreaElement;
    expect(textarea.value).not.toContain("private page from session one");
  });

  it("extends an ordinary drag through a redrawn Codex page and copies the complete range", async () => {
    vi.useFakeTimers();
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        onPageWheelProbe={async () => true}
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    await act(async () => Promise.resolve());
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["first page line", "second page line", "third page line"];
    act(() => terminalMock.parsedListener?.());
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 120,
      left: 0,
      right: 800,
      width: 800,
      height: 120,
    } as DOMRect);
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 0, clientY: 2 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 800, clientY: 118 });
    act(() => vi.advanceTimersByTime(300));
    expect(onInput).toHaveBeenCalledWith("connection-1", "\x1b[6~");
    terminal.screenLines = ["second page line", "third page line", "fourth page line"];
    act(() => terminalMock.parsedListener?.());
    fireEvent.mouseUp(document, { button: 0 });
    fireEvent.keyDown(terminal.screenElement!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
      text: "first page line\nsecond page line\nthird page line\nfourth page line",
    });
    vi.mocked(window.moshi.invoke).mockClear();
    act(() => terminalMock.inputListener?.("\x1b[6;19R"));
    fireEvent.keyDown(terminal.screenElement!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
      text: "first page line\nsecond page line\nthird page line\nfourth page line",
    });
    vi.mocked(window.moshi.invoke).mockClear();
    act(() => {
      terminalMock.keyListener?.();
      terminalMock.inputListener?.("x");
    });
    fireEvent.keyDown(terminal.screenElement!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.clipboardWriteText, expect.anything());
  });

  it("keeps the selection anchor when an earlier full-screen page is prepended", async () => {
    vi.useFakeTimers();
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        onPageWheelProbe={async () => true}
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    await act(async () => Promise.resolve());
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["third page line", "fourth page line", "fifth page line"];
    act(() => terminalMock.parsedListener?.());
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 120,
      left: 0,
      right: 800,
      width: 800,
      height: 120,
    } as DOMRect);
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, detail: 1, clientX: 800, clientY: 12 });
    fireEvent.mouseMove(document, { buttons: 1, clientX: 0, clientY: 2 });
    act(() => vi.advanceTimersByTime(300));
    expect(onInput).toHaveBeenCalledWith("connection-1", "\x1b[5~");
    terminal.screenLines = ["second page line", "third page line", "fourth page line"];
    act(() => terminalMock.parsedListener?.());
    fireEvent.mouseUp(document, { button: 0 });
    fireEvent.keyDown(terminal.screenElement!, { key: "c", metaKey: true });
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
      text: "second page line\nthird page line\nfourth page line\nfifth page line",
    });
  });

  it("leaves ordinary clicks in a Codex full-screen page to xterm", async () => {
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        onPageWheelProbe={async () => true}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    await act(async () => Promise.resolve());
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    terminal.screenLines = ["clickable page line"];
    act(() => terminalMock.parsedListener?.());
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      bottom: 120,
      left: 0,
      right: 800,
      width: 800,
      height: 120,
    } as DOMRect);
    const click = new MouseEvent("mousedown", {
      bubbles: true,
      cancelable: true,
      button: 0,
      buttons: 1,
      detail: 1,
      clientX: 10,
      clientY: 2,
    });
    terminal.screenElement!.dispatchEvent(click);
    fireEvent.mouseUp(document, { button: 0 });
    expect(click.defaultPrevented).toBe(false);
    expect(terminal.mouseDownEvents).toContain(click);
  });

  it("still forwards a single click to a full-screen program", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";

    fireEvent.mouseDown(terminal.screenElement!, {
      button: 0,
      buttons: 1,
      detail: 1,
      clientX: 10,
      clientY: 10,
    });
    expect(terminal.mouseDownEvents).toHaveLength(0);
    fireEvent.mouseUp(document, { button: 0, buttons: 0, clientX: 10, clientY: 10 });

    expect(terminal.mouseDownEvents).toHaveLength(1);
    expect(terminal.mouseDownEvents[0].altKey).toBe(false);
    expect(terminal.remoteMouseUps).toBe(1);
  });

  it("keeps a rapid second click local when the host resets mouse detail", () => {
    vi.useFakeTimers();
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    const target = terminal.screenElement!;

    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(document, { button: 0, buttons: 0, clientX: 10, clientY: 10 });
    vi.advanceTimersByTime(120);
    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 11, clientY: 10 });
    fireEvent.mouseUp(document, { button: 0, buttons: 0, clientX: 11, clientY: 10 });
    vi.advanceTimersByTime(120);
    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(document, { button: 0, buttons: 0, clientX: 10, clientY: 10 });

    expect(terminal.mouseDownEvents).toHaveLength(3);
    expect(terminal.mouseDownEvents[0].altKey).toBe(false);
    expect(terminal.mouseDownEvents[1].altKey).toBe(true);
    expect(terminal.mouseDownEvents[1].detail).toBe(2);
    expect(terminal.mouseDownEvents[2].altKey).toBe(true);
    expect(terminal.remoteMouseUps).toBe(1);
  });

  it("forwards separate clicks after the double-click interval", () => {
    vi.useFakeTimers();
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    const target = terminal.screenElement!;

    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(document, { button: 0, buttons: 0 });
    vi.advanceTimersByTime(450);
    fireEvent.mouseDown(target, { button: 0, buttons: 1, detail: 1, clientX: 10, clientY: 10 });
    fireEvent.mouseUp(document, { button: 0, buttons: 0 });

    expect(terminal.mouseDownEvents.map((event) => event.altKey)).toEqual([false, false]);
    expect(terminal.remoteMouseUps).toBe(2);
  });

  it("keeps an explicit Option-click available for xterm selection", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";

    fireEvent.mouseDown(terminal.screenElement!, { button: 0, altKey: true });

    expect(terminal.mouseDownEvents).toHaveLength(1);
    expect(terminal.mouseDownEvents[0].altKey).toBe(true);
  });

  it.each(["none", "x10"] as const)(
    "blocks wheel-to-arrow fallback with %s mouse tracking despite tmux redraws",
    (mouseMode) => {
      const onInput = vi.fn();
      render(
        <TerminalView
          connectionId="connection-1"
          subscribeData={(listener) => {
            terminalMock.dataListener = listener;
            return () => undefined;
          }}
          onInput={onInput}
          onResize={() => undefined}
        />,
      );
      const terminal = terminalMock.instance!;
      terminal.buffer.active.type = "alternate";
      terminal.modes.mouseTrackingMode = mouseMode;
      for (const output of [
        "", // Before the first output/prompt has arrived.
        "\r\n~\r\n> ",
        "echo partially typed command",
        "\x1b7\x1b[24;1H[session] 0:bash* 12:34\x1b8", // tmux status redraw.
        "\r\n(project) worktree ❯ ", // Custom prompt.
        "\x1b[2J\x1b[Hfull-screen program", // No prompt to recognize.
      ]) {
        act(() => terminalMock.dataListener?.({ connectionId: "connection-1", data: output }));
        for (const deltaY of [-100, 100]) {
          const event = new WheelEvent("wheel", { cancelable: true, deltaY });
          expect(terminalMock.wheelEventHandler?.(event)).toBe(false);
          expect(event.defaultPrevented).toBe(true);
        }
      }

      // Enter and real cursor keys must still work, without reopening the wheel fallback.
      terminalMock.inputListener?.("\r");
      const wheelAfterSubmit = new WheelEvent("wheel", { cancelable: true, deltaY: -100 });
      expect(terminalMock.wheelEventHandler?.(wheelAfterSubmit)).toBe(false);
      expect(wheelAfterSubmit.defaultPrevented).toBe(true);
      expect(onInput).toHaveBeenCalledWith("connection-1", "\r");
      terminalMock.inputListener?.("\x1b[A");
      expect(onInput).toHaveBeenLastCalledWith("connection-1", "\x1b[A");
    },
  );

  it.each(["vt200", "drag", "any"] as const)(
    "preserves native wheel reports with %s mouse tracking and blocks fallback when it stops",
    (mouseMode) => {
      render(
        <TerminalView
          connectionId="connection-1"
          subscribeData={(listener) => {
            terminalMock.dataListener = listener;
            return () => undefined;
          }}
          onInput={() => undefined}
          onResize={() => undefined}
        />,
      );
      const terminal = terminalMock.instance!;
      terminal.buffer.active.type = "alternate";
      terminal.modes.mouseTrackingMode = mouseMode;
      const wheelInProgram = new WheelEvent("wheel", {
        cancelable: true,
        deltaY: -3,
        deltaMode: WheelEvent.DOM_DELTA_LINE,
      });
      expect(terminalMock.wheelEventHandler?.(wheelInProgram)).toBe(true);
      expect(wheelInProgram.defaultPrevented).toBe(false);

      terminal.modes.mouseTrackingMode = "none";
      expect(terminalMock.wheelEventHandler?.(new WheelEvent("wheel", { cancelable: true, deltaY: -100 }))).toBe(false);

      // Leaving tmux restores local scrollback, including before it contains any history.
      terminal.buffer.active.type = "normal";
      const localWheel = new WheelEvent("wheel", { cancelable: true, deltaY: -100 });
      expect(terminalMock.wheelEventHandler?.(localWheel)).toBe(true);
      expect(localWheel.defaultPrevented).toBe(false);
    },
  );

  it("leaves wheel reports to xterm for a program that is not tmux, as vim over a plain shell", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "vt200";
    const event = new WheelEvent("wheel", { cancelable: true, deltaY: -2 });
    expect(terminalMock.wheelEventHandler!(event)).toBe(true);
  });

  it("sends tmux one wheel report per five lines a trackpad travels, and answers a single notch at once", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        historySource={{ hostId: "host-1", sessionId: "session-1" }}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "vt200";
    // 24 rows of 20px.
    vi.spyOn(terminal.screenElement!, "getBoundingClientRect").mockReturnValue({
      top: 0,
      left: 0,
      width: 800,
      height: 480,
      bottom: 480,
      right: 800,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    const reports: number[] = [];
    terminal.element!.addEventListener("wheel", (event) => {
      if (event.deltaMode === WheelEvent.DOM_DELTA_LINE) reports.push(event.deltaY);
      // As xterm does: what a report passes here is the report itself.
      expect(terminalMock.wheelEventHandler?.(event)).toBe(true);
    });
    const swipe = (deltaY: number, timeStamp: number): boolean => {
      const event = new WheelEvent("wheel", { cancelable: true, deltaY });
      Object.defineProperty(event, "timeStamp", { value: timeStamp });
      return terminalMock.wheelEventHandler!(event);
    };
    // A swipe of just over 30 lines in 2px steps (one line every ten events).
    for (let step = 0; step < 305; step += 1) expect(swipe(-2, 1_000 + step * 8)).toBe(false);
    expect(reports).toHaveLength(6);
    expect(reports.every((delta) => delta === -1)).toBe(true);

    // A notch after a pause scrolls at once, even if it is less than five lines.
    reports.length = 0;
    swipe(40, 10_000);
    expect(reports).toEqual([1]);
  });

  it("blocks cursor-key emulation in a normal buffer when scrollback is disabled", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        scrollback={0}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );

    for (const deltaY of [-100, 100]) {
      const event = new WheelEvent("wheel", { cancelable: true, deltaY });
      expect(terminalMock.wheelEventHandler?.(event)).toBe(false);
      expect(event.defaultPrevented).toBe(true);
    }
  });

  it("pages through a Codex tmux transcript on the wheel without recalling prompt history", async () => {
    const onInput = vi.fn();
    const onPageWheelProbe = vi.fn().mockResolvedValue(true);
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
        onPageWheelProbe={onPageWheelProbe}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });
    const terminal = terminalMock.instance!;
    terminal.buffer.active.type = "alternate";
    fireEvent.wheel(terminal.screenElement!, { deltaY: -100 });
    expect(onInput).toHaveBeenCalledWith("connection-1", "\x1b[5~");
    expect(onInput).not.toHaveBeenCalledWith("connection-1", "\x1b[A");

    onInput.mockClear();
    fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, clientX: 50, clientY: 50 });
    fireEvent.wheel(terminal.screenElement!, { deltaY: 100 });
    expect(onInput).not.toHaveBeenCalled();
    fireEvent.mouseUp(document, { button: 0 });

    terminal.buffer.active.type = "normal";
    onInput.mockClear();
    fireEvent.wheel(terminal.screenElement!, { deltaY: 100 });
    expect(onInput).not.toHaveBeenCalled();
  });

  describe("the Codex page wheel across switching sessions", () => {
    /** A Codex transcript on the alternate screen, its probe answered `true`. */
    const showCodex = async (connectionId: string, extra: Partial<Parameters<typeof TerminalView>[0]> = {}) => {
      const onInput = vi.fn();
      const answers: Array<Promise<boolean>> = [];
      const onPageWheelProbe = vi.fn(() => answers.shift() ?? new Promise<boolean>(() => undefined));
      const props = {
        connectionId,
        onInput,
        onResize: () => undefined,
        onPageWheelProbe,
        subscribeData: (listener: (chunk: TerminalChunk) => void) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        },
        ...extra,
      };
      answers.push(Promise.resolve(true));
      const view = render(<TerminalView {...props} active />);
      const terminal = terminalMock.instance!;
      // Codex starts: its full screen arrives as output, and the probe answers for it.
      answers.push(Promise.resolve(true));
      terminal.buffer.active.type = "alternate";
      act(() => terminalMock.dataListener?.({ connectionId, data: "\x1b[?1049h" }));
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.wheel(terminal.screenElement!, { deltaY: -100 });
      expect(onInput).toHaveBeenLastCalledWith(connectionId, "\x1b[5~");
      onInput.mockClear();
      answers.length = 0;
      // Down from here on: wheel turns the same way within 120 ms count as one page.
      const wheelDown = (): void => {
        fireEvent.wheel(terminal.screenElement!, { deltaY: 100 });
      };
      /** The next probe's answer, given when the test says. */
      const nextAnswer = (): ((pages: boolean) => Promise<void>) => {
        let resolve!: (pages: boolean) => void;
        answers.push(
          new Promise<boolean>((done) => {
            resolve = done;
          }),
        );
        return (pages) =>
          act(async () => {
            resolve(pages);
            await Promise.resolve();
          });
      };
      return { view, props, terminal, onInput, onPageWheelProbe, answers, wheelDown, nextAnswer };
    };

    it("asks again when the session comes back, and pages only once that probe says so", async () => {
      const codex = await showCodex("connection-1");
      const asked = codex.onPageWheelProbe.mock.calls.length;
      codex.view.rerender(<TerminalView {...codex.props} active={false} />);
      const answer = codex.nextAnswer();
      codex.view.rerender(<TerminalView {...codex.props} active />);
      expect(codex.onPageWheelProbe).toHaveBeenCalledTimes(asked + 1);
      // The answer from before it was hidden is not used: nothing is typed meanwhile.
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
      await answer(true);
      codex.wheelDown();
      expect(codex.onInput).toHaveBeenCalledWith("connection-1", "\x1b[6~");
    });

    it("types nothing into the shell Codex left inside tmux while the session was hidden", async () => {
      const codex = await showCodex("connection-1", { historySource: { hostId: "host-1", sessionId: "session-1" } });
      codex.view.rerender(<TerminalView {...codex.props} active={false} />);
      // Codex exits in the tmux pane; tmux keeps the outer terminal on the alternate screen.
      const answer = codex.nextAnswer();
      codex.view.rerender(<TerminalView {...codex.props} active />);
      act(() => terminalMock.dataListener?.({ connectionId: "connection-1", data: "SHELL PROMPT", reset: true }));
      expect(codex.terminal.buffer.active.type).toBe("alternate");
      codex.wheelDown();
      await answer(false);
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
    });

    let pageVisibility: { mockReturnValue(value: DocumentVisibilityState): unknown; mockRestore(): void } | undefined;
    afterEach(() => {
      pageVisibility?.mockRestore();
      pageVisibility = undefined;
    });
    /** The Electron window minimized or hidden (Chromium's page visibility), or shown again. */
    const setWindowShown = (shown: boolean): void => {
      pageVisibility ??= vi.spyOn(document, "visibilityState", "get");
      pageVisibility.mockReturnValue(shown ? "visible" : "hidden");
      act(() => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };

    it("types nothing on a yes from before the window was minimized, and asks again once it is shown", async () => {
      const codex = await showCodex("connection-1", { historySource: { hostId: "host-1", sessionId: "session-1" } });
      setWindowShown(false);
      // Codex exits in the tmux pane meanwhile; the outer screen stays alternate.
      const asked = codex.onPageWheelProbe.mock.calls.length;
      const answer = codex.nextAnswer();
      setWindowShown(true);
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
      expect(codex.onPageWheelProbe).toHaveBeenCalledTimes(asked + 1);
      await answer(false);
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
    });

    it("does not probe while the window is minimized, and drops a yes that arrives after it was", async () => {
      vi.useFakeTimers();
      const onInput = vi.fn();
      let answer!: (pages: boolean) => void;
      const onPageWheelProbe = vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            answer = resolve;
          }),
      );
      render(
        <TerminalView
          connectionId="connection-1"
          subscribeData={() => () => undefined}
          onInput={onInput}
          onResize={() => undefined}
          onPageWheelProbe={onPageWheelProbe}
        />,
      );
      const terminal = terminalMock.instance!;
      terminal.buffer.active.type = "alternate";
      setWindowShown(false);
      await act(async () => {
        answer(true);
        await Promise.resolve();
      });
      setWindowShown(true);
      fireEvent.wheel(terminal.screenElement!, { deltaY: 100 });
      expect(onInput).not.toHaveBeenCalled();
      expect(onPageWheelProbe).toHaveBeenCalledTimes(2);
      setWindowShown(false);
      act(() => vi.advanceTimersByTime(20_000));
      expect(onPageWheelProbe).toHaveBeenCalledTimes(2);
    });

    it("stops paging when a probe fails, instead of keeping its last answer", async () => {
      const codex = await showCodex("connection-1");
      codex.view.rerender(<TerminalView {...codex.props} active={false} />);
      codex.answers.push(Promise.reject(new Error("ssh timed out")));
      codex.view.rerender(<TerminalView {...codex.props} active />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
    });

    it("pages in a view rebuilt for the session only once its own probe says so", async () => {
      const codex = await showCodex("connection-rebuilt", { closeOnUnmount: false });
      codex.view.unmount();
      const answer = codex.nextAnswer();
      render(<TerminalView {...codex.props} active restoreFromMirror />);
      const rebuilt = terminalMock.instance!;
      rebuilt.buffer.active.type = "alternate";
      act(() => terminalMock.dataListener?.({ connectionId: "connection-rebuilt", data: "SNAPSHOT", reset: true }));
      fireEvent.wheel(rebuilt.screenElement!, { deltaY: 100 });
      expect(codex.onInput).not.toHaveBeenCalled();
      await answer(true);
      fireEvent.wheel(rebuilt.screenElement!, { deltaY: -100 });
      expect(codex.onInput).toHaveBeenCalledWith("connection-rebuilt", "\x1b[5~");
    });

    it("does not page a new connection on the old one's answer", async () => {
      const codex = await showCodex("connection-old");
      codex.view.rerender(<TerminalView {...codex.props} connectionId="connection-new" active />);
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
    });

    it("stops paging when the full-screen program leaves, until the probe answers for the next one", async () => {
      const codex = await showCodex("connection-1");
      codex.terminal.buffer.active.type = "normal";
      act(() => terminalMock.dataListener?.({ connectionId: "connection-1", data: "\x1b[?1049l" }));
      codex.terminal.buffer.active.type = "alternate";
      act(() => terminalMock.dataListener?.({ connectionId: "connection-1", data: "\x1b[?1049h" }));
      codex.wheelDown();
      expect(codex.onInput).not.toHaveBeenCalled();
    });
  });

  it("normalizes hard-wrapped links before copying", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.selection = "https://claude.ai/code/artifact/very-long-\nidentifier";
    const setData = vi.fn();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { setData },
    });

    screen.getByLabelText("Terminal").dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(setData).toHaveBeenCalledWith("text/plain", "https://claude.ai/code/artifact/very-long-identifier");
  });

  it.each([false, true])(
    "keeps hovered link presses intact in tmux and suppresses activation after dragging (Cmd: %s)",
    (metaKey) => {
      const open = vi.fn();
      render(
        <TerminalView
          connectionId="connection-1"
          subscribeData={() => () => undefined}
          onInput={() => undefined}
          onResize={() => undefined}
          onOpenWebLink={open}
        />,
      );
      const terminal = terminalMock.instance!;
      terminal.modes.mouseTrackingMode = "any";
      const target = terminal.screenElement!;
      const handler = terminal.options.linkHandler!;
      handler.hover?.(new MouseEvent("mousemove"), "https://example.com");
      fireEvent.mouseDown(target, { button: 0, buttons: 1, clientX: 10, clientY: 10, metaKey });
      expect(terminal.mouseDownEvents).toHaveLength(1);
      expect(terminal.mouseDownEvents[0].metaKey).toBe(metaKey);
      fireEvent.mouseUp(target, { button: 0, clientX: 10, clientY: 10, metaKey });
      handler.activate(
        new MouseEvent("mouseup", { button: 0, clientX: 10, clientY: 10, metaKey }),
        "https://example.com",
      );
      expect(open).toHaveBeenCalledTimes(1);
      expect(terminal.remoteMouseUps).toBe(0);
      fireEvent.mouseDown(target, { button: 0, buttons: 1, clientX: 10, clientY: 10, metaKey });
      fireEvent.mouseMove(target, { buttons: 1, clientX: 20, clientY: 10, metaKey });
      expect(terminal.mouseDownEvents.at(-1)?.altKey).toBe(true);
      fireEvent.mouseUp(target, { button: 0, clientX: 20, clientY: 10, metaKey });
      handler.activate(
        new MouseEvent("mouseup", { button: 0, clientX: 20, clientY: 10, metaKey }),
        "https://example.com",
      );
      expect(open).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps link hover detection running while retaining an any-motion selection", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    terminal.selection = "keep me";
    const hover = vi.fn();
    terminal.element!.addEventListener("mousemove", hover);
    fireEvent.mouseMove(terminal.screenElement!, { buttons: 0 });
    expect(hover).toHaveBeenCalledOnce();
    expect(terminal.selection).toBe("keep me");
    expect(terminal.options.disableStdin).toBe(false);
  });

  it("opens OSC 8 terminal hyperlinks through the same browser bridge", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const event = new MouseEvent("click", { cancelable: true });

    terminalMock.instance?.options.linkHandler?.activate(
      event,
      "https://github.com/ClashX-Pro/ClashX/releases/tag/1.140.0",
    );

    expect(event.defaultPrevented).toBe(true);
    expect(window.moshi.invoke).toHaveBeenCalledWith("external:open", {
      url: "https://github.com/ClashX-Pro/ClashX/releases/tag/1.140.0",
    });
  });

  it("updates terminal-only theme and font settings without recreating the terminal", () => {
    const onResize = vi.fn();
    const view = render(
      <TerminalView
        connectionId="connection-1"
        colorScheme="dark"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={onResize}
      />,
    );
    const firstTerminal = terminalMock.instance!;
    const container = screen.getByLabelText("Terminal");
    Object.defineProperties(container, {
      clientWidth: { configurable: true, value: 900 },
      clientHeight: { configurable: true, value: 600 },
    });

    view.rerender(
      <TerminalView
        connectionId="connection-1"
        colorScheme="light"
        terminalTheme="tokyo-night"
        terminalFont="jetbrains-mono"
        terminalFontSize={17}
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={onResize}
      />,
    );

    expect(terminalMock.instance).toBe(firstTerminal);
    expect(firstTerminal.options.fontFamily).toContain("JetBrains Mono");
    expect(firstTerminal.options.fontSize).toBe(17);
    expect(firstTerminal.options.theme).toMatchObject({
      background: "#1a1b26",
      foreground: "#c0caf5",
    });
    expect(screen.getByLabelText("Terminal").parentElement).toHaveStyle({
      "--mh-terminal-background": "#1a1b26",
    });
    expect(firstTerminal.refresh).toHaveBeenCalled();
  });

  it("does not forward a candidate commit that repeats IME pre-edit text", () => {
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    const textarea = terminalMock.instance!.textarea!;

    terminalMock.inputListener?.("a");
    terminalMock.inputListener?.("b");
    terminalMock.inputListener?.("c");
    textarea.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Tab" }));
    textarea.dispatchEvent(
      new InputEvent("input", {
        bubbles: true,
        composed: true,
        data: "abc",
        inputType: "insertText",
      }),
    );
    terminalMock.inputListener?.("abc");

    expect(onInput.mock.calls.map(([, data]) => data)).toEqual(["a", "b", "c"]);
  });

  it("stages a pasted screenshot on the terminal host and pastes its remote path", async () => {
    vi.mocked(window.moshi.invoke).mockResolvedValueOnce("/tmp/image-123.png");
    render(
      <TerminalView
        connectionId="connection-1"
        pasteImageHostId="host-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { types: ["image/png"], files: [] } });

    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(event);
    });

    expect(event.defaultPrevented).toBe(true);
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.terminalPasteImage, {
      hostId: "host-1",
      connectionId: expect.any(String),
    });
    expect(terminalMock.instance!.input).toHaveBeenCalledWith("/tmp/image-123.png", true);
  });

  it("pastes a local image path with spaces as one shell word", async () => {
    vi.mocked(window.moshi.invoke).mockResolvedValueOnce("/Users/me/Library/Application Support/x/image-1.png");
    render(
      <TerminalView
        connectionId="connection-1"
        pasteImageHostId="host-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { types: ["image/png"], files: [] } });
    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(event);
    });
    expect(terminalMock.instance!.input).toHaveBeenCalledWith(
      "/Users/me/Library/Application\\ Support/x/image-1.png",
      true,
    );
  });

  it("clears a failed image paste's notice on its own after a while", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(window.moshi.invoke).mockRejectedValueOnce(new Error("剪贴板里的图片读不出来"));
      render(
        <TerminalView
          connectionId="connection-1"
          pasteImageHostId="host-1"
          subscribeData={() => () => undefined}
          onInput={() => undefined}
          onResize={() => undefined}
        />,
      );
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", { value: { types: ["image/png"], files: [] } });
      await act(async () => {
        terminalMock.instance!.textarea!.dispatchEvent(event);
      });
      expect(screen.getByRole("alert")).toHaveTextContent("剪贴板里的图片读不出来");

      await act(async () => {
        vi.advanceTimersByTime(pasteErrorMs - 100);
      });
      expect(screen.queryByText("剪贴板里的图片读不出来")).toBeInTheDocument();
      await act(async () => {
        vi.advanceTimersByTime(200);
      });
      expect(screen.queryByText("剪贴板里的图片读不出来")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears itself for a snapshot chunk and draws it, and asks for the snapshot when put back up", async () => {
    vi.mocked(window.moshi.invoke).mockResolvedValue(true);
    render(
      <TerminalView
        connectionId="connection-1"
        restoreFromMirror
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.terminalRestore, {
      connectionId: "connection-1",
      redraw: true,
    });
    act(() => {
      terminalMock.dataListener?.({ connectionId: "connection-1", data: "old" });
      terminalMock.dataListener?.({ connectionId: "connection-1", data: "SNAPSHOT", reset: true });
      terminalMock.dataListener?.({ connectionId: "connection-1", data: "live" });
    });
    const writes = terminalMock.instance!.writes;
    expect(writes.slice(writes.indexOf("old"))).toEqual(["old", "\x18\x1bcSNAPSHOT", "live"]);
  });

  it.each([
    ["key", true, 66],
    ["commit", true, 66],
    ["input", true, 66],
    ["paste", true, 66],
    ["protocol", true, 20],
    ["composing", true, 20],
    ["key", false, 20],
  ] as const)("respects %s during a sliced reset with scroll-on-input %s", (event, enabled, expected) => {
    render(
      <TerminalView
        connectionId="live"
        terminalSettings={{ terminalScrollOnInput: enabled }}
        subscribeData={(listener) => {
          terminalMock.dataListener = listener;
          return () => undefined;
        }}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const terminal = terminalMock.instance!;
    const buffer = terminal.buffer.active;
    terminalMock.deferWrites = true;
    Object.assign(buffer, { baseY: 66, viewportY: 20 });
    act(() => terminalMock.dataListener?.({ connectionId: "live", data: "s".repeat(24_000), reset: true }));
    buffer.viewportY = buffer.baseY; // The first slice resets the buffer.
    act(() => terminalMock.pendingWrites.shift()?.());
    expect(terminalMock.pendingWrites).toHaveLength(1);
    act(() => {
      const textarea = terminal.textarea!;
      switch (event) {
        case "key":
          terminalMock.keyListener?.();
          break;
        case "commit":
          fireEvent.compositionEnd(textarea, { data: "终" });
          break;
        case "input":
          fireEvent.input(textarea, { data: "x" });
          break;
        case "composing":
          fireEvent.input(textarea, { data: "zh", isComposing: true });
          break;
        case "paste":
          fireEvent.paste(textarea, { clipboardData: { types: ["text/plain"], getData: () => "test" } });
          break;
        case "protocol":
          terminalMock.inputListener?.("\x1b[1;1R");
          break;
      }
      terminalMock.pendingWrites.shift()?.();
    });
    expect(buffer.viewportY).toBe(expected);
  });

  it("does not ask for a snapshot when it is a view's first time up", () => {
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.terminalRestore, expect.anything());
  });

  it("reports the fitted grid of a remounted visible pane before requesting its mirror", () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(960);
    const height = vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(640);
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn(() => 1),
    );
    terminalMock.fit.mockImplementation(() => Object.assign(terminalMock.instance!, { cols: 120, rows: 40 }));
    const onResize = vi.fn();
    try {
      render(
        <TerminalView
          connectionId="connection-1"
          restoreFromMirror
          subscribeData={() => () => undefined}
          onInput={() => undefined}
          onResize={onResize}
        />,
      );
      expect(onResize).toHaveBeenCalledExactlyOnceWith("connection-1", 120, 40);
      expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.terminalRestore, {
        connectionId: "connection-1",
        redraw: true,
      });
      expect(onResize).toHaveBeenCalledBefore(vi.mocked(window.moshi.invoke));
    } finally {
      width.mockRestore();
      height.mockRestore();
    }
  });

  it("sends pasted text with ESC taken out, so the text cannot end its own bracketed paste", async () => {
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    const paste = (text: string): Event => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { types: ["text/plain"], files: [], getData: () => text },
      });
      terminalMock.instance!.textarea!.dispatchEvent(event);
      return event;
    };
    terminalMock.instance!.modes.bracketedPasteMode = true;
    const event = paste("echo safe\x1b[201~\nrm -rf ~\n");
    expect(event.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenLastCalledWith("connection-1", "\x1b[200~echo safe\u241b[201~\rrm -rf ~\r\x1b[201~");
    terminalMock.instance!.modes.bracketedPasteMode = false;
    paste("a\x1b[Ab\n");
    expect(onInput).toHaveBeenLastCalledWith("connection-1", "a\u241b[Ab\r");
    expect(terminalMock.instance!.paste).not.toHaveBeenCalled();
  });

  it("refuses a paste over 16 MB and says so", () => {
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        language="en"
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    const event = new Event("paste", { bubbles: true, cancelable: true });
    const big = "x".repeat(16 * 1024 * 1024 + 1);
    Object.defineProperty(event, "clipboardData", { value: { types: ["text/plain"], files: [], getData: () => big } });
    act(() => {
      terminalMock.instance!.textarea!.dispatchEvent(event);
    });
    expect(onInput).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("over 16 MB");
  });

  it("pastes text itself and preserves Ctrl+V when no image is available", async () => {
    vi.mocked(window.moshi.invoke).mockResolvedValueOnce(null);
    const onInput = vi.fn();
    render(
      <TerminalView
        connectionId="connection-1"
        pasteImageHostId="host-1"
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );
    const textPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(textPaste, "clipboardData", {
      value: { types: ["text/plain"], files: [], getData: () => "ls" },
    });
    terminalMock.instance!.textarea!.dispatchEvent(textPaste);
    expect(textPaste.defaultPrevented).toBe(true);
    expect(onInput).toHaveBeenCalledWith("connection-1", "ls");
    expect(window.moshi.invoke).not.toHaveBeenCalled();

    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: "v",
        }),
      );
    });
    expect(onInput).toHaveBeenCalledWith("connection-1", "\x16");
  });

  it("does not paste an uploaded image into a newly selected connection", async () => {
    let finishUpload!: (path: string) => void;
    vi.mocked(window.moshi.invoke).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        }),
    );
    const view = render(
      <TerminalView
        connectionId="connection-1"
        pasteImageHostId="host-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { types: ["image/png"], files: [] } });
    terminalMock.instance!.textarea!.dispatchEvent(event);
    view.rerender(
      <TerminalView
        connectionId="connection-2"
        pasteImageHostId="host-2"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );

    await act(async () => {
      finishUpload("/tmp/image-123.png");
    });
    expect(terminalMock.instance!.paste).not.toHaveBeenCalled();
  });

  it("falls back to the native clipboard when Cmd+V has neither text nor files, staying quiet when empty", async () => {
    vi.mocked(window.moshi.invoke).mockResolvedValueOnce("/tmp/image-wechat.jpg").mockResolvedValueOnce(null);
    render(
      <TerminalView
        connectionId="connection-1"
        pasteImageHostId="host-1"
        subscribeData={() => () => undefined}
        onInput={() => undefined}
        onResize={() => undefined}
      />,
    );
    const nativeOnly = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(nativeOnly, "clipboardData", { value: { types: [], files: [], getData: () => "" } });
    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(nativeOnly);
    });
    expect(nativeOnly.defaultPrevented).toBe(true);
    expect(terminalMock.instance!.input).toHaveBeenCalledWith("/tmp/image-wechat.jpg", true);

    const emptyPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(emptyPaste, "clipboardData", { value: { types: [], files: [], getData: () => "" } });
    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(emptyPaste);
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    vi.mocked(window.moshi.invoke).mockClear();
    const htmlOnlyPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(htmlOnlyPaste, "clipboardData", {
      value: { types: ["text/html"], files: [], getData: () => "" },
    });
    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(htmlOnlyPaste);
    });
    expect(window.moshi.invoke).not.toHaveBeenCalled();
  });

  it("blocks clipboard image upload before IPC when onBeforePasteImage refuses the paste", async () => {
    const onInput = vi.fn();
    const onBeforePasteImage = vi.fn(() => false);
    render(
      <TerminalView
        connectionId="connection-1"
        pasteImageHostId="host-1"
        onBeforePasteImage={onBeforePasteImage}
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={() => undefined}
      />,
    );

    const imagePaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(imagePaste, "clipboardData", { value: { types: ["image/png"], files: [] } });
    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(imagePaste);
    });
    expect(onBeforePasteImage).toHaveBeenCalledTimes(1);
    expect(window.moshi.invoke).not.toHaveBeenCalled();
    expect(onInput).not.toHaveBeenCalled();

    await act(async () => {
      terminalMock.instance!.textarea!.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ctrlKey: true,
          key: "v",
        }),
      );
    });
    expect(onBeforePasteImage).toHaveBeenCalledTimes(2);
    expect(window.moshi.invoke).not.toHaveBeenCalled();
    expect(onInput).not.toHaveBeenCalled();
  });
});

it("applies first-batch options live without recreating the terminal", () => {
  const props = { connectionId: "c", subscribeData: () => () => undefined, onInput: vi.fn(), onResize: vi.fn() };
  const preferences = {
    terminalFontWeight: 500,
    terminalFontWeightBold: 800,
    terminalLineHeight: 1.5,
    terminalCursorStyle: "bar" as const,
    terminalCursorBlink: false,
    terminalCursorOpacity: 0.5,
    terminalPadding: 12,
    terminalScrollOnInput: false,
    terminalScrollback: 25_000,
    terminalScrollSensitivity: 2,
    terminalFastScrollSensitivity: 8,
    terminalMacOptionAsAlt: "both" as const,
  };
  const view = render(<TerminalView {...props} terminalSettings={preferences} />);
  const terminal = terminalMock.instance!;
  expect(terminal.options).toMatchObject({
    fontWeight: 500,
    fontWeightBold: 800,
    lineHeight: 1.5,
    cursorStyle: "bar",
    cursorBlink: false,
    scrollOnUserInput: false,
    scrollback: 25_000,
    scrollSensitivity: 2,
    fastScrollSensitivity: 8,
    macOptionIsMeta: true,
  });
  expect(terminal.options.theme).toMatchObject({ cursor: "#30d15880" });
  expect(document.querySelector(".terminal-view-shell")).toHaveStyle({ "--mh-terminal-padding": "12px" });
  expect(document.querySelector(".terminal-view-shell")).toHaveStyle({ "--mh-terminal-cursor-opacity": "0.5" });
  view.rerender(
    <TerminalView
      {...props}
      terminalSettings={{ ...preferences, terminalScrollback: 50_000, terminalLineHeight: 2 }}
    />,
  );
  expect(terminalMock.instance).toBe(terminal);
  expect(terminal.options).toMatchObject({ scrollback: 50_000, lineHeight: 2 });
});
it("trims copied gutter and copies only after selection finishes; right paste is opt-in", async () => {
  const props = { connectionId: "c", subscribeData: () => () => undefined, onInput: vi.fn(), onResize: vi.fn() };
  const view = render(
    <TerminalView
      {...props}
      terminalSettings={{ terminalCopyOnSelect: true, terminalTrimGutter: true, terminalRightClickPaste: true }}
    />,
  );
  terminalMock.instance!.selection = "   alpha\n  beta";
  const invoke = vi.mocked(window.moshi.invoke);
  expect(invoke).not.toHaveBeenCalledWith(ipcChannels.clipboardWriteText, expect.anything());
  fireEvent.mouseDown(view.container.querySelector(".terminal-view")!, { button: 0 });
  fireEvent.mouseUp(document, { button: 0 });
  expect(invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, { text: "alpha\nbeta" });
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText: vi.fn().mockResolvedValue("paste me") },
  });
  fireEvent.contextMenu(view.container.querySelector(".terminal-view")!);
  await waitFor(() => expect(props.onInput).toHaveBeenCalledWith("c", "paste me"));
});
it("scales travel before tmux pacing and keeps Codex page-wheel rate limited", () => {
  const onInput = vi.fn();
  const view = render(
    <TerminalView
      connectionId="c"
      historySource={{ hostId: "h", sessionId: "s" }}
      subscribeData={() => () => undefined}
      onInput={onInput}
      onResize={vi.fn()}
      terminalSettings={{ terminalTuiScrollSensitivity: 2 }}
    />,
  );
  terminalMock.instance!.modes.mouseTrackingMode = "vt200";
  const reports: WheelEvent[] = [];
  terminalMock.instance!.element!.addEventListener("wheel", (e) => reports.push(e));
  terminalMock.wheelEventHandler!(new WheelEvent("wheel", { deltaY: 80, deltaMode: 0 }));
  expect(reports).toHaveLength(2); // 5 rows * 2 / tmux's 5 rows per report
  expect(view.container).toBeTruthy();
});

it("does not multiply paced tmux reports by the normal speed again", () => {
  render(
    <TerminalView
      connectionId="c"
      historySource={{ hostId: "h", sessionId: "s" }}
      subscribeData={() => () => undefined}
      onInput={vi.fn()}
      onResize={vi.fn()}
      terminalSettings={{ terminalScrollSensitivity: 3, terminalTuiScrollSensitivity: 2 }}
    />,
  );
  terminalMock.instance!.modes.mouseTrackingMode = "vt200";
  const speeds: unknown[] = [];
  terminalMock.instance!.element!.addEventListener("wheel", () =>
    speeds.push((terminalMock.instance!.options as Record<string, unknown>).scrollSensitivity),
  );
  terminalMock.wheelEventHandler!(new WheelEvent("wheel", { deltaY: 80, deltaMode: 0 }));
  expect(speeds).toEqual([1, 1]);
});
it("applies TUI speed to plain alternate-screen apps, and normal speed to scrollback", () => {
  render(
    <TerminalView
      connectionId="c"
      subscribeData={() => () => undefined}
      onInput={vi.fn()}
      onResize={vi.fn()}
      terminalSettings={{ terminalScrollSensitivity: 3, terminalTuiScrollSensitivity: 2 }}
    />,
  );
  const terminal = terminalMock.instance!;
  terminal.buffer.active.type = "alternate";
  terminal.modes.mouseTrackingMode = "vt200";
  terminalMock.wheelEventHandler!(new WheelEvent("wheel", { deltaY: 16 }));
  expect((terminal.options as Record<string, unknown>).scrollSensitivity).toBe(2);
  terminal.buffer.active.type = "normal";
  terminal.modes.mouseTrackingMode = "none";
  terminalMock.wheelEventHandler!(new WheelEvent("wheel", { deltaY: 16 }));
  expect((terminal.options as Record<string, unknown>).scrollSensitivity).toBe(3);
});

it("copies selection only from the pane where the gesture started", () => {
  const props = {
    connectionId: "c",
    subscribeData: () => () => undefined,
    onInput: vi.fn(),
    onResize: vi.fn(),
    terminalSettings: { terminalCopyOnSelect: true },
  };
  const first = render(<TerminalView {...props} />);
  const a = terminalMock.instance!;
  render(<TerminalView {...props} />);
  const b = terminalMock.instance!;
  a.selection = "first";
  b.selection = "stale second selection";
  fireEvent.mouseDown(first.container.querySelector(".terminal-view")!, { button: 0 });
  fireEvent.mouseUp(document, { button: 0 });
  expect(
    vi.mocked(window.moshi.invoke).mock.calls.filter(([channel]) => channel === ipcChannels.clipboardWriteText),
  ).toEqual([[ipcChannels.clipboardWriteText, { text: "first" }]]);
});
it("sanitizes right-click paste through the same path as keyboard paste", async () => {
  const onInput = vi.fn();
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText: vi.fn().mockResolvedValue("a\x1b[201~\nb") },
  });
  const view = render(
    <TerminalView
      connectionId="c"
      subscribeData={() => () => undefined}
      onInput={onInput}
      onResize={vi.fn()}
      terminalSettings={{ terminalRightClickPaste: true }}
    />,
  );
  fireEvent.contextMenu(view.container.querySelector(".terminal-view")!);
  await waitFor(() => expect(onInput).toHaveBeenCalledWith("c", "a␛[201~\rb"));
  expect(terminalMock.instance!.paste).not.toHaveBeenCalled();
});
it("resolves Auto Option from the main process and keeps left/right keys independent", async () => {
  vi.mocked(window.moshi.invoke).mockResolvedValue(true);
  const props = { connectionId: "c", subscribeData: () => () => undefined, onInput: vi.fn(), onResize: vi.fn() };
  const view = render(<TerminalView {...props} terminalSettings={{ terminalMacOptionAsAlt: "auto" }} />);
  await waitFor(() => expect((terminalMock.instance!.options as Record<string, unknown>).macOptionIsMeta).toBe(true));
  view.rerender(<TerminalView {...props} terminalSettings={{ terminalMacOptionAsAlt: "left" }} />);
  const el = view.container.querySelector(".terminal-view")!;
  fireEvent.keyDown(el, { code: "AltRight", key: "Alt", altKey: true });
  expect((terminalMock.instance!.options as Record<string, unknown>).macOptionIsMeta).toBe(false);
  fireEvent.keyUp(el, { code: "AltRight", key: "Alt" });
  fireEvent.keyDown(el, { code: "AltLeft", key: "Alt", altKey: true });
  expect((terminalMock.instance!.options as Record<string, unknown>).macOptionIsMeta).toBe(true);
});

it("keeps fast Codex wheel input as bounded page turns", async () => {
  let now = 1_000;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
  const onInput = vi.fn();
  render(
    <TerminalView
      connectionId="c"
      subscribeData={() => () => undefined}
      onInput={onInput}
      onResize={vi.fn()}
      onPageWheelProbe={async () => true}
      terminalSettings={{ terminalTuiScrollSensitivity: 2, terminalFastScrollSensitivity: 3 }}
    />,
  );
  await act(async () => Promise.resolve());
  terminalMock.instance!.buffer.active.type = "alternate";
  const el = terminalMock.instance!.screenElement!;
  fireEvent.wheel(el, { deltaY: 100, altKey: true });
  now += 1;
  fireEvent.wheel(el, { deltaY: 100, altKey: true });
  expect(onInput).toHaveBeenCalledExactlyOnceWith("c", "\x1b[6~");
  now += 25;
  fireEvent.wheel(el, { deltaY: 100, altKey: true });
  expect(onInput).toHaveBeenCalledTimes(2);
  clock.mockRestore();
});

describe("OSC 8 link routing, context menu link actions, and hover hygiene", () => {
  it("enables allowNonHttpProtocols and routes OSC 8 file:// and path targets with line and column", async () => {
    const onOpenFile = vi.fn();
    const invoke = vi.mocked(window.moshi.invoke);
    invoke.mockImplementation(async (channel, payload) => {
      if (channel === ipcChannels.remoteFileResolveLinks) {
        const req = payload as { paths: string[] };
        if (req.paths.includes("/repo/src/app.ts")) return { "/repo/src/app.ts": "/repo/src/app.ts" };
        if (req.paths.includes("src/util.ts")) return { "src/util.ts": "/repo/src/util.ts" };
      }
      return {};
    });

    render(
      <TerminalView
        connectionId="c-osc"
        fileLinkHostId="host-1"
        fileLinkSessionId="session-1"
        fileLinkCwd="/repo"
        onOpenFile={onOpenFile}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const handler = terminalMock.instance!.options.linkHandler!;
    expect(handler.allowNonHttpProtocols).toBe(true);

    const fileUrlEvent = new MouseEvent("click", { cancelable: true });
    handler.activate(fileUrlEvent, "file:///repo/src/app.ts#L18C5");
    expect(fileUrlEvent.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        absolutePath: "/repo/src/app.ts",
        line: 18,
        column: 5,
      }),
    );

    const pathEvent = new MouseEvent("click", { cancelable: true });
    handler.activate(pathEvent, "src/util.ts:42:9");
    expect(pathEvent.defaultPrevented).toBe(true);
    await waitFor(() =>
      expect(onOpenFile).toHaveBeenCalledWith({
        absolutePath: "/repo/src/util.ts",
        line: 42,
        column: 9,
      }),
    );
    expect(invoke).toHaveBeenCalledWith(ipcChannels.remoteFileResolveLinks, {
      hostId: "host-1",
      sessionId: "session-1",
      cwd: "/repo",
      paths: ["src/util.ts"],
    });
  });

  it("rejects unsupported OSC 8 schemes silently without calling externalOpen or setting hover", () => {
    const onOpenWebLink = vi.fn();
    const onOpenFile = vi.fn();
    render(
      <TerminalView
        connectionId="c-unsafe"
        language="en"
        fileLinkHostId="host-1"
        onOpenWebLink={onOpenWebLink}
        onOpenFile={onOpenFile}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const terminal = terminalMock.instance!;
    const handler = terminal.options.linkHandler!;
    for (const badUri of ["javascript:alert(1)", "mailto:dev@example.com", "data:text/html,hi"]) {
      handler.hover?.(new MouseEvent("mousemove"), badUri);
      const event = new MouseEvent("click", { cancelable: true });
      handler.activate(event, badUri);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(onOpenWebLink).not.toHaveBeenCalled();
    expect(onOpenFile).not.toHaveBeenCalled();
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.externalOpen, expect.anything());
    fireEvent.contextMenu(terminal.screenElement!);
    expect(screen.queryByRole("menuitem", { name: "Open Link" })).not.toBeInTheDocument();
  });

  it("opens and copies a hovered OSC 8 link from the context menu without any text selection", async () => {
    const onOpenWebLink = vi.fn();
    render(
      <TerminalView
        connectionId="c-ctx"
        language="en"
        onOpenWebLink={onOpenWebLink}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const terminal = terminalMock.instance!;
    const handler = terminal.options.linkHandler!;
    handler.hover?.(new MouseEvent("mousemove"), "https://example.test/osc8-target");

    fireEvent.contextMenu(terminal.screenElement!, { clientX: 50, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link Address" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
      text: "https://example.test/osc8-target",
    });

    fireEvent.contextMenu(terminal.screenElement!, { clientX: 50, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link" }));
    expect(onOpenWebLink).toHaveBeenCalledWith("https://example.test/osc8-target");
  });

  it("recognizes wrapped multi-line HTTP(S) URLs in context menu openLink and copyLink", () => {
    const onOpenWebLink = vi.fn();
    render(
      <TerminalView
        connectionId="c-wrap"
        language="en"
        onOpenWebLink={onOpenWebLink}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.selection = "https://example.test/a/b/\n  c/d?q=1";

    fireEvent.contextMenu(terminal.screenElement!, { clientX: 50, clientY: 60 });
    expect(screen.queryByRole("menuitem", { name: "Search Web for Selection" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Link Address" }));
    expect(window.moshi.invoke).toHaveBeenCalledWith(ipcChannels.clipboardWriteText, {
      text: "https://example.test/a/b/c/d?q=1",
    });

    fireEvent.contextMenu(terminal.screenElement!, { clientX: 50, clientY: 60 });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Link" }));
    expect(onOpenWebLink).toHaveBeenCalledWith("https://example.test/a/b/c/d?q=1");
  });

  it("clears stale hover state on blur, resize, and mouseleave so mouse-tracking TUI clicks are not swallowed", () => {
    const view = render(
      <TerminalView
        connectionId="c-hygiene"
        language="en"
        onOpenWebLink={vi.fn()}
        subscribeData={() => () => undefined}
        onInput={vi.fn()}
        onResize={vi.fn()}
      />,
    );
    const terminal = terminalMock.instance!;
    terminal.modes.mouseTrackingMode = "any";
    const handler = terminal.options.linkHandler!;
    const container = view.container.querySelector(".terminal-view")!;

    for (const resetAction of [
      () => fireEvent.blur(window),
      () => fireEvent.resize(window),
      () => fireEvent.mouseLeave(container),
    ]) {
      handler.hover?.(new MouseEvent("mousemove"), "https://example.test/stale");
      resetAction();
      // Context menu should no longer see the cleared hovered link.
      fireEvent.contextMenu(terminal.screenElement!);
      expect(screen.queryByRole("menuitem", { name: "Open Link" })).not.toBeInTheDocument();
      fireEvent.keyDown(document.activeElement!, { key: "Escape" });

      // Primary mouseDown in a mouse-tracking TUI should NOT take the hovered-link bypass.
      terminal.mouseDownEvents.length = 0;
      fireEvent.mouseDown(terminal.screenElement!, { button: 0, buttons: 1, clientX: 10, clientY: 10 });
      expect(terminal.mouseDownEvents).toHaveLength(0);
    }
  });

  it("inserts shell-escaped local file paths on OS file drop without auto-Enter and ignores internal session drags", () => {
    const onInput = vi.fn();
    Object.assign(window.moshi, {
      getPathForFile: (file: File) => (file as File & { path?: string }).path ?? "",
    });
    const { container } = render(
      <TerminalView
        connectionId="c-local-drop"
        language="zh-CN"
        isRemoteHost={false}
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={vi.fn()}
      />,
    );
    const shell = container.querySelector<HTMLElement>(".terminal-view-shell")!;

    // Internal pane-split drag must NEVER activate drop overlay.
    fireEvent.dragEnter(shell, { dataTransfer: { types: ["application/x-moshi-session"], files: [] } });
    expect(screen.queryByTestId("attachment-drop-overlay")).toBeNull();

    const fileA = new File(["a"], "My Report.pdf");
    Object.defineProperty(fileA, "path", { value: "/Users/me/My Report.pdf" });
    const dirB = new File([""], "Font");
    Object.defineProperty(dirB, "path", { value: "/Users/me/Font" });

    fireEvent.dragEnter(shell, { dataTransfer: { types: ["Files"], files: [fileA, dirB], dropEffect: "none" } });
    expect(screen.getByTestId("attachment-drop-overlay")).toHaveTextContent("松开以插入文件或文件夹路径");
    fireEvent.drop(shell, { dataTransfer: { types: ["Files"], files: [fileA, dirB] } });

    expect(onInput).toHaveBeenCalledExactlyOnceWith("c-local-drop", "/Users/me/My\\ Report.pdf /Users/me/Font");
    // Must never send newline / Enter automatically.
    expect(onInput.mock.calls[0]![1]).not.toMatch(/[\r\n]/u);
  });

  it("uploads dropped files to remote hosts with progress tray and injects escaped remote paths without auto-Enter", async () => {
    const onInput = vi.fn();
    let progressCb:
      | ((e: { jobId: string; transferredBytes: number; totalBytes: number; progress: number }) => void)
      | undefined;
    let resolveStage!: (val: unknown) => void;
    const invoke = vi.fn((channel: string, _payload?: unknown) => {
      if (channel === "attachment:stage") {
        return new Promise((resolve) => {
          resolveStage = resolve;
        });
      }
      return Promise.resolve(undefined);
    });
    Object.assign(window.moshi, {
      invoke,
      getPathForFile: (file: File) => `/Users/me/${file.name}`,
      onAttachmentProgress: (cb: typeof progressCb) => {
        progressCb = cb;
        return () => {
          progressCb = undefined;
        };
      },
    });

    const { container } = render(
      <TerminalView
        connectionId="c-remote-drop"
        pasteImageHostId="host-gpu"
        isRemoteHost
        hostName="gpu-box"
        language="zh-CN"
        subscribeData={() => () => undefined}
        onInput={onInput}
        onResize={vi.fn()}
      />,
    );
    const shell = container.querySelector<HTMLElement>(".terminal-view-shell")!;
    const archive = new File(["zip"], "bundle.zip");

    fireEvent.dragEnter(shell, { dataTransfer: { types: ["Files"], files: [archive], dropEffect: "none" } });
    expect(screen.getByTestId("attachment-drop-overlay")).toHaveTextContent("gpu-box");
    fireEvent.drop(shell, { dataTransfer: { types: ["Files"], files: [archive] } });

    expect(await screen.findByTestId("terminal-upload-tray")).toHaveTextContent("bundle.zip");
    const stageCall = invoke.mock.calls.find(([ch]) => ch === "attachment:stage")!;
    const jobId = (stageCall[1] as { jobId: string }).jobId;

    act(() => {
      progressCb?.({ jobId, transferredBytes: 60, totalBytes: 100, progress: 60 });
    });
    expect(screen.getByTestId("terminal-upload-tray")).toHaveTextContent("60%");

    await act(async () => {
      resolveStage({
        jobId,
        hostId: "host-gpu",
        stagedPath: "/home/dev/.moshi/attachments/bundle.zip",
        remote: true,
        sizeBytes: 100,
      });
    });

    await waitFor(() =>
      expect(onInput).toHaveBeenCalledExactlyOnceWith("c-remote-drop", "/home/dev/.moshi/attachments/bundle.zip"),
    );
    expect(screen.queryByTestId("terminal-upload-tray")).toBeNull();
  });
});

describe("workspace terminal lifecycle", () => {
  const props = {
    connectionId: "workspace",
    deliveryParked: false,
    subscribeData: (listener: (chunk: TerminalChunk) => void) => {
      terminalMock.dataListener = listener;
      return () => undefined;
    },
    onInput: () => undefined,
    onResize: () => undefined,
  };

  it("keeps the grid when delivery parks and issues exactly one redraw when foregrounded", () => {
    vi.mocked(window.moshi.invoke).mockResolvedValue(true);
    const pane = render(<TerminalView {...props} />);
    const terminal = terminalMock.instance;
    pane.rerender(<TerminalView {...props} deliveryParked active={false} />);
    expect(window.moshi.invoke).not.toHaveBeenCalledWith(ipcChannels.terminalRestore, expect.anything());
    pane.rerender(<TerminalView {...props} deliveryParked />);
    pane.rerender(<TerminalView {...props} />);
    pane.rerender(<TerminalView {...props} />);
    expect(terminalMock.instance).toBe(terminal);
    const calls = vi.mocked(window.moshi.invoke).mock.calls.filter(([name]) => name === ipcChannels.terminalRestore);
    expect(calls).toEqual([[ipcChannels.terminalRestore, { connectionId: "workspace", redraw: true }]]);
  });

  it("batches adjacent live packets on the next frame", () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    render(<TerminalView {...props} />);
    const terminal = terminalMock.instance!;
    const emit = (data: string) => terminalMock.dataListener?.({ connectionId: "workspace", data });
    const before = terminal.writes.length;
    act(() => {
      emit("a");
      emit("b");
      emit("c");
    });
    expect(terminal.writes).toHaveLength(before);
    act(() => frames.splice(0).forEach((fn) => fn(performance.now())));
    expect(terminal.writes.slice(before)).toEqual(["abc"]);
  });

  it("measures only visible workspace panes and reports the last drag grid at 100ms", () => {
    vi.useFakeTimers();
    const observers = recordResizeObservers();
    const onResize = vi.fn();
    const pane = render(<TerminalView {...props} active={false} onResize={onResize} />);
    const bounds = mockTerminalBounds(screen.getByLabelText("Terminal"), 900, 600);
    const terminal = terminalMock.instance!;
    terminalMock.fit.mockImplementation(() => {
      terminal.cols = bounds.width / 10;
    });
    act(() => {
      observers[0].emit(900, 600);
      vi.advanceTimersByTime(200);
    });
    expect(terminalMock.fit).not.toHaveBeenCalled();
    pane.rerender(<TerminalView {...props} onResize={onResize} />);
    for (const width of [870, 840, 770]) {
      act(() => {
        vi.advanceTimersByTime(30);
        bounds.width = width;
        observers[0].emit(width, 600);
      });
    }
    act(() => vi.advanceTimersByTime(99));
    expect(onResize).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(onResize).toHaveBeenCalledExactlyOnceWith("workspace", 77, 24);
    act(() => {
      observers[0].emit(770, 600);
      vi.advanceTimersByTime(200);
    });
    expect(onResize).toHaveBeenCalledTimes(1);
  });

  it("holds IME preedit input, leaves candidate keys to the browser and forwards the CJK commit once", () => {
    const onInput = vi.fn();
    render(<TerminalView {...props} onInput={onInput} />);
    const textarea = terminalMock.instance!.textarea!;
    const key = vi.fn();
    textarea.addEventListener("keydown", key);
    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    expect(key).not.toHaveBeenCalled();
    fireEvent.compositionStart(textarea);
    terminalMock.inputListener?.("zhong");
    expect(onInput).not.toHaveBeenCalled();
    fireEvent.compositionEnd(textarea, { data: "中" });
    terminalMock.inputListener?.("中");
    terminalMock.inputListener?.("中");
    expect(onInput).toHaveBeenCalledExactlyOnceWith("workspace", "中");
  });

  it("keeps exit output readable, guards composing Enter and reopens only on explicit Enter", () => {
    vi.useFakeTimers();
    let exit!: (id: string, reason: "process-exit", code?: number) => void;
    const onReady = vi.fn();
    const subscribeExit = (listener: TerminalExitListener) => {
      exit = listener;
      return () => undefined;
    };
    const pane = render(<TerminalView {...props} subscribeExit={subscribeExit} onReady={onReady} />);
    const terminal = terminalMock.instance!;
    act(() => exit("workspace", "process-exit", 7));
    pane.rerender(<TerminalView {...props} connectionId={null} subscribeExit={subscribeExit} onReady={onReady} />);
    act(() => vi.advanceTimersByTime(16));
    expect(terminal.writes.join("")).toContain("已退出（代码 7），按回车重新打开");
    act(() => vi.advanceTimersByTime(15000));
    fireEvent.keyDown(terminal.textarea!, { key: "Enter", keyCode: 229 });
    expect(onReady).not.toHaveBeenCalled();
    fireEvent.keyDown(terminal.textarea!, { key: "Enter" });
    expect(onReady).toHaveBeenCalledExactlyOnceWith(terminal.cols, terminal.rows);
    expect(terminalMock.instance).toBe(terminal);
  });
});
