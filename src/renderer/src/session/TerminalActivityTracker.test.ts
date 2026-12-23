import { afterEach, describe, expect, it, vi } from "vitest";

import { TerminalActivityTracker } from "./TerminalActivityTracker";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TerminalActivityTracker", () => {
  it("settles a newly connected terminal to idle without a completion notification", () => {
    vi.useFakeTimers();
    const onState = vi.fn();
    const onCompleted = vi.fn();
    const tracker = new TerminalActivityTracker({ onState, onCompleted });

    tracker.connecting("session-1");
    tracker.connected("session-1");
    tracker.output("session-1");
    vi.advanceTimersByTime(1_800);

    expect(onState).toHaveBeenLastCalledWith("session-1", "idle");
    expect(onCompleted).not.toHaveBeenCalled();
  });

  it("reports submitted work and completion after terminal output becomes quiet", () => {
    vi.useFakeTimers();
    const onState = vi.fn();
    const onCompleted = vi.fn();
    const tracker = new TerminalActivityTracker({ onState, onCompleted });

    tracker.connecting("session-1");
    tracker.connected("session-1");
    tracker.input("session-1", "run task\r");
    tracker.output("session-1");
    vi.advanceTimersByTime(8_000);

    expect(onState).toHaveBeenCalledWith("session-1", "working");
    expect(onState).toHaveBeenLastCalledWith("session-1", "completed");
    expect(onCompleted).toHaveBeenCalledWith("session-1");
  });

  it("waits for quiet after the latest output without resetting a timer per chunk", () => {
    vi.useFakeTimers();
    const onState = vi.fn();
    const onCompleted = vi.fn();
    const tracker = new TerminalActivityTracker({ onState, onCompleted });

    tracker.input("session-1", "run task\r");
    vi.advanceTimersByTime(2_000);
    tracker.output("session-1");
    vi.advanceTimersByTime(7_999);

    expect(onCompleted).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onCompleted).toHaveBeenCalledWith("session-1");
  });

  it("keeps one quiet timer while continuous output advances the deadline", () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const tracker = new TerminalActivityTracker({
      onState: vi.fn(),
      onCompleted: vi.fn(),
    });

    tracker.input("session-1", "run task\r");
    for (let index = 0; index < 1_000; index += 1) tracker.output("session-1");

    expect(timeout).toHaveBeenCalledTimes(1);
  });

  it("requires sustained passive output before treating a remote agent as working", () => {
    vi.useFakeTimers();
    let now = 1_000;
    const onState = vi.fn();
    const tracker = new TerminalActivityTracker({
      onState,
      onCompleted: vi.fn(),
      now: () => now,
    });
    tracker.connecting("session-1");
    tracker.connected("session-1");

    tracker.output("session-1");
    now += 700;
    tracker.output("session-1");

    expect(onState).toHaveBeenLastCalledWith("session-1", "working");
  });
});


it("does not infer work, idle or completion for a session that cannot report turns", () => {
  vi.useFakeTimers();
  const onState = vi.fn(), onCompleted = vi.fn();
  let allowed = false;
  const tracker = new TerminalActivityTracker({ onState, onCompleted, shouldInfer: () => allowed });
  tracker.connecting("hookless");
  tracker.connected("hookless");
  tracker.input("hookless", "do work\r");
  tracker.output("hookless");
  vi.advanceTimersByTime(700);
  tracker.output("hookless");
  vi.advanceTimersByTime(10_000);
  expect(onState.mock.calls.filter(([, state]) => ["working", "idle", "completed", "waiting", "failed"].includes(state))).toEqual([]);
  expect(onCompleted).not.toHaveBeenCalled();
  tracker.disconnected("hookless");
  expect(onState).toHaveBeenLastCalledWith("hookless", "disconnected");
  // Discovery can identify a previously unknown process while its quiet timer is pending.
  allowed = true;
  tracker.input("hookless", "work\r");
  allowed = false;
  vi.advanceTimersByTime(10_000);
  expect(onCompleted).not.toHaveBeenCalled();
  tracker.dispose();
});

it("keeps bursty multi-step work active and resumes on the first output after completion", () => {
  vi.useFakeTimers();
  const onState = vi.fn(), onCompleted = vi.fn();
  const tracker = new TerminalActivityTracker({ onState, onCompleted });
  tracker.input("s", "run\r");
  for (let step = 0; step < 3; step++) {
    vi.advanceTimersByTime(3_000);
    tracker.output("s");
    expect(onCompleted).not.toHaveBeenCalled();
  }
  vi.advanceTimersByTime(8_000);
  expect(onCompleted).toHaveBeenCalledTimes(1);
  tracker.output("s");
  expect(onState).toHaveBeenLastCalledWith("s", "working");
  tracker.dispose();
});
