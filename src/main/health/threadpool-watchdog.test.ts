import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { scheduleForcedExit, ThreadpoolWatchdog, threadpoolStuckDialog } from "./threadpool-watchdog";

interface Pending { resolve(): void; reject(error: Error): void }

function setup() {
  const probes: Pending[] = [];
  const onStuck = vi.fn();
  const onRecovered = vi.fn();
  const watchdog = new ThreadpoolWatchdog({
    probe: () => new Promise<void>((resolve, reject) => { probes.push({ resolve, reject }); }),
    onStuck,
    onRecovered,
    intervalMs: 60_000,
    timeoutMs: 30_000,
    now: () => Date.now(),
  });
  return { watchdog, probes, onStuck, onRecovered };
}

describe("ThreadpoolWatchdog", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("probes once a minute and stays quiet while the probes finish", async () => {
    const { watchdog, probes, onStuck } = setup();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toHaveLength(1);
    probes[0].resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toHaveLength(2);
    probes[1].resolve();
    for (let minute = 0; minute < 5; minute += 1) {
      await vi.advanceTimersByTimeAsync(60_000);
      probes.at(-1)?.resolve();
    }
    expect(probes).toHaveLength(7);
    expect(onStuck).not.toHaveBeenCalled();
    watchdog.stop();
  });

  it("reports a stuck pool once when a probe takes over 30 s, and its recovery when it finishes", async () => {
    const { watchdog, probes, onStuck, onRecovered } = setup();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(onStuck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onStuck).toHaveBeenCalledTimes(1);
    // While stuck no more probes start (they would only queue behind the first) and no more reports.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(probes).toHaveLength(1);
    expect(onStuck).toHaveBeenCalledTimes(1);
    probes[0].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRecovered).toHaveBeenCalledWith(30_000 + 10 * 60_000);
    // After recovery it probes again and can report a new episode.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(probes).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onStuck).toHaveBeenCalledTimes(2);
    watchdog.stop();
  });

  it("counts a failed probe as finished: the pool ran it", async () => {
    const { watchdog, probes, onStuck } = setup();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    probes[0].reject(new Error("ENOENT"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onStuck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(probes).toHaveLength(2);
    watchdog.stop();
  });

  it("gives a probe its full time again after the Mac wakes", async () => {
    const { watchdog, probes, onStuck } = setup();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(25_000);
    watchdog.resumed();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(onStuck).not.toHaveBeenCalled();
    probes[0].resolve();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onStuck).not.toHaveBeenCalled();
    watchdog.stop();
  });

  it("does not count the time asleep when the overdue timer would fire before the resume event", async () => {
    const { watchdog, probes, onStuck } = setup();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(20_000);
    watchdog.suspended();
    // Hours asleep: without the suspend the 30 s timer would fire here, before `resumed`.
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 60_000);
    expect(onStuck).not.toHaveBeenCalled();
    watchdog.resumed();
    await vi.advanceTimersByTimeAsync(29_000);
    expect(onStuck).not.toHaveBeenCalled();
    probes[0].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(onStuck).not.toHaveBeenCalled();
    // A probe that really hangs after waking is still reported.
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(onStuck).toHaveBeenCalledTimes(1);
    watchdog.stop();
  });

  it("reports nothing after stop, even when a probe is still in flight", async () => {
    const { watchdog, probes, onStuck, onRecovered } = setup();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(60_000);
    watchdog.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    probes[0].resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(onStuck).not.toHaveBeenCalled();
    expect(onRecovered).not.toHaveBeenCalled();
    expect(probes).toHaveLength(1);
  });

  it("treats a probe that throws at once as finished", async () => {
    const onStuck = vi.fn();
    const watchdog = new ThreadpoolWatchdog({ probe: () => { throw new Error("boom"); }, onStuck, intervalMs: 1_000, timeoutMs: 500 });
    watchdog.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onStuck).not.toHaveBeenCalled();
    watchdog.stop();
  });
});

describe("threadpoolStuckDialog", () => {
  it("offers a restart where Moshi can relaunch itself and a quit elsewhere, in the user's language", () => {
    expect(threadpoolStuckDialog("zh-CN", true).buttons).toEqual(["重启 Moshi", "稍后"]);
    expect(threadpoolStuckDialog("zh-CN", false).buttons).toEqual(["退出 Moshi", "稍后"]);
    expect(threadpoolStuckDialog("zh-CN", false).detail).toContain("退出后重新打开 Moshi");
    expect(threadpoolStuckDialog("en", true).buttons).toEqual(["Restart Moshi", "Later"]);
  });
});

describe.skipIf(process.platform === "win32")("scheduleForcedExit", () => {
  const spawnDetached = (command: string, args: string[]): void => {
    spawn(command, args, { detached: true, stdio: "ignore" }).unref();
  };
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const waitFor = async (condition: () => boolean, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) { if (condition()) return true; await new Promise((r) => setTimeout(r, 50)); }
    return condition();
  };

  it("kills a process that has not quit in time, then runs the relaunch command", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-forced-exit-"));
    const marker = join(directory, "relaunched");
    const target = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
    try {
      scheduleForcedExit(spawnDetached, { pid: target.pid!, afterMs: 400, relaunch: ["/usr/bin/touch", marker] });
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(target.pid!)).toBe(true);
      expect(await waitFor(() => target.exitCode !== null || target.signalCode !== null, 3_000)).toBe(true);
      expect(target.signalCode).toBe("SIGKILL");
      expect(await waitFor(() => existsSync(marker), 3_000)).toBe(true);
    } finally {
      target.kill("SIGKILL");
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does nothing to a pid whose process is already gone, and still relaunches", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-forced-exit-"));
    const marker = join(directory, "relaunched");
    const target = spawn("/usr/bin/true", [], { stdio: "ignore" });
    await new Promise((r) => target.once("exit", r));
    try {
      scheduleForcedExit(spawnDetached, { pid: target.pid!, afterMs: 200, relaunch: ["/usr/bin/touch", marker] });
      expect(await waitFor(() => existsSync(marker), 3_000)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("leaves a process alone that quits by itself, and relaunches only once it is gone", async () => {
    const directory = await mkdtemp(join(tmpdir(), "moshi-forced-exit-"));
    const marker = join(directory, "relaunched");
    const target = spawn("/bin/sleep", ["0.3"], { stdio: "ignore" });
    try {
      scheduleForcedExit(spawnDetached, { pid: target.pid!, afterMs: 5_000, relaunch: ["/usr/bin/touch", marker] });
      expect(await waitFor(() => target.exitCode !== null, 3_000)).toBe(true);
      expect(target.exitCode).toBe(0);
      expect(await waitFor(() => existsSync(marker), 3_000)).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
