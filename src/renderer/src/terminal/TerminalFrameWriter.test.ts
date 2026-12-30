import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalPanePriority } from "./TerminalFrameScheduler";
import { TerminalFrameWriter } from "./TerminalFrameWriter";

function fixture(accelerateLive?: () => boolean, priority?: () => TerminalPanePriority) {
  const page = { visibilityState: "visible" };
  vi.stubGlobal("document", page);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const frames = new Map<number, FrameRequestCallback>();
  let next = 0;
  vi.stubGlobal("requestAnimationFrame", (draw: FrameRequestCallback) => { frames.set(++next, draw); return next; });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  const writes: string[] = [], parsed: (() => void)[] = [];
  const ack = vi.fn();
  const writer = new TerminalFrameWriter((text, done) => { writes.push(text); parsed.push(done); }, ack, priority, accelerateLive);
  return { page, writer, writes, parsed, ack, frames,
    send(data: string, epoch = 1, onResult?: (parsed: boolean) => void) {
      writer.enqueue({ connectionId: "a", data, ack: { chars: data.length, epoch } }, undefined, onResult);
    },
    tick(spentMs = 0) {
      now += 1000 / 120;
      const callbacks = [...frames.values()];
      frames.clear();
      callbacks.forEach((draw) => draw(now - spentMs));
    },
    advance(ms: number) { now += ms; },
  };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe("TerminalFrameWriter", () => {
  it("submits idle echo immediately and coalesces a same-frame burst after the parser releases credit", () => {
    const t = fixture();
    t.send("k");
    expect(t.writes).toEqual(["k"]);
    for (let i = 0; i < 1_000; i++) t.send("x");
    t.tick();
    expect(t.writes).toEqual(["k"]);
    expect(t.ack).not.toHaveBeenCalled();
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 1, 1]]);
    t.tick();
    expect(t.writes).toEqual(["k", "x".repeat(1_000)]);
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 1, 1], ["a", 1_000, 1]]);
    t.advance(50);
    t.send("y");
    expect(t.writes.at(-1)).toBe("y");
    expect(t.frames.size).toBe(0);
  });

  it("reduces the next slice after a slow parse and never cuts a surrogate pair at a frame or packet boundary", () => {
    const t = fixture();
    const first = "x".repeat(16_383) + "\ud83d", second = "\ude80" + "y".repeat(40_000);
    t.send(first);
    t.send(second);
    t.tick();
    expect(t.writes[0]).toHaveLength(16_383);
    t.advance(10);
    t.parsed.shift()!();
    expect(t.ack).not.toHaveBeenCalled();
    t.tick();
    expect(t.writes[1].startsWith("🚀")).toBe(true);
    expect(t.writes[1]).toHaveLength(8_192);
    while (t.parsed.length) { t.parsed.shift()!(); t.tick(); }
    expect(t.writes.join("")).toBe(first + second);
    expect(t.writes.every((text) => !/[\uD800-\uDBFF]$/u.test(text))).toBe(true);
    expect(t.ack.mock.calls).toEqual([["a", first.length, 1], ["a", second.length, 1]]);
  });

  it("sustains a full slice per frame with Chromium's clamped xterm parser timer", () => {
    const t = fixture();
    t.send("x".repeat(100_000));
    t.tick();
    t.advance(5.5);
    t.parsed.shift()!();
    t.tick();
    expect(t.writes[1].length).toBeGreaterThanOrEqual(t.writes[0].length);
  });

  it("leaves room for other panes when its frame callback runs late", () => {
    const t = fixture();
    t.send("x".repeat(80_000));
    t.tick(6);
    expect(t.writes[0]).toHaveLength(2_048);
    t.parsed.shift()!();
    t.tick();
    expect(t.writes[1]).toHaveLength(16_384);
  });

  it("replays a sliced snapshot on its source grid and finishes it before live output or a later epoch", () => {
    const t = fixture();
    const replay = { before: vi.fn(), progress: vi.fn(), after: vi.fn() };
    const snapshot = "s".repeat(50_000);
    t.send("old");
    t.writer.enqueue({ connectionId: "a", data: snapshot, ack: { chars: 123, epoch: 2 } }, replay);
    t.send("live", 3);
    expect(replay.before).not.toHaveBeenCalled();
    t.parsed.shift()!();
    t.tick();
    expect(replay.before).toHaveBeenCalledOnce();
    expect(replay.after).not.toHaveBeenCalled();
    expect(replay.progress).not.toHaveBeenCalled();
    while (t.parsed.length) { t.parsed.shift()!(); t.tick(); }
    expect(t.writes.join("")).toBe("old" + snapshot + "live");
    expect(t.writes.at(-1)).toBe("live");
    expect(replay.after.mock.calls).toEqual([[true]]);
    expect(replay.progress).toHaveBeenCalledTimes(t.writes.length - 3); // old, final slice, live
    expect(t.ack.mock.calls).toEqual([["a", 3, 1], ["a", 123, 2], ["a", 4, 3]]);
  });

  it("parses a megabyte reset from one display tick with one outstanding slice and paces the live tail", () => {
    const t = fixture();
    const replay = { before: vi.fn(), after: vi.fn() };
    const snapshot = "界".repeat(1_048_576);
    t.writer.enqueue({ connectionId: "a", data: snapshot, reset: true, ack: { chars: 100, epoch: 2 } }, replay);
    t.send("live", 3);
    t.tick();
    while (t.parsed.length) {
      expect(t.parsed).toHaveLength(1);
      expect(t.frames.size).toBe(0);
      expect(t.ack).not.toHaveBeenCalled();
      t.parsed.shift()!();
    }
    expect(t.writes.join("")).toBe(snapshot);
    expect(replay.after).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.ack.mock.calls).toEqual([["a", 100, 2]]);
    t.tick();
    expect(t.writes.at(-1)).toBe("live");
    t.parsed.shift()!();
    t.writer.dispose();
  });

  it.each(["flush", "dispose"] as const)("returns only the remaining reset credit on %s after a partial ACK", (action) => {
    const t = fixture();
    const replay = { before: vi.fn(), after: vi.fn() };
    t.writer.enqueue({ connectionId: "a", data: "s".repeat(160_000), reset: true, ack: { chars: 10_000, epoch: 4 } }, replay);
    t.advance(2_500);
    t.tick(6);
    expect(t.ack).not.toHaveBeenCalled();
    t.advance(2_500);
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 128, 4]]);
    t.writer[action]();
    for (const done of t.parsed.splice(0)) done();
    expect(t.ack.mock.calls).toEqual([["a", 128, 4], ["a", 1_024, 4], ["a", 8_848, 4]]);
    expect(replay.after).toHaveBeenCalledExactlyOnceWith(action === "flush");
  });

  it("drains in order when rAF is suspended and resumes scheduling after the last background parse", () => {
    const t = fixture();
    t.send("a");
    t.send("b");
    t.page.visibilityState = "hidden";
    t.writer.flush();
    t.send("c", 2);
    expect(t.frames.size).toBe(0);
    expect(t.writes.join("")).toBe("abc");
    t.page.visibilityState = "visible";
    t.send("d");
    for (const parsed of t.parsed.splice(0)) parsed();
    t.tick();
    expect(t.writes.join("")).toBe("abcd");
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 1, 1], ["a", 1, 1], ["a", 1, 2], ["a", 1, 1]]);
  });

  it("releases partial, outstanding and unsent credit exactly once on disposal", () => {
    const t = fixture();
    t.send("u".repeat(40_000));
    t.tick();
    t.send("tail", 3);
    const pending = t.parsed.shift()!;
    t.writer.dispose();
    pending();
    t.tick();
    expect(t.writes).toHaveLength(1);
    expect(t.frames.size).toBe(0);
    expect(t.ack.mock.calls).toEqual([["a", 40_000, 1], ["a", 4, 3]]);
  });
});

describe("live redraw acceleration", () => {
  it("parses a large live packet from one frame with one pending slice and one final ACK", () => {
    const t = fixture(() => true);
    const result = vi.fn();
    const data = "界".repeat(1_580_000);
    t.writer.enqueue({ connectionId: "a", data, ack: { chars: 1234, epoch: 7 } }, undefined, result);
    t.tick();
    while (t.parsed.length) {
      expect(t.parsed).toHaveLength(1);
      expect(t.frames.size).toBe(0);
      expect(t.ack).not.toHaveBeenCalled();
      expect(result).not.toHaveBeenCalled();
      t.advance(30);
      t.parsed.shift()!();
    }
    expect(t.writes.join("")).toBe(data);
    expect(t.writes.slice(0, -1).every((slice) => slice.length === 16_384)).toBe(true);
    expect(t.ack.mock.calls).toEqual([["a", 1234, 7]]);
    expect(result).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.writer.hasMoreQueued).toBe(false);
    t.writer.dispose();
  });

  it("continues through coalesced, partial and subsequent packets without mixing their credit", () => {
    const t = fixture(() => true, () => "visible");
    const result = vi.fn();
    const report = (parsed: boolean) => result(parsed, t.writer.hasMoreQueued);
    t.send("a".repeat(1_000), 1, report);
    t.send("b".repeat(20_000), 1, report);
    t.send("tail", 2, report);
    t.tick();
    t.parsed.shift()!();
    expect(t.writes.map((text) => text.length)).toEqual([16_384, 4_616]);
    expect(t.parsed).toHaveLength(1);
    expect(t.ack.mock.calls).toEqual([["a", 1_000, 1]]);
    t.parsed.shift()!();
    expect(t.writes.at(-1)).toBe("tail");
    expect(t.parsed).toHaveLength(1);
    expect(t.ack.mock.calls).toEqual([["a", 1_000, 1], ["a", 20_000, 1]]);
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 1_000, 1], ["a", 20_000, 1], ["a", 4, 2]]);
    expect(result.mock.calls).toEqual([[true, true], [true, true], [true, false]]);
    expect(t.frames.size).toBe(0);
    t.writer.dispose();
  });

  it("does not submit a second slice from a frame queued by an onResult callback", () => {
    const t = fixture(() => true);
    t.send("first", 1, () => t.send("b".repeat(20_000), 2));
    t.parsed.shift()!();
    expect(t.parsed).toHaveLength(1);
    t.tick();
    expect(t.parsed).toHaveLength(1);
    t.parsed.shift()!();
    expect(t.writes.at(-1)).toHaveLength(3_616);
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 5, 1], ["a", 20_000, 2]]);
    t.writer.dispose();
  });

  it.each(["disabled", "background", "hidden"])("resamples %s state before submitting the next live slice", (state) => {
    let active = true;
    let pane: TerminalPanePriority = "focused";
    const t = fixture(() => active, () => pane);
    t.send("x".repeat(20_000));
    t.tick();
    if (state === "disabled") active = false;
    if (state === "background") pane = "background";
    if (state === "hidden") t.page.visibilityState = "hidden";
    t.parsed.shift()!();
    expect(t.writes).toHaveLength(1);
    expect(t.ack).not.toHaveBeenCalled();
    if (state === "hidden") t.writer.flush();
    else t.tick();
    t.parsed.shift()!();
    expect(t.ack.mock.calls).toEqual([["a", 20_000, 1]]);
    t.writer.dispose();
  });

  it("returns to frame pacing when onResult ends the hold and never accelerates across a reset", () => {
    let active = true;
    const t = fixture(() => active);
    const replay = { before: vi.fn(), after: vi.fn() };
    t.send("first", 1, () => { active = false; });
    t.send("second", 2);
    t.writer.enqueue({ connectionId: "a", data: "reset", reset: true }, replay);
    t.send("tail", 3);
    t.parsed.shift()!();
    expect(t.writes).toEqual(["first"]);
    active = true;
    t.tick();
    t.parsed.shift()!();
    expect(t.writes).toEqual(["first", "second"]);
    expect(replay.before).not.toHaveBeenCalled();
    t.tick();
    t.parsed.shift()!();
    expect(replay.after).toHaveBeenCalledExactlyOnceWith(true);
    expect(t.writes.at(-1)).toBe("reset");
    t.tick();
    t.parsed.shift()!();
    expect(t.writes.at(-1)).toBe("tail");
    t.writer.dispose();
  });

  it("never recurses when xterm parses live data synchronously", () => {
    const t = fixture();
    const write = vi.fn((_text: string, done: () => void) => done());
    const writer = new TerminalFrameWriter(write, t.ack, undefined, () => true);
    writer.enqueue({ connectionId: "a", data: "x".repeat(20_000), ack: { chars: 20_000, epoch: 1 } });
    t.tick();
    expect(write).toHaveBeenCalledOnce();
    expect(t.ack).not.toHaveBeenCalled();
    t.tick();
    expect(write).toHaveBeenCalledTimes(2);
    expect(t.ack.mock.calls).toEqual([["a", 20_000, 1]]);
    writer.dispose();
  });
});

describe("window terminal frame budget", () => {
  it("shares one RAF and one parser budget across eight busy panes and samples focus at dispatch", () => {
    const t = fixture();
    const order: number[] = [];
    const sizes: number[] = [];
    let focused = 0;
    const writers = Array.from({ length: 8 }, (_, index) => new TerminalFrameWriter((text, done) => {
      order.push(index);
      sizes.push(text.length);
      done(); // Even a synchronous xterm must not take two slices per frame.
    }, t.ack, () => index === focused ? "focused" : index === 7 ? "background" : "visible"));
    for (const [index, writer] of writers.entries()) {
      writer.enqueue({ connectionId: String(index), data: "a".repeat(250_000) });
    }
    expect(t.frames.size).toBe(1);
    focused = 6;
    t.tick();
    expect(order).toEqual([6, 0]);
    expect(sizes).toEqual([16_384, 16_384]);
    for (let i = 0; i < 8; i++) {
      expect(t.frames.size).toBe(1);
      const before = sizes.length;
      t.tick();
      expect(sizes.slice(before).reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(32_768);
    }
    expect(new Set(order).size).toBe(8);
    for (const writer of writers) writer.dispose();
    expect(t.frames.size).toBe(0);
  });

  it("charges slow synchronous work and late-frame slices once across panes", () => {
    const t = fixture();
    const sizes: number[] = [];
    const writers = Array.from({ length: 8 }, () => new TerminalFrameWriter((text, done) => {
      sizes.push(text.length);
      t.advance(3);
      done();
    }, t.ack));
    for (const writer of writers) writer.enqueue({ connectionId: "c", data: "x".repeat(8_000) });
    t.tick();
    expect(sizes).toEqual([8_000]);
    t.tick(6);
    expect(sizes).toEqual([8_000, 2_048]);
    for (const writer of writers) writer.dispose();
  });

  it("limits the idle echo bypass to one focused pane, ahead of snapshots and hidden work", () => {
    const t = fixture();
    const order: string[] = [];
    const writer = (pane: "focused" | "visible" | "background") =>
      new TerminalFrameWriter((text, done) => { order.push(text); done(); }, t.ack, () => pane);
    writer("background").enqueue({ connectionId: "a", data: "hidden" });
    writer("focused").enqueue({ connectionId: "b", data: "replay" }, { before() {}, after() {} });
    writer("visible").enqueue({ connectionId: "c", data: "visible" });
    writer("focused").enqueue({ connectionId: "d", data: "echo" });
    writer("focused").enqueue({ connectionId: "e", data: "echo2" });
    expect(order).toEqual(["echo"]);
    t.tick();
    expect(order).toEqual(["echo", "echo2", "visible", "replay", "hidden"]);
    expect(t.frames.size).toBe(0);
  });
});

describe("write failures", () => {
  it("releases credit for a rejected write without reporting parse success", () => {
    const t = fixture();
    const result = vi.fn();
    const writer = new TerminalFrameWriter(() => { throw new Error("watermark"); }, t.ack);
    writer.enqueue({ connectionId: "a", data: "hello", ack: { chars: 5, epoch: 3 } }, undefined, result);
    expect(t.ack.mock.calls).toEqual([["a", 5, 3]]);
    expect(result.mock.calls).toEqual([[false]]);
    writer.dispose();
    expect(t.ack).toHaveBeenCalledOnce();
  });

  it("keeps a failed slice failed through the final parse, including a partial coalesced packet", () => {
    const t = fixture();
    const results = [vi.fn(), vi.fn(), vi.fn()];
    const after = vi.fn();
    let writes = 0;
    const writer = new TerminalFrameWriter((_, done) => {
      if ([1, 3].includes(++writes)) throw new Error("parser full");
      done();
    }, t.ack);
    const data = "a".repeat(20_000);
    writer.enqueue({ connectionId: "a", data: "x".repeat(600), ack: { chars: 600, epoch: 1 } }, undefined, results[0]);
    writer.enqueue({ connectionId: "a", data, ack: { chars: data.length, epoch: 1 } }, undefined, results[1]);
    writer.enqueue({ connectionId: "a", data: data.repeat(2), reset: true, ack: { chars: 42, epoch: 2 } },
      { before() {}, after }, results[2]);
    for (let i = 0; i < 6; i++) t.tick();
    expect(t.ack.mock.calls).toEqual([["a", 600, 1], ["a", 20_000, 1], ["a", 42, 2]]);
    for (const result of results) expect(result.mock.calls).toEqual([[false]]);
    expect(after.mock.calls).toEqual([[false]]);
  });
});
