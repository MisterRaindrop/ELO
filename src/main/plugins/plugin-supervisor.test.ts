import { describe, expect, it } from "vitest";
import { PluginSupervisor } from "./plugin-supervisor";

describe("plugin supervisor", () => {
  it("restarts after 500 ms, 2 s and 5 s, then marks errored", () => {
    const supervisor = new PluginSupervisor();
    supervisor.markRunning("p", { resetRestarts: true });
    expect(supervisor.markExited("p", { crashed: true })).toEqual({ restart: true, delayMs: 500, attempt: 1 });
    supervisor.markRunning("p");
    expect(supervisor.markExited("p", { crashed: true })).toEqual({ restart: true, delayMs: 2_000, attempt: 2 });
    supervisor.markRunning("p");
    expect(supervisor.markExited("p", { crashed: true })).toEqual({ restart: true, delayMs: 5_000, attempt: 3 });
    supervisor.markRunning("p");
    expect(supervisor.markExited("p", { crashed: true })).toEqual({ restart: false, state: "errored" });
    expect(supervisor.getState("p")).toBe("errored");
  });

  it("forgets the history on a clean exit, a fresh activation or a reset", () => {
    const supervisor = new PluginSupervisor();
    supervisor.markRunning("p");
    supervisor.markExited("p", { crashed: true });
    supervisor.markRunning("p");
    expect(supervisor.restartCount("p")).toBe(1);
    supervisor.markRunning("p", { resetRestarts: true });
    expect(supervisor.restartCount("p")).toBe(0);
    supervisor.markExited("p", { crashed: false });
    expect(supervisor.getState("p")).toBe("inactive");
    supervisor.markRunning("p");
    for (let index = 0; index < 4; index += 1) supervisor.markExited("p", { crashed: true });
    supervisor.reset("p");
    expect(supervisor.getState("p")).toBe("inactive");
  });

  it("refuses an empty backoff schedule", () => {
    expect(() => new PluginSupervisor({ backoffMs: [] })).toThrow();
  });
});
