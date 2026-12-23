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
});
