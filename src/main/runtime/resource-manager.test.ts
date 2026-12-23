import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ResourceManager } from "./resource-manager";

describe("ResourceManager", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  const create = () => new ResourceManager({
    web: { maxWarm: 2, idleTimeoutMs: 100 },
    voice: { idleTimeoutMs: 500 },
  });

  it("expires once, drops the handle, and can reactivate or archive the slot", () => {
    const manager = create();
    const release = vi.fn();
    const timers = vi.spyOn(globalThis, "setTimeout");
    manager.activate("web", "a", release);
    expect(manager.state("web", "a")).toBe("active");
    manager.idle("web", "a");
    expect(timers.mock.results[0].value.hasRef()).toBe(false);
    vi.advanceTimersByTime(99);
    manager.idle("web", "a");
    expect(manager.state("web", "a")).toBe("warm");
    vi.advanceTimersByTime(1);
    expect(manager.state("web", "a")).toBe("cold");
    manager.reclaimIdle();
    expect(release).toHaveBeenCalledOnce();
    expect(() => manager.activate("web", "a")).toThrow();
    manager.activate("web", "a", release);
    manager.disposeAll();
    expect(manager.state("web", "a")).toBe("archived");
    expect(release).toHaveBeenCalledTimes(2);
  });

  it("budgets warm handles per category in last-use order and never evicts active ones", () => {
    const manager = create();
    const released: string[] = [];
    for (const id of ["a", "b", "c", "d"]) manager.activate("web", id, () => released.push(id));
    manager.activate("voice", "a", () => released.push("voice"));
    manager.idle("voice", "a");
    manager.idle("web", "a");
    manager.idle("web", "b");
    manager.activate("web", "a");
    manager.idle("web", "a");
    manager.idle("web", "c");
    expect(released).toEqual(["b"]);
    vi.advanceTimersByTime(100);
    expect(released).toEqual(["b", "a", "c"]);
    manager.reclaimIdle();
    expect(released).toEqual(["b", "a", "c", "voice"]);
    manager.disposeAll();
    manager.disposeAll();
    expect(released.at(-1)).toBe("d");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores stale timer callbacks across reactivation, forgetting and slot reuse", () => {
    const manager = create();
    const timers = vi.spyOn(globalThis, "setTimeout");
    const release = vi.fn();
    manager.activate("web", "a", release);
    manager.idle("web", "a");
    const stale = timers.mock.calls[0][0] as () => void;
    manager.activate("web", "a");
    manager.idle("web", "a");
    stale();
    manager.forget("web", "a");
    manager.activate("web", "a", release);
    stale();
    vi.advanceTimersByTime(500);
    expect(release).not.toHaveBeenCalled();
  });

  it("supports zero warm capacity and completes disposal even if a release fails", () => {
    const manager = new ResourceManager({ web: { maxWarm: 0, idleTimeoutMs: 10 } });
    const release = vi.fn();
    manager.activate("web", "a", release);
    manager.idle("web", "a");
    expect(release).toHaveBeenCalledOnce();
    manager.activate("web", "b", () => { throw new Error("failed"); });
    manager.activate("web", "c", release);
    expect(() => manager.disposeAll()).toThrow(AggregateError);
    expect(release).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => manager.idle("unknown", "a")).toThrow();
    expect(() => new ResourceManager({ web: { idleTimeoutMs: -1 } })).toThrow();
  });
});
