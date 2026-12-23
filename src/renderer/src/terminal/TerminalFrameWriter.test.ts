import { afterEach, describe, expect, it, vi } from "vitest";
import { TerminalFrameWriter } from "./TerminalFrameWriter";

function fixture() {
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
  const writer = new TerminalFrameWriter((text, done) => { writes.push(text); parsed.push(done); }, ack);
  return { page, writer, writes, parsed, ack, frames,
    send(data: string, epoch = 1) { writer.enqueue({ connectionId: "a", data, ack: { chars: data.length, epoch } }); },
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
    const replay = { before: vi.fn(), after: vi.fn() };
    const snapshot = "s".repeat(50_000);
    t.send("old");
    t.writer.enqueue({ connectionId: "a", data: snapshot, ack: { chars: 123, epoch: 2 } }, replay);
    t.send("live", 3);
    expect(replay.before).not.toHaveBeenCalled();
    t.parsed.shift()!();
    t.tick();
    expect(replay.before).toHaveBeenCalledOnce();
    expect(replay.after).not.toHaveBeenCalled();
    while (t.parsed.length) { t.parsed.shift()!(); t.tick(); }
    expect(t.writes.join("")).toBe("old" + snapshot + "live");
    expect(t.writes.at(-1)).toBe("live");
    expect(replay.after.mock.calls).toEqual([[true]]);
    expect(t.ack.mock.calls).toEqual([["a", 3, 1], ["a", 123, 2], ["a", 4, 3]]);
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
