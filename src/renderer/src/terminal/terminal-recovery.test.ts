// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipcChannels } from "../../../shared/contracts";
import { hasTerminalGap, notifyTerminalRestoreFailure, terminalRedrawPending, TerminalRecovery } from "./terminal-recovery";

const invoke = vi.fn();
const connectionId = "c1";
const subscription = { connectionId, generation: 5 };
const redraw = { ...subscription, redraw: true };
let delivery: TerminalRecovery;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("moshi", { invoke: invoke.mockReset().mockResolvedValue(true) });
  delivery = new TerminalRecovery(connectionId, 5, vi.fn());
});

afterEach(() => {
  delivery.dispose();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("terminal screen recovery", () => {
  it.each([true, false])("distinguishes active parsing from a stalled snapshot (IPC reply first = %s)", async (replyFirst) => {
    delivery.restore(false);
    const snapshot = { connectionId, reset: true, outputSeq: 42, data: "long" };
    if (replyFirst) await vi.advanceTimersByTimeAsync(9_000);
    const finish = delivery.receive(snapshot);
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(9_000);
      delivery.parsedSlice(snapshot);
    }
    expect(invoke.mock.calls).toEqual([[ipcChannels.terminalRestore, redraw]]);
    expect(delivery.status).toBe("restoring");
    expect(delivery.appliedSeq).toBeUndefined();
    finish(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(delivery).toMatchObject({ appliedSeq: 42, status: "live", needsResync: false });
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("retries a stalled parser without letting progress on stale snapshots extend the next attempt", async () => {
    delivery.restore(false);
    const stale = { connectionId, reset: true, outputSeq: 42, data: "stalled" };
    delivery.receive(stale);
    await vi.advanceTimersByTimeAsync(10_200);
    delivery.receive({ ...stale, data: "again" });
    await vi.advanceTimersByTimeAsync(9_000);
    delivery.parsedSlice(stale);
    await vi.advanceTimersByTimeAsync(1_400);
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalRestore)).toHaveLength(3);
  });

  it("coalesces failed live packets until a fresh snapshot has actually parsed", async () => {
    const first = delivery.receive({ connectionId, data: "ok", outputSeq: 2, ack: { chars: 2, epoch: 3 } });
    expect(delivery.receivedSeq).toBe(2);
    expect(delivery.appliedSeq).toBeUndefined();
    first(true);
    delivery.receive({ connectionId, data: "lost", outputSeq: 6 })(false);
    delivery.receive({ connectionId, data: "x", outputSeq: 7 })(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke.mock.calls).toEqual([[ipcChannels.terminalPark, subscription], [ipcChannels.terminalRestore, redraw]]);
    delivery.receive({ connectionId, data: "tail", outputSeq: 11, ack: { chars: 4, epoch: 4 } })(true);
    const reset = delivery.receive({ connectionId, data: "screen", outputSeq: 11, reset: true });
    expect(delivery).toMatchObject({ appliedSeq: 2, receivedSeq: 11, epoch: 4, needsResync: true, status: "restoring" });
    reset(true);
    expect(delivery).toMatchObject({ appliedSeq: 11, needsResync: false, status: "live" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it("keeps a late reset from covering a newer stream discontinuity", async () => {
    const stale = delivery.receive({ connectionId, data: "old", reset: true, outputSeq: 30 });
    delivery.receive({ connectionId, data: "x", outputSeq: 35 })(true);
    stale(true);
    expect(delivery.appliedSeq).toBeUndefined();
    expect(delivery.needsResync).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    delivery.receive({ connectionId, data: "correct", reset: true, outputSeq: 35 })(true);
    expect(delivery.appliedSeq).toBe(35);
    expect(delivery.needsResync).toBe(false);
  });

  it("recognizes incomplete mirror packets and preserves ordinary synchronized output", () => {
    const suffix = "\x18\x1b[?2026l";
    expect(hasTerminalGap({ connectionId, data: "old", reset: true, outputGap: "restore-overflow" })).toBe(true);
    expect(hasTerminalGap({ connectionId, data: "", outputGap: "restore-failed" })).toBe(true);
    expect(hasTerminalGap({ connectionId, data: suffix, outputSeq: 21 })).toBe(true);
    expect(hasTerminalGap({ connectionId, data: "old" + suffix, outputSeq: 21, reset: true, synchronizedOutputMode: false })).toBe(true);
    expect(hasTerminalGap({ connectionId, data: "normal" + suffix, outputSeq: 21 })).toBe(false);
    expect(hasTerminalGap({ connectionId, data: suffix, outputSeq: 21, ack: { chars: suffix.length, epoch: 2 } })).toBe(false);
  });

  it("bounds automatic retries across overflow, a rejected replay, and a missing snapshot", async () => {
    delivery.restore(false);
    delivery.receive({ connectionId, data: "old", reset: true, outputSeq: 31,
      synchronizedOutputMode: false, outputGap: "restore-overflow" })(true);
    expect(delivery.appliedSeq).toBeUndefined();
    await vi.advanceTimersByTimeAsync(200);
    delivery.receive({ connectionId, data: "broken", reset: true, outputSeq: 41 })(false);
    await vi.advanceTimersByTimeAsync(400);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(delivery).toMatchObject({ needsResync: true, status: "degraded" });
    delivery.receive({ connectionId, data: "x", outputSeq: 42 })(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(invoke.mock.calls.filter(([channel]) => channel === ipcChannels.terminalRestore)).toHaveLength(3);
    delivery.restore(true);
    await vi.advanceTimersByTimeAsync(0);
    delivery.receive({ connectionId, data: "ok", reset: true, outputSeq: 42 })(true);
    expect(delivery).toMatchObject({ appliedSeq: 42, needsResync: false, status: "live" });
  });

  it("cancels stale parks, restore replies and timers when hiding and disconnecting", async () => {
    let finishPark!: () => void;
    invoke.mockImplementationOnce(() => new Promise<void>((resolve) => { finishPark = resolve; }));
    delivery.receive({ connectionId, data: "lost" })(false);
    expect(terminalRedrawPending(connectionId)).toBe(true);
    delivery.setActive(false);
    expect(terminalRedrawPending(connectionId)).toBe(false);
    finishPark();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(invoke.mock.calls).toEqual([[ipcChannels.terminalPark, subscription]]);
    invoke.mockResolvedValue(false);
    delivery.setActive(true);
    expect(terminalRedrawPending(connectionId)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(terminalRedrawPending(connectionId)).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(3);
    delivery.dispose();
    expect(terminalRedrawPending(connectionId)).toBe(false);
    await vi.advanceTimersByTimeAsync(50_000);
    expect(invoke).toHaveBeenCalledTimes(3);
    notifyTerminalRestoreFailure(connectionId);
    expect(delivery.status).not.toBe("degraded");
  });
});
