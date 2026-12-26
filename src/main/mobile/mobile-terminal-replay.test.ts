import { describe, expect, it } from "vitest";
import {
  MobileTerminalReplay, TerminalReplayBudget, TERMINAL_RING_BYTES, TERMINAL_RELAY_FRAME_BYTES, TERMINAL_RELAY_POLL_BYTES,
} from "./mobile-terminal-replay";

describe("mobile terminal replay", () => {
  it("packs 100,000 twenty-byte writes without sacrificing intermediate cursors", () => {
    const replay = new MobileTerminalReplay(new TerminalReplayBudget(), false);
    const text = "x".repeat(20);
    for (let i = 0; i < 100_000; i++) replay.append(text);
    expect(replay.seq).toBe(100_000);
    expect(replay.discardedThrough).toBe(0);
    expect(replay.blockCount).toBe(491);
    for (const cursor of [0, 1, 203, 204, 205, 99_999, 100_000]) {
      expect(replay.after(cursor)).toEqual({ cursor: 100_000, data: text.repeat(100_000 - cursor) });
    }
    replay.append("!");
    const cut = replay.discardedThrough;
    expect(cut).toBe(204);
    expect(replay.after(cut)).toEqual({ cursor: 100_001, data: text.repeat(100_000 - cut) + "!" });
  });

  it("bounds one-byte bursts by block count and reads across wrapped slots", () => {
    const replay = new MobileTerminalReplay(new TerminalReplayBudget(), true);
    for (let i = 0; i < 600_000; i++) replay.append("x");
    expect(replay.blockCount).toBe(1024);
    expect(replay.discardedThrough).toBeGreaterThan(0);
    replay.append("end");
    expect(replay.after(599_998)).toEqual({ cursor: 600_001, data: "xxend" });
    const cut = replay.discardedThrough;
    expect(replay.after(cut).data).toBe("x".repeat(600_000 - cut) + "end");
    replay.clear();
    expect(replay.blockCount).toBe(0);
    expect(replay.discardedThrough).toBe(600_001);
  });

  it("retains a separate attach baseline, then drops it at the first live byte gap", () => {
    const replay = new MobileTerminalReplay(new TerminalReplayBudget(), false);
    const screen = "a".repeat(TERMINAL_RING_BYTES);
    replay.append(screen, true);
    const baseline = replay.seq;
    replay.append(screen);
    expect(replay.discardedThrough).toBe(0);
    expect(replay.after(0).data).toBe(screen + screen);
    replay.append("界");
    expect(replay.discardedThrough).toBeGreaterThan(baseline);
    const before = replay.seq;
    replay.append(screen + "!", true);
    expect(replay.discardedThrough).toBe(before + 1);
    expect(replay.blockCount).toBe(0);
    replay.append("next");
    expect(replay.after(before + 1)).toEqual({ cursor: before + 2, data: "next" });
  });

  it("evicts the oldest allocated blocks across streams and releases their budgets on close", () => {
    const budget = new TerminalReplayBudget(10 * 1024);
    const a = new MobileTerminalReplay(budget, true), b = new MobileTerminalReplay(budget, false);
    a.append("screen", true);
    b.append("second");
    a.append("new output");
    expect(a.discardedThrough).toBe(1);
    expect(a.after(1)).toEqual({ cursor: 2, data: "new output" });
    expect(b.discardedThrough).toBe(0);
    b.clear();
    const c = new MobileTerminalReplay(budget, false);
    c.append("again");
    expect(a.discardedThrough).toBe(1);
    expect(c.discardedThrough).toBe(0);
  });

  it.each([true, false])("obeys relay limits from inside a packed run, raw=%s", (raw) => {
    const replay = new MobileTerminalReplay(new TerminalReplayBudget(), true);
    const text = "界😀\x1b\0\\\"\n";
    replay.append("seen");
    for (let i = 0; i < 10_000; i++) replay.append(text);
    const limit = raw ? TERMINAL_RELAY_FRAME_BYTES : TERMINAL_RELAY_POLL_BYTES;
    let cursor = 1;
    while (cursor < replay.seq) {
      const page = replay.after(cursor, limit, raw);
      expect(page.cursor).toBeGreaterThan(cursor);
      expect(Buffer.byteLength(raw ? page.data : JSON.stringify(page.data))).toBeLessThanOrEqual(limit);
      expect(page.data).toBe(text.repeat(page.cursor - cursor));
      cursor = page.cursor;
    }
    replay.append("\ud800");
    replay.append("tail");
    expect(replay.after(cursor)).toEqual({ cursor: cursor + 2, data: "\ud800tail" });
  });
});
