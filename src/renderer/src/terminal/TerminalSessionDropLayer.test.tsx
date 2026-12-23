// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalSplitLayout } from "../../../shared/contracts";
import { TerminalSessionDropLayer } from "./TerminalSessionDropLayer";
import { SESSION_DRAG_TYPE, endSessionDrag, startSessionDrag } from "./session-drag";

afterEach(() => {
  cleanup();
  endSessionDrag();
});

/** What the browser hands a page while a sidebar row is dragged: the type, but no data before the drop. */
function sessionTransfer(sessionId: string, readable = false) {
  const transfer = {
    types: [SESSION_DRAG_TYPE],
    dropEffect: "none",
    effectAllowed: "move",
    setData: vi.fn(),
    getData: (type: string) => (readable && type === SESSION_DRAG_TYPE ? sessionId : ""),
  };
  startSessionDrag(transfer as unknown as DataTransfer, sessionId);
  return transfer;
}

function dragEvent(type: "dragenter" | "dragover" | "drop", transfer: object, clientX: number, clientY: number): MouseEvent {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY });
  Object.defineProperty(event, "dataTransfer", { value: transfer });
  return event;
}

// The tab is 1000 × 600 at (100, 50).
function renderLayer(props: Partial<Parameters<typeof TerminalSessionDropLayer>[0]> = {}) {
  const onDrop = vi.fn();
  const canDrop = vi.fn(() => true);
  const view = render(<TerminalSessionDropLayer tabId="tab" canDrop={canDrop} onDrop={onDrop} {...props} />);
  const layer = view.container.querySelector<HTMLElement>(".terminal-session-drop-layer")!;
  vi.spyOn(layer, "getBoundingClientRect").mockReturnValue({
    x: 100, y: 50, left: 100, top: 50, right: 1100, bottom: 650, width: 1000, height: 600, toJSON: () => ({}),
  } as DOMRect);
  const preview = (): HTMLElement | null => layer.querySelector<HTMLElement>(".terminal-session-drop-preview");
  /** Where the preview is in the tab: left, top, width, height. */
  const placed = (): string[] => {
    const style = preview()?.style;
    return style ? [style.left, style.top, style.width, style.height] : [];
  };
  return { layer, onDrop, canDrop, preview, placed };
}

const split: TerminalSplitLayout = {
  root: {
    type: "split", direction: "vertical", ratio: 0.5,
    first: { type: "leaf", leafId: "tab" },
    second: { type: "split", direction: "horizontal", ratio: 0.5, first: { type: "leaf", leafId: "b" }, second: { type: "leaf", leafId: "c" } },
  },
  activeLeafId: "tab",
};

describe("TerminalSessionDropLayer", () => {
  it("takes pointer events only while a session is dragged", () => {
    const { layer } = renderLayer();
    expect(layer.className).not.toContain("--active");
    // Another drag (a file, a sidebar folder) leaves the terminals alone.
    fireEvent(window, dragEvent("dragenter", { types: ["Files"] }, 0, 0));
    expect(layer.className).not.toContain("--active");
    const transfer = sessionTransfer("x");
    fireEvent(document.body, dragEvent("dragenter", transfer, 0, 0));
    expect(layer.className).toContain("terminal-session-drop-layer--active");
    // Let go anywhere: the sidebar row ends the drag.
    act(() => endSessionDrag());
    expect(layer.className).not.toContain("--active");
    fireEvent(document.body, dragEvent("dragover", transfer, 0, 0));
    expect(layer.className).toContain("--active");
    // A drag whose end never came stops holding the panes at the next click.
    fireEvent.pointerDown(document.body);
    expect(layer.className).not.toContain("--active");
  });

  it("shows the half of a tab that is not split the session would take, on the edge nearest the pointer, and splits it there", () => {
    const { layer, onDrop, canDrop, preview, placed } = renderLayer();
    const transfer = sessionTransfer("x");
    const over = dragEvent("dragover", transfer, 1050, 300);
    fireEvent(layer, over);
    expect(over.defaultPrevented).toBe(true);
    expect(transfer.dropEffect).toBe("move");
    expect(canDrop).toHaveBeenLastCalledWith("x", "tab", "right");
    expect(placed()).toEqual(["50%", "0%", "50%", "100%"]);
    fireEvent(layer, dragEvent("dragover", transfer, 600, 80));
    expect(placed()).toEqual(["0%", "0%", "100%", "50%"]);
    fireEvent(layer, dragEvent("dragover", transfer, 130, 400));
    expect(placed()).toEqual(["0%", "0%", "50%", "100%"]);

    const readable = sessionTransfer("x", true);
    const drop = dragEvent("drop", readable, 600, 640);
    fireEvent(layer, drop);
    expect(drop.defaultPrevented).toBe(true);
    expect(onDrop).toHaveBeenCalledWith("x", "tab", "down");
    expect(preview()).toBeNull();
    expect(layer.className).not.toContain("--active");
  });

  it("finds the pane under the pointer in a split tab", () => {
    const { layer, onDrop, canDrop, placed } = renderLayer({ layout: split });
    const transfer = sessionTransfer("x");
    // The lower right pane (c): x 600–1100, y 350–650; nearest its bottom edge.
    fireEvent(layer, dragEvent("dragover", transfer, 850, 630));
    expect(canDrop).toHaveBeenLastCalledWith("x", "c", "down");
    expect(placed()).toEqual(["50%", "75%", "50%", "25%"]);
    fireEvent(layer, dragEvent("drop", transfer, 610, 500));
    expect(onDrop).toHaveBeenCalledWith("x", "c", "left");
  });

  it("covers the whole tab with an expanded pane", () => {
    const { layer, canDrop } = renderLayer({ layout: { ...split, expandedLeafId: "b" } });
    fireEvent(layer, dragEvent("dragover", sessionTransfer("x"), 120, 300));
    expect(canDrop).toHaveBeenLastCalledWith("x", "b", "left");
  });

  it("shows nothing and the no-drop cursor where the tab refuses the session, and does not drop it there", () => {
    const { layer, onDrop, preview } = renderLayer({ layout: split, canDrop: (_session, pane) => pane !== "b" });
    const transfer = sessionTransfer("b");
    fireEvent(layer, dragEvent("dragover", transfer, 1050, 300));
    expect(preview()).toBeNull();
    expect(transfer.dropEffect).toBe("none");
    fireEvent(layer, dragEvent("drop", transfer, 1050, 300));
    expect(onDrop).not.toHaveBeenCalled();
    // A pane it takes still shows.
    fireEvent(layer, dragEvent("dragover", sessionTransfer("x"), 120, 300));
    expect(preview()).not.toBeNull();
    // Leaving the tab takes the preview away.
    fireEvent.dragLeave(layer, { relatedTarget: document.body });
    expect(preview()).toBeNull();
  });

  it("leaves a session dropped elsewhere to what is there, and lets go of the panes once it is", async () => {
    const { layer, onDrop } = renderLayer();
    const elsewhere = document.createElement("div");
    document.body.append(elsewhere);
    const heard = vi.fn((event: Event) => event.preventDefault());
    elsewhere.addEventListener("drop", heard);
    try {
      const transfer = sessionTransfer("x", true);
      fireEvent(layer, dragEvent("dragover", transfer, 600, 300));
      expect(layer.className).toContain("--active");
      const drop = dragEvent("drop", transfer, 0, 0);
      fireEvent(elsewhere, drop);
      // Whatever is under the pointer gets its drop; the panes do not take it.
      expect(heard).toHaveBeenCalledTimes(1);
      expect(onDrop).not.toHaveBeenCalled();
      // The drag is over all the same, though no dragend may follow.
      await vi.waitFor(() => expect(layer.className).not.toContain("--active"));
    } finally {
      elsewhere.remove();
    }
  });

  it("lets go of the panes when the pointer moves on well after the last drag event, a cancelled drag's dragend lost", () => {
    let now = 1_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const { layer } = renderLayer();
    const transfer = sessionTransfer("x");
    fireEvent(layer, dragEvent("dragover", transfer, 600, 300));
    expect(layer.className).toContain("--active");
    // Moving right along with the drag changes nothing.
    now += 100;
    fireEvent.pointerMove(document.body);
    expect(layer.className).toContain("--active");
    // No drag event for a while, and the pointer moves: no drag is going on any more.
    now += 1_000;
    fireEvent.pointerMove(document.body);
    expect(layer.className).not.toContain("--active");
  });

  it("leaves a drag that carries no session to whatever is under it", () => {
    const { layer, onDrop } = renderLayer();
    const files = { types: ["Files"], dropEffect: "none", getData: () => "" };
    const over = dragEvent("dragover", files, 600, 300);
    fireEvent(layer, over);
    expect(over.defaultPrevented).toBe(false);
    const drop = dragEvent("drop", files, 600, 300);
    fireEvent(layer, drop);
    expect(drop.defaultPrevented).toBe(false);
    expect(onDrop).not.toHaveBeenCalled();
  });
});
