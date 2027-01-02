// @vitest-environment jsdom
import { holdSnapshotViewport } from "./synchronized-output";
import { afterEach, describe, it, expect, vi } from "vitest";
import {
  createTerminalOutputController,
  createTerminalSizeController,
  createTerminalKeepPolicy,
  validateTerminalApprovalAnswer,
  TERMINAL_KEEP_MS,
} from "./terminal-keep-alive";

afterEach(() => vi.useRealTimers());

describe("Z1 terminal retention", () => {
  it("evicts the least recently shown idle grid at 25, skips busy grids and expires at 24 hours", () => {
    let now = 0;
    const dispose = vi.fn();
    const busy = new Set(["0"]);
    const policy = createTerminalKeepPolicy({ dispose, busy: (id) => busy.has(id), clock: () => now });
    for (let n = 0; n < 24; n++) policy.show(String(n));
    expect(dispose).not.toHaveBeenCalled();
    policy.show("1");
    policy.show("24");
    expect(dispose).toHaveBeenCalledExactlyOnceWith("2");
    now = TERMINAL_KEEP_MS - 1;
    expect(policy.sweep()).toBe(1);
    expect(policy.ids).toHaveLength(24);
    now++;
    policy.sweep();
    expect(policy.ids).toEqual(["0"]);
    busy.clear();
    policy.sweep();
    expect(policy.ids).toEqual([]);
  });
  it("keeps busy terminals even over budget, and drops an explicitly closed tab once", () => {
    const dispose = vi.fn();
    const keep = createTerminalKeepPolicy({ limit: 1, busy: () => true, dispose });
    keep.show("a");
    keep.show("b");
    expect(keep.ids).toEqual(["a", "b"]);
    keep.drop("a");
    keep.drop("a");
    keep.forget("b");
    expect(dispose).toHaveBeenCalledExactlyOnceWith("a");
    expect(keep.ids).toEqual([]);
  });
});

describe("Z2 and Z3 output ordering", () => {
  it("holds an overlapping fallback viewport mask through both write callbacks", () => {
    const element = document.createElement("div");
    element.style.visibility = "visible";
    const terminal = { element };
    const first = holdSnapshotViewport(terminal);
    const second = holdSnapshotViewport(terminal);
    first();
    first();
    expect(element.style.visibility).toBe("hidden");
    second();
    expect(element.style.visibility).toBe("visible");
  });
  it("joins one frame and hides all replay until its parser and anchor have finished", async () => {
    const frames: (() => void)[] = [];
    let finish!: () => void;
    const element = document.createElement("div");
    const log: string[] = [];
    const out = createTerminalOutputController(
      {
        write(data, done) {
          log.push(data);
          if (done) finish = done;
        },
        scrollToBottom() {
          expect(element.style.visibility).toBe("hidden");
          log.push("bottom");
        },
      },
      element,
      (fn) => frames.push(fn),
    );
    out.write("a");
    out.write("b");
    expect(frames).toHaveLength(1);
    frames.shift()?.();
    const restored = out.restore("history");
    out.write("new");
    out.write("er");
    expect(element.style.visibility).toBe("hidden");
    expect(log).toEqual(["ab", "history"]);
    finish();
    await restored;
    expect(log).toEqual(["ab", "history", "bottom", "newer"]);
    expect(element.style.visibility).toBe("");
    const anchor = vi.fn();
    const second = out.restore("history", anchor);
    finish();
    await second;
    expect(anchor).toHaveBeenCalledOnce();
  });
  it("cannot leak output into a replaced viewport or reveal an unfinished overlapping reset", async () => {
    const el = document.createElement("div");
    let done!: () => void;
    const term = {
      write: vi.fn((_: string, cb?: () => void) => {
        if (cb) done = cb;
      }),
      scrollToBottom: vi.fn(),
    };
    const out = createTerminalOutputController(term, el);
    const pending = out.restore("x");
    await expect(out.restore("y")).rejects.toThrow();
    out.write("late");
    out.dispose();
    done();
    await pending;
    expect(term.write).toHaveBeenCalledOnce();
    expect(term.scrollToBottom).not.toHaveBeenCalled();
    expect(el.style.visibility).toBe("");
  });
});

describe("Z4 size", () => {
  it("only measures visible panes, reports just the final grid after 100ms and deduplicates", () => {
    vi.useFakeTimers();
    let visible = false;
    let cols = 80;
    const measure = vi.fn(() => ({ cols, rows: 24 }));
    const term = {
      cols,
      rows: 24,
      resize: vi.fn((x: number) => {
        term.cols = x;
      }),
    };
    const send = vi.fn();
    const size = createTerminalSizeController(term, measure, send, { visible: () => visible });
    expect(size.now()).toBe(false);
    size.changed();
    vi.advanceTimersByTime(100);
    expect(measure).not.toHaveBeenCalled();
    visible = true;
    expect(size.now()).toBe(true);
    expect(term.resize).not.toHaveBeenCalled();
    for (cols = 81; cols <= 90; cols++) {
      size.changed();
      vi.advanceTimersByTime(10);
    }
    cols = 100;
    size.changed();
    vi.advanceTimersByTime(99);
    expect(send).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenLastCalledWith(100, 24);
    expect(term.resize).toHaveBeenCalledTimes(1);
    expect(size.now()).toBe(false);
    size.reset();
    expect(size.now()).toBe(true);
    cols = 1;
    expect(size.now()).toBe(false);
    cols = 150;
    size.changed();
    visible = false;
    vi.advanceTimersByTime(100);
    visible = true;
    size.changed();
    size.dispose();
    vi.advanceTimersByTime(100);
    expect(send).toHaveBeenCalledTimes(3);
  });
});

describe("Z7 approval binding", () => {
  const run = { terminalId: "tab", runId: "one" };
  it.each([null, { ...run, runId: "two" }, { ...run, terminalId: "other" }])("rejects stale targets %o", (current) => {
    const write = vi.fn();
    expect(validateTerminalApprovalAnswer({ ...run }, current, "y", write)).toEqual({
      ok: false,
      message: "这个请求已经失效",
    });
    expect(write).not.toHaveBeenCalled();
  });
  it("cannot replay or reenter an answer", () => {
    const request = { ...run };
    const write = vi.fn(() => {
      expect(validateTerminalApprovalAnswer(request, run, "y", vi.fn(), "en")).toEqual({
        ok: false,
        message: "This request has expired",
      });
    });
    expect(validateTerminalApprovalAnswer(request, run, "y", write)).toEqual({ ok: true });
    expect(validateTerminalApprovalAnswer(request, run, "y", write).ok).toBe(false);
    expect(write).toHaveBeenCalledExactlyOnceWith("y");
  });
});
