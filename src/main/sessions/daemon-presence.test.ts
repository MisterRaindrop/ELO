import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { DaemonPresence, daemonRunning } from "./daemon-presence";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const runtimeDir = (): string => {
  const root = mkdtempSync(join(tmpdir(), "zzdp-"));
  roots.push(root);
  return root;
};

describe("finding a running daemon without starting one", () => {
  it("is running only while the process its pid file names is alive and its socket is in place", async () => {
    const dir = runtimeDir();
    expect(await daemonRunning(dir)).toBe(false);
    expect(await daemonRunning(join(dir, "missing"))).toBe(false);
    const paths = daemonEndpointPaths(dir, "0.9.0-dev.1");
    const pidFile = (pid: number): void => writeFileSync(paths.pidPath, JSON.stringify({ pid, startedAtMs: 1, launchNonce: "n" }));
    // Files left by a daemon that has exited: not running.
    pidFile(2 ** 22 + 12_345);
    writeFileSync(paths.socketPath, "");
    expect(await daemonRunning(dir)).toBe(false);
    // A live process (this test's own stands in) with its socket: running.
    pidFile(process.pid);
    expect(await daemonRunning(dir)).toBe(true);
    // Its socket gone: not serving.
    rmSync(paths.socketPath);
    expect(await daemonRunning(dir)).toBe(false);
  });

  it("answers from the last look and looks again in the background once stale", async () => {
    let clock = 0;
    const check = vi.fn(async () => true);
    const presence = new DaemonPresence(check, { maxAgeMs: 1_000, now: () => clock });
    expect(presence.known()).toBe(false);
    await presence.refresh();
    expect(presence.known()).toBe(true);
    expect(check).toHaveBeenCalledTimes(1);
    clock = 1_500;
    check.mockResolvedValue(false);
    expect(presence.known()).toBe(true);
    await presence.refresh();
    expect(presence.known()).toBe(false);
  });
});
