// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetToasts, showToast, TOAST_LEAVE_MS, TOAST_MS, TOAST_UNDO_MS, Toaster } from "./Toasts";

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

  it("stacks newest first and leaves on its own after the 3s default", () => {
    expect(TOAST_MS).toBe(3_000);
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => {
      showToast("「a」已收尾", "看板上的任务卡已勾选");
      showToast("「b」已收尾");
    });
    expect(toastTexts()).toEqual(["「b」已收尾好", "「a」已收尾看板上的任务卡已勾选好"]);
    act(() => vi.advanceTimersByTime(TOAST_MS - 1));
    expect(toastTexts()).toHaveLength(2);
    act(() => vi.advanceTimersByTime(1));
    expect(toastTexts()).toEqual([]);
  });

  it("keeps undoable toasts for 6s and runs their action when clicked", () => {
    expect(TOAST_UNDO_MS).toBe(6_000);
    const onUndo = vi.fn();
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => {
      showToast("已归档会话", undefined, { undoable: true, action: { label: "撤销", onClick: onUndo } });
    });
    act(() => vi.advanceTimersByTime(TOAST_MS));
    expect(toastTexts()).toEqual(["已归档会话撤销好"]);
    fireEvent.click(screen.getByRole("button", { name: "撤销" }));
    expect(onUndo).toHaveBeenCalledOnce();
    expect(toastTexts()).toEqual([]);

    act(() => {
      showToast("已移动", undefined, { undoable: true });
    });
    act(() => vi.advanceTimersByTime(TOAST_UNDO_MS - 1));
    expect(toastTexts()).toEqual(["已移动好"]);
    act(() => vi.advanceTimersByTime(1));
    expect(toastTexts()).toEqual([]);
  });

  it("persists error toasts indefinitely until manually dismissed and marks only the status dot", () => {
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => {
      showToast("同步失败", "远端主机未响应", { tone: "error" });
    });
    act(() => vi.advanceTimersByTime(TOAST_UNDO_MS * 10));
    const status = screen.getByRole("status");
    expect(status).toHaveAttribute("data-tone", "error");
    expect(status.querySelector(".toast__dot--error")).not.toBeNull();
    expect(toastTexts()).toEqual(["同步失败远端主机未响应好"]);
    fireEvent.click(screen.getByRole("button", { name: "好" }));
    expect(toastTexts()).toEqual([]);
  });

  it("plays its 100ms exit before going, inert meanwhile, and goes at once when the user asked for less motion", () => {
    motion();
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => { showToast("已收尾"); });
    fireEvent.click(screen.getByRole("button", { name: "好" }));
    const leaving = screen.getByRole("status", { hidden: true });
    expect(leaving).toHaveClass("toast--leaving");
    expect(leaving).toHaveAttribute("inert");
    act(() => vi.advanceTimersByTime(TOAST_LEAVE_MS));
    expect(screen.queryByRole("status")).toBeNull();

    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("reduce"), media: query }));
    act(() => { showToast("again"); });
    fireEvent.click(screen.getByRole("button", { name: "好" }));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("pauses dismiss timers while hovered and resumes the remaining time once the pointer leaves", () => {
    render(<Toaster label="通知" dismissLabel="好" />);
    act(() => { showToast("一"); });
    const stack = screen.getByRole("region", { name: "通知" });
    act(() => vi.advanceTimersByTime(1_000));
    fireEvent.mouseEnter(stack);
    expect(stack).toHaveAttribute("data-fanned", "true");
    act(() => vi.advanceTimersByTime(TOAST_MS * 4));
    expect(toastTexts()).toEqual(["一好"]);
    fireEvent.mouseLeave(stack);
    act(() => vi.advanceTimersByTime(1_999));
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
