import { ChildProcess, fork } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pluginEvent, pluginResult, WORKER_EVENTS, WORKER_METHODS, type PluginEnvelope } from "../../shared/plugins/plugin-protocol";
import { startPluginWorker } from "./plugin-worker-process";

vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), fork: vi.fn(),
}));

afterEach(() => { vi.useRealTimers(); });

async function blockedWorker() {
  vi.useFakeTimers();
  const child = new ChildProcess();
  const log = vi.fn();
  const sent: PluginEnvelope[] = [];
  const flushed: Array<(error: Error | null) => void> = [];
  const send = (message: PluginEnvelope, callback: (error: Error | null) => void): boolean => {
    sent.push(message);
    flushed.push(callback);
    if (message.kind === "evt" && message.event === WORKER_EVENTS.init) {
      child.emit("message", pluginEvent(WORKER_EVENTS.ready, {}));
    }
    return message.kind !== "req" || message.method !== "blocked";
  };
  const kill = vi.spyOn(child, "kill").mockImplementation(signal => child.emit("exit", null, signal));
  Object.assign(child, { connected: true, send });
  vi.mocked(fork).mockReturnValueOnce(child);
  const worker = await startPluginWorker({
    pluginId: "test", entryPath: "unused", cwd: ".", dataDir: ".",
    log, executeHostCall: async () => ({ ok: true, value: null }),
  });
  const timedOut = expect(worker.request("first", {}, 10, "first")).rejects.toMatchObject({ code: "timeout" });
  const blocked = worker.request("blocked", {}, 30_000, "blocked");
  await vi.advanceTimersByTimeAsync(10);
  await timedOut;
  return { child, sent, flushed, blocked, kill, log };
}

describe("worker responsiveness probe under backpressure", () => {
  it("allows the full response deadline after the probe itself is flushed", async () => {
    const { child, sent, flushed, blocked, kill } = await blockedWorker();
    await vi.advanceTimersByTimeAsync(430);
    expect(sent).toHaveLength(3);
    expect(kill).not.toHaveBeenCalled();
    flushed[2]!(null);
    expect(sent.at(-1)).toMatchObject({ kind: "req", method: WORKER_METHODS.canIdleExit, id: 2 });
    await vi.advanceTimersByTimeAsync(430);
    expect(kill).not.toHaveBeenCalled();
    flushed.at(-1)!(null);
    await vi.advanceTimersByTimeAsync(249);
    child.emit("message", pluginResult(2, { ok: false }));
    child.emit("message", pluginResult(1, "done"));
    await expect(blocked).resolves.toBe("done");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(kill).not.toHaveBeenCalled();
  });

  it("reports a stuck transport separately from a worker that received the probe", async () => {
    const { blocked, kill, log } = await blockedWorker();
    const rejected = expect(blocked).rejects.toThrow("IPC probe write timed out");
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(kill).toHaveBeenCalledWith("SIGKILL");
    expect(log).toHaveBeenCalledWith("warn", expect.stringContaining("IPC probe write timed out"));
  });
});
