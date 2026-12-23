// A snoozed item comes back by itself when its time comes, but nothing is written then, so nothing would
// tell the window or the phone. This clock waits for the soonest snooze to end and announces it, so the
// bell's Needs you and the items lists read again; any item change sets it anew.
import type { BotItemStore } from "./BotItemStore";

/** A long wait is cut into steps, so a clock change or a sleeping Mac never leaves it far behind. */
const MAX_WAIT_MS = 6 * 60 * 60_000;
/** Timers may fire a hair early; the announcement comes once the snooze is surely over. */
const MARGIN_MS = 500;

export interface SnoozeClockTimers {
  now(): number;
  set(run: () => void, ms: number): unknown;
  clear(timer: unknown): void;
}

const systemTimers: SnoozeClockTimers = {
  now: () => Date.now(),
  set: (run, ms) => {
    const timer = setTimeout(run, ms);
    // Waiting for a snooze never keeps Moshi from quitting.
    timer.unref?.();
    return timer;
  },
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export class BotItemSnoozeClock {
  private timer: unknown;
  private stopListening?: () => void;
  /** Snoozes ending up to here have been announced. */
  private announcedTo: number;

  constructor(private readonly store: Pick<BotItemStore, "nextSnoozeEnd" | "announceSnoozesEnded" | "onChange">, private readonly timers: SnoozeClockTimers = systemTimers) {
    this.announcedTo = timers.now();
  }

  start(): void {
    if (this.stopListening) return;
    // A new snooze, an early end or a close changes what is soonest.
    this.stopListening = this.store.onChange(() => this.arm());
    this.arm();
  }

  stop(): void {
    this.stopListening?.();
    this.stopListening = undefined;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
  }

  private arm(): void {
    if (!this.stopListening) return;
    if (this.timer !== undefined) this.timers.clear(this.timer);
    this.timer = undefined;
    const now = this.timers.now();
    const next = this.store.nextSnoozeEnd(now);
    if (next === null) return;
    this.timer = this.timers.set(() => this.fire(), Math.min(next - now + MARGIN_MS, MAX_WAIT_MS));
  }

  private fire(): void {
    this.timer = undefined;
    const now = this.timers.now();
    const from = this.announcedTo;
    this.announcedTo = now;
    // Announcing is a change, which arms the next wait; with nothing ended, arm it here.
    this.store.announceSnoozesEnded(from, now);
    if (this.timer === undefined) this.arm();
  }
}
