// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetToasts, showToast, TOAST_MS, Toaster } from "./Toasts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  act(() => resetToasts());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const motion = (): void => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: false, media: query }));
};
const toastTexts = (): string[] => screen.queryAllByRole("status").map((toast) => toast.textContent ?? "");

describe("toasts", () => {
  it("cancels a leaving toast's removal on reset, so nothing publishes afterwards", () => {
    motion();
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => { showToast("已收尾"); });
    fireEvent.click(screen.getByRole("button", { name: "好" }));
    act(() => resetToasts());
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stacks newest first and leaves on its own after a while", () => {
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => {
      showToast("「a」已收尾", "看板上的任务卡已勾选");
      showToast("「b」已收尾");
    });
    expect(toastTexts()).toEqual(["「b」已收尾好", "「a」已收尾看板上的任务卡已勾选好"]);
    act(() => vi.advanceTimersByTime(TOAST_MS));
    expect(toastTexts()).toEqual([]);
  });

  it("plays its exit before going, inert meanwhile, and goes at once when the user asked for less motion", () => {
    motion();
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => { showToast("已收尾"); });
    fireEvent.click(screen.getByRole("button", { name: "好" }));
    const leaving = screen.getByRole("status", { hidden: true });
    expect(leaving).toHaveClass("toast--leaving");
    expect(leaving).toHaveAttribute("inert");
    act(() => vi.advanceTimersByTime(320));
    expect(screen.queryByRole("status")).toBeNull();

    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query }));
    act(() => { showToast("again"); });
    fireEvent.click(screen.getByRole("button", { name: "好" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("holds every toast while the pointer is on the stack, then lets them go shortly after it leaves", () => {
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => { showToast("一"); });
    const stack = screen.getByRole("region", { name: "通知" });
    fireEvent.mouseEnter(stack);
    expect(stack).toHaveAttribute("data-fanned", "true");
    act(() => vi.advanceTimersByTime(TOAST_MS * 2));
    expect(toastTexts()).toEqual(["一好"]);
    fireEvent.mouseLeave(stack);
    act(() => vi.advanceTimersByTime(1_499));
    expect(toastTexts()).toEqual(["一好"]);
    act(() => vi.advanceTimersByTime(1));
    expect(toastTexts()).toEqual([]);
  });

  it("keeps at most five, the oldest leaving first", () => {
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => {
      for (const n of [1, 2, 3, 4, 5, 6]) showToast(String(n));
    });
    expect(toastTexts()).toEqual(["6好", "5好", "4好", "3好", "2好"]);
  });
});
