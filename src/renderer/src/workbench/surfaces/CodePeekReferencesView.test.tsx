// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../../shared/contracts";
import type { SurfaceSymbolLocation } from "../../../../shared/surface-workbench";
import { CodePeekReferencesView } from "./CodePeekReferencesView";

const fake = vi.hoisted(() => {
  const decorations = { set: vi.fn(), clear: vi.fn() };
  type MouseListener = (event: {
    event: { detail: number };
    target: { position?: { lineNumber: number; column: number } };
  }) => void;
  const mouse = { listener: undefined as MouseListener | undefined };
  const disposeMouse = vi.fn(() => { mouse.listener = undefined; });
  const editor = {
    createDecorationsCollection: () => decorations,
    onMouseDown: (listener: MouseListener) => {
      mouse.listener = listener;
      return { dispose: disposeMouse };
    },
    dispose: vi.fn(),
    setModel: vi.fn(),
    setPosition: vi.fn(),
    revealLineInCenter: vi.fn(),
    updateOptions: vi.fn(),
  };
  return {
    editor, decorations, mouse, disposeMouse,
    create: vi.fn(() => editor),
    createModel: vi.fn((content: string) => {
      const lines = content.split(/\r?\n/u);
      return {
        getLineCount: () => lines.length,
        getLineContent: (line: number) => lines[line - 1],
        getLineMaxColumn: (line: number) => lines[line - 1].length + 1,
        dispose: vi.fn(),
      };
    }),
    setTheme: vi.fn(),
  };
});

vi.mock("./monaco-setup", () => ({
  MOSHI_DARK_THEME: "test-dark",
  MOSHI_LIGHT_THEME: "test-light",
  detectMonacoLanguage: () => "typescript",
  ensureMonacoSetup: vi.fn(),
  monaco: {
    Range: class {
      constructor(
        public startLineNumber: number, public startColumn: number,
        public endLineNumber: number, public endColumn: number,
      ) {}
    },
    editor: {
      create: fake.create,
      createModel: fake.createModel,
      setTheme: fake.setTheme,
      OverviewRulerLane: { Right: 4 },
      ScrollType: { Immediate: 1 },
    },
  },
}));

const buffer = "/repo/src/use.ts";
const first: SurfaceSymbolLocation = {
  path: buffer, relativePath: "src/use.ts", line: 1, column: 19, preview: "", kind: "reference",
};
const second: SurfaceSymbolLocation = {
  ...first, line: 2, column: 1, preview: "  no token here  ",
};
const remote: SurfaceSymbolLocation = {
  ...first, path: "/repo/generated.ts", relativePath: "generated.ts", line: 8, column: 90, preview: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  const previous = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: vi.fn() });
  return () => {
    if (previous) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", previous);
    else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function props() {
  return {
    title: "References to token",
    symbol: "token",
    hostId: "host",
    locations: [first, second, remote],
    durationMs: 23,
    language: "en" as const,
    colorScheme: "dark" as const,
    fontSize: 13,
    tabSize: 2,
    onJump: vi.fn(),
    onClose: vi.fn(),
  };
}

describe("CodePeekReferencesView", () => {
  it("hydrates and groups references, reuses open buffers, and wraps keyboard and button selection", async () => {
    let resolveFile!: (value: { kind: "text"; content: string }) => void;
    const invoke = vi.fn(() => new Promise(resolve => { resolveFile = resolve; }));
    vi.stubGlobal("moshi", { invoke });
    const options = props();
    const getOpenContent = vi.fn((path: string) => path === buffer ? "let token = token;\r\nno token here" : null);
    const view = render(<CodePeekReferencesView {...options} getOpenContent={getOpenContent} />);

    const dialog = screen.getByRole("dialog", { name: options.title });
    expect(dialog).toHaveFocus();
    expect(within(dialog).getByText("- References (3)")).toBeVisible();
    expect(within(dialog).getByText("23ms")).toBeVisible();
    expect(invoke).toHaveBeenCalledExactlyOnceWith(ipcChannels.remoteFileRead, { hostId: "host", path: remote.path });
    expect(fake.create).toHaveBeenCalledWith(expect.any(HTMLElement), expect.objectContaining({
      readOnly: true, domReadOnly: true, theme: "test-dark",
    }));
    const initialRow = screen.getByRole("option", { selected: true });
    expect(initialRow).toHaveTextContent("let token = token;");
    expect(initialRow.querySelectorAll("mark")).toHaveLength(2);
    expect(fake.decorations.set).toHaveBeenLastCalledWith(expect.arrayContaining([
      expect.objectContaining({
        range: expect.objectContaining({ startLineNumber: 1, startColumn: 5, endColumn: 10 }),
        options: expect.objectContaining({ inlineClassName: "code-peek-ref__editor-token-active" }),
      }),
      expect.objectContaining({ options: expect.objectContaining({ isWholeLine: true }) }),
    ]));

    const group = screen.getByTitle("src/use.ts");
    fireEvent.click(group);
    expect(screen.getAllByRole("option")).toHaveLength(1);
    fireEvent.click(group);
    expect(screen.getAllByRole("option")).toHaveLength(3);
    fireEvent.keyDown(dialog, { key: "ArrowUp" });
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("L8:90");
    expect(screen.getByText("Loading preview…")).toBeVisible();
    expect(invoke).toHaveBeenCalledOnce();
    await act(async () => { resolveFile({ kind: "text", content: "generated(token);" }); });
    expect(screen.queryByText("Loading preview…")).toBeNull();
    expect(fake.createModel).toHaveBeenLastCalledWith("generated(token);", "typescript");
    expect(fake.editor.setPosition).toHaveBeenLastCalledWith({ lineNumber: 1, column: 18 });

    fireEvent.click(screen.getByRole("button", { name: "Next (↓)" }));
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("let token = token;");
    fireEvent.keyDown(dialog, { key: "ArrowDown" });
    const selected = screen.getByRole("option", { selected: true });
    expect(selected).toHaveTextContent("no token here");
    fireEvent.keyDown(dialog, { key: "Enter" });
    fireEvent.doubleClick(selected);
    fireEvent.click(screen.getByRole("button", { name: /Open in Editor/ }));
    expect(options.onJump.mock.calls).toEqual([[second], [second], [second]]);
    fireEvent.click(screen.getByRole("button", { name: "Previous (↑)" }));
    expect(screen.getByRole("option", { selected: true })).toHaveTextContent("let token = token;");

    fireEvent.keyDown(dialog, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Close (Esc)" }));
    expect(options.onClose).toHaveBeenCalledTimes(2);
    view.unmount();
    expect(fake.editor.dispose).toHaveBeenCalledOnce();
    expect(fake.disposeMouse).toHaveBeenCalledOnce();
    expect(fake.decorations.clear).toHaveBeenCalledOnce();
    for (const model of fake.createModel.mock.results) expect(model.value.dispose).toHaveBeenCalledOnce();
  });

  it("jumps from the preview on double-click and updates editor appearance and splitter sizes", () => {
    const options = { ...props(), locations: [{ ...first, kind: "definition" as const }], title: "定义 token" };
    const getOpenContent = () => "let token;";
    const view = render(<CodePeekReferencesView {...options} language="zh-CN" getOpenContent={getOpenContent} />);
    const dialog = screen.getByRole("dialog");
    expect(screen.getByText("- 定义 (1)")).toBeVisible();
    expect(screen.getByRole("button", { name: "下一处 (↓)" })).toBeDisabled();
    expect(screen.getByRole("option")).toHaveClass("code-peek-ref__row--flat");

    fake.mouse.listener?.({ event: { detail: 1 }, target: {} });
    expect(options.onJump).not.toHaveBeenCalled();
    fake.mouse.listener?.({ event: { detail: 2 }, target: { position: { lineNumber: 4, column: 7 } } });
    fake.mouse.listener?.({ event: { detail: 2 }, target: {} });
    expect(options.onJump.mock.calls).toEqual([[{ ...options.locations[0], line: 4, column: 7 }], [options.locations[0]]]);

    view.rerender(<CodePeekReferencesView {...options} language="zh-CN" getOpenContent={getOpenContent} colorScheme="light" fontSize={9} tabSize={4} />);
    expect(fake.setTheme).toHaveBeenLastCalledWith("test-light");
    expect(fake.editor.updateOptions).toHaveBeenLastCalledWith({ fontSize: 11, tabSize: 4 });

    Object.defineProperty(view.container, "clientHeight", { value: 600 });
    Object.defineProperty(dialog, "clientWidth", { value: 800 });
    const [top, sash] = screen.getAllByRole("separator");
    fireEvent.mouseDown(top, { clientY: 300 });
    fireEvent.mouseMove(window, { clientY: 0 });
    expect(dialog).toHaveStyle({ height: "432px" });
    fireEvent.mouseUp(window);
    fireEvent.mouseMove(window, { clientY: 900 });
    expect(dialog).toHaveStyle({ height: "432px" });

    const list = screen.getByRole("listbox");
    fireEvent.mouseDown(sash, { clientX: 480 });
    fireEvent.mouseMove(window, { clientX: 0 });
    expect(list).toHaveStyle({ width: "496px" });
    fireEvent.mouseMove(window, { clientX: 900 });
    expect(list).toHaveStyle({ width: "200px" });
    fireEvent.mouseUp(window);
    fireEvent.mouseMove(window, { clientX: 240 });
    expect(list).toHaveStyle({ width: "200px" });
  });

  it.each([
    { kind: "binary", message: "Binary file preview unavailable" },
    { kind: "unexpected", message: "Unable to read file preview" },
    { kind: "rejected", message: "Unable to read file preview" },
  ])("shows a useful fallback for a $kind response and allows jumping to the result", async ({ kind, message }) => {
    const invoke = vi.fn().mockImplementation(async () => {
      if (kind === "rejected") throw new Error("File inaccessible");
      return { kind };
    });
    vi.stubGlobal("moshi", { invoke });
    const options = { ...props(), symbol: "", locations: [{ ...remote, relativePath: "" }], durationMs: 0 };
    const view = render(<CodePeekReferencesView {...options} />);
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.getByRole("option")).toHaveTextContent("match (L8:90)");
    expect(fake.createModel).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByRole("option"));
    expect(options.onJump).toHaveBeenCalledExactlyOnceWith(options.locations[0]);

    view.rerender(<CodePeekReferencesView {...options} locations={[]} />);
    expect(screen.queryByRole("option")).toBeNull();
    expect(screen.getByText("- References (0)")).toBeVisible();
    expect(screen.getByRole("button", { name: "Previous (↑)" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter" });
    expect(options.onJump).toHaveBeenCalledOnce();
  });
});
