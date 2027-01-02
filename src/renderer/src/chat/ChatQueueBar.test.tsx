// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { QueuedChatMessage } from "../../../shared/structured-chat";
import { ChatQueueBar } from "./ChatQueueBar";

afterEach(cleanup);

const items: QueuedChatMessage[] = [
  { id: "q1", text: "Check logs", imageCount: 0, createdAt: "2026-01-01T00:00:00Z" },
  { id: "q2", text: "Run tests", imageCount: 2, createdAt: "2026-01-01T00:00:01Z" },
];

describe("ChatQueueBar", () => {
  it("renders nothing when queue is empty", () => {
    const { container } = render(<ChatQueueBar queuedMessages={[]} language="en" />);
    expect(container.firstChild).toBeNull();
  });

  it("supports button reorder, drag-and-drop reorder, in-place edit, steer, delete, send all, and resume", async () => {
    const onReorder = vi.fn(async () => undefined);
    const onEdit = vi.fn(async () => undefined);
    const onRemove = vi.fn(async () => undefined);
    const onSteer = vi.fn(async () => undefined);
    const onSendAll = vi.fn(async () => undefined);
    const onResume = vi.fn(async () => undefined);

    render(
      <ChatQueueBar
        queuedMessages={items}
        queuePaused
        queuePauseReason="Previous turn failed"
        supportsSteer
        language="en"
        onReorder={onReorder}
        onEdit={onEdit}
        onRemove={onRemove}
        onSteer={onSteer}
        onSendAll={onSendAll}
        onResume={onResume}
      />,
    );

    expect(screen.getByText("Queued (2)")).toBeTruthy();
    expect(screen.getByText("Previous turn failed")).toBeTruthy();
    expect(screen.getByText("2 images")).toBeTruthy();

    // Resume paused queue
    fireEvent.click(screen.getByRole("button", { name: "Resume queue" }));
    await waitFor(() => expect(onResume).toHaveBeenCalledTimes(1));

    // Send all
    fireEvent.click(screen.getByRole("button", { name: "Send all" }));
    await waitFor(() => expect(onSendAll).toHaveBeenCalledTimes(1));

    // Move second item up via button
    const upButtons = screen.getAllByRole("button", { name: "Move up" });
    expect(upButtons[0]).toBeDisabled();
    fireEvent.click(upButtons[1]!);
    await waitFor(() => expect(onReorder).toHaveBeenCalledWith("q2", 0));

    // Drag first item onto second item
    const listItems = screen.getAllByRole("listitem");
    fireEvent.dragStart(listItems[0]!, { dataTransfer: { setData: vi.fn(), getData: () => "q1" } });
    fireEvent.dragOver(listItems[1]!);
    fireEvent.drop(listItems[1]!, { dataTransfer: { getData: () => "q1" } });
    await waitFor(() => expect(onReorder).toHaveBeenCalledWith("q1", 1));

    // Steer first item
    fireEvent.click(screen.getAllByRole("button", { name: "Steer now" })[0]!);
    await waitFor(() => expect(onSteer).toHaveBeenCalledWith("q1"));

    // Edit in place
    fireEvent.click(screen.getAllByRole("button", { name: "Edit" })[0]!);
    const editor = screen.getByRole("textbox", { name: "Edit queued message" });
    fireEvent.change(editor, { target: { value: "Check error logs" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith("q1", "Check error logs"));

    // Delete second item
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[1]!);
    await waitFor(() => expect(onRemove).toHaveBeenCalledWith("q2"));
  });

  it("toggles collapsed header while preserving expansion during active editing", () => {
    render(<ChatQueueBar queuedMessages={items} language="zh-CN" onEdit={vi.fn(async () => undefined)} />);
    const toggle = screen.getByTestId("queue-toggle");
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(toggle).toHaveTextContent("排队中 (2)");
    expect(screen.getAllByRole("listitem")).toHaveLength(2);

    // Collapse hides the list.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);

    // Re-expand and start editing: clicking header toggle while editing keeps list open!
    fireEvent.click(toggle);
    fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[0]!);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("textbox", { name: "编辑排队消息" })).toBeVisible();
  });

  it("renders a subtle grip handle when reorderable and runs WAAPI FLIP translateY animation on reorder while respecting reduced effects", () => {
    const onReorder = vi.fn(async () => undefined);
    const animateMock = vi.fn(() => ({ cancel: vi.fn(), onfinish: null, oncancel: null }));
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.matches("li.chat-queue__item") && this.parentElement) {
        const index = Array.from(this.parentElement.children).indexOf(this);
        return new DOMRect(0, index * 40, 300, 36);
      }
      return new DOMRect(0, 0, 300, 80);
    });
    const origAnimate = HTMLElement.prototype.animate;
    Object.defineProperty(HTMLElement.prototype, "animate", { value: animateMock, configurable: true, writable: true });

    try {
      const { container, rerender } = render(
        <ChatQueueBar queuedMessages={items} language="en" onReorder={onReorder} />,
      );

      const initialItems = Array.from(
        container.querySelectorAll<HTMLLIElement>('li.chat-queue__item[data-chat="queue"]'),
      );
      expect(initialItems).toHaveLength(2);
      expect(initialItems[0]!.querySelector(".chat-queue__grip svg")).toBeTruthy();
      expect(initialItems[1]!.querySelector(".chat-queue__grip svg")).toBeTruthy();
      expect(animateMock).not.toHaveBeenCalled();

      // Re-rendering with unchanged order does not animate.
      rerender(<ChatQueueBar queuedMessages={[...items]} language="en" onReorder={onReorder} />);
      expect(animateMock).not.toHaveBeenCalled();

      // Swap order: q2 moves up from 40 -> 0 (deltaY = +40), q1 moves down from 0 -> 40 (deltaY = -40).
      rerender(<ChatQueueBar queuedMessages={[items[1]!, items[0]!]} language="en" onReorder={onReorder} />);

      expect(animateMock).toHaveBeenCalledTimes(2);
      expect(animateMock).toHaveBeenCalledWith([{ transform: "translateY(40px)" }, { transform: "translateY(0)" }], {
        duration: 150,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      });
      expect(animateMock).toHaveBeenCalledWith([{ transform: "translateY(-40px)" }, { transform: "translateY(0)" }], {
        duration: 150,
        easing: "cubic-bezier(0.16, 1, 0.3, 1)",
      });

      // Under data-reduce-effects="true", subsequent reorder skips WAAPI animation.
      animateMock.mockClear();
      const root = document.documentElement;
      const prev = root.dataset.reduceEffects;
      root.dataset.reduceEffects = "true";
      try {
        rerender(<ChatQueueBar queuedMessages={[items[0]!, items[1]!]} language="en" onReorder={onReorder} />);
        expect(animateMock).not.toHaveBeenCalled();
      } finally {
        if (prev === undefined) delete root.dataset.reduceEffects;
        else root.dataset.reduceEffects = prev;
      }

      // Without onReorder, no grip handle is rendered.
      rerender(<ChatQueueBar queuedMessages={items} language="en" />);
      expect(container.querySelector(".chat-queue__grip")).toBeNull();
    } finally {
      rectSpy.mockRestore();
      if (origAnimate === undefined) delete (HTMLElement.prototype as { animate?: unknown }).animate;
      else
        Object.defineProperty(HTMLElement.prototype, "animate", {
          value: origAnimate,
          configurable: true,
          writable: true,
        });
    }
  });

  it("guards inline queue edit Enter and Escape while IME composition is active (F22)", async () => {
    const onEdit = vi.fn(async () => undefined);
    render(<ChatQueueBar queuedMessages={items} language="zh-CN" onEdit={onEdit} />);
    fireEvent.click(screen.getAllByRole("button", { name: "编辑" })[0]!);
    const editor = screen.getByRole("textbox", { name: "编辑排队消息" });
    fireEvent.change(editor, { target: { value: "检查日志" } });
    fireEvent.keyDown(editor, { key: "Enter", keyCode: 229 });
    fireEvent.keyDown(editor, { key: "Enter", isComposing: true });
    expect(onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(editor, { key: "Escape", keyCode: 229 });
    fireEvent.keyDown(editor, { key: "Escape", isComposing: true });
    expect(screen.getByRole("textbox", { name: "编辑排队消息" })).toBeVisible();
    fireEvent.keyDown(editor, { key: "Enter" });
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith("q1", "检查日志"));
  });
});
