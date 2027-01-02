// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalContextMenu } from "./TerminalContextMenu";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function renderMenu(overrides: Partial<Parameters<typeof TerminalContextMenu>[0]> = {}) {
  const props = {
    x: 100,
    y: 150,
    language: "en" as const,
    selectionText: "",
    canSplitRight: false,
    canSplitDown: false,
    onAction: vi.fn(),
    onDismiss: vi.fn(),
    ...overrides,
  };
  return { ...render(<TerminalContextMenu {...props} />), props };
}

describe("TerminalContextMenu", () => {
  it("portals to the window with icons, shortcuts, 3-zone order, and hides unavailable Copy (M6/M8)", () => {
    const { container } = renderMenu();
    const menu = screen.getByRole("menu", { name: "Terminal menu" });
    expect(menu.parentElement).toBe(document.body);
    expect(menu).toHaveClass("terminal-context-menu", "uk-menu");
    expect(container).toBeEmptyDOMElement();
    expect(menu).toHaveStyle({ left: "100px", top: "150px" });
    expect(screen.queryByRole("menuitem", { name: "Copy" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("menuitem").map((el) => el.getAttribute("aria-label"))).toEqual([
      "Paste",
      "Select All",
      "Find…",
      "Clear Buffer",
    ]);
    expect(menu.querySelectorAll("svg[width='14'][height='14']")).toHaveLength(4);
    expect(screen.getByText("⌘V").tagName).toBe("KBD");
    expect(screen.getAllByRole("separator")).toHaveLength(2);
  });

  it("shows Copy when text is selected (Z6/M8)", () => {
    renderMenu({ selectionText: "hello" });
    expect(screen.getByRole("menuitem", { name: "Copy" })).toBeEnabled();
  });

  it("flips and clamps the measured menu within the 5px viewport edge margin (M17)", () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: 244, height: 300 } as DOMRect);
    renderMenu({ x: window.innerWidth - 1, y: window.innerHeight - 1 });
    expect(screen.getByRole("menu")).toHaveStyle({
      left: `${window.innerWidth - 249}px`,
      top: `${window.innerHeight - 305}px`,
    });
  });

  it("keeps negative coordinates inside the 5px viewport margin (M17)", () => {
    renderMenu({ x: -100, y: -100 });
    expect(screen.getByRole("menu")).toHaveStyle({ left: "5px", top: "5px" });
  });

  it("uses concise Chinese labels (M11) and shows only the supplied split actions", () => {
    renderMenu({ language: "zh-CN", canSplitDown: true });
    expect(screen.getByRole("menuitem", { name: "向下分屏" })).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: "向右分屏" })).not.toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "查找" })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: "清屏" })).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: "复制" })).not.toBeInTheDocument();
  });

  it("cycles enabled items with arrow keys, Home/End, and dispatches the chosen action (M15)", () => {
    const { props } = renderMenu();
    expect(screen.getByRole("menuitem", { name: "Paste" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(screen.getByRole("menuitem", { name: "Clear Buffer" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Paste" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(screen.getByRole("menuitem", { name: "Clear Buffer" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "Paste" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "Select All" })).toHaveFocus();
    fireEvent.click(document.activeElement!);
    expect(props.onAction).toHaveBeenCalledWith("selectAll");
  });

  it.each(["pointerdown", "mousedown"])("dismisses on outside %s but keeps inside presses (M18)", (eventType) => {
    const { props } = renderMenu();
    fireEvent(screen.getByRole("menuitem", { name: "Paste" }), new MouseEvent(eventType, { bubbles: true }));
    expect(props.onDismiss).not.toHaveBeenCalled();
    fireEvent(document.body, new MouseEvent(eventType, { bubbles: true }));
    expect(props.onDismiss).toHaveBeenCalledWith(false);
  });

  it("swallows outside click without triggering underlying elements (M18)", () => {
    const underlying = vi.fn();
    const { props } = renderMenu();
    const button = document.createElement("button");
    button.addEventListener("click", underlying);
    document.body.appendChild(button);
    try {
      fireEvent.pointerDown(button, { button: 0 });
      fireEvent.click(button);
      expect(props.onDismiss).toHaveBeenCalledWith(false);
      expect(underlying).not.toHaveBeenCalled();
    } finally {
      button.remove();
    }
  });

  it("dismisses on Escape and Tab with terminal focus restoration", () => {
    const { props } = renderMenu();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(props.onDismiss).toHaveBeenCalledWith(true);
    fireEvent.keyDown(document.activeElement!, { key: "Tab" });
    expect(props.onDismiss).toHaveBeenLastCalledWith(true);
  });

  it.each(["blur", "resize"])("dismisses on window %s without stealing focus", (eventType) => {
    const { props } = renderMenu();
    fireEvent(window, new Event(eventType));
    expect(props.onDismiss).toHaveBeenCalledWith(false);
  });

  it.each([
    [" https://example.com/path?q=x ", "Open Link"],
    ["http://localhost:3000", "Open Link"],
    ["https://example.com/very/long/\n  wrapped/path?q=1", "Open Link"],
    ["https://example.com some words", "Search Web for Selection"],
    ["https://", "Search Web for Selection"],
    ["javascript:alert(1)", "Search Web for Selection"],
    ["regular text", "Search Web for Selection"],
  ])("chooses the selection action for %s within 3 zones", (selectionText, label) => {
    renderMenu({ selectionText });
    expect(screen.getByRole("menuitem", { name: label })).toBeEnabled();
    expect(screen.getAllByRole("separator")).toHaveLength(2);
  });

  it("offers Open Link and Copy Link for a hovered link while hiding unavailable Copy", () => {
    const { props } = renderMenu({
      language: "zh-CN",
      hoveredLink: { kind: "url", copyText: "https://example.com/osc8" },
    });
    expect(screen.queryByRole("menuitem", { name: "复制" })).not.toBeInTheDocument();
    const openLink = screen.getByRole("menuitem", { name: "打开链接" });
    const copyLink = screen.getByRole("menuitem", { name: "复制链接" });
    expect(openLink).toBeEnabled();
    expect(copyLink).toBeEnabled();
    expect(screen.queryByRole("menuitem", { name: "搜索" })).not.toBeInTheDocument();
    fireEvent.click(copyLink);
    expect(props.onAction).toHaveBeenCalledWith("copyLink");
    fireEvent.click(openLink);
    expect(props.onAction).toHaveBeenCalledWith("openLink");
  });

  it("shows hovered link actions alongside web search when selecting a non-URL label over a hovered link", () => {
    renderMenu({
      selectionText: "Click here",
      hoveredLink: { kind: "file", copyText: "file:///repo/src/a.ts:12" },
    });
    expect(screen.getByRole("menuitem", { name: "Open Link" })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: "Copy Link Address" })).toBeEnabled();
    expect(screen.getByRole("menuitem", { name: "Search Web for Selection" })).toBeEnabled();
  });

  it("removes its global listeners on unmount", () => {
    const { props, unmount } = renderMenu();
    unmount();
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.blur(window);
    fireEvent.resize(window);
    expect(props.onDismiss).not.toHaveBeenCalled();
  });
});
