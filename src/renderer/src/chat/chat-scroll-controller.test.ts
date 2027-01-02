// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { ChatScrollController, useChatScrollController } from "./chat-scroll-controller";

let controller: ChatScrollController;
let body: HTMLDivElement, scroller: HTMLDivElement, latest: HTMLButtonElement, turn: HTMLDivElement;
let height: number, viewport: number;
let resize: () => void;
const observe = vi.fn(),
  disconnect = vi.fn();
function scrollTo(top: number) {
  scroller.scrollTop = top;
  scroller.dispatchEvent(new Event("scroll"));
}
function wheel(deltaY: number) {
  scroller.dispatchEvent(new WheelEvent("wheel", { deltaY }));
}
function touch(type: string, clientY: number) {
  scroller.dispatchEvent(Object.assign(new Event(type), { touches: [{ clientY }] }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe = observe;
      disconnect = disconnect;
      constructor(callback: () => void) {
        resize = callback;
      }
    },
  );
  height = 2000;
  viewport = 800;
  scroller = document.createElement("div");
  body = document.createElement("div");
  turn = document.createElement("div");
  latest = document.createElement("button");
  scroller.append(body);
  document.body.append(scroller, latest);
  Object.defineProperties(scroller, {
    clientHeight: { get: () => viewport },
    scrollHeight: {
      get: () => height + Math.max(Number.parseFloat(turn.style.minHeight) || 0, Number(turn.dataset.height) || 0),
    },
  });
  controller = new ChatScrollController(scroller, body, latest);
  controller.restore("a");
});
afterEach(() => {
  controller.destroy();
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("A11 turn lift", () => {
  it("glides once over 400ms, stays still throughout the runway, then sticks without a second animation", () => {
    expect(observe).toHaveBeenCalledWith(body);
    expect(observe).toHaveBeenCalledWith(scroller);
    body.append(turn);
    controller.send(turn);
    expect(turn.style.minHeight).toBe("550px");
    vi.advanceTimersByTime(200);
    expect(scroller.scrollTop).toBeGreaterThan(1200);
    expect(scroller.scrollTop).toBeLessThan(1750);
    resize();
    vi.advanceTimersByTime(199);
    expect(scroller.scrollTop).toBeLessThan(1750);
    vi.advanceTimersByTime(1);
    expect(scroller.scrollTop).toBe(1750);
    for (const n of [1, 160, 370, 550]) {
      turn.dataset.height = String(n);
      resize();
      expect(scroller.scrollTop).toBe(1750);
    }
    turn.dataset.height = "551";
    resize();
    expect(scroller.scrollTop).toBe(1751);
    turn.dataset.height = "900";
    resize();
    expect(scroller.scrollTop).toBe(2100);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("honors reduced motion, resizes the runway, and releases the old one", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    body.append(turn);
    controller.send(turn);
    expect(scroller.scrollTop).toBe(1750);
    viewport = 40;
    resize();
    expect(turn.style.minHeight).toBe("0px");
    const next = document.createElement("div");
    controller.send(next);
    expect(turn.hasAttribute("data-latest")).toBe(false);
    expect(turn.style.minHeight).toBe("");
  });
  it("cancels an active lift on the first upward wheel pixel", () => {
    controller.send(turn);
    vi.advanceTimersByTime(64);
    const top = scroller.scrollTop;
    wheel(-1);
    expect(controller.following).toBe(false);
    height += 3000;
    resize();
    vi.advanceTimersByTime(500);
    expect(scroller.scrollTop).toBe(top);
  });
});

describe("A12 scroll intent", () => {
  it("remains detached on growth and reattaches only on movement toward the last 25px", () => {
    wheel(-1);
    scrollTo(1199);
    expect(controller.following).toBe(false);
    height += 2000;
    resize();
    expect(scroller.scrollTop).toBe(1199);
    scrollTo(3174);
    expect(controller.following).toBe(false);
    scrollTo(3175);
    expect(controller.following).toBe(true);
    height += 500;
    resize();
    expect(controller.gap).toBe(0);
  });
  it("shows latest strictly beyond 100px and continues following after a click", () => {
    scrollTo(1100);
    expect(latest.hidden).toBe(true);
    scrollTo(1099);
    expect(latest.hidden).toBe(false);
    latest.click();
    expect(latest.hidden).toBe(true);
    height += 500;
    resize();
    vi.advanceTimersByTime(400);
    expect(controller.gap).toBe(0);
  });
  it("recognizes a one-pixel drag on a scrollbar or touch screen", () => {
    scrollTo(1199);
    expect(controller.following).toBe(false);
    scrollTo(1200);
    expect(controller.following).toBe(true);
    touch("touchstart", 100);
    touch("touchmove", 101);
    expect(controller.following).toBe(false);
    height += 5000;
    resize();
    expect(scroller.scrollTop).toBe(1200);
  });
  it("ignores shrink, viewport clamps, blur and focus while detached", () => {
    height -= 30;
    scrollTo(1170);
    expect(controller.following).toBe(true);
    viewport += 100;
    scrollTo(1070);
    expect(controller.following).toBe(true);
    window.dispatchEvent(new Event("blur"));
    height += 800;
    window.dispatchEvent(new Event("focus"));
    expect(controller.gap).toBe(0);
    scrollTo(900);
    height += 800;
    window.dispatchEvent(new Event("focus"));
    expect(scroller.scrollTop).toBe(900);
    expect(controller.following).toBe(false);
  });
  it("freezes inside a selection and ignores selections elsewhere", () => {
    body.textContent = "select here";
    latest.textContent = "outside";
    const selection = document.getSelection()!;
    selection.selectAllChildren(body);
    document.dispatchEvent(new Event("selectionchange"));
    height += 1000;
    resize();
    expect(scroller.scrollTop).toBe(1200);
    selection.selectAllChildren(latest);
    document.dispatchEvent(new Event("selectionchange"));
    expect(controller.gap).toBe(0);
    height += 10;
    resize();
    expect(controller.gap).toBe(0);
  });
  it("removes observers, listeners and frames on destroy", () => {
    controller.send(turn);
    controller.destroy();
    expect(disconnect).toHaveBeenCalledOnce();
    wheel(-1);
    expect(controller.following).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("A13 restoration", () => {
  it("restores both bottom and reading positions synchronously across DOM swaps", () => {
    scrollTo(573);
    controller.leave("a");
    height = 4000;
    controller.restore("b");
    expect(scroller.scrollTop).toBe(3200);
    controller.leave();
    height = 2000;
    controller.restore("a");
    expect(scroller.scrollTop).toBe(573);
    expect(controller.following).toBe(false);
    height = 5000;
    controller.restore("b");
    expect(scroller.scrollTop).toBe(4200);
    expect(controller.following).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("restores a hook consumer before a sibling layout effect, even after the browser clamps the old DOM", () => {
    controller.destroy();
    const scrollRef = { current: scroller },
      contentRef = { current: body },
      buttonRef = { current: latest };
    const observed: number[] = [];
    const hook = renderHook(
      (id: string) => {
        const instance = useChatScrollController(id, scrollRef, contentRef, buttonRef);
        useLayoutEffect(() => {
          observed.push(scroller.scrollTop);
        }, [id]);
        return instance;
      },
      { initialProps: "first" },
    );
    scrollTo(436);
    // Layout cleanup may see the next session's DOM and its clamped top.
    height = 900;
    scroller.scrollTop = 100;
    hook.rerender("other");
    height = 2000;
    hook.rerender("first");
    expect(observed).toEqual([1200, 100, 436]);
    expect(hook.result.current.current?.following).toBe(false);
    expect(latest.hidden).toBe(false);
    hook.unmount();
  });

  it("keeps the same reading row when history is prepended", () => {
    body.append(turn);
    scrollTo(700);
    let top = -10;
    turn.getBoundingClientRect = () => ({ top, bottom: top + 30 }) as DOMRect;
    controller.prepend(() => {
      height += 300;
      top += 300;
    });
    expect(scroller.scrollTop).toBe(1000);
    expect(controller.following).toBe(false);
  });
});
