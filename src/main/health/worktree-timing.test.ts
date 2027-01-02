import { afterEach, expect, it, vi } from "vitest";
import type { HostRecord } from "../../shared/contracts";
import { setWorktreeTimingSink, WorktreeTimer } from "./worktree-timing";

afterEach(() => {
  vi.useRealTimers();
  setWorktreeTimingSink(undefined);
});

it("gives each stage the time since the previous one, and sums a stage that runs twice", () => {
  vi.useFakeTimers({ toFake: ["performance"] });
  const sink = vi.fn();
  setWorktreeTimingSink(sink);
  const host = { id: "h1" } as HostRecord;
  const timer = new WorktreeTimer({ operation: "create", source: "autopilot" }, host);
  vi.advanceTimersByTime(100);
  timer.mark("create");
  vi.advanceTimersByTime(20);
  timer.mark("setup");
  vi.advanceTimersByTime(30);
  timer.mark("setup");
  vi.advanceTimersByTime(5);
  timer.finish(true, { setupCommands: 2 });
  expect(sink.mock.calls).toEqual([[
    { operation: "create", source: "autopilot", ok: true, stagesMs: { create: 100, setup: 50 }, totalMs: 155, detail: { setupCommands: 2 } },
    host,
  ]]);
});

it("never fails the operation it measures", () => {
  new WorktreeTimer({ operation: "remove", source: "cleanup" }).finish(true);
  setWorktreeTimingSink(() => { throw new Error("disk full"); });
  expect(() => new WorktreeTimer({ operation: "remove", source: "cleanup" }).finish(false)).not.toThrow();
});
