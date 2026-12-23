import { describe, expect, it } from "vitest";
import { CoreDatabase } from "../core/database";
import { BotItemSnoozeClock, type SnoozeClockTimers } from "./bot-item-snooze-clock";
import { BotItemStore } from "./BotItemStore";

const HOUR = 3_600_000;
const bot = { kind: "bot" as const, botId: "b1", conversationId: "c1" };
const owner = { kind: "owner" as const };

function world() {
  let now = 1_000_000;
  const pending: Array<{ at: number; run: () => void; id: number }> = [];
  let ids = 0;
  const timers: SnoozeClockTimers = {
    now: () => now,
    set: (run, ms) => { const timer = { at: now + ms, run, id: ++ids }; pending.push(timer); return timer; },
    clear: (timer) => { const index = pending.indexOf(timer as never); if (index >= 0) pending.splice(index, 1); },
  };
  /** Moves the clock on, firing every timer that comes due on the way, in order. */
  const advance = (ms: number): void => {
    const end = now + ms;
    for (;;) {
      pending.sort((left, right) => left.at - right.at);
      const due = pending[0];
      if (!due || due.at > end) break;
      pending.shift();
      now = due.at;
      due.run();
    }
    now = end;
  };
  const store = new BotItemStore(new CoreDatabase(":memory:"), {
    botName: () => "小助手", conversation: () => ({ kind: "direct", title: "小助手" }), execution: () => undefined, task: () => undefined,
  }, () => now);
  const changes: string[][] = [];
  store.onChange((change) => changes.push(change.conversationIds));
  const snooze = (title: string, conversationId: string, until: number): string => {
    const { uid } = store.add({ ownerBotId: "b1", conversationId, title, status: "working" }, { ...bot, conversationId });
    store.set(uid, { status: "needs_you", comment: "?" }, { ...bot, conversationId });
    store.ownerSnooze({ items: [{ uid, othersLastEventId: store.get(uid)!.othersLastEventId }], until }, owner);
    return uid;
  };
  return { store, timers, pending, advance, changes, snooze, now: () => now };
}

describe("BotItemSnoozeClock", () => {
  it("announces each snooze as it ends, soonest first, so Needs you reads it again", () => {
    const w = world();
    const clock = new BotItemSnoozeClock(w.store, w.timers);
    w.snooze("晚点", "c1", w.now() + 2 * HOUR);
    clock.start();
    w.snooze("更晚", "c2", w.now() + 5 * HOUR);
    w.changes.length = 0;
    expect(w.pending).toHaveLength(1);
    w.advance(2 * HOUR - 1_000);
    expect(w.changes).toEqual([]);
    w.advance(2_000);
    expect(w.changes).toEqual([["c1"]]);
    w.advance(3 * HOUR);
    expect(w.changes).toEqual([["c1"], ["c2"]]);
    // Nothing left to wait for.
    expect(w.pending).toHaveLength(0);
    clock.stop();
  });

  it("waits in steps for a far snooze, re-arms when one is taken back, and stops cleanly", () => {
    const w = world();
    const clock = new BotItemSnoozeClock(w.store, w.timers);
    clock.start();
    const uid = w.snooze("下周", "c1", w.now() + 72 * HOUR);
    w.changes.length = 0;
    w.advance(30 * HOUR);
    expect(w.changes).toEqual([]);
    expect(w.pending).toHaveLength(1);
    // Brought back early by the user: nothing left to announce.
    w.store.ownerSnooze({ items: [{ uid, othersLastEventId: w.store.get(uid)!.othersLastEventId }], until: null }, owner);
    expect(w.pending).toHaveLength(0);
    w.snooze("明天", "c3", w.now() + 20 * HOUR);
    expect(w.pending).toHaveLength(1);
    clock.stop();
    expect(w.pending).toHaveLength(0);
    // Stopped: the snooze ends without an announcement.
    const before = w.changes.length;
    w.advance(24 * HOUR);
    expect(w.changes).toHaveLength(before);
  });
});
