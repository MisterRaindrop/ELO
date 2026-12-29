import { describe, expect, it } from "vitest";
import { hiddenViewLimit, parkDelayMs, sessionsToPark, type ParkCandidate } from "./terminal-parking";

const hidden = (sessionId: string, hiddenSince: number, extra: Partial<ParkCandidate> = {}): ParkCandidate =>
  ({ sessionId, connected: true, active: false, parked: false, hiddenSince, ...extra });

describe("terminal parking", () => {
  it("keeps multi-session working sets warm through Chat/tab visits and still honors tighter overrides", () => {
    const views = Array.from({ length: 4 }, (_, index) => hidden(`s${index}`, index));
    expect(sessionsToPark(views, 5 * 60_000)).toEqual([]);
    expect(sessionsToPark(views, 60_000, { delayMs: 30_000, limit: 2 })).toEqual(["s0", "s1", "s2", "s3"]);
    expect(sessionsToPark(views, 10_000, { delayMs: 30_000, limit: 2 })).toEqual(["s0", "s1"]);
  });

  it("takes down a view hidden longer than the delay, and not one hidden less", () => {
    const now = 100_000;
    expect(sessionsToPark([hidden("old", now - parkDelayMs), hidden("new", now - parkDelayMs + 1)], now)).toEqual(["old"]);
  });

  it(`keeps at most ${hiddenViewLimit} hidden views, letting go of the one hidden longest ago first`, () => {
    const now = 10_000;
    const views = Array.from({ length: hiddenViewLimit + 2 }, (_, index) => hidden(`s${index}`, now - 1_000 + index));
    expect(sessionsToPark(views, now)).toEqual(["s0", "s1"]);
  });

  it("parks expired and overflow views once in stable oldest-first order", () => {
    const views = [hidden("warm", 99), hidden("expired", 50), hidden("older-warm", 80), hidden("same-age", 80)];
    expect(sessionsToPark(views, 100, { delayMs: 50, limit: 2 })).toEqual(["expired", "older-warm"]);
    expect(sessionsToPark(views, 100, { delayMs: 20, limit: 2 })).toEqual(["expired", "older-warm", "same-age"]);
  });

  it("never parks the terminal in front, one already parked, or one with no live connection", () => {
    const now = 1_000_000;
    expect(sessionsToPark([
      hidden("front", 0, { active: true }),
      hidden("parked", 0, { parked: true }),
      hidden("offline", 0, { connected: false }),
      { sessionId: "never-hidden", connected: true, active: false, parked: false },
    ], now)).toEqual([]);
  });
});
