import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TerminalChunk } from "../../shared/contracts";
import {
  ackSilenceMs,
  connectionInFlightChars,
  createTerminalOutputScheduler,
  outputChunkChars,
  pendingHardLimitChars,
  producerHighWaterChars,
  totalInFlightChars,
} from "./terminal-output-scheduler";

describe("terminal output scheduler", () => {
  let sent: TerminalChunk[];
  let pauses: Array<[string, boolean]>;
  let delivered: boolean;
  let onDataGap: ReturnType<typeof vi.fn<(connectionId: string, id: number, drained: Promise<void>) => void>>;

  const make = (onSend?: (chunk: TerminalChunk, senderId: number) => void, batchWindowMs?: number) => {
    const scheduler = createTerminalOutputScheduler({
      batchWindowMs,
      send: (chunk, senderId) => { sent.push(chunk); onSend?.(chunk, senderId); return delivered; },
      setProducerPaused: (connectionId, paused) => { pauses.push([connectionId, paused]); },
      now: () => Date.now(),
      onDataGap,
    });
    for (const id of ["a", "b", "flood", "typed"]) scheduler.addSubscriber(id, 1);
    return scheduler;
  };
  const chars = (connectionId: string): number => sent
    .filter((chunk) => chunk.connectionId === connectionId).reduce((sum, chunk) => sum + chunk.data.length, 0);
  const ackAll = (scheduler: ReturnType<typeof make>): void => {
    for (const chunk of sent.splice(0)) if (chunk.ack) scheduler.ack(chunk.connectionId, 1, chunk.ack.chars, chunk.ack.epoch);
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.stubEnv("MOSHI_DISABLE_FASTPATH", "0");
    sent = [];
    pauses = [];
    delivered = true;
    onDataGap = vi.fn();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("ignores input after close instead of recreating an interactive connection", () => {
    const scheduler = make();
    scheduler.close("a");
    scheduler.noteInput("a");
    scheduler.addSubscriber("a", 1);
    scheduler.enqueue({ connectionId: "a", data: "next" });
    vi.advanceTimersByTime(0);
    expect(sent).toHaveLength(0);
    vi.advanceTimersByTime(2);
    expect(sent).toHaveLength(1);
  });

  it("coalesces 1 ms bursts across ACKs without delaying the leading keystroke", () => {
    for (const window of [2, 6]) {
      const scheduler = make(undefined, window);
      const parts = Array.from({ length: 60 }, (_, i) => String(i).padEnd(100));
      let acknowledged = 0;
      for (const data of parts) {
        scheduler.enqueue({ connectionId: "a", data });
        if (acknowledged < sent.length) {
          const { chars, epoch } = sent[acknowledged++].ack!;
          scheduler.ack("a", 1, chars, epoch);
        }
        vi.advanceTimersByTime(1);
      }
      expect(sent).toHaveLength(60 / window);
      expect(sent.map((item) => item.data).join("")).toBe(parts.join(""));
      scheduler.noteInput("a");
      scheduler.enqueue({ connectionId: "a", data: "!" });
      vi.advanceTimersByTime(0);
      expect(sent.at(-1)?.data).toBe("!");
      scheduler.dispose();
      sent = [];
    }
  });

  it("packs 128 consecutive 4K writes into 11 credit-accounted frames", () => {
    const scheduler = make(undefined, 6);
    const parts = Array.from({ length: 128 }, (_, i) => String(i).padEnd(4096));
    for (const data of parts) scheduler.enqueue({ connectionId: "flood", data });
    vi.advanceTimersByTime(20);
    expect(sent).toHaveLength(11);
    expect(sent.map((item) => item.data).join("")).toBe(parts.join(""));
    expect(sent.every((item) => item.ack?.chars === item.data.length)).toBe(true);
    expect(pauses).toEqual([["flood", true], ["flood", false]]);
  });

  it("sends output in 16K pieces, each with what to acknowledge", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "x".repeat(40_000) });
    vi.advanceTimersByTime(20);
    expect(sent.map((chunk) => chunk.data.length)).toEqual([outputChunkChars, outputChunkChars, 40_000 - 2 * outputChunkChars]);
    expect(sent.every((chunk) => chunk.ack?.chars === chunk.data.length && chunk.ack.epoch === 0)).toBe(true);
  });

  it("stops at 512K not yet drawn, pauses the program past 256K waiting, and goes on as the window acknowledges", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "y".repeat(connectionInFlightChars + producerHighWaterChars + 1) });
    vi.advanceTimersByTime(200);
    expect(chars("a")).toBe(connectionInFlightChars);
    expect(pauses).toEqual([["a", true]]);

    ackAll(scheduler);
    vi.advanceTimersByTime(200);
    expect(chars("a")).toBe(producerHighWaterChars + 1);
    expect(pauses).toEqual([["a", true], ["a", false]]);
  });

  it("replaces the active 10 s silence timer to dispatch a 512-character echo immediately", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "flood", data: "y".repeat(connectionInFlightChars * 2) });
    vi.advanceTimersByTime(200);
    expect(chars("flood")).toBe(connectionInFlightChars);
    expect(vi.getTimerCount()).toBe(1);
    sent = [];
    const echo = "x".repeat(512);
    scheduler.noteInput("typed");
    scheduler.enqueue({ connectionId: "typed", data: echo });
    expect(sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(0);
    expect(sent).toEqual([{ connectionId: "typed", data: echo, ack: { chars: 512, epoch: 0 } }]);
  });

  it("batches a burst during cooldown and can fast-dispatch again at 4 ms", () => {
    const scheduler = make();
    scheduler.noteInput("a");
    scheduler.enqueue({ connectionId: "a", data: "first" });
    vi.advanceTimersByTime(0);
    expect(sent.map((chunk) => chunk.data)).toEqual(["first"]);

    vi.advanceTimersByTime(2);
    scheduler.enqueue({ connectionId: "a", data: "a" });
    vi.advanceTimersByTime(1);
    for (let i = 0; i < 20; i += 1) scheduler.enqueue({ connectionId: "a", data: "b" });
    expect(sent).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(sent.map((chunk) => chunk.data)).toEqual(["first", `a${"b".repeat(20)}`]);

    scheduler.enqueue({ connectionId: "a", data: "after exactly 4 ms" });
    vi.advanceTimersByTime(0);
    expect(sent[2]?.data).toBe("after exactly 4 ms");
  });

  it.each(["background", "large packet", "already queued", "reset", "disabled fast path"])(
    "uses the normal 2 ms round for %s", (condition) => {
      const scheduler = make();
      if (condition !== "background") scheduler.noteInput("a");
      if (condition === "disabled fast path") vi.stubEnv("MOSHI_DISABLE_FASTPATH", "1");
      const bulk = "x".repeat(513);
      if (condition === "already queued") scheduler.enqueue({ connectionId: "a", data: bulk });
      const data = condition === "large packet" ? bulk : "small";
      scheduler.enqueue({ connectionId: "a", data, reset: condition === "reset" });
      vi.advanceTimersByTime(1);
      expect(sent).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(sent.map((chunk) => chunk.data)).toEqual([condition === "already queued" ? bulk + data : data]);
    },
  );

  it("keeps the silence check and waits for credit when an interactive connection is full", () => {
    const scheduler = make();
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    scheduler.noteInput("a");
    scheduler.enqueue({ connectionId: "a", data: "x".repeat(2 * connectionInFlightChars) });
    vi.advanceTimersByTime(100);
    expect(chars("a")).toBe(2 * connectionInFlightChars);
    const first = sent[0]!;
    sent = [];
    try {
      setTimer.mockClear();
      scheduler.enqueue({ connectionId: "a", data: "waiting" });
      expect(setTimer).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2);
      expect(sent).toEqual([]);
      scheduler.ack("a", 1, first.ack!.chars, first.ack!.epoch);
      vi.advanceTimersByTime(0);
      expect(sent.map((chunk) => chunk.data)).toEqual(["waiting"]);
    } finally {
      setTimer.mockRestore();
    }
  });

  it("caps large recovery snapshots and recovers global credit from quiet connections", () => {
    const scheduler = make();
    const send = vi.fn((_chunk: TerminalChunk) => true);
    const oversized = "x".repeat(pendingHardLimitChars + 1);
    const recover = (connectionId: string, data: string) => {
      scheduler.addSubscriber(connectionId, 1);
      scheduler.enqueue({ connectionId, data: oversized });
      expect(scheduler.sendRecoverySnapshot({ connectionId, reset: true, data }, 1, send)).toBe(true);
    };
    recover("a", "x".repeat(totalInFlightChars));
    expect(send.mock.calls[0]![0].ack?.chars).toBe(connectionInFlightChars);
    scheduler.enqueue({ connectionId: "b", data: "while a is quiet" });
    vi.advanceTimersByTime(2);
    expect(sent.map(({ data }) => data)).toEqual(["while a is quiet"]);
    ackAll(scheduler);

    for (let i = 1; i < totalInFlightChars / connectionInFlightChars; i += 1) {
      recover(`quiet-${i}`, oversized);
    }
    onDataGap.mockClear();
    scheduler.enqueue({ connectionId: "b", data: "after credit expires" });
    vi.advanceTimersByTime(ackSilenceMs - 3);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(onDataGap).toHaveBeenCalledWith("a", 1, expect.any(Promise));
    expect(sent.map(({ data }) => data)).toEqual(["after credit expires"]);
  });

  it("settles a gap with no old ACKs and ignores them after recovery", async () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "old bytes" });
    vi.advanceTimersByTime(2);
    const old = sent[0]!.ack!;
    vi.advanceTimersByTime(ackSilenceMs);
    expect(onDataGap).toHaveBeenCalledExactlyOnceWith("a", 1, expect.any(Promise));
    const drained = vi.fn();
    void onDataGap.mock.calls[0]![2].then(drained);
    await vi.advanceTimersByTimeAsync(ackSilenceMs - 1);
    expect(drained).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toHaveBeenCalledOnce();

    const send = vi.fn((_chunk: TerminalChunk) => true);
    const data = "x".repeat(connectionInFlightChars);
    expect(scheduler.sendRecoverySnapshot({ connectionId: "a", data, reset: true }, 1, send)).toBe(true);
    const recovery = send.mock.calls[0]![0].ack!;
    expect(recovery.epoch).not.toBe(old.epoch);
    scheduler.enqueue({ connectionId: "a", data: "live" });
    scheduler.ack("a", 1, old.chars, old.epoch);
    vi.advanceTimersByTime(2);
    expect(sent.map((chunk) => chunk.data)).toEqual(["old bytes"]);
    scheduler.ack("a", 1, recovery.chars, recovery.epoch);
    vi.advanceTimersByTime(0);
    expect(sent.at(-1)?.data).toBe("live");
  });

  it("gives a trailing high surrogate time to join the next chunk", () => {
    const scheduler = make();
    scheduler.noteInput("a");
    scheduler.enqueue({ connectionId: "a", data: "\ud83d" });
    vi.advanceTimersByTime(1);
    expect(sent).toEqual([]);
    scheduler.enqueue({ connectionId: "a", data: "\ude00" });
    vi.advanceTimersByTime(1);
    expect(sent.map((chunk) => chunk.data)).toEqual(["😀"]);
  });

  it("flushes scheduled data before reset and exit using the IPC caller's ordering", () => {
    const timeline: string[] = [];
    const scheduler = make((chunk) => timeline.push(chunk.data));
    scheduler.noteInput("a");
    scheduler.enqueue({ connectionId: "a", data: "before reset 😀" });
    expect(timeline).toEqual([]);
    scheduler.flushConnection("a");
    scheduler.writeOff("a");
    timeline.push("reset snapshot");

    scheduler.enqueue({ connectionId: "a", data: "after reset 😀" });
    vi.advanceTimersByTime(0);
    expect(sent.map((chunk) => chunk.ack?.epoch)).toEqual([0, 1]);
    scheduler.enqueue({ connectionId: "a", data: "before exit" });
    scheduler.flushConnection("a");
    scheduler.close("a");
    timeline.push("exit");
    vi.advanceTimersByTime(10);
    expect(timeline).toEqual(["before reset 😀", "reset snapshot", "after reset 😀", "before exit", "exit"]);
  });

  it("takes turns between connections, a couple of pieces each round", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "a".repeat(outputChunkChars * 4) });
    scheduler.enqueue({ connectionId: "b", data: "b".repeat(outputChunkChars * 4) });
    vi.advanceTimersByTime(2);
    expect(sent.map((chunk) => chunk.connectionId).sort()).toEqual(["a", "a", "b", "b"]);
  });

  it("keeps one immediate round for concurrent echoes and leaves their ACK epochs independent", () => {
    const scheduler = make();
    const setTimer = vi.spyOn(globalThis, "setTimeout");
    try {
      for (const connectionId of ["a", "b"]) {
        scheduler.noteInput(connectionId);
        scheduler.enqueue({ connectionId, data: connectionId });
      }
      expect(setTimer).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(0);
      expect(sent.map(chunk => [chunk.connectionId, chunk.data, chunk.ack])).toEqual([
        ["b", "b", { chars: 1, epoch: 0 }], ["a", "a", { chars: 1, epoch: 0 }],
      ]);
    } finally {
      setTimer.mockRestore();
      scheduler.dispose();
    }
  });

  it("appends behind a partially drained batch without splitting scalars at fragment boundaries", () => {
    const scheduler = make();
    const prefix = "x".repeat(outputChunkChars - 1);
    for (const data of [prefix, "\ud83d", "\ude00", "z".repeat(2 * outputChunkChars)]) {
      scheduler.enqueue({ connectionId: "a", data });
    }
    vi.advanceTimersByTime(2);
    expect(sent[0]?.data).toBe(prefix);
    expect(sent[1]?.data.startsWith("😀")).toBe(true);
    for (let i = 0; i < 1300; i++) scheduler.enqueue({ connectionId: "a", data: "界" });
    scheduler.flushConnection("a");
    expect(sent.map(chunk => chunk.data).join("")).toBe(prefix + "😀" + "z".repeat(2 * outputChunkChars) + "界".repeat(1300));
    expect(sent.every(chunk => chunk.ack?.chars === chunk.data.length)).toBe(true);
  });

  it("does not wait on a view that went away: acks of an old epoch are ignored, and silence is written off", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "y".repeat(connectionInFlightChars + 10) });
    vi.advanceTimersByTime(200);
    const old = sent.splice(0);
    scheduler.writeOff("a");
    vi.advanceTimersByTime(5);
    expect(sent.map((chunk) => chunk.ack?.epoch)).toEqual([1]);
    for (const chunk of old) scheduler.ack("a", 1, chunk.ack!.chars, chunk.ack!.epoch);

    sent = [];
    scheduler.enqueue({ connectionId: "a", data: "z".repeat(connectionInFlightChars * 2) });
    vi.advanceTimersByTime(200);
    const before = chars("a");
    vi.advanceTimersByTime(ackSilenceMs + 100);
    expect(onDataGap).toHaveBeenCalledExactlyOnceWith("a", 1, expect.any(Promise));
    expect(chars("a")).toBe(before);
  });

  it("waits for the slowest subscriber and releases credit immediately when it leaves", () => {
    const deliveries: Array<{ senderId: number; chunk: TerminalChunk }> = [];
    const scheduler = make((chunk, senderId) => deliveries.push({ senderId, chunk }));
    scheduler.addSubscriber("a", 2);
    scheduler.enqueue({ connectionId: "a", data: "x".repeat(connectionInFlightChars) + "tail" });
    vi.advanceTimersByTime(100);
    expect(chars("a")).toBe(2 * connectionInFlightChars);
    for (const { senderId, chunk } of deliveries) {
      if (senderId === 1) {
        scheduler.ack("a", 1, chunk.ack!.chars, chunk.ack!.epoch);
        scheduler.ack("a", 99, chunk.ack!.chars, chunk.ack!.epoch);
      }
    }
    vi.advanceTimersByTime(100);
    expect(chars("a")).toBe(2 * connectionInFlightChars);
    scheduler.removeSubscriber("a", 2);
    vi.advanceTimersByTime(0);
    expect(deliveries.at(-1)).toMatchObject({ senderId: 1, chunk: { data: "tail" } });
  });

  it("bounds pending on overflow, isolates the slow subscriber and rotates its epoch at recovery", async () => {
    const deliveries: Array<{ senderId: number; chunk: TerminalChunk }> = [];
    const scheduler = make((chunk, senderId) => deliveries.push({ senderId, chunk }));
    scheduler.addSubscriber("a", 2);
    const ack = (senderId: number, chunk: TerminalChunk) =>
      scheduler.ack("a", senderId, chunk.ack!.chars, chunk.ack!.epoch);
    const initial = "x".repeat(connectionInFlightChars);
    scheduler.enqueue({ connectionId: "a", data: initial });
    vi.advanceTimersByTime(100);
    const slow = deliveries.filter(({ senderId }) => senderId === 2);
    for (const { senderId, chunk } of deliveries) if (senderId === 1) ack(senderId, chunk);
    deliveries.length = 0;
    pauses.length = 0;

    const queued = "😀".repeat(pendingHardLimitChars / 2);
    scheduler.enqueue({ connectionId: "a", data: queued });
    scheduler.enqueue({ connectionId: "a", data: "after overflow" });
    expect(onDataGap).toHaveBeenCalledExactlyOnceWith("a", 2, expect.any(Promise));
    expect(deliveries).toEqual([{ senderId: 1, chunk: expect.objectContaining({ data: queued.slice(0, outputChunkChars) }) }]);
    const drained = vi.fn();
    void onDataGap.mock.calls[0]![2].then(drained);
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    expect(pauses).toEqual([["a", true]]);
    let acknowledged = 0;
    for (let round = 0; round < 10; round += 1) {
      for (const { senderId, chunk } of deliveries.slice(acknowledged)) ack(senderId, chunk);
      acknowledged = deliveries.length;
      vi.advanceTimersByTime(200);
    }
    expect(deliveries.every(({ senderId }) => senderId === 1)).toBe(true);
    expect(deliveries.map(({ chunk }) => chunk.data).join("")).toBe(queued + "after overflow");
    expect(pauses).toEqual([["a", true], ["a", false]]);
    expect(deliveries.at(-1)).toMatchObject({ senderId: 1, chunk: { data: "after overflow" } });
    for (const { chunk } of slow) ack(2, chunk);
    await Promise.resolve();
    expect(drained).toHaveBeenCalledOnce();
    const send = vi.fn((_chunk: TerminalChunk) => true);
    expect(scheduler.sendRecoverySnapshot({ connectionId: "a", reset: true, data: "snapshot" }, 2, send)).toBe(true);
    const ackSnapshot = send.mock.calls[0]![0].ack!;
    expect(ackSnapshot.epoch).not.toBe(slow[0]!.chunk.ack!.epoch);
    scheduler.enqueue({ connectionId: "a", data: "live" });
    vi.advanceTimersByTime(20);
    expect(deliveries.at(-1)).toEqual({
      senderId: 2, chunk: { connectionId: "a", data: "live", ack: { chars: 4, epoch: ackSnapshot.epoch } },
    });
  });

  it("discards oversized chunks while a subscriber has one outstanding gap", () => {
    const scheduler = make();
    const oversized = "x".repeat(pendingHardLimitChars + 1);
    for (let i = 0; i < 4; i += 1) scheduler.enqueue({ connectionId: "a", data: oversized });
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([]);
    expect(onDataGap).toHaveBeenCalledExactlyOnceWith("a", 1, expect.any(Promise));
  });

  it("rejects acknowledgements from a removed subscriber's previous epoch", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "x" });
    vi.advanceTimersByTime(5);
    const oldEpoch = sent[0]!.ack!.epoch;
    scheduler.removeSubscriber("a", 1);
    scheduler.addSubscriber("a", 1);
    scheduler.enqueue({ connectionId: "a", data: "x".repeat(connectionInFlightChars) + "tail" });
    vi.advanceTimersByTime(100);
    sent = [];
    scheduler.ack("a", 1, connectionInFlightChars, oldEpoch);
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([]);
  });

  it("waits on nothing when no window is there to draw", () => {
    delivered = false;
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: "y".repeat(connectionInFlightChars * 3) });
    vi.advanceTimersByTime(200);
    expect(chars("a")).toBe(connectionInFlightChars * 3);
  });

  it("sends everything at once before a snapshot, and never splits a surrogate pair", () => {
    const scheduler = make();
    scheduler.enqueue({ connectionId: "a", data: `${"x".repeat(outputChunkChars - 1)}😀tail` });
    scheduler.flushConnection("a");
    expect(sent).toHaveLength(1);
    sent = [];
    scheduler.enqueue({ connectionId: "b", data: `${"x".repeat(outputChunkChars - 1)}😀tail` });
    vi.advanceTimersByTime(5);
    expect(sent[0]!.data.length).toBe(outputChunkChars - 1);
    expect(sent[1]!.data.startsWith("😀")).toBe(true);
  });
});
