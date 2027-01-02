// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFocusScope } from "./focus-scope";
import { installMenuKeys } from "./menu-keys";

let uninstall = (): void => undefined;
beforeEach(() => {
  uninstall = installMenuKeys();
  // jsdom lays nothing out; treat every element as shown.
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
});
afterEach(() => {
  uninstall();
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function Menu({ open = true }: { open?: boolean }): React.JSX.Element {
  return (
    <>
      <input aria-label="文字" />
      <button type="button" aria-haspopup="menu" aria-expanded={open}>
        模型
      </button>
      {open ? (
        <div role="menu">
          <button type="button" role="menuitem">
            甲
          </button>
          <button type="button" role="menuitem" disabled>
            乙
          </button>
          <button type="button" role="menuitem">
            丙
          </button>
        </div>
      ) : null}
    </>
  );
}

describe("menu keys", () => {
  it("moves from the opener into the menu and between items, skipping disabled ones and wrapping", () => {
    render(<Menu />);
    screen.getByRole("button", { name: "模型" }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "甲" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "丙" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitem", { name: "甲" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(screen.getByRole("menuitem", { name: "丙" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(screen.getByRole("menuitem", { name: "甲" })).toHaveFocus();
  });

  it("leaves arrows alone in a text field and when no menu is open", () => {
    const view = render(<Menu />);
    const field = screen.getByRole("textbox", { name: "文字" });
    field.focus();
    expect(fireEvent.keyDown(field, { key: "ArrowDown" })).toBe(true);
    expect(field).toHaveFocus();

    view.rerender(<Menu open={false} />);
    const opener = screen.getByRole("button", { name: "模型" });
    opener.focus();
    expect(fireEvent.keyDown(opener, { key: "ArrowDown" })).toBe(true);
    expect(opener).toHaveFocus();
  });
  it("leaves the keys to a text field or select that sits inside the menu", () => {
    render(
      <div role="menu">
        <button type="button" role="menuitem">
          临时工作区
        </button>
        <input aria-label="路径" defaultValue="/home/me/repo" />
        <select aria-label="主机">
          <option>a</option>
          <option>b</option>
        </select>
      </div>,
    );
    for (const name of ["路径", "主机"]) {
      const field = screen.getByLabelText(name);
      field.focus();
      for (const key of ["Home", "End", "ArrowDown", "ArrowUp"]) {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        field.dispatchEvent(event);
        expect(event.defaultPrevented).toBe(false);
        expect(field).toHaveFocus();
      }
    }
  });
});

function PortalMenu() {
  const [open, setOpen] = useState(false);
  const [sub, setSub] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const child = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const parent = useRef<HTMLButtonElement>(null);
  useFocusScope(root, {
    kind: "menu",
    enabled: open,
    returnFocus: trigger,
    initialFocus: "first",
    onEscape: () => setOpen(false),
  });
  useFocusScope(child, {
    kind: "submenu",
    enabled: sub,
    returnFocus: parent,
    initialFocus: "first",
    onEscape: () => setSub(false),
  });
  return (
    <>
      <button
        type="button"
        ref={trigger}
        aria-haspopup="menu"
        aria-controls="main"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        Actions
      </button>
      {open && (
        <div role="menu" id="main" ref={root}>
          <button
            type="button"
            role="menuitem"
            ref={parent}
            aria-haspopup="menu"
            aria-expanded={sub}
            onClick={() => setSub(true)}
          >
            Sort
          </button>
        </div>
      )}
      {sub &&
        createPortal(
          <div role="menu" ref={child}>
            <button type="button" role="menuitemradio">
              Recent
            </button>
          </div>,
          document.body,
        )}
    </>
  );
}

const press = (key: string, options: KeyboardEventInit = {}) =>
  fireEvent.keyDown(document.activeElement!, { key, ...options });

describe("menu keyboard layers", () => {
  it("skips separators, headings, disabled and hidden rows, while including check and radio options", () => {
    render(
      <div role="menu" tabIndex={-1}>
        <div role="heading" aria-level={2}>
          Header
        </div>
        <button type="button" role="menuitemradio">
          First
        </button>
        <hr role="separator" />
        <button type="button" role="menuitem" aria-disabled="true">
          Disabled
        </button>
        <button type="button" role="menuitem" hidden>
          Hidden
        </button>
        <div aria-hidden="true">
          <button type="button" role="menuitem">
            Leaving
          </button>
        </div>
        <button type="button" role="menuitemcheckbox">
          Last
        </button>
      </div>,
    );
    screen.getByRole("menu").focus();
    press("ArrowUp");
    expect(screen.getByText("Last")).toHaveFocus();
    press("ArrowDown");
    expect(screen.getByText("First")).toHaveFocus();
    press("ArrowDown");
    expect(screen.getByText("Last")).toHaveFocus();
    press("Home");
    expect(screen.getByText("First")).toHaveFocus();
    press("End");
    expect(screen.getByText("Last")).toHaveFocus();
  });

  it("activates the focused row exactly once and respects composition, repeats, modifiers and cancellation", () => {
    const clicked = vi.fn();
    render(
      <div role="menu">
        <button type="button" role="menuitem" onClick={clicked}>
          Copy
        </button>
        <button type="button" role="menuitem" onKeyDown={(event) => event.preventDefault()} onClick={clicked}>
          Handled
        </button>
      </div>,
    );
    screen.getByText("Copy").focus();
    expect(press("Enter")).toBe(false);
    expect(press(" ")).toBe(false);
    press(" ", { repeat: true });
    expect(press("Enter", { isComposing: true })).toBe(true);
    expect(press("Enter", { keyCode: 229 })).toBe(true);
    expect(press("Enter", { metaKey: true })).toBe(true);
    expect(press("ArrowRight")).toBe(true);
    screen.getByText("Handled").focus();
    press("Enter");
    expect(clicked).toHaveBeenCalledTimes(2);
  });

  it("buffers a prefix for less than 500ms and matches accessible labels, ids and initials", () => {
    vi.useFakeTimers();
    render(
      <div role="menu" tabIndex={-1}>
        <button type="button" role="menuitem">
          Copy
        </button>
        <button type="button" role="menuitem" aria-label="Close">
          ×
        </button>
        <button type="button" role="menuitem">
          List
        </button>
        <button type="button" role="menuitem" data-command-id="chat.pin" data-find="gd">
          固定
        </button>
      </div>,
    );
    screen.getByRole("menu").focus();
    press("C");
    expect(screen.getByText("Copy")).toHaveFocus();
    vi.advanceTimersByTime(499);
    press("l");
    expect(screen.getByText("×")).toHaveFocus();
    press("Home");
    press("c");
    vi.advanceTimersByTime(500);
    press("l");
    expect(screen.getByText("List")).toHaveFocus();
    press("p");
    expect(screen.getByText("固定")).toHaveFocus();
    press("Home");
    press("g");
    expect(screen.getByText("固定")).toHaveFocus();
  });

  it("dispatches submenu hooks, closes only the top layer on Escape, and closes the stack on Tab", () => {
    uninstall();
    const hooks = { onOpenSubmenu: vi.fn(), onCloseSubmenu: vi.fn(), onClose: vi.fn(), onCloseAll: vi.fn() };
    uninstall = installMenuKeys(hooks);
    render(
      <>
        <button type="button" aria-expanded="true" aria-controls="root" aria-haspopup="menu">
          More
        </button>
        <div role="menu" id="root">
          <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded="true" aria-controls="child">
            Group
          </button>
        </div>
        <div role="menu" id="child">
          <button type="button" role="menuitem">
            Project
          </button>
        </div>
      </>,
    );
    const owner = screen.getByText("Group");
    const child = screen.getByText("Project");
    owner.focus();
    press("ArrowRight");
    expect(hooks.onOpenSubmenu).toHaveBeenCalledWith(owner, owner.parentElement);
    child.focus();
    press("ArrowLeft");
    expect(owner).toHaveFocus();
    child.focus();
    press("Escape");
    expect(hooks.onCloseSubmenu).toHaveBeenCalledTimes(2);
    expect(hooks.onClose).not.toHaveBeenCalled();
    expect(owner).toHaveFocus();
    press("Escape");
    expect(hooks.onClose).toHaveBeenCalledOnce();
    expect(screen.getByText("More")).toHaveFocus();
    child.focus();
    press("Tab", { shiftKey: true });
    expect(hooks.onCloseAll).toHaveBeenCalledWith(child.parentElement);
  });

  it("lets the registered focus stack handle Escape and closes both portal levels on Tab", async () => {
    render(<PortalMenu />);
    const trigger = screen.getByText("Actions");
    trigger.focus();
    fireEvent.click(trigger);
    press("ArrowRight");
    expect(screen.getByText("Recent")).toHaveFocus();
    press("Escape", { isComposing: true });
    expect(screen.getByText("Recent")).toHaveFocus();
    press("Escape");
    expect(screen.getByText("Sort")).toHaveFocus();
    press("ArrowRight");
    expect(screen.getByText("Recent")).toHaveFocus();
    press("ArrowLeft");
    expect(screen.getByText("Sort")).toHaveFocus();
    press("ArrowRight");
    press("Tab");
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });
});

it("supports plain linked triggers without a focus scope, including checked options and Tab", async () => {
  function PlainMenu() {
    const [open, setOpen] = useState(true);
    const [child, setChild] = useState(false);
    return (
      <>
        <button
          type="button"
          aria-controls="plain"
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          More
        </button>
        {open && (
          <div role="menu" id="plain">
            <button
              type="button"
              role="menuitem"
              aria-haspopup="menu"
              aria-expanded={child}
              aria-controls="sort"
              onClick={() => setChild(!child)}
            >
              Order
            </button>
          </div>
        )}
        {child && (
          <div role="menu" id="sort">
            <button type="button" role="menuitemradio" aria-checked="false">
              Name
            </button>
            <button type="button" role="menuitemradio" aria-checked="true">
              Manual
            </button>
          </div>
        )}
      </>
    );
  }
  render(<PlainMenu />);
  const more = screen.getByText("More");
  more.focus();
  press("ArrowDown");
  expect(screen.getByText("Order")).toHaveFocus();
  expect(press("ArrowLeft")).toBe(true);
  press("ArrowRight");
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByText("Manual")).toHaveFocus();
  press("Escape");
  expect(screen.queryByText("Manual")).toBeNull();
  expect(screen.getByText("Order")).toHaveFocus();
  press("Tab");
  expect(more).toHaveFocus();
  expect(screen.queryByRole("menu")).toBeNull();
});
