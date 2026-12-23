import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { deadDaemonLogKeepMs, removeDeadDaemonLeftovers } from "./daemon-leftovers";
import { daemonHostDirFor } from "./macos-daemon-host";

describe("leftovers of dead daemons", () => {
  let dir: string;
  const servers: Server[] = [];

  beforeEach(() => {
    // Short: unix socket paths are limited to 104 bytes.
    dir = mkdtempSync(join(tmpdir(), "zzl-"));
  });
  afterEach(async () => {
    for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  const listen = (path: string): Promise<Server> => new Promise((resolve) => {
    const server = createServer();
    servers.push(server);
    server.listen(path, () => resolve(server));
  });
  /** A socket file nobody listens on any more: what a daemon killed with SIGKILL leaves. */
  const deadSocket = async (path: string): Promise<void> => {
    const child = spawn(process.execPath, ["-e", `require("net").createServer().listen(${JSON.stringify(path)}, () => console.log("up"))`], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise<void>((resolve) => child.stdout!.once("data", () => resolve()));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill("SIGKILL");
    await exited;
    expect(existsSync(path)).toBe(true);
  };

  it.skipIf(process.platform === "win32")("removes a dead version's socket and its old log, and keeps a recent log", async () => {
    const now = Date.now();
    const old = daemonEndpointPaths(dir, "1.0.0-dev.1");
    const recent = daemonEndpointPaths(dir, "1.0.0-dev.2");
    await deadSocket(old.socketPath);
    await deadSocket(recent.socketPath);
    writeFileSync(old.logPath, "x");
    writeFileSync(recent.logPath, "x");
    const longAgo = (now - deadDaemonLogKeepMs - 60_000) / 1_000;
    utimesSync(old.logPath, longAgo, longAgo);

    const removed = await removeDeadDaemonLeftovers({ runtimeDir: dir, ownVersion: "1.0.0-dev.9", now: () => now });

    expect(existsSync(old.socketPath)).toBe(false);
    expect(existsSync(old.logPath)).toBe(false);
    expect(existsSync(recent.socketPath)).toBe(false);
    expect(existsSync(recent.logPath)).toBe(true);
    expect(removed.sort()).toEqual([old.logPath, old.socketPath, recent.socketPath].sort());
  });

  it.skipIf(process.platform === "win32")("leaves a daemon that answers, one with a token, its own version, and one a probe cannot judge", async () => {
    const live = daemonEndpointPaths(dir, "1.0.0-dev.3");
    const starting = daemonEndpointPaths(dir, "1.0.0-dev.4");
    const own = daemonEndpointPaths(dir, "1.0.0-dev.9");
    const unclear = daemonEndpointPaths(dir, "1.0.0-dev.5");
    await listen(live.socketPath);
    await deadSocket(starting.socketPath);
    writeFileSync(starting.tokenPath, "t");
    await deadSocket(own.socketPath);
    await deadSocket(unclear.socketPath);

    const removed = await removeDeadDaemonLeftovers({
      runtimeDir: dir,
      ownVersion: "1.0.0-dev.9",
      probe: async (path) => (path === unclear.socketPath ? "unknown" : (await import("../../daemon/endpoint/daemon-endpoint-probe")).probeSocketConnect(path)),
    });

    expect(removed).toEqual([]);
    for (const path of [live.socketPath, starting.socketPath, own.socketPath, unclear.socketPath]) expect(existsSync(path)).toBe(true);
  });

  it("invokes stale macOS daemon-host cleanup when daemonHostRootDir is passed", async () => {
    const hostRootDir = join(dir, "daemon-host", "macos");
    const deadHost = daemonHostDirFor(hostRootDir, "1.0.0-dev.1", "aaaaaaaaaaaa");
    const ownHost = daemonHostDirFor(hostRootDir, "1.0.0-dev.9", "bbbbbbbbbbbb");
    mkdirSync(join(deadHost, "app.noindex"), { recursive: true });
    mkdirSync(join(ownHost, "app.noindex"), { recursive: true });
    writeFileSync(
      join(deadHost, ".ready.json"),
      JSON.stringify({ daemonVersion: "1.0.0-dev.1", fingerprint: "aaaaaaaaaaaa", createdAtMs: 1_000 }),
    );
    writeFileSync(
      join(ownHost, ".ready.json"),
      JSON.stringify({ daemonVersion: "1.0.0-dev.9", fingerprint: "bbbbbbbbbbbb", createdAtMs: 1_000 }),
    );

    await removeDeadDaemonLeftovers({
      runtimeDir: dir,
      ownVersion: "1.0.0-dev.9",
      daemonHostRootDir: hostRootDir,
      ownHostDir: ownHost,
      listLiveProcessArgs: () => [],
    });

    expect(existsSync(deadHost)).toBe(false);
    expect(existsSync(ownHost)).toBe(true);
  });
});
