// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installMenuKeys } from "./menu-keys";

let uninstall = (): void => undefined;
beforeEach(() => {
  uninstall = installMenuKeys();
  // jsdom lays nothing out; treat every element as shown.
  HTMLElement.prototype.getClientRects = function () { return [{}] as unknown as DOMRectList; };
});
afterEach(() => {
  uninstall();
  cleanup();
});

function Menu({ open = true }: { open?: boolean }): React.JSX.Element {
  return (
    <>
      <input aria-label="文字" />
      <button type="button" aria-haspopup="menu" aria-expanded={open}>模型</button>
      {open ? (
        <div role="menu">
          <button type="button" role="menuitem">甲</button>
          <button type="button" role="menuitem" disabled>乙</button>
          <button type="button" role="menuitem">丙</button>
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
        <button type="button" role="menuitem">临时工作区</button>
        <input aria-label="路径" defaultValue="/home/me/repo" />
        <select aria-label="主机"><option>a</option><option>b</option></select>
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
