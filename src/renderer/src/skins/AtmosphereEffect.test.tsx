// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultTuning, skinEffects } from "../../../shared/skins";
import { AtmosphereEffect } from "./AtmosphereEffect";
import { particleCount } from "./atmosphere";

const callbacks = new Map<number, FrameRequestCallback>();
let sequence = 0;
let context: Record<string, ReturnType<typeof vi.fn>>;
let reduced = false;
let resizeCallback: ResizeObserverCallback | undefined;
beforeEach(() => {
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  callbacks.clear(); sequence = 0; reduced = false; resizeCallback = undefined;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callbacks.set(++sequence, callback); return sequence; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => callbacks.delete(id));
  vi.stubGlobal("ResizeObserver", class { constructor(callback: ResizeObserverCallback) { resizeCallback = callback; } observe() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("matchMedia", () => ({ matches: reduced, addEventListener() {}, removeEventListener() {} }));
  context = Object.fromEntries(["clearRect", "setTransform", "save", "restore", "translate", "rotate", "scale", "beginPath", "moveTo", "lineTo", "closePath", "stroke", "arc", "bezierCurveTo", "fill"].map((key) => [key, vi.fn()]));
  context.createRadialGradient = vi.fn(() => ({ addColorStop: vi.fn() }));
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context as unknown as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 600, width: 800, height: 600, toJSON() {} });
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function frame(at: number): void {
  act(() => {
    const pending = [...callbacks.values()];
    callbacks.clear();
    pending.forEach((callback) => callback(at));
  });
}
const tuning = { ...defaultTuning, effect: "sakura" as const };
describe.each(skinEffects.filter((effect) => effect !== "none"))("%s lifecycle", (effect) => {
  const settings = { ...tuning, effect };
  it("stops every scheduled frame on pause, suspension and unmount", () => {
    const { rerender, unmount } = render(<div><AtmosphereEffect tuning={settings} /></div>);
    expect(callbacks.size).toBe(1);
    rerender(<div><AtmosphereEffect tuning={{ ...settings, playing: false }} /></div>);
    expect(callbacks.size).toBe(0);
    rerender(<div><AtmosphereEffect tuning={settings} suspended /></div>);
    expect(callbacks.size).toBe(0);
    rerender(<div><AtmosphereEffect tuning={settings} /></div>);
    expect(callbacks.size).toBe(1); unmount(); expect(callbacks.size).toBe(0);
  });
  it("adds distinct particles when density increases", () => {
    const { rerender } = render(<div><AtmosphereEffect tuning={{ ...settings, density: 0 }} /></div>);
    frame(0);
    expect(context.translate).toHaveBeenCalledTimes(particleCount(effect, 0));
    context.translate.mockClear();
    rerender(<div><AtmosphereEffect tuning={{ ...settings, density: 100 }} /></div>);
    frame(34);
    const positions = context.translate.mock.calls.map(([x, y]) => `${x},${y}`);
    expect(positions).toHaveLength(particleCount(effect, 100));
    expect(new Set(positions).size).toBe(positions.length);
  });
  it("stops when the document is hidden and resumes a single loop", () => {
    const { container } = render(<div><div className="bot-messages" /><AtmosphereEffect tuning={settings} /></div>);
    act(() => container.querySelector(".bot-messages")!.dispatchEvent(new Event("scroll")));
    expect(callbacks.size).toBe(1);
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    act(() => document.dispatchEvent(new Event("visibilitychange")));
    expect(callbacks.size).toBe(0);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    act(() => { document.dispatchEvent(new Event("visibilitychange")); document.dispatchEvent(new Event("visibilitychange")); });
    expect(callbacks.size).toBe(1);
  });
  it("honors reduced motion without measuring masks or drawing particles", () => {
    reduced = true;
    const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
    render(<div><div className="xterm" /><AtmosphereEffect tuning={settings} /></div>);
    expect(callbacks.size).toBe(0);
    expect(measure).not.toHaveBeenCalled();
    expect(context.clearRect).toHaveBeenCalledTimes(2); // clear both previously painted layers
  });
  it("only unmasks terminals when opted in, keeping code, diffs, dialogs and IME protected", () => {
    const scene = (terminalEffects: boolean) => <div>
      <div className="xterm" /><div className="workbench-code" /><div className="workbench-side-diff" />
      <div className="dialog-card" /><div className="composition-view active" /><div className="terminal-view__reconnect-notice" />
      <div className="terminal-error" />
      <AtmosphereEffect tuning={settings} terminalEffects={terminalEffects} />
    </div>;
    const { rerender, unmount } = render(scene(false));
    frame(0);
    expect(context.clearRect).toHaveBeenCalledTimes(9); // two layers, seven masks
    expect(callbacks.size).toBe(1);
    context.clearRect.mockClear(); rerender(scene(true)); frame(34);
    expect(context.clearRect).toHaveBeenCalledTimes(8); // only the terminal mask removed
    expect(callbacks.size).toBe(1);
    context.clearRect.mockClear(); rerender(scene(false)); frame(68);
    expect(context.clearRect).toHaveBeenCalledTimes(9);
    expect(callbacks.size).toBe(1);
    unmount(); expect(callbacks.size).toBe(0);
  });
});
it("refreshes the IME mask on composition even when only its active class changes", () => {
  const { container } = render(<div><div className="xterm"><div className="composition-view" /></div><AtmosphereEffect tuning={tuning} terminalEffects /></div>);
  frame(0);
  const composition = container.querySelector(".composition-view")!;
  context.clearRect.mockClear();
  composition.classList.add("active");
  act(() => composition.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true })));
  expect(callbacks.size).toBe(1); // shared animation and mask refresh
  frame(34);
  expect(context.clearRect).toHaveBeenCalledTimes(3); // two layers, one IME mask
});
it("protects .mh-composition-overlay.active and refreshes masks on style or text mutations without composition events", async () => {
  const { container } = render(
    <div>
      <div className="xterm">
        <div className="mh-composition-overlay"><span className="mh-composition-text" /></div>
      </div>
      <AtmosphereEffect tuning={tuning} terminalEffects />
    </div>,
  );
  frame(0);
  const overlay = container.querySelector<HTMLElement>(".mh-composition-overlay")!;
  const textSpan = overlay.querySelector<HTMLElement>(".mh-composition-text")!;
  context.clearRect.mockClear();

  // Activate and update style without dispatching any composition* event (e.g. PTY echo render)
  overlay.classList.add("active");
  overlay.style.top = "120px";
  await act(async () => { await Promise.resolve(); });
  expect(callbacks.size).toBe(1); // the animation consumes the dirty mask

  frame(34);
  expect(context.clearRect).toHaveBeenCalledTimes(3); // two layers, one overlay mask

  // Updating text inside the overlay also triggers a mask refresh
  context.clearRect.mockClear();
  textSpan.textContent = "继续听写";
  await act(async () => { await Promise.resolve(); });
  expect(callbacks.size).toBe(1);
});
it("keeps firefly positions and home areas aligned when the scene resizes", () => {
  let width = 800, height = 600;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON() {},
  }));
  render(<div><AtmosphereEffect tuning={{ ...tuning, effect: "fireflies" }} /></div>);
  frame(0);
  const [firstX, firstY] = context.translate.mock.calls[0];
  context.translate.mockClear();
  width = 400; height = 300;
  act(() => resizeCallback?.([], {} as ResizeObserver));
  frame(34);
  expect(context.translate.mock.calls[0][0]).toBeCloseTo(firstX / 2);
  expect(context.translate.mock.calls[0][1]).toBeCloseTo(firstY / 2);
});
it("switches between all effects without retaining an old loop or canvases", () => {
  const { container, rerender, unmount } = render(<div><AtmosphereEffect tuning={tuning} /></div>);
  for (const effect of ["fireflies", "leaves", "snow", "none", "sakura"] as const) {
    rerender(<div><AtmosphereEffect tuning={{ ...tuning, effect }} /></div>);
    expect(callbacks.size).toBe(effect === "none" ? 0 : 1);
    expect(container.querySelectorAll("canvas")).toHaveLength(effect === "none" ? 0 : 2);
    container.querySelectorAll("canvas").forEach((canvas) => expect(canvas.dataset.effect).toBe(effect));
  }
  unmount(); expect(callbacks.size).toBe(0);
});
it("does not queue mask measurements or repaint while paused, and refreshes on resume", () => {
  const { container, rerender } = render(<div><div className="bot-messages" /><AtmosphereEffect tuning={{ ...tuning, playing: false }} /></div>);
  const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  measure.mockClear(); context.clearRect.mockClear();
  const list = container.querySelector(".bot-messages")!;
  act(() => { for (let i = 0; i < 20; i += 1) list.dispatchEvent(new Event("scroll")); });
  expect(callbacks.size).toBe(0);
  expect(measure).not.toHaveBeenCalled();
  expect(context.clearRect).not.toHaveBeenCalled();
  rerender(<div><div className="bot-messages" /><AtmosphereEffect tuning={tuning} /></div>);
  frame(0);
  expect(measure).toHaveBeenCalled();
  expect(callbacks.size).toBe(1);
});
it("measures once a frame while something inside scrolls, not once per scroll event", () => {
  const { container } = render(<div><div className="bot-messages" /><AtmosphereEffect tuning={tuning} /></div>);
  const measure = vi.mocked(HTMLElement.prototype.getBoundingClientRect);
  measure.mockClear();
  const list = container.querySelector(".bot-messages")!;
  act(() => { for (let i = 0; i < 20; i += 1) list.dispatchEvent(new Event("scroll")); window.dispatchEvent(new Event("resize")); });
  expect(measure).not.toHaveBeenCalled();
  frame(0);
  expect(measure).toHaveBeenCalledTimes(1);
  for (let i = 1; i < 120; i++) {
    list.dispatchEvent(new Event("scroll"));
    window.dispatchEvent(new Event("resize"));
    frame(i * 1000 / 120);
  }
  expect(measure.mock.calls.length).toBeGreaterThan(20);
  expect(measure.mock.calls.length).toBeLessThanOrEqual(30);
  expect(context.clearRect).toHaveBeenCalledTimes(2 * measure.mock.calls.length);
  act(() => window.dispatchEvent(new Event("blur")));
  list.dispatchEvent(new Event("scroll"));
  expect(callbacks.size).toBe(0);
  act(() => window.dispatchEvent(new Event("focus")));
  expect(callbacks.size).toBe(1);
});
