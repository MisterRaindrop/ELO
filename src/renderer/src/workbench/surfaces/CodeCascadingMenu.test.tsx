// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CodeCascadingMenu, positionCodeMenu } from "./CodeCascadingMenu";

afterEach(() => { cleanup(); document.body.innerHTML = ""; });
describe("Code Git cascading menu", () => {
  it("flips children left/up and keeps main/popout menus inside the viewport", () => {
    expect(positionCodeMenu({ left: 650, right: 850, top: 650, bottom: 675 }, { width: 220, height: 180 }, { width: 900, height: 720 }, true)).toEqual({ left: 432, top: 534 });
    expect(positionCodeMenu({ left: 5, right: 29, top: 10, bottom: 35 }, { width: 240, height: 400 }, { width: 540, height: 460 })).toEqual({ left: 6, top: 39 });
  });
  it("portals submenus outside a clipped sidebar and dispatches only the selected leaf", () => {
    const anchor = document.createElement("button");
    const sidebar = document.createElement("aside"); sidebar.style.overflow = "hidden"; sidebar.append(anchor); document.body.append(sidebar);
    const select = vi.fn(); const close = vi.fn();
    render(<CodeCascadingMenu anchor={anchor} onClose={close} items={[{ label: "查看和排序", children: [{ label: "以树形式查看", checked: true, action: select }, null, { label: "按路径排序", checked: false }] }, null, { label: "Pull", disabled: true }]} />, { container: sidebar });
    expect(screen.getByRole("menu").parentElement?.parentElement).toBe(document.body);
    fireEvent.mouseEnter(screen.getByRole("menuitem", { name: "查看和排序" }));
    const menus = screen.getAllByRole("menu"); expect(menus).toHaveLength(2);
    expect(within(menus[1]).getByRole("menuitemcheckbox", { name: "以树形式查看" })).toHaveAttribute("aria-checked", "true");
    expect(select).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "以树形式查看" }));
    expect(select).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
  });
  it("supports click-to-open, keyboard navigation and Escape dismissal", () => {
    const anchor = document.createElement("button"); document.body.append(anchor);
    const close = vi.fn();
    render(<CodeCascadingMenu anchor={anchor} onClose={close} items={[{ label: "Branch", children: [{ label: "Checkout" }] }, { label: "Fetch" }]} />);
    const branch = screen.getByRole("menuitem", { name: "Branch" });
    expect(branch).toHaveFocus();
    fireEvent.keyDown(branch, { key: "ArrowDown" }); expect(screen.getByRole("menuitem", { name: "Fetch" })).toHaveFocus();
    fireEvent.click(branch); expect(screen.getAllByRole("menu")).toHaveLength(2);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Checkout" }), { key: "Escape" });
    expect(close).toHaveBeenCalledOnce(); expect(anchor).toHaveFocus();
  });
});
