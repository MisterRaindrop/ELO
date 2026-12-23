// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScreenshotAnnotator } from "./ScreenshotAnnotator";

const MOCK_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const FLATTENED_PNG = "data:image/png;base64,RkxBVFRFTkVE";

function firePointer(
  target: HTMLElement,
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX: number,
  clientY: number,
) {
  const evt = new MouseEvent(type, { bubbles: true, clientX, clientY });
  fireEvent(target, evt);
}

function createFakeCanvasContext() {
  return {
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    beginPath: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    stroke: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    font: "",
    textAlign: "center",
    textBaseline: "middle",
  };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ScreenshotAnnotator", () => {
  it("supports drawing boxes, placing numbered pins, editing notes, undo/clear, and sending flattened PNG + formatted prompt to Agent", async () => {
    const fakeCtx = createFakeCanvasContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(fakeCtx as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(FLATTENED_PNG);

    const onSendToAgent = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();

    render(
      <ScreenshotAnnotator
        screenshotDataUrl={MOCK_PNG}
        pageUrl="http://127.0.0.1:5173/checkout"
        language="en"
        onCancel={onCancel}
        onSendToAgent={onSendToAgent}
      />,
    );

    const dialog = screen.getByRole("dialog", { name: "Annotate Screenshot" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    const canvas = screen.getByTestId("screenshot-annotator-canvas") as HTMLCanvasElement;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      width: 960,
      height: 600,
      right: 960,
      bottom: 600,
      toJSON: () => ({}),
    });

    // Draw box annotation #1
    firePointer(canvas, "pointerdown", 50, 60);
    firePointer(canvas, "pointermove", 250, 180);
    firePointer(canvas, "pointerup", 250, 180);

    const firstNote = screen.getByLabelText("#1 Add a note for this annotation…");
    fireEvent.change(firstNote, { target: { value: "Increase button padding" } });

    // Switch to Pin mode and place pin #2
    fireEvent.click(screen.getByRole("button", { name: "Pin" }));
    firePointer(canvas, "pointerdown", 400, 300);

    const secondNote = screen.getByLabelText("#2 Add a note for this annotation…");
    fireEvent.change(secondNote, { target: { value: "Fix typo in heading" } });

    // Add overall instruction
    fireEvent.change(screen.getByLabelText("Overall instructions"), {
      target: { value: "Please apply both UI fixes" },
    });

    // Send to Agent
    fireEvent.click(screen.getByRole("button", { name: "Send to Agent" }));
    await waitFor(() => {
      expect(onSendToAgent).toHaveBeenCalledOnce();
    });

    const sent = onSendToAgent.mock.calls[0][0];
    expect(sent.imageDataUrl).toBe(FLATTENED_PNG);
    expect(sent.annotations).toHaveLength(2);
    expect(fakeCtx.strokeRect).toHaveBeenCalledWith(50, 60, 200, 120);
    expect(fakeCtx.fillText).toHaveBeenCalledWith("1", expect.any(Number), expect.any(Number));
    expect(fakeCtx.fillText).toHaveBeenCalledWith("2", 400, 300);
    expect(sent.prompt).toContain("http://127.0.0.1:5173/checkout");
    expect(sent.prompt).toContain("#1 [Box (50, 60, 200x120)]: Increase button padding");
    expect(sent.prompt).toContain("#2 [Pin (400, 300)]: Fix typo in heading");
    expect(sent.prompt).toContain("Please apply both UI fixes");

    // Undo removes pin #2
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(screen.queryByLabelText("#2 Add a note for this annotation…")).toBeNull();

    // Clear removes all
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByLabelText("#1 Add a note for this annotation…")).toBeNull();

    // Escape closes dialog
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
