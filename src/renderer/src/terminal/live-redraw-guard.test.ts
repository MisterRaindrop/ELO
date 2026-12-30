import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveRedrawGuard } from "./live-redraw-guard";

const redraw = "\x1b[2J\x1b[3J\x1b[H";

function fixture() {
  vi.useFakeTimers();
  const restore = vi.fn();
  const release = vi.fn();
  const begin = vi.fn(() => ({ restore, release }));
  const guard = new LiveRedrawGuard(begin);
  return { guard, begin, restore, release };
}

afterEach(() => { vi.useRealTimers(); });

describe("LiveRedrawGuard", () => {
  it("ignores unarmed clears, screen-only erases and clears outside the activation window", () => {
    const { guard, begin } = fixture();
    guard.inspectChunk(redraw);
    guard.arm();
    guard.inspectChunk("log [3J\x1b[2J\x1b[H\x1b[33J");
    vi.advanceTimersByTime(2_000);
    guard.inspectChunk(redraw);
    expect(begin).not.toHaveBeenCalled();
    expect(guard.active).toBe(false);
    guard.arm(50);
    vi.advanceTimersByTime(49);
    guard.inspectChunk("resize" + redraw + "\x1b[31mhistory");
    expect(begin).toHaveBeenCalledOnce();
    expect(guard.active).toBe(true);
    guard.dispose();
  });

  it.each([
    ["\x1b[2J\x1b[3", "J\x1b[H"],
    ["old\x1b", "[3J"],
    ["old\x1b[", "3J"],
    ["old\x1b", "[", "3", "J"],
    ["\x9b3", "J"],
  ])("recognizes a split clear starting with %j before enqueueing its final chunk", (...chunks) => {
    const { guard, begin } = fixture();
    guard.arm();
    for (const chunk of chunks) {
      expect(guard.active).toBe(false);
      guard.inspectChunk(chunk);
    }
    expect(guard.active).toBe(true);
    expect(begin).toHaveBeenCalledOnce();
    guard.dispose();
  });

  it("drops a partial CSI when the window expires or a reset takes over", () => {
    const { guard, begin } = fixture();
    guard.arm(10);
    guard.inspectChunk("\x1b[3");
    vi.advanceTimersByTime(11);
    guard.arm();
    guard.inspectChunk("J\x1b[3");
    guard.onReset();
    guard.arm();
    guard.inspectChunk("J");
    expect(begin).not.toHaveBeenCalled();
    expect(guard.active).toBe(false);
  });

  it("restores intent while held after 120 ms of silence following the last parse", () => {
    const { guard, restore, release } = fixture();
    guard.arm();
    guard.inspectChunk(redraw);
    guard.onChunkParsed(true);
    vi.advanceTimersByTime(200);
    expect(guard.active).toBe(true);
    guard.onChunkParsed(false);
    vi.advanceTimersByTime(119);
    expect(restore).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(guard.active).toBe(false);
    expect(restore).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledBefore(release);
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renews the quiet period across bursts and slow parses without reacquiring the hold", () => {
    const { guard, begin, release } = fixture();
    guard.arm(50);
    guard.inspectChunk(redraw);
    for (const data of ["first", redraw, "\x1b[32mfinal"]) {
      guard.onChunkParsed(false);
      vi.advanceTimersByTime(100);
      guard.inspectChunk(data);
      vi.advanceTimersByTime(200);
      expect(guard.active).toBe(true);
    }
    expect(begin).toHaveBeenCalledOnce();
    expect(release).not.toHaveBeenCalled();
    guard.onChunkParsed(false);
    vi.advanceTimersByTime(120);
    expect(release).toHaveBeenCalledOnce();
    expect(guard.active).toBe(false);
  });

  it("bounds a continuous or stalled parse at three seconds even across another resize", () => {
    const { guard, begin, restore, release } = fixture();
    guard.arm();
    guard.inspectChunk(redraw);
    vi.advanceTimersByTime(2_900);
    guard.arm();
    guard.inspectChunk(redraw);
    guard.onChunkParsed(false);
    vi.advanceTimersByTime(99);
    expect(guard.active).toBe(true);
    vi.advanceTimersByTime(1);
    expect(guard.active).toBe(false);
    vi.runAllTimers();
    expect(begin).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
  });

  it.each(["onUserScroll", "onReset", "dispose"] as const)("releases immediately on %s without restoring stale intent", (action) => {
    const { guard, begin, restore, release } = fixture();
    guard.arm();
    guard.inspectChunk(redraw);
    guard.onChunkParsed(false);
    guard[action]();
    expect(guard.active).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    guard.onChunkParsed(false);
    guard.inspectChunk(redraw);
    expect(begin).toHaveBeenCalledOnce();
    guard.arm();
    guard.inspectChunk(redraw);
    expect(guard.active).toBe(action !== "dispose");
    guard.dispose();
    vi.runAllTimers();
    expect(restore).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(action === "dispose" ? 1 : 2);
  });

  it("always releases the hold when intent restoration throws", () => {
    const { guard, restore, release } = fixture();
    restore.mockImplementation(() => { throw new Error("terminal closed"); });
    guard.arm();
    guard.inspectChunk(redraw);
    guard.onChunkParsed(false);
    expect(() => vi.advanceTimersByTime(120)).toThrow("terminal closed");
    expect(guard.active).toBe(false);
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });
});
