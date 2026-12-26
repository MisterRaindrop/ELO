// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Presence } from "./Presence";

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.reduceEffects;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const motion = (reduce: boolean): void => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: reduce && query.includes("reduce"), media: query }));
};

describe("Presence", () => {
  it("keeps what it showed while it leaves, inert, then unmounts; reopening mounts a fresh copy", () => {
    vi.useFakeTimers();
    motion(false);
    const view = render(<Presence open ms={100}><div role="menu">菜单</div></Presence>);
    const menu = screen.getByRole("menu");
    expect(menu.parentElement).toHaveAttribute("data-presence", "open");

    view.rerender(<Presence open={false} ms={100}>{null}</Presence>);
    // The same element stays, so its entry animation does not replay.
    expect(document.querySelector("[role='menu']")).toBe(menu);
    expect(menu.parentElement).toHaveAttribute("data-presence", "closing");
    expect(menu.parentElement).toHaveAttribute("inert");

    // Opening again while it leaves shows a new copy at once, with its own state.
    view.rerender(<Presence open ms={100}><div role="menu">菜单 2</div></Presence>);
    expect(screen.getByRole("menu")).toHaveTextContent("菜单 2");
    expect(screen.getByRole("menu")).not.toBe(menu);
    expect(screen.getByRole("menu").parentElement).not.toHaveAttribute("inert");
    view.rerender(<Presence open={false} ms={100}>{null}</Presence>);
    act(() => { vi.advanceTimersByTime(100); });
    expect(document.querySelector("[role='menu']")).toBeNull();
  });

  it("leaves no closing modal when the app disables visual effects", () => {
    motion(false);
    const view = render(<Presence open><div aria-modal="true">Menu</div></Presence>);
    document.documentElement.dataset.reduceEffects = "true";
    view.rerender(<Presence open={false}>{null}</Presence>);
    expect(document.querySelector("[aria-modal]")).toBeNull();
  });

  it("unmounts at once without a media query or when the user asked for less motion", () => {
    const view = render(<Presence open><div role="menu">菜单</div></Presence>);
    view.rerender(<Presence open={false}>{null}</Presence>);
    expect(screen.queryByRole("menu")).toBeNull();

    motion(true);
    view.rerender(<Presence open><div role="menu">菜单</div></Presence>);
    view.rerender(<Presence open={false}>{null}</Presence>);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
