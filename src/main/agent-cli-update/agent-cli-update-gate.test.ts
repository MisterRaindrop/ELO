import { describe, expect, it } from "vitest";
import { AgentCliUpdateGate, AsyncSemaphore, agentCliUpdateTargetKey } from "./agent-cli-update-gate";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

describe("AgentCliUpdateGate", () => {
  it("waits for current readers, gives queued writers priority over later readers, and serializes aliases", async () => {
    const gate = new AgentCliUpdateGate();
    const target = agentCliUpdateTargetKey("connection", "/shared/install");
    const checks = deferred<void>();
    const firstUpdate = deferred<void>();
    const starts: string[] = [];
    const pending = [
      gate.checkThroughGate(target, () => { starts.push("check A"); return checks.promise; }),
      gate.checkThroughGate(target, () => { starts.push("check B"); return checks.promise; }),
      gate.updateThroughGate(target, () => { starts.push("update A"); return firstUpdate.promise; }),
      gate.updateThroughGate(target, () => { starts.push("update B"); }),
      gate.checkThroughGate(target, () => { starts.push("check C"); }),
    ];
    await gate.checkThroughGate(agentCliUpdateTargetKey("other connection", "/shared/install"), () => {
      starts.push("other connection");
    });
    expect(starts).toEqual(["check A", "check B", "other connection"]);
    checks.resolve();
    await new Promise(setImmediate);
    expect(starts).toEqual(["check A", "check B", "other connection", "update A"]);
    firstUpdate.resolve();
    await Promise.all(pending);
    expect(starts.slice(-2)).toEqual(["update B", "check C"]);
  });

  it("releases a target after a failed check or update", async () => {
    const gate = new AgentCliUpdateGate();
    const fail = () => { throw new Error("failed"); };
    const check = gate.checkThroughGate("target", fail);
    const update = gate.updateThroughGate("target", fail);
    const answer = gate.checkThroughGate("target", () => 42);
    await expect(check).rejects.toThrow("failed");
    await expect(update).rejects.toThrow("failed");
    await expect(answer).resolves.toBe(42);
  });
});

describe("AsyncSemaphore", () => {
  it("admits three by default and hands released slots to waiters in order", async () => {
    const slots = new AsyncSemaphore();
    const held = await Promise.all([slots.acquire(), slots.acquire(), slots.acquire()]);
    const starts: number[] = [];
    const enter = (id: number) => slots.acquire().then((release) => { starts.push(id); return release; });
    const fourth = enter(4);
    const fifth = enter(5);
    await new Promise(setImmediate);
    expect(starts).toEqual([]);
    held[0]();
    held[0]();
    const releaseFourth = await fourth;
    expect(starts).toEqual([4]);
    releaseFourth();
    const releaseFifth = await fifth;
    expect(starts).toEqual([4, 5]);
    releaseFifth();
    held[1]();
    held[2]();
  });

  it("cancels queued callers without consuming a slot", async () => {
    const slots = new AsyncSemaphore(1);
    const held = await slots.acquire();
    const abort = new AbortController();
    const waiting = slots.acquire(abort.signal);
    const next = slots.acquire();
    abort.abort(new Error("cancelled"));
    await expect(waiting).rejects.toThrow("cancelled");
    held();
    const release = await next;
    release();
    expect(() => slots.acquire(abort.signal)).toThrow("cancelled");
  });
});
