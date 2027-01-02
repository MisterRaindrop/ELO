// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CommandPalette, matchCommands, type PaletteCommand } from "./CommandPalette";

afterEach(cleanup);

const copy = { title: "命令", placeholder: "搜索", empty: "没有匹配的命令" };

function Harness({ commands }: { commands: PaletteCommand[] }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>打开</button>
      <CommandPalette open={open} commands={commands} copy={copy} onClose={() => setOpen(false)} />
    </>
  );
}

const commandsWith = (run: (id: string) => void): PaletteCommand[] => [
  { id: "a", label: "个人助手", detail: "Bot 对话", run: () => run("a") },
  { id: "b", label: "pxf", detail: "终端 · host-a", run: () => run("b") },
  { id: "c", label: "打开设置", run: () => run("c") },
];

describe("CommandPalette", () => {
  it("stops at the 60th match and never inspects more labels for a blank query", () => {
    const label = vi.fn(() => "match");
    const commands = Array.from({ length: 10000 }, (_, id) => ({ id: String(id), get label() { return label(); }, run: vi.fn() }));
    expect(matchCommands(commands, " ")).toHaveLength(60);
    expect(label).not.toHaveBeenCalled();
    expect(matchCommands(commands, "match")).toHaveLength(60);
    expect(label).toHaveBeenCalledTimes(60);
  });

  it("opens with the search focused, moves with the arrows (wrapping), runs on Enter and gives focus back", () => {
    const ran = vi.fn();
    render(<Harness commands={commandsWith(ran)} />);
    const opener = screen.getByRole("button", { name: "打开" });
    opener.focus();
    fireEvent.click(opener);

    const input = screen.getByRole("combobox");
    expect(input).toHaveFocus();
    const options = screen.getAllByRole("option");
    expect(options).toHaveLength(3);
    expect(options[0]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    expect(document.querySelector(".command-palette__highlight")).toHaveStyle({ transform: "translateY(200%)" });
    expect(input).toHaveAttribute("aria-activedescendant", screen.getAllByRole("option")[2].id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");

    fireEvent.keyDown(input, { key: "Enter" });
    expect(ran).toHaveBeenCalledWith("b");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(opener).toHaveFocus();
  });

  it("retains long labels, full paths and shortcuts together before and after filtering", () => {
    const label = "超长中文项目".repeat(30);
    const detail = "/src/" + "worktree/".repeat(80);
    render(<CommandPalette open copy={copy} onClose={vi.fn()} commands={[
      ...commandsWith(vi.fn()), { id: "long", label, detail, shortcut: "⌘N", run: vi.fn() },
    ]} />);
    expect(screen.getByTitle(label)).toHaveClass("command-palette__label");
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "超长中文" } });
    expect(screen.getByRole("option")).toContainElement(screen.getByTitle(detail));
    expect(screen.getByRole("option")).toHaveTextContent("⌘N");
  });

  it("filters as you type, on the label and the detail, and says when nothing matches", () => {
    render(<Harness commands={commandsWith(() => undefined)} />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    const input = screen.getByRole("combobox");

    fireEvent.change(input, { target: { value: "终端" } });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["pxf终端 · host-a"]);
    fireEvent.change(input, { target: { value: "zzz" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("没有匹配的命令")).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes on Escape and on a click outside without running anything; reopening starts fresh", () => {
    const ran = vi.fn();
    render(<Harness commands={commandsWith(ran)} />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "设置" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    expect(screen.getByRole("combobox")).toHaveValue("");
    fireEvent.mouseDown(document.querySelector(".command-palette-backdrop")!);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(ran).not.toHaveBeenCalled();
  });

  it("runs a row on click and follows the pointer", () => {
    const ran = vi.fn();
    render(<Harness commands={commandsWith(ran)} />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    fireEvent.mouseMove(screen.getAllByRole("option")[2]);
    expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getAllByRole("option")[0]);
    expect(ran).toHaveBeenCalledWith("a");
  });

  it("gives focus back when closed from outside, as ⌘K pressed again does", () => {
    const commands = commandsWith(() => undefined);
    const view = render(<><button type="button">终端</button><CommandPalette open={false} commands={commands} copy={copy} onClose={() => undefined} /></>);
    const terminal = screen.getByRole("button", { name: "终端" });
    terminal.focus();
    view.rerender(<><button type="button">终端</button><CommandPalette open commands={commands} copy={copy} onClose={() => undefined} /></>);
    expect(screen.getByRole("combobox")).toHaveFocus();
    view.rerender(<><button type="button">终端</button><CommandPalette open={false} commands={commands} copy={copy} onClose={() => undefined} /></>);
    expect(terminal).toHaveFocus();
  });

  it("does not scroll back to the highlight on an unrelated command snapshot", () => {
    const original = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollIntoView");
    const scroll = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scroll });
    try {
      const commands = commandsWith(() => undefined);
      const view = render(<CommandPalette open commands={commands} copy={copy} onClose={() => undefined} />);
      const initialScrolls = scroll.mock.calls.length;
      view.rerender(<CommandPalette open commands={commands.map((command) => ({ ...command }))} copy={copy} onClose={() => undefined} />);
      expect(scroll).toHaveBeenCalledTimes(initialScrolls);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
      expect(scroll).toHaveBeenCalledTimes(initialScrolls + 1);
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, "scrollIntoView", original);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
    }
  });

  it("keeps the highlight on the same command when the list changes underneath", () => {
    const ran = vi.fn();
    const commands = commandsWith(ran);
    const view = render(<CommandPalette open commands={commands} copy={copy} onClose={() => undefined} />);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveTextContent("pxf");

    // A host poll adds a session above it.
    view.rerender(<CommandPalette open commands={[{ id: "new", label: "新会话", run: () => ran("new") }, ...commands]} copy={copy} onClose={() => undefined} />);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(ran).toHaveBeenCalledWith("b");
  });

  it("keeps showing its list while it leaves, even when the app empties the commands on close", () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query }));
    const commands = commandsWith(() => undefined);
    function Emptying(): React.JSX.Element {
      const [open, setOpen] = useState(true);
      // As App does: no commands are built while the palette is closed.
      return <CommandPalette open={open} commands={open ? commands : []} copy={copy} onClose={() => setOpen(false)} />;
    }
    render(<Emptying />);
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
    expect(document.querySelector("[data-presence='closing']")).not.toBeNull();
    expect(screen.queryByText("没有匹配的命令")).toBeNull();
    expect(screen.getAllByRole("option")).toHaveLength(3);
    vi.unstubAllGlobals();
  });

  it("matches every word, ignoring case", () => {
    const commands = commandsWith(() => undefined);
    expect(matchCommands(commands, "PXF host-a").map((command) => command.id)).toEqual(["b"]);
    expect(matchCommands(commands, "pxf 229")).toEqual([]);
    expect(matchCommands(commands, "  ")).toHaveLength(3);
  });

  it("matches by English command id and Chinese pinyin initials via command registry (M22)", () => {
    const commands: PaletteCommand[] = [
      { id: "settings", label: "打开设置", shortcut: "⌘,", run: vi.fn() },
      { id: "set.appearance", label: "设置 · 外观", run: vi.fn() },
      { id: "view:board", label: "工作区看板", shortcut: "⇧⌘B", run: vi.fn() },
      { id: "custom.note", label: "笔记", find: "bj", run: vi.fn() },
    ];
    expect(matchCommands(commands, "settings")[0].id).toBe("settings");
    expect(matchCommands(commands, "set.appearance").map((c) => c.id)).toEqual(["set.appearance"]);
    expect(matchCommands(commands, "sz").map((c) => c.id)).toEqual(["settings"]);
    expect(matchCommands(commands, "wg").map((c) => c.id)).toEqual(["set.appearance"]);
    expect(matchCommands(commands, "gzqkb").map((c) => c.id)).toEqual(["view:board"]);
    expect(matchCommands(commands, "bj").map((c) => c.id)).toEqual(["custom.note"]);
  });

  it("promotes up to 5 recent commands on reopen when query is empty (M22)", () => {
    const ran = vi.fn();
    const commands: PaletteCommand[] = Array.from({ length: 7 }, (_, i) => ({
      id: `cmd-${i + 1}`,
      label: `命令 ${i + 1}`,
      run: () => ran(`cmd-${i + 1}`),
    }));
    render(<Harness commands={commands} />);
    const open = () => fireEvent.click(screen.getByRole("button", { name: "打开" }));
    for (const index of [5, 3, 6, 1, 4, 2]) {
      open();
      fireEvent.click(screen.getByRole("option", { name: `命令 ${index}` }));
    }
    open();
    const ids = screen.getAllByRole("option").map((option) => option.textContent);
    // Latest 5 unique recents first (cmd-2, cmd-4, cmd-1, cmd-6, cmd-3), oldest cmd-5 dropped back to list order.
    expect(ids.slice(0, 5)).toEqual(["命令 2", "命令 4", "命令 1", "命令 6", "命令 3"]);
  });

  it("guards Enter and Escape during IME composition (F22) and opens with 0ms instant transition via keyboard (F11)", () => {
    const ran = vi.fn();
    render(<Harness commands={commandsWith(ran)} />);
    fireEvent.click(screen.getByRole("button", { name: "打开" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("data-instant", "");
    const input = screen.getByRole("combobox");

    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(input, { key: "Escape", isComposing: true });
    fireEvent.keyDown(input, { key: "Escape", keyCode: 229 });
    expect(ran).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
