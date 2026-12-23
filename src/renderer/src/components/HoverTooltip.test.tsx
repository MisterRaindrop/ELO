// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HoverTooltip } from "./HoverTooltip";
import { overlayOverTerminals } from "../activity/terminal-exposure";

const tooltip = (): HTMLElement | null => document.querySelector('[data-hover-tooltip="true"]');
const tick = (ms = 260): void => { act(() => vi.advanceTimersByTime(ms)); };
const rect = (left: number, top: number, width: number, height: number): DOMRect =>
  ({ left, top, right: left + width, bottom: top + height, width, height, x: left, y: top, toJSON: () => ({}) });

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("PointerEvent", MouseEvent); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it("opens after 260ms, handles nested SVG and duplicate mouse events, and portals into the active skin", () => {
  render(<StrictMode><main className="hub-layout" data-skin="spring">
    <button title="New session"><svg data-testid="icon"><path /></svg></button>
    <HoverTooltip />
  </main></StrictMode>);
  fireEvent.pointerOver(screen.getByTestId("icon"));
  tick(200);
  fireEvent.mouseOver(screen.getByTestId("icon"));
  tick(59);
  expect(tooltip()).toBeNull();
  tick(1);
  expect(tooltip()).toHaveTextContent("New session");
  expect(tooltip()?.parentElement).toHaveClass("hub-layout");
  expect(tooltip()).toHaveAttribute("aria-hidden", "true");
  expect(tooltip()).not.toHaveAttribute("role");
  expect(screen.queryByRole("tooltip")).toBeNull();
});

it("uses a 60ms warm handoff, then returns to the idle delay", () => {
  render(<><button title="First">+</button><button title="Second">×</button><HoverTooltip /></>);
  const [first, second] = screen.getAllByRole("button");
  fireEvent.pointerOver(first); tick();
  fireEvent.pointerOut(first, { relatedTarget: second });
  fireEvent.mouseOut(first, { relatedTarget: second });
  fireEvent.pointerOver(second);
  tick(59); expect(tooltip()).toBeNull();
  tick(1); expect(tooltip()).toHaveTextContent("Second");
  fireEvent.pointerOut(second); tick(501);
  fireEvent.pointerOver(first);
  tick(60); expect(tooltip()).toBeNull();
  tick(200); expect(tooltip()).toHaveTextContent("First");
});

it.each([
  [<button data-tooltip="Explicit" title="Native" aria-label="Accessible">+</button>, "Explicit"],
  [<button title="Native" aria-label="Accessible">+</button>, "Native"],
  [<button aria-label="Icon"><svg /></button>, "Icon"],
  [<button aria-label="Back">←</button>, "Back"],
  [<button aria-label="Case">Aa</button>, "Case"],
  [<button aria-label="Regex">.*</button>, "Regex"],
  [<div role="tab" aria-label="Tab"><svg /></div>, "Tab"],
  [<div role="button" aria-label="Control">↻</div>, "Control"],
])("resolves explicit hints and icon-only accessible labels (%s)", (control, expected) => {
  const { container } = render(<>{control}<HoverTooltip /></>);
  fireEvent.mouseOver(container.firstElementChild!); tick();
  expect(tooltip()).toHaveTextContent(expected);
});

it.each(["Save", "OK", "保存"])("does not repeat visible text buttons with only aria-label (%s)", (label) => {
  render(<><button aria-label="Save changes">{label}</button><HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toBeNull();
});

it("chooses the closest control and keeps it open across its children", () => {
  render(<><div title="Outer"><button title="Inner"><svg data-testid="svg" /><span data-testid="symbol">+</span></button></div><HoverTooltip /></>);
  const button = screen.getByRole("button");
  fireEvent.pointerOver(screen.getByTestId("svg")); tick();
  expect(tooltip()).toHaveTextContent("Inner");
  fireEvent.pointerOut(screen.getByTestId("svg"), { relatedTarget: screen.getByTestId("symbol") });
  fireEvent.pointerOver(screen.getByTestId("symbol"));
  expect(tooltip()).toHaveTextContent("Inner");
  expect(button).toHaveAttribute("title", "");
  fireEvent.pointerOut(button);
  expect(button).toHaveAttribute("title", "Inner");
  expect(button.parentElement).toHaveAttribute("title", "Outer");
});

it.each(["leave", "blur", "unmount", "disconnect"])("restores exact native titles on %s, including disabled buttons", async (action) => {
  const { unmount } = render(<><button disabled title={"  Original\nnext line  "}>↻</button><HoverTooltip /></>);
  const button = screen.getByRole("button");
  const parent = button.parentElement!;
  fireEvent.pointerOver(button);
  expect(button).toHaveAttribute("title", "");
  tick(); expect(tooltip()).toHaveTextContent("Original");
  if (action === "leave") fireEvent.pointerOut(button);
  if (action === "blur") fireEvent(window, new Event("blur"));
  if (action === "unmount") unmount();
  if (action === "disconnect") await act(async () => { button.remove(); });
  expect(button).toHaveAttribute("title", "  Original\nnext line  ");
  expect(tooltip()).toBeNull();
  if (action === "disconnect") parent.append(button);
});

it.each(["pointerdown", "click", "keydown", "wheel", "scroll", "blur"])("dismisses immediately on %s, including a pending open", (event) => {
  render(<><button title="Hint">+</button><HoverTooltip /></>);
  const button = screen.getByRole("button");
  for (const delay of [100, 260]) {
    fireEvent.pointerOver(button); tick(delay);
    fireEvent(event === "blur" ? window : button, new Event(event, { bubbles: event !== "scroll" }));
    expect(tooltip()).toBeNull();
    tick(500); expect(tooltip()).toBeNull();
    fireEvent.pointerOut(button);
  }
});

it("shows immediately for keyboard focus-visible, restores on focusout, and skips mouse focus", () => {
  const matches = Element.prototype.matches;
  let keyboard = true;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector) {
    return selector === ":focus-visible" ? keyboard : matches.call(this, selector);
  });
  render(<><button title="Keyboard hint">+</button><HoverTooltip /></>);
  const button = screen.getByRole("button");
  fireEvent.focusIn(button);
  expect(tooltip()).toHaveTextContent("Keyboard hint");
  expect(button).toHaveAttribute("title", "Keyboard hint");
  fireEvent.focusOut(button);
  expect(tooltip()).toBeNull();
  expect(button).toHaveAttribute("title", "Keyboard hint");
  keyboard = false; fireEvent.focusIn(button); tick();
  expect(tooltip()).toBeNull();
});

it.each([
  <button data-no-tooltip="true" title="Skip">+</button>,
  <div data-no-tooltip="true"><button title="Skip">+</button></div>,
  <button aria-expanded="true" title="Skip">+</button>,
  <button aria-expanded="true" title="Skip"><svg /></button>,
  ...["activity-hover", "needs-you-hover", "stats-heatmap__tooltip", "bot-item-row__card"].map((className) =>
    <div className={className}><button title="Skip">+</button></div>),
])("respects opt-outs, expanded popovers, and rich hover cards (%s)", (control) => {
  render(<>{control}<HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toBeNull();
});

it("dismisses when a hovered menu expands or rich card takes ownership", async () => {
  render(<><button title="Menu">+</button><HoverTooltip /></>);
  const button = screen.getByRole("button");
  fireEvent.pointerOver(button); tick();
  await act(async () => { button.setAttribute("aria-expanded", "true"); });
  expect(tooltip()).toBeNull();
});

it("does not compete with a rich card linked by aria-describedby", () => {
  render(<><button title="Menu" aria-describedby="rich">+</button><div id="rich" className="activity-hover" role="tooltip">Rich card</div><HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toBeNull();
  expect(screen.getByRole("tooltip")).toHaveTextContent("Rich card");
});

it("keeps terminals exposed even when the global hint overlaps them", () => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(rect(0, 0, 500, 500));
  render(<><section className="workspace__content--terminal"><button title="Split">+</button></section><HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toHaveTextContent("Split");
  expect(overlayOverTerminals()).toBe(false);
});

it("restores a title and cancels a pending open when unmounted before the delay", () => {
  const { unmount } = render(<><button title="Original">+</button><HoverTooltip /></>);
  const button = screen.getByRole("button");
  fireEvent.mouseOver(button); tick(100);
  unmount(); tick();
  expect(button).toHaveAttribute("title", "Original");
  expect(tooltip()).toBeNull();
});

it("keeps an updated toggle title suppressed, then restores the exact new action", async () => {
  const control = (title: string) => <><button title={title}>+</button><HoverTooltip /></>;
  const { rerender } = render(control("Maximize"));
  const button = screen.getByRole("button");
  fireEvent.pointerOver(button); tick();
  expect(tooltip()).toHaveTextContent("Maximize");
  await act(async () => { rerender(control("  Restore\nsize  ")); });
  expect(button).toHaveAttribute("title", "");
  expect(tooltip()).toBeNull();
  fireEvent.pointerOut(button);
  expect(button).toHaveAttribute("title", "  Restore\nsize  ");
  fireEvent.pointerOver(button); tick();
  expect(tooltip()).toHaveTextContent("Restore size");
});

it("preserves React-authored removal of a conditional title while hovered", async () => {
  const control = (title?: string) => <><button title={title}>Ship</button><HoverTooltip /></>;
  const { rerender } = render(control("Task is still running"));
  const button = screen.getByRole("button");
  fireEvent.pointerOver(button); tick();
  expect(tooltip()).toHaveTextContent("Task is still running");
  await act(async () => { rerender(control(undefined)); });
  expect(tooltip()).toBeNull();
  expect(button).not.toHaveAttribute("title");
  fireEvent.pointerOut(button);
  expect(button).not.toHaveAttribute("title");
  fireEvent.pointerOver(button); tick();
  expect(tooltip()).toBeNull();
});

it("does not restore a removed title even when leaving before the mutation observer runs", () => {
  const control = (title?: string) => <><button title={title}>Ship</button><HoverTooltip /></>;
  const { rerender } = render(control("Task is still running"));
  const button = screen.getByRole("button");
  fireEvent.mouseOver(button);
  rerender(control(undefined));
  fireEvent.mouseOut(button);
  expect(button).not.toHaveAttribute("title");
});

it("preserves a React title update even when leaving before the mutation observer runs", () => {
  const control = (title: string) => <><button title={title}>+</button><HoverTooltip /></>;
  const { rerender } = render(control("Maximize"));
  const button = screen.getByRole("button");
  fireEvent.mouseOver(button);
  rerender(control("Restore"));
  fireEvent.mouseOut(button);
  expect(button).toHaveAttribute("title", "Restore");
});

it("allows hints on controls inside expanded tree items", () => {
  render(<><div role="treeitem" aria-expanded="true"><button title="New file">+</button></div><HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toHaveTextContent("New file");
});

it.each(["scroll", "keydown", "wheel"])("also dismisses %s events originating on the window", (event) => {
  render(<><button title="Hint">+</button><HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toHaveTextContent("Hint");
  fireEvent(window, new Event(event));
  expect(tooltip()).toBeNull();
});

it("dismisses when an ancestor scrolls, but ignores unrelated streaming container scroll", () => {
  render(
    <>
      <div data-testid="toolbar">
        <button title="Split">+</button>
      </div>
      <div data-testid="stream-output" />
      <HoverTooltip />
    </>,
  );
  const button = screen.getByRole("button");
  const toolbar = screen.getByTestId("toolbar");
  const stream = screen.getByTestId("stream-output");

  // Unrelated container scroll during pending hover does not cancel opening.
  fireEvent.pointerOver(button);
  tick(100);
  fireEvent(stream, new Event("scroll"));
  tick(160);
  expect(tooltip()).toHaveTextContent("Split");

  // Unrelated container scroll while visible does not close it.
  fireEvent(stream, new Event("scroll"));
  expect(tooltip()).toHaveTextContent("Split");

  // Ancestor container scroll dismisses immediately.
  fireEvent(toolbar, new Event("scroll"));
  expect(tooltip()).toBeNull();
});

it.each([
  [rect(-10, 0, 20, 20), 8, 26],
  [rect(1010, 748, 20, 20), 916, 712],
  [rect(30, -100, 20, 20), 8, 8],
  [rect(30, 900, 20, 20), 8, 730],
])("flips at viewport edges and clamps within an 8px margin (%s)", (target, left, top) => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return this.hasAttribute("data-hover-tooltip") ? rect(0, 0, 100, 30) : target;
  });
  render(<><button title="Position">+</button><HoverTooltip /></>);
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toHaveStyle({ left: `${left}px`, top: `${top}px` });
});

it("positions browser toolbar hints outside native WebContentsView bounds", () => {
  render(
    <>
      <button title="Reload">↻</button>
      <div data-surface-web-id="browser-1" />
      <HoverTooltip />
    </>,
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-hover-tooltip")) return rect(0, 0, 80, 24);
    if (this.hasAttribute("data-surface-web-id")) return rect(400, 70, 500, 600);
    return rect(440, 42, 24, 24);
  });
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  // Below (y=72..96) overlaps native view (y=70..670), so it flips above (y=12..36).
  expect(tooltip()).toHaveStyle({ left: "412px", top: "12px" });
});

it("falls back beside a top-edge button when both below and above cannot clear a native view", () => {
  render(
    <>
      <button title="Close tab">×</button>
      <div data-floating-browser-surface="float-1" />
      <HoverTooltip />
    </>,
  );
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-hover-tooltip")) return rect(0, 0, 80, 24);
    if (this.hasAttribute("data-floating-browser-surface")) return rect(200, 34, 500, 500);
    return rect(350, 8, 24, 24);
  });
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  // Below (y=38..62) hits native view and above (y=-22) does not fit, so it places to the left (x=264, y=8).
  expect(tooltip()).toHaveStyle({ left: "264px", top: "8px" });
});

it.each(["inert", "aria-hidden"])("ignores native view placeholders under a covered %s workspace", (attribute) => {
  render(<><button title="Reload">↻</button><div {...(attribute === "inert" ? { inert: true } : { "aria-hidden": true })}><div data-surface-web-id="covered" /></div><HoverTooltip /></>);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this.hasAttribute("data-hover-tooltip")) return rect(0, 0, 80, 24);
    if (this.hasAttribute("data-surface-web-id")) return rect(400, 70, 500, 600);
    return rect(440, 42, 24, 24);
  });
  fireEvent.pointerOver(screen.getByRole("button")); tick();
  expect(tooltip()).toHaveStyle({ left: "412px", top: "72px" });
});
