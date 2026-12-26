// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { useBotSidebarArrangement } from "./use-bot-sidebar-arrangement";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function ArrangementTools() {
  const arrangement = useBotSidebarArrangement({ bots: [], conversations: [], executions: [], replying: [], language: "en", onOpen() {} });
  return arrangement.tools(() => {});
}

it("clamps the options menu to the viewport and follows its trigger on scroll and resize", () => {
  vi.stubGlobal("innerWidth", 320);
  vi.stubGlobal("innerHeight", 240);
  const styles = ["./bot-sidebar.css", "../bot-workspace.css"].map((file) => readFileSync(new URL(file, import.meta.url), "utf8")).join("\n");
  const { container } = render(<><style>{styles}</style><ArrangementTools /></>);
  const trigger = screen.getByRole("button", { name: "Bot options" });
  const buttonRect = vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(40, 200, 24, 24));
  vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 160));

  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "Bot options" });
  expect(menu.parentElement).toBe(document.body);
  expect(menu).toHaveStyle({
    position: "fixed", left: "8px", top: "36px", zIndex: "1200", boxSizing: "border-box",
    maxWidth: "min(260px, calc(100vw - 16px))", maxHeight: "calc(100vh - 16px)", overflowY: "auto",
  });

  buttonRect.mockReturnValue(new DOMRect(296, 16, 24, 24));
  fireEvent.scroll(container);
  expect(menu).toHaveStyle({ left: "72px", top: "44px" });

  vi.stubGlobal("innerWidth", 280);
  vi.stubGlobal("innerHeight", 180);
  fireEvent.resize(window);
  expect(menu).toHaveStyle({ left: "32px", top: "8px" });
});

it("opens a tall options menu beside the toolbar when neither vertical side fits", () => {
  vi.stubGlobal("innerWidth", 820);
  vi.stubGlobal("innerHeight", 620);
  const { container } = render(<div className="bot-sidebar-tree__tools"><ArrangementTools /></div>);
  const trigger = screen.getByRole("button", { name: "Bot options" });
  vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLDivElement) {
    return this === container.firstElementChild ? new DOMRect(160, 189, 90, 24) : new DOMRect(0, 0, 230, 437);
  });
  vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(196, 189, 26, 24));
  fireEvent.click(trigger);
  expect(screen.getByRole("menu")).toHaveStyle({ left: "254px", top: "175px" });
});

it("keeps presses on the trigger and filter items inside the menu and restores focus on Escape", () => {
  render(<ArrangementTools />);
  const trigger = screen.getByRole("button", { name: "Bot options" });
  fireEvent.click(trigger);
  const menu = screen.getByRole("menu", { name: "Bot options" });
  const filter = within(menu).getByRole("menuitemcheckbox", { name: "Hide group chats" });
  fireEvent.mouseDown(trigger.parentElement!);
  fireEvent.mouseDown(filter);
  act(() => filter.focus());
  expect(filter).toHaveFocus();
  expect(menu).toBeInTheDocument();
  fireEvent.keyDown(filter, { key: "Escape" });
  expect(menu).not.toBeInTheDocument();
  expect(trigger).toHaveFocus();

  fireEvent.click(trigger);
  fireEvent.mouseDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  expect(trigger).toHaveAttribute("aria-expanded", "false");
});
