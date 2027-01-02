// @vitest-environment jsdom

import { act, cleanup, renderHook } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BusyController,
  createEnterSubmitHandler,
  createHoverIntentController,
  createHoverPrefetcher,
  createOptimisticRunner,
  isImeComposing,
  useBusyDelay,
  useKeepPlaceAnchor,
  useOptimisticAction,
  usePointerPauseSort,
} from "./index";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("F22 keyboard submission", () => {
  it.each([
    { isComposing: true },
    { keyCode: 229 },
    { nativeEvent: { isComposing: true } },
    { nativeEvent: { keyCode: 229 } },
  ])("leaves Enter and Escape to the IME for %j", (flags) => {
    expect(isImeComposing(flags)).toBe(true);
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const preventDefault = vi.fn();
    const handle = createEnterSubmitHandler({ onSubmit, onCancel });
    for (const key of ["Enter", "Escape"]) handle({ ...flags, key, preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it("submits single lines, preserves multiline Shift+Enter, and cancels only the current layer", () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const handle = createEnterSubmitHandler<KeyboardEvent>({ onSubmit, onCancel, multiline: true });
    const event = (key: string, shiftKey = false) => new KeyboardEvent("keydown", { key, shiftKey, cancelable: true });
    const newline = event("Enter", true);
    handle(newline);
    handle(event("a"));
    expect(newline.defaultPrevented).toBe(false);
    expect(onSubmit).not.toHaveBeenCalled();
    const enter = event("Enter");
    handle(enter);
    handle(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onSubmit).toHaveBeenCalledOnce();
    const cancel = event("Escape");
    handle(cancel);
    expect(cancel.defaultPrevented).toBe(true);
    expect(cancel.cancelBubble).toBe(true);
    expect(onCancel).toHaveBeenCalledOnce();
    const single = createEnterSubmitHandler<KeyboardEvent>({ onSubmit });
    single(newline);
    expect(onSubmit).toHaveBeenCalledTimes(2);
    const unhandled = event("Escape");
    single(unhandled);
    expect(unhandled.defaultPrevented).toBe(false);
  });
});

describe("F7 and F8 waiting feedback", () => {
  it("uses elapsed time from start for 200ms, 5s, and 30s with no duplicate starts", () => {
    const changed = vi.fn();
    const busy = new BusyController(changed);
    expect(busy.phase).toBe("idle");
    busy.start();
    vi.advanceTimersByTime(199);
    busy.start();
    expect(busy.phase).toBe("grace");
    expect(busy.visible).toBe(false);
    vi.advanceTimersByTime(1);
    expect(busy.phase).toBe("busy");
    expect(busy.visible).toBe(true);
    vi.advanceTimersByTime(4799);
    expect(busy.phase).toBe("busy");
    vi.advanceTimersByTime(1);
    expect(busy.phase).toBe("slow");
    vi.advanceTimersByTime(24999);
    expect(busy.phase).toBe("slow");
    vi.advanceTimersByTime(1);
    expect(busy.phase).toBe("stalled");
    busy.stop();
    expect(changed.mock.calls.flat()).toEqual(["grace", "busy", "slow", "stalled", "idle"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never flashes during grace, holds for 400ms from appearance, and cancels delayed hiding on restart", () => {
    const busy = new BusyController();
    busy.start();
    vi.advanceTimersByTime(199);
    busy.stop();
    vi.runAllTimers();
    expect(busy.phase).toBe("idle");
    busy.start();
    vi.advanceTimersByTime(220);
    busy.stop();
    busy.stop();
    vi.advanceTimersByTime(379);
    expect(busy.visible).toBe(true);
    vi.advanceTimersByTime(1);
    expect(busy.visible).toBe(false);
    busy.start();
    vi.advanceTimersByTime(201);
    busy.stop();
    vi.advanceTimersByTime(100);
    busy.start();
    vi.advanceTimersByTime(300);
    expect(busy.phase).toBe("busy");
    busy.stop();
    expect(busy.visible).toBe(false);
  });

  it("lets a real result replace the indicator immediately and tears down all timers", () => {
    const busy = new BusyController(vi.fn(), { delay: 10, hold: 50, slowAfter: 100, stalledAfter: 200 });
    busy.start();
    vi.advanceTimersByTime(10);
    expect(busy.visible).toBe(true);
    busy.stop(true);
    expect(busy.phase).toBe("idle");
    busy.start();
    vi.advanceTimersByTime(12);
    busy.stop();
    busy.stop(true);
    expect(busy.phase).toBe("idle");
    busy.start();
    busy.dispose();
    expect(vi.getTimerCount()).toBe(0);
    expect(busy.phase).toBe("idle");
  });

  it("preserves the hold across hook renders, handles result arrival and unmounts under Strict Mode", () => {
    const hook = renderHook(({ pending, ready }) => useBusyDelay(pending, { resultReady: ready }), {
      initialProps: { pending: true, ready: false },
      wrapper: StrictMode,
    });
    expect(hook.result.current).toEqual({ phase: "grace", visible: false });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    hook.rerender({ pending: false, ready: false });
    expect(hook.result.current).toEqual({ phase: "busy", visible: true });
    hook.rerender({ pending: false, ready: true });
    expect(hook.result.current).toEqual({ phase: "idle", visible: false });
    hook.rerender({ pending: true, ready: false });
    hook.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("F1, F5 and F23 optimistic requests", () => {
  it("applies synchronously before commit, rolls back the current failure, and exposes a retry", async () => {
    const runner = createOptimisticRunner();
    const request = deferred<string>();
    const error = new Error("offline");
    const apply = vi.fn();
    const revert = vi.fn();
    const commit = vi.fn().mockReturnValueOnce(request.promise).mockResolvedValueOnce("saved");
    const failed = vi.fn();
    const promise = runner.run("pin:1", { apply, commit, revert, failed });
    expect(apply).toHaveBeenCalledBefore(commit);
    expect(performance.now()).toBe(0);
    request.reject(error);
    await promise;
    expect(revert).toHaveBeenCalledBefore(failed);
    expect(failed).toHaveBeenCalledWith(error, expect.any(Function));
    await expect(failed.mock.calls[0][1]()).resolves.toBe("saved");
    expect(apply).toHaveBeenCalledTimes(2);
    expect(revert).toHaveBeenCalledOnce();
  });

  it("ignores late failures after both success and a third request, keeping unrelated keys independent", async () => {
    const runner = createOptimisticRunner();
    const stale = deferred();
    const active = deferred();
    const revert = vi.fn();
    const failed = vi.fn();
    const action = { apply: vi.fn(), revert, failed };
    const one = runner.run("row", { ...action, commit: () => stale.promise });
    await runner.run("row", { ...action, commit: async () => {} });
    const three = runner.run("row", { ...action, commit: () => active.promise });
    stale.reject(new Error("obsolete"));
    await one;
    expect(revert).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    await runner.run("another", {
      ...action,
      commit: async () => {
        throw new Error("other");
      },
    });
    active.reject(new Error("newest"));
    await three;
    expect(revert).toHaveBeenCalledTimes(2);
    expect(failed.mock.calls.map(([error]) => error.message)).toEqual(["other", "newest"]);
  });

  it("returns unhandled errors only after rollback and waits for irreversible results", async () => {
    const runner = createOptimisticRunner();
    const revert = vi.fn();
    await expect(
      runner.run("toggle", {
        apply: vi.fn(),
        revert,
        commit: async () => {
          throw new Error("retry");
        },
      }),
    ).rejects.toThrow("retry");
    expect(revert).toHaveBeenCalledOnce();
    const request = deferred<string>();
    const apply = vi.fn();
    const promise = runner.runIrreversible("delete", { commit: () => request.promise, apply });
    vi.advanceTimersByTime(30000);
    expect(apply).not.toHaveBeenCalled();
    request.resolve("confirmed");
    await promise;
    expect(apply).toHaveBeenCalledWith("confirmed");
    const failed = vi.fn();
    await runner.runIrreversible("send", {
      apply,
      commit: async () => {
        throw new Error("denied");
      },
      failed,
    });
    expect(apply).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledOnce();
  });

  it("retains the sequence across renders and suppresses callbacks after unmount", async () => {
    const { result, rerender, unmount } = renderHook(useOptimisticAction);
    const runner = result.current;
    rerender();
    expect(result.current).toBe(runner);
    const request = deferred();
    const revert = vi.fn();
    const failed = vi.fn();
    const done = runner.run("name", { apply: vi.fn(), revert, failed, commit: () => request.promise });
    unmount();
    request.reject(new Error("gone"));
    await done;
    expect(revert).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
  });
});

describe("F19 hover intent", () => {
  it.each([
    ["card", 300, 150],
    ["dot", 75, 200],
    ["tooltip", 300, 0],
  ] as const)("shows and hides a %s at its exact boundaries", (kind, open, close) => {
    const show = vi.fn();
    const hide = vi.fn();
    const hover = createHoverIntentController<string>({ kind, show, hide, eventTarget: null });
    hover.enter("item", "touch");
    vi.advanceTimersByTime(500);
    expect(show).not.toHaveBeenCalled();
    hover.enter("item");
    vi.advanceTimersByTime(open - 1);
    hover.enter("item");
    expect(show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(show).toHaveBeenCalledWith("item");
    hover.leave();
    if (close) {
      vi.advanceTimersByTime(close - 1);
      expect(hide).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
    }
    expect(hide).toHaveBeenCalledWith("item");
    hover.dispose();
    expect(hide).toHaveBeenCalledOnce();
  });

  it("preserves an interactive card while crossing to it, and cancels a pending show on leave", () => {
    const show = vi.fn();
    const hide = vi.fn();
    const hover = createHoverIntentController<string>({ kind: "card", show, hide });
    hover.enter("first");
    vi.advanceTimersByTime(299);
    hover.leave();
    hover.enter("second");
    vi.advanceTimersByTime(300);
    hover.leave();
    vi.advanceTimersByTime(149);
    hover.enter("second");
    vi.advanceTimersByTime(500);
    expect(show.mock.calls.flat()).toEqual(["second"]);
    expect(hide).not.toHaveBeenCalled();
    hover.dispose();
    expect(hide).toHaveBeenCalledOnce();
  });

  it("switches tooltips instantly at 199ms and waits again at 200ms", () => {
    const show = vi.fn();
    const hover = createHoverIntentController<string>({ kind: "tooltip", show, hide: vi.fn() });
    hover.enter("one");
    vi.advanceTimersByTime(300);
    hover.leave();
    vi.advanceTimersByTime(199);
    hover.enter("two");
    expect(show).toHaveBeenLastCalledWith("two");
    hover.leave();
    vi.advanceTimersByTime(200);
    hover.enter("three");
    expect(show).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(300);
    expect(show).toHaveBeenLastCalledWith("three");
    hover.dispose();
  });

  it.each(["pointerdown", "click", "keydown", "wheel", "scroll"])(
    "dismisses immediately on %s, including during opening",
    (event) => {
      const show = vi.fn();
      const hide = vi.fn();
      const events = new EventTarget();
      const remove = vi.spyOn(events, "removeEventListener");
      const hover = createHoverIntentController<string>({ kind: "tooltip", show, hide, eventTarget: events });
      hover.enter("first");
      vi.advanceTimersByTime(300);
      events.dispatchEvent(new Event(event));
      expect(hide).toHaveBeenCalledWith("first");
      hover.enter("next");
      events.dispatchEvent(new Event(event));
      vi.advanceTimersByTime(300);
      expect(show).toHaveBeenCalledOnce();
      hover.dispose();
      expect(remove).toHaveBeenCalledWith(event, hover.dismiss, true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe("F6 read-only prefetch", () => {
  const point = (clientX: number, timeStamp: number, clientY = 0) => ({ clientX, clientY, timeStamp });

  it("requires measured velocity below 0.3px/ms, ignores touch, and immediately accepts keyboard focus", () => {
    const read = vi.fn().mockResolvedValue(undefined);
    const prefetch = createHoverPrefetcher({ read });
    prefetch.pointerMove("a", point(0, 0));
    prefetch.pointerMove("a", point(3, 10)); // exactly 0.3
    prefetch.pointerMove("a", point(3, 10));
    prefetch.pointerMove("a", point(5, 20, 3));
    prefetch.pointerMove("b", point(5, 30, 3)); // first sample on another row
    prefetch.pointerMove("b", { ...point(6, 40, 3), pointerType: "touch" });
    expect(read).not.toHaveBeenCalled();
    prefetch.pointerMove("b", point(7.99, 40, 3));
    prefetch.focus("b");
    prefetch.focus("c");
    expect(read.mock.calls.map(([key]) => key)).toEqual(["b", "c"]);
    prefetch.dispose();
  });

  it("prefetches a stationary pointer once per hover, even if the read finishes between moves", async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    const prefetch = createHoverPrefetcher({ read });
    prefetch.pointerMove("skip", point(5, 0));
    prefetch.cancel("skip");
    prefetch.pointerMove("rest", point(50, 1));
    await vi.advanceTimersByTimeAsync(17);
    expect(read.mock.calls.map(([key]) => key)).toEqual(["rest"]);
    prefetch.pointerMove("rest", point(51, 18));
    await vi.advanceTimersByTimeAsync(20);
    expect(read).toHaveBeenCalledOnce();
    prefetch.cancel("rest");
    prefetch.pointerMove("rest", point(52, 39));
    await vi.advanceTimersByTimeAsync(17);
    expect(read).toHaveBeenCalledTimes(2);
    prefetch.dispose();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deduplicates queued and active reads, releases slots on settlement, and cancels both kinds", async () => {
    const requests = [deferred(), deferred(), deferred(), deferred()];
    const signals = new Map<string, AbortSignal>();
    let started = 0;
    const prefetch = createHoverPrefetcher({
      read: (key: string, signal) => {
        signals.set(key, signal);
        return requests[started++].promise;
      },
    });
    for (const key of ["a", "b", "b", "c", "d", "d"]) prefetch.focus(key);
    expect(started).toBe(2);
    prefetch.cancel("c");
    prefetch.cancel("a");
    expect(signals.get("a")?.aborted).toBe(true);
    expect(started).toBe(2);
    requests[0].resolve();
    await Promise.resolve();
    expect([...signals.keys()]).toEqual(["a", "b", "d"]);
    prefetch.focus("e");
    requests[1].resolve();
    await Promise.resolve();
    expect(started).toBe(4);
    prefetch.focus("f");
    prefetch.dispose();
    expect(signals.get("d")?.aborted).toBe(true);
    expect(signals.get("e")?.aborted).toBe(true);
    requests[2].resolve();
    requests[3].resolve();
    await Promise.resolve();
    prefetch.focus("g");
    expect(started).toBe(4);
  });

  it("ignores abort failures, allows a fresh read of the same key and reports real failures", async () => {
    const old = deferred();
    const next = deferred();
    const onError = vi.fn();
    const read = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(next.promise);
    const prefetch = createHoverPrefetcher({ read, onError });
    prefetch.focus("same");
    prefetch.cancel("same");
    prefetch.focus("same");
    old.reject(new Error("cancelled"));
    await Promise.resolve();
    prefetch.focus("same");
    expect(read).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
    const error = new Error("offline");
    next.reject(error);
    await Promise.resolve();
    expect(onError).toHaveBeenCalledWith(error, "same");
    prefetch.dispose();
  });
});

describe("F16 scroll anchoring", () => {
  function fixture() {
    const box = document.createElement("div");
    const row = box.appendChild(document.createElement("button"));
    box.style.overflowY = "auto";
    Object.defineProperties(box, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
    box.scrollTop = 40;
    document.body.append(box);
    let offset = 100;
    vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => new DOMRect(0, offset - box.scrollTop, 20, 20));
    return {
      row,
      box,
      move: (by: number) => {
        offset += by;
      },
    };
  }

  it("corrects immediately, follows the animation for 250ms, and stops on completion", () => {
    const { row, box, move } = fixture();
    try {
      const { result } = renderHook(useKeepPlaceAnchor);
      result.current(row, () => move(32));
      expect(box.scrollTop).toBe(72);
      expect(row.getBoundingClientRect().top).toBe(60);
      vi.advanceTimersByTime(224);
      move(-20);
      vi.advanceTimersByTime(16);
      expect(row.getBoundingClientRect().top).toBe(60);
      vi.advanceTimersByTime(16);
      move(12);
      vi.advanceTimersByTime(32);
      expect(box.scrollTop).toBe(52);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      box.remove();
    }
  });

  it("cancels a prior animation, respects user scrolling, and releases the frame on unmount", () => {
    const { row, box, move } = fixture();
    try {
      const { result, unmount } = renderHook(useKeepPlaceAnchor);
      result.current(row, () => move(10));
      result.current(row, () => move(-5));
      expect(vi.getTimerCount()).toBe(1);
      box.scrollTop = 80;
      vi.advanceTimersByTime(16);
      expect(box.scrollTop).toBe(80);
      expect(vi.getTimerCount()).toBe(0);
      result.current(row, () => move(10));
      unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      box.remove();
    }
  });
});

describe("F18 pointer pause", () => {
  it("coalesces to the latest sort and waits for both pointer leave and menu close, in either order", () => {
    const { result, rerender } = renderHook((open) => usePointerPauseSort(open), { initialProps: false });
    const first = vi.fn();
    const latest = vi.fn();
    result.current.requestSort(first);
    expect(first).toHaveBeenCalledOnce();
    result.current.onPointerEnter();
    result.current.requestSort(first);
    result.current.requestSort(latest);
    rerender(true);
    result.current.onPointerLeave();
    expect(latest).not.toHaveBeenCalled();
    rerender(false);
    expect(latest).toHaveBeenCalledOnce();
    expect(first).toHaveBeenCalledOnce();
    rerender(true);
    result.current.requestSort(latest);
    result.current.onPointerEnter();
    rerender(false);
    expect(latest).toHaveBeenCalledOnce();
    result.current.onPointerLeave();
    result.current.onPointerLeave();
    expect(latest).toHaveBeenCalledTimes(2);
  });

  it("does not pause on touch or flush pending work after unmount", () => {
    const { result, unmount } = renderHook(() => usePointerPauseSort());
    const sort = vi.fn();
    result.current.onPointerEnter({ pointerType: "touch" });
    result.current.requestSort(sort);
    result.current.onPointerEnter();
    result.current.requestSort(sort);
    unmount();
    result.current.onPointerLeave();
    expect(sort).toHaveBeenCalledOnce();
  });
});
