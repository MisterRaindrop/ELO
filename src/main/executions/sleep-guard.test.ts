import { describe, expect, it, vi } from "vitest";
import { SleepGuard } from "./sleep-guard";

describe("SleepGuard", () => {
  it("blocks idle sleep only while a Bot pushes work and the setting allows it", () => {
    const blocker = { start: vi.fn(() => 7), stop: vi.fn() };
    const guard = new SleepGuard(blocker);
    expect(guard.update(true, [{ state: "waiting_user" }, { state: "queued" }])).toBe(false);
    expect(guard.update(true, [{ state: "running" }])).toBe(true);
    guard.update(true, [{ state: "verifying" }]);
    expect(blocker.start).toHaveBeenCalledOnce();
    guard.update(false, [{ state: "running" }]);
    expect(blocker.stop).toHaveBeenCalledWith(7);
    guard.update(true, [{ state: "done" }]);
    expect(blocker.start).toHaveBeenCalledOnce();
  });
});
