import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "vite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import daemonBuildConfig from "../../../vite.daemon.config";
import { daemonEndpointPaths, daemonRuntimeDirFor, type DaemonEndpointPaths } from "../../../src/daemon/daemon-paths";
import { resolveDaemonUnixSocketPath, shortDaemonSocketDir } from "../../../src/daemon/endpoint/daemon-socket-endpoint-path";
import { endpointIsProvenDead, probeSocketConnect } from "../../../src/daemon/endpoint/daemon-endpoint-probe";
import { processIsGone, readDaemonPidFile } from "../../../src/daemon/endpoint/daemon-pid-file";
import { PROTOCOL_VERSION } from "../../../src/daemon/protocol/daemon-protocol";
import { DaemonClient } from "../../../src/main/daemon/daemon-client";
import { removeDeadDaemonLeftovers } from "../../../src/main/daemon/daemon-leftovers";
import type { DaemonManager } from "../../../src/main/daemon/daemon-manager";
import { createDaemonManager } from "../../../src/main/daemon/electron-daemon";

async function withUnixListener(path: string, work: () => void): Promise<void> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(path, resolveListen);
  });
  try {
    work();
  } finally {
    await new Promise<void>((resolveClose, reject) => {
      server.close((error) => error ? reject(error) : resolveClose());
    });
  }
}

async function expectUnreachable(socketPath: string): Promise<void> {
  expect(endpointIsProvenDead(await probeSocketConnect(socketPath))).toBe(true);
}

describe.skipIf(process.platform === "win32")("local Daemon upgrade and downgrade", () => {
  let bundleRoot: string;
  let entryPath: string;
  let root: string;
  let home: string;
  let userData: string;
  let runtimeDir: string;
  const managers: DaemonManager[] = [];
  const endpoints: DaemonEndpointPaths[] = [];
  const processes = new Set<number>();

  beforeAll(async () => {
    bundleRoot = mkdtempSync(join(tmpdir(), "moshi-nightly-daemon-bundle-"));
    symlinkSync(resolve("node_modules"), join(bundleRoot, "node_modules"));
    const outDir = join(bundleRoot, "bundle");
    await build({
      ...daemonBuildConfig,
      configFile: false,
      cacheDir: join(bundleRoot, "vite-cache"),
      logLevel: "silent",
      build: { ...daemonBuildConfig.build, outDir, emptyOutDir: true },
    });
    entryPath = join(outDir, "daemon-entry.js");
    expect(existsSync(entryPath)).toBe(true);
  });

  afterAll(() => {
    rmSync(bundleRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    // Keep canonical sockets below the Unix path limit so no fallback directory
    // can be created outside this test's tree.
    root = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "mdu-"));
    home = join(root, "home");
    userData = join(root, "data");
    runtimeDir = join(userData, "daemon");
    mkdirSync(home);
    mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  });

  afterEach(async () => {
    // The daemon removes its PID and token files; it deliberately leaves its canonical socket (a
    // replacement may already own that name, daemon-endpoint-lifecycle.ts), which must then be dead.
    const ownedFiles = endpoints.flatMap(({ pidPath, tokenPath }) => [pidPath, tokenPath]);
    const sockets = endpoints.map(({ socketPath }) => socketPath);
    // A socket path too long for sun_path is relocated under os.tmpdir(); that directory is this
    // test's own (named by a hash of its runtime directory) and must not outlive it either.
    const runtimeDirs = [...new Set(endpoints.map(({ runtimeDir: dir }) => dir))];
    const fallbackDirs = [...new Set(endpoints.filter(({ runtimeDir, socketPath }) => dirname(socketPath) !== runtimeDir)
      .map(({ socketPath }) => dirname(socketPath)))];
    let leftovers: string[] = [];
    let liveSockets: string[] = [];
    let fallbackLeft: string[] = [];
    try {
      for (const { pidPath } of endpoints) {
        const record = readDaemonPidFile(pidPath);
        if (record) processes.add(record.pid);
      }
      const shutdown = await Promise.allSettled(managers.map(async (manager) => manager.shutdownDaemons({ killTerminals: true })));
      const allExited = () => [...processes].every(processIsGone);
      const errors = shutdown.filter((result) => result.status === "rejected");
      if (errors.length || !await expect.poll(allExited, { timeout: 3_000 }).toBe(true).then(() => true, () => false)) {
        for (const pid of processes) {
          if (processIsGone(pid)) continue;
          try {
            process.kill(pid, "SIGKILL");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
          }
        }
      }
      await expect.poll(allExited, { timeout: 5_000 }).toBe(true);
      if (errors.length) throw new AggregateError(errors.map(({ reason }) => reason), "Daemon shutdown failed");
    } finally {
      managers.splice(0).forEach((manager) => manager.stop());
      // Look before anything is removed: files under `root` vanish with it.
      leftovers = ownedFiles.filter(existsSync);
      for (const socket of sockets.filter(existsSync)) {
        if (!endpointIsProvenDead(await probeSocketConnect(socket))) liveSockets.push(socket);
      }
      const fallbackEntries = fallbackDirs.flatMap((dir) => existsSync(dir) ? readdirSync(dir).map((name) => join(dir, name)) : []);
      // Only this test's dead sockets may sit in its own fallback directory, and it removes them.
      leftovers.push(...fallbackEntries.filter((entry) => !sockets.includes(entry)));
      endpoints.length = 0;
      processes.clear();
      rmSync(root, { recursive: true, force: true });
      for (const dir of fallbackDirs) rmSync(dir, { recursive: true, force: true });
      fallbackLeft = fallbackDirs.filter(existsSync);
      vi.unstubAllEnvs();
    }
    expect(leftovers).toEqual([]);
    expect(liveSockets).toEqual([]);
    expect(fallbackLeft).toEqual([]);
    // Nothing this test made may sit in the real os.tmpdir() fallback area either.
    expect(runtimeDirs.flatMap((dir) => process.getuid ? [shortDaemonSocketDir(dir, process.getuid())] : []).filter(existsSync))
      .toEqual([]);
  });

  async function unixSocketsAvailable(): Promise<boolean> {
    try {
      await withUnixListener(join(runtimeDir, "probe.sock"), () => undefined);
      return true;
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      // Real sockets are required everywhere. Only an explicit opt-in lets a sandbox that denies
      // bind skip these cases, and the skip is then reported as such.
      if (process.env.MOSHI_ALLOW_SOCKET_SKIP === "1" && (code === "EPERM" || code === "EACCES")) return false;
      throw error;
    }
  }

  /**
   * A manager for one app version. `profile` is its userData; `tmp` is the daemon's TMPDIR, which
   * must match this process's when the socket is relocated, since both sides derive that path.
   */
  function managerFor(version: string, { profile = userData, tmp = home }: { profile?: string; tmp?: string } = {}) {
    const ownRuntimeDir = daemonRuntimeDirFor(profile);
    const paths = daemonEndpointPaths(ownRuntimeDir, version);
    if (profile === userData) expect(dirname(paths.socketPath)).toBe(runtimeDir);
    endpoints.push(paths);
    const manager = createDaemonManager({
      isPackaged: true,
      getAppPath: () => root,
      getPath: () => profile,
      getVersion: () => version,
    }, {
      entryPath,
      execPath: process.execPath,
      env: { HOME: home, TMPDIR: tmp, PATH: "/usr/bin:/bin", SHELL: "/bin/sh", TERM: "xterm-256color" },
      extraArgs: ["--shell", "/bin/sh", "--history-flush-ms", "100"],
      startupTimeoutMs: 8_000,
    });
    managers.push(manager);
    return { manager, paths };
  }

  function trackDaemon(paths: DaemonEndpointPaths): number {
    const record = readDaemonPidFile(paths.pidPath);
    if (!record) throw new Error(`No PID published for ${paths.name}`);
    processes.add(record.pid);
    return record.pid;
  }

  async function openTerminal(manager: DaemonManager, id: string) {
    const terminal = await manager.createTerminal({ id, cols: 80, rows: 24, cwd: home });
    processes.add(terminal.pid);
    return terminal;
  }

  it("keeps another protocol's endpoint files separate during discovery cleanup", async () => {
    const sameProtocol = daemonEndpointPaths(runtimeDir, "1.0.1");
    const otherProtocol = daemonEndpointPaths(runtimeDir, "1.0.1", PROTOCOL_VERSION + 1);
    expect(otherProtocol.socketPath).not.toBe(sameProtocol.socketPath);
    const stalePidRecord = '{"pid":null,"launchNonce":"fixture"}';
    writeFileSync(sameProtocol.pidPath, stalePidRecord);
    writeFileSync(otherProtocol.pidPath, stalePidRecord);

    expect(await removeDeadDaemonLeftovers({ runtimeDir, ownVersion: "1.0.2" })).toEqual([sameProtocol.pidPath]);
    expect(existsSync(sameProtocol.pidPath)).toBe(false);
    expect(existsSync(otherProtocol.pidPath)).toBe(true);
  });

  async function adoptAndDrain(current: string, next: string) {
    const first = managerFor(current);
    await first.manager.start();
    const firstPid = trackDaemon(first.paths);
    const terminal = await openTerminal(first.manager, "existing");
    expect(terminal.daemonVersion).toBe(current);
    // The initial prompt can arrive after the PTY echoes the command. Start a fresh output line.
    await first.manager.request("sendText", { id: terminal.id, text: "printf '\\nnightly-%s\\n' ready\r" });
    await expect.poll(async () => (await first.manager.request("capture", { id: terminal.id })).text, { timeout: 5_000 })
      .toMatch(/^nightly-ready$/mu);
    first.manager.stop();

    const replacement = managerFor(next);
    await replacement.manager.start();
    expect(replacement.manager.ownPaths).toMatchObject(first.paths);
    expect(existsSync(replacement.paths.pidPath)).toBe(false);
    expect(await replacement.manager.listTerminals()).toMatchObject([{ id: terminal.id, pid: terminal.pid, daemonVersion: current }]);
    expect((await replacement.manager.request("capture", { id: terminal.id })).text).toMatch(/^nightly-ready$/mu);
    expect((await openTerminal(replacement.manager, "adopted")).daemonVersion).toBe(current);

    for (const id of ["existing", "adopted"]) await replacement.manager.request("sendText", { id, text: "exit\r" });
    await expect.poll(() => replacement.manager.listTerminals(), { timeout: 5_000 }).toEqual([]);
    return { first, firstPid, replacement };
  }

  it("adopts the busy 1.0.1 daemon on upgrade and replaces it with 1.0.2 once idle", async ({ skip }) => {
    if (!(await unixSocketsAvailable())) skip("Local sandbox denies Unix socket bind");
    const { first, firstPid, replacement } = await adoptAndDrain("1.0.1", "1.0.2");

    expect((await openTerminal(replacement.manager, "fresh")).daemonVersion).toBe("1.0.2");
    expect(trackDaemon(replacement.paths)).not.toBe(firstPid);
    await expect.poll(() => processIsGone(firstPid), { timeout: 5_000 }).toBe(true);
    expect([first.paths.tokenPath, first.paths.pidPath].some(existsSync)).toBe(false);
    await expectUnreachable(first.paths.socketPath);
  });

  it("continues to reuse the 1.0.2 daemon after downgrade to 1.0.1, even when idle", async ({ skip }) => {
    if (!(await unixSocketsAvailable())) skip("Local sandbox denies Unix socket bind");
    const { first, firstPid, replacement } = await adoptAndDrain("1.0.2", "1.0.1");

    expect((await openTerminal(replacement.manager, "fresh")).daemonVersion).toBe("1.0.2");
    expect(replacement.manager.ownPaths).toMatchObject(first.paths);
    expect(trackDaemon(first.paths)).toBe(firstPid);
    expect(processIsGone(firstPid)).toBe(false);
    expect([replacement.paths.socketPath, replacement.paths.tokenPath, replacement.paths.pidPath].some(existsSync)).toBe(false);
    const client = new DaemonClient(first.paths);
    try {
      expect(await client.connect()).toMatchObject({ pid: firstPid });
      expect(await client.request("ping")).toMatchObject({ terminals: 1 });
    } finally {
      client.disconnect();
    }
  });

  it("refuses an incompatible hello and reconnects with the supported protocol to the same daemon", async ({ skip }) => {
    if (!(await unixSocketsAvailable())) skip("Local sandbox denies Unix socket bind");
    const { manager, paths } = managerFor("1.0.2");
    await manager.start();
    const pid = trackDaemon(paths);
    const incompatible = new DaemonClient({ ...paths, protocolVersion: PROTOCOL_VERSION + 1 });
    const compatible = new DaemonClient(paths);
    try {
      await expect(incompatible.connect()).rejects.toThrow(/Protocol version mismatch/u);
      expect(incompatible.connected).toBe(false);
      expect(await compatible.connect()).toMatchObject({ pid, protocolVersion: PROTOCOL_VERSION });
      expect(await compatible.request("ping")).toMatchObject({ terminals: 0 });
      expect(readDaemonPidFile(paths.pidPath)?.pid).toBe(pid);
    } finally {
      incompatible.disconnect();
      compatible.disconnect();
    }
  });

  it("reclaims a stale canonical Unix socket and shuts down cleanly", async ({ skip }) => {
    if (!(await unixSocketsAvailable())) skip("Local sandbox denies Unix socket bind");
    const { manager, paths } = managerFor("1.0.2");
    const boundPath = join(runtimeDir, "stale-source.sock");
    // libuv removes its bind path on close. The link leaves the dead socket at the canonical path.
    await withUnixListener(boundPath, () => linkSync(boundPath, paths.socketPath));
    const stale = lstatSync(paths.socketPath, { bigint: true });
    expect(stale.isSocket()).toBe(true);
    await expectUnreachable(paths.socketPath);

    await manager.start();
    const pid = trackDaemon(paths);
    const fresh = lstatSync(paths.socketPath, { bigint: true });
    expect(fresh.isSocket()).toBe(true);
    expect(fresh.ino).not.toBe(stale.ino);
    expect(await manager.listTerminals()).toEqual([]);

    await manager.shutdownDaemons({ killTerminals: true });
    await expect.poll(() => processIsGone(pid), { timeout: 5_000 }).toBe(true);
    expect([paths.tokenPath, paths.pidPath].some(existsSync)).toBe(false);
    await expectUnreachable(paths.socketPath);
  });

  it("relocates an overlong socket path into its own tmp directory and leaves nothing there after shutdown", async ({ skip }) => {
    if (!(await unixSocketsAvailable())) skip("Local sandbox denies Unix socket bind");
    // Both this process and the daemon derive the fallback from TMPDIR, so both get the same short,
    // private one inside this test's tree; the runner's own TMPDIR can be too long for sun_path.
    const shortTmp = join(root, "t");
    mkdirSync(shortTmp, { mode: 0o700 });
    vi.stubEnv("TMPDIR", shortTmp);
    expect(tmpdir()).toBe(shortTmp);
    const longProfile = join(root, "p".repeat(60), "q".repeat(60), "data");
    mkdirSync(daemonRuntimeDirFor(longProfile), { recursive: true, mode: 0o700 });
    const { manager, paths } = managerFor("1.0.2", { profile: longProfile, tmp: shortTmp });
    const fallback = shortDaemonSocketDir(daemonRuntimeDirFor(longProfile), process.getuid!());
    expect(dirname(paths.socketPath)).toBe(fallback);

    await manager.start();
    const pid = trackDaemon(paths);
    expect(lstatSync(paths.socketPath).isSocket()).toBe(true);
    expect(await manager.listTerminals()).toEqual([]);

    await manager.shutdownDaemons({ killTerminals: true });
    await expect.poll(() => processIsGone(pid), { timeout: 5_000 }).toBe(true);
    expect([paths.tokenPath, paths.pidPath].some(existsSync)).toBe(false);
    // What remains in the fallback directory is only the dead canonical socket; afterEach removes it.
    expect(readdirSync(fallback).map((name) => join(fallback, name)).filter((entry) => entry !== paths.socketPath)).toEqual([]);
    await expectUnreachable(paths.socketPath);
  });

  it("keeps both POSIX socket paths within their byte limits when TMPDIR is too long", () => {
    const longTmp = join(root, "长".repeat(50));
    vi.stubEnv("TMPDIR", longTmp);
    expect(Buffer.byteLength(tmpdir())).toBeGreaterThan(90);
    const longRuntime = join(root, "profile".repeat(20), "daemon");
    const socketName = `daemon-${"1".repeat(96)}.sock`;
    for (const [platform, limit] of [["darwin", 103], ["linux", 107]] as const) {
      const socket = resolveDaemonUnixSocketPath(longRuntime, socketName, platform, process.getuid!());
      expect(socket).toMatch(/^\/tmp\/moshi-d-\d+\/[a-f0-9]+\/s-[a-f0-9]+\.sock$/u);
      expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(limit);
    }
  });

  it("starts and shuts down the daemon with a long TMPDIR", async ({ skip }) => {
    if (!(await unixSocketsAvailable())) skip("Local sandbox denies Unix socket bind");
    const longTmp = join(root, "t".repeat(96));
    const profile = join(root, "p".repeat(100), "data");
    mkdirSync(longTmp, { mode: 0o700 });
    mkdirSync(daemonRuntimeDirFor(profile), { recursive: true, mode: 0o700 });
    vi.stubEnv("TMPDIR", longTmp);
    const { manager, paths } = managerFor("1.0.3", { profile, tmp: longTmp });
    expect(paths.socketPath).toMatch(/^\/tmp\/moshi-d-/u);
    await manager.start();
    const pid = trackDaemon(paths);
    expect(lstatSync(paths.socketPath).isSocket()).toBe(true);
    expect(await manager.listTerminals()).toEqual([]);
    await manager.shutdownDaemons({ killTerminals: true });
    await expect.poll(() => processIsGone(pid), { timeout: 5_000 }).toBe(true);
    await expectUnreachable(paths.socketPath);
  });
});
