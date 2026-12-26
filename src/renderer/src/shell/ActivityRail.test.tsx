// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActivityRail, type ActivityRailProps } from "./ActivityRail";

function railProps(overrides: Partial<ActivityRailProps> = {}): ActivityRailProps {
  return {
    language: "zh-CN",
    homeActive: false,
    boardOpen: false,
    searchActive: false,
    autopilotActive: false,
    autopilotBadge: 0,
    pluginItems: [],
    sidebarVisible: true,
    onSelectHome: vi.fn(),
    onToggleBoard: vi.fn(),
    onOpenSearch: vi.fn(),
    onOpenAutomation: vi.fn(),
    onOpenPhone: vi.fn(),
    onOpenAutopilot: vi.fn(),
    onOpenSettings: vi.fn(),
    onOpenCommandPalette: vi.fn(),
    ...overrides,
  };
}

function openHelp(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: "帮助" }));
  return screen.getByRole("menu", { name: "帮助" });
}

function openShortcuts(menu: HTMLElement): HTMLElement {
  fireEvent.click(within(menu).getByRole("menuitem", { name: "快捷键" }));
  return screen.getByRole("dialog", { name: "快捷键" });
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("ActivityRail", () => {
  it("renders the primary and footer buttons, preserving active states, tooltips, and the settings hook", () => {
    const props = railProps({ homeActive: true, boardOpen: true, searchActive: true, autopilotActive: true });
    const { rerender } = render(<ActivityRail {...props} />);
    const nav = screen.getByRole("navigation", { name: "主导航" });
    const buttons = within(nav).getAllByRole("button");
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([
      "主页", "工作区看板", "对话搜索", "自动化", "手机端", "Autopilot", "设置", "帮助",
    ]);
    for (const button of buttons) expect(button).toHaveAttribute("title");

    const home = within(nav).getByRole("button", { name: "主页" });
    const board = within(nav).getByRole("button", { name: "工作区看板" });
    const search = within(nav).getByRole("button", { name: "对话搜索" });
    const autopilot = within(nav).getByRole("button", { name: "Autopilot" });
    const settings = within(nav).getByRole("button", { name: "设置" });
    expect(home).toHaveAttribute("aria-current", "page");
    expect(board).toHaveAttribute("aria-pressed", "true");
    expect(board).toHaveAttribute("title", "工作区看板 ⇧⌘B");
    expect(search).toHaveAttribute("aria-current", "page");
    expect(search).toHaveAttribute("title", "对话搜索 ⇧⌘F");
    expect(autopilot).toHaveAttribute("aria-current", "page");
    expect(settings).toHaveAttribute("data-sidebar-settings", "");
    expect(settings).toHaveAttribute("title", "设置");
    expect(within(nav).queryByRole("separator")).toBeNull();

    rerender(<ActivityRail {...props} homeActive={false} boardOpen={false} searchActive={false} autopilotActive={false} />);
    expect(board).toHaveAttribute("aria-pressed", "false");
    for (const button of [home, search, autopilot]) expect(button).not.toHaveAttribute("aria-current");
  });

  it("shows the full accessible badge counts and limits the visible count to 99+", () => {
    const props = railProps({
      autopilotBadge: 100,
      pluginItems: [
        { id: "knowledge", title: "知识库", badge: 7, active: true, onOpen: vi.fn() },
        { id: "charts", title: "图表", badge: 127, icon: "chart", active: false, onOpen: vi.fn() },
        { id: "archive", title: "归档", badge: 0, active: false, onOpen: vi.fn() },
      ],
    });
    const { rerender } = render(<ActivityRail {...props} />);
    expect(screen.getByRole("separator")).toHaveClass("activity-rail__divider");

    const autopilot = screen.getByRole("button", { name: "Autopilot（100）" });
    const knowledge = screen.getByRole("button", { name: "知识库（7）" });
    const charts = screen.getByRole("button", { name: "图表（127）" });
    const archive = screen.getByRole("button", { name: "归档" });
    expect(within(autopilot).getByText("99+")).toHaveAttribute("aria-hidden", "true");
    expect(within(knowledge).getByText("7")).toBeInTheDocument();
    expect(within(charts).getByText("99+")).toBeInTheDocument();
    expect(knowledge).toHaveAttribute("aria-current", "page");
    expect(charts).not.toHaveAttribute("aria-current");
    expect(archive).not.toHaveTextContent(/\d/);

    rerender(<ActivityRail {...props} autopilotBadge={99} />);
    expect(within(screen.getByRole("button", { name: "Autopilot（99）" })).getByText("99")).toBeInTheDocument();
  });

  it("calls every navigation callback and opens the command palette from the help menu", () => {
    const onOpenPlugin = vi.fn();
    const props = railProps({ pluginItems: [{ id: "knowledge", title: "知识库", badge: 0, active: false, onOpen: onOpenPlugin }] });
    render(<ActivityRail {...props} />);

    const actions = [
      ["主页", props.onSelectHome],
      ["工作区看板", props.onToggleBoard],
      ["对话搜索", props.onOpenSearch],
      ["自动化", props.onOpenAutomation],
      ["手机端", props.onOpenPhone],
      ["Autopilot", props.onOpenAutopilot],
      ["设置", props.onOpenSettings],
      ["知识库", onOpenPlugin],
    ] as const;
    for (const [name] of actions) fireEvent.click(screen.getByRole("button", { name }));
    for (const [, callback] of actions) expect(callback).toHaveBeenCalledExactlyOnceWith();

    const menu = openHelp();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "命令面板 ⌘K" }));
    expect(props.onOpenCommandPalette).toHaveBeenCalledExactlyOnceWith();
    expect(menu).not.toBeInTheDocument();
  });

  it("keeps the help menu and shortcut dialog in the body and moves keyboard focus between them", () => {
    const { container } = render(<ActivityRail {...railProps()} />);
    const trigger = screen.getByRole("button", { name: "帮助" });
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    const menu = openHelp();
    const shortcutsItem = within(menu).getByRole("menuitem", { name: "快捷键" });
    const paletteItem = within(menu).getByRole("menuitem", { name: "命令面板 ⌘K" });
    expect(menu.parentElement?.parentElement).toBe(document.body);
    expect(container).not.toContainElement(menu);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(trigger).toHaveAttribute("aria-controls", menu.id);
    expect(shortcutsItem).toHaveFocus();
    fireEvent.keyDown(shortcutsItem, { key: "ArrowDown" });
    expect(paletteItem).toHaveFocus();
    fireEvent.keyDown(paletteItem, { key: "ArrowDown" });
    expect(shortcutsItem).toHaveFocus();

    const dialog = openShortcuts(menu);
    expect(menu).not.toBeInTheDocument();
    expect(dialog.parentElement?.parentElement).toBe(document.body);
    expect(dialog).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-controls", dialog.id);
    expect(within(dialog).getByText("向右分屏")).toBeInTheDocument();
    expect(dialog.querySelectorAll("dl > div")).toHaveLength(10);
    expect(within(dialog).getByText("⌥⌘R")).toBeInTheDocument();
  });

  it.each(["menu", "dialog"] as const)("removes the %s immediately when the sidebar hides with animations enabled", (role) => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    vi.useFakeTimers();
    const props = railProps();
    const { rerender } = render(<ActivityRail {...props} />);
    const menu = openHelp();
    const overlay = role === "menu" ? menu : openShortcuts(menu);

    rerender(<ActivityRail {...props} sidebarVisible={false} />);
    expect(overlay).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "帮助" })).toHaveAttribute("aria-expanded", "false");
    rerender(<ActivityRail {...props} />);
    expect(screen.queryByRole(role)).toBeNull();
    expect(openHelp()).toBeInTheDocument();
  });

  it("removes a closing portal immediately when the sidebar hides during its exit animation", () => {
    vi.stubGlobal("matchMedia", vi.fn(() => ({ matches: false })));
    vi.useFakeTimers();
    const props = railProps();
    const { rerender } = render(<ActivityRail {...props} />);
    const menu = openHelp();
    fireEvent.pointerDown(document.body);
    expect(menu.parentElement).toHaveAttribute("data-presence", "closing");

    rerender(<ActivityRail {...props} sidebarVisible={false} />);
    expect(menu).not.toBeInTheDocument();
  });

  it.each(["menu", "dialog"] as const)("dismisses the %s on Escape, outside clicks, window blur, and trigger toggle", (role) => {
    render(<ActivityRail {...railProps()} />);
    const trigger = screen.getByRole("button", { name: "帮助" });
    const openOverlay = (): HTMLElement => {
      const menu = openHelp();
      return role === "menu" ? menu : openShortcuts(menu);
    };

    const keyboardOverlay = openOverlay();
    fireEvent.pointerDown(keyboardOverlay);
    expect(keyboardOverlay).toBeInTheDocument();
    expect(fireEvent.keyDown(document.activeElement!, { key: "Escape" })).toBe(false);
    expect(keyboardOverlay).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    const outsideOverlay = openOverlay();
    fireEvent.pointerDown(screen.getByRole("button", { name: "设置" }));
    expect(outsideOverlay).not.toBeInTheDocument();

    const blurredOverlay = openOverlay();
    fireEvent.blur(window);
    expect(blurredOverlay).not.toBeInTheDocument();

    const toggledOverlay = openOverlay();
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    expect(toggledOverlay).not.toBeInTheDocument();
  });

  it("anchors the popover above Help, clamps it within the window, and updates on resize", () => {
    render(<ActivityRail {...railProps()} />);
    const trigger = screen.getByRole("button", { name: "帮助" });
    const rect = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(5, 380, 34, 34));
    const menu = openHelp();
    expect(menu).toHaveStyle({ left: "8px", bottom: `${window.innerHeight - 374}px`, width: "230px" });
    const dialog = openShortcuts(menu);
    rect.mockReturnValue(new DOMRect(window.innerWidth - 50, 300, 34, 34));
    fireEvent(window, new Event("resize"));
    expect(dialog).toHaveStyle({ left: `${window.innerWidth - 308}px`, bottom: `${window.innerHeight - 294}px`, width: "300px", maxHeight: "286px" });
  });

  it("updates rail labels, badge names, and the open shortcuts dialog when the language changes", () => {
    const props = railProps({ autopilotBadge: 3 });
    const { rerender } = render(<ActivityRail {...props} />);
    const dialog = openShortcuts(openHelp());
    expect(within(dialog).getByText("在分格间移动")).toBeInTheDocument();

    rerender(<ActivityRail {...props} language="en" />);
    const nav = screen.getByRole("navigation", { name: "Primary navigation" });
    expect(within(nav).getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "Home", "Workspace board", "Session search", "Automation", "Phone", "Autopilot (3)", "Settings", "Help",
    ]);
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBe(dialog);
    expect(within(dialog).getByText("Move between panes")).toBeInTheDocument();
    expect(within(dialog).getByText("Split right")).toBeInTheDocument();
    expect(within(dialog).getByText("Runtime center")).toBeInTheDocument();

    const trigger = within(nav).getByRole("button", { name: "Help" });
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Help" });
    expect(within(menu).getByRole("menuitem", { name: "Keyboard shortcuts" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Command palette ⌘K" })).toBeInTheDocument();
  });
});
