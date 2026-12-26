// @vitest-environment jsdom
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { paneStyle, TerminalSplitDividers } from "./TerminalSplitDividers";
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("reserves half the chosen divider on each adjacent pane and sizes the visible rule", () => {
  expect(paneStyle({ left: 0.5, top: 0, width: 0.5, height: 1 }, 8).left).toBe("calc(50.0000% + 4px)");
  const root = { type: "split" as const, direction: "vertical" as const, ratio: 0.5, first: { type: "leaf" as const, leafId: "a" }, second: { type: "leaf" as const, leafId: "b" } };
  const view = render(<TerminalSplitDividers root={root} thickness={8} onChange={vi.fn()} />);
  expect((view.container.firstElementChild as HTMLElement).style.getPropertyValue("--mh-terminal-divider-thickness")).toBe("8px");
});

it("batches pointer moves into one preview per frame and commits the last position even before the next frame", () => {
  let draw: FrameRequestCallback | undefined;
  const request = vi.fn((callback: FrameRequestCallback) => { draw = callback; return 1; });
  const cancel = vi.fn();
  vi.stubGlobal("requestAnimationFrame", request);
  vi.stubGlobal("cancelAnimationFrame", cancel);
  vi.stubGlobal("PointerEvent", MouseEvent);
  const root = { type: "split" as const, direction: "vertical" as const, ratio: 0.5, first: { type: "leaf" as const, leafId: "a" }, second: { type: "leaf" as const, leafId: "b" } };
  const onChange = vi.fn();
  const view = render(<TerminalSplitDividers root={root} onChange={onChange} />);
  const divider = view.getByRole("separator");
  Object.assign(divider, { setPointerCapture: vi.fn(), hasPointerCapture: () => false });
  divider.parentElement!.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 500);
  fireEvent.pointerDown(divider, { pointerId: 1, button: 0 });
  for (const x of [510, 550, 610]) fireEvent.pointerMove(divider, { pointerId: 1, clientX: x });
  expect(request).toHaveBeenCalledOnce();
  expect(onChange).not.toHaveBeenCalled();
  draw?.(0);
  expect(onChange).toHaveBeenCalledExactlyOnceWith({ ...root, ratio: 0.61 }, false);
  fireEvent.pointerMove(divider, { pointerId: 1, clientX: 750 });
  fireEvent.pointerUp(divider, { pointerId: 1 });
  expect(onChange).toHaveBeenLastCalledWith({ ...root, ratio: 0.75 }, true);
  expect(cancel).toHaveBeenCalledOnce();
  expect(document.body.classList.contains("terminal-split-dragging")).toBe(false);
});
