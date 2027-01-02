import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { compareDaemonVersions, daemonEndpointPaths, daemonRuntimeDirFor } from "../../daemon/daemon-paths";
import { ensureDaemonSocketDir, isDaemonNamedPipe } from "../../daemon/endpoint/daemon-socket-endpoint-path";
import { processIsGone, readDaemonPidFile } from "../../daemon/endpoint/daemon-pid-file";
import { probeSocketConnect } from "../../daemon/endpoint/daemon-endpoint-probe";
import { processStartTimeMs } from "../../daemon/history/history-owner";
import { PROTOCOL_VERSION } from "../../daemon/protocol/daemon-protocol";
import { DaemonClient } from "./daemon-client";
import * as daemonLauncher from "./daemon-launcher";
import * as windowsHost from "./windows-daemon-host";
import { DaemonEndpointOccupiedError, launchDaemon } from "./daemon-launcher";
import type { DaemonManagerOptions } from "./daemon-manager";
import {
  createDaemonManager,
  daemonEntryPath,
  daemonVersionFor,
  hasLinuxExecutableArchitecture,
  resolveLinuxRustDaemonSource,
  resolveMacosDaemonHostPlan,
} from "./electron-daemon";
import {
  daemonHostRootDirFor,
  MACOS_DAEMON_APP_NAME,
  MACOS_DAEMON_EXECUTABLE_NAME,
  MACOS_DAEMON_FRAMEWORKS,
} from "./macos-daemon-host";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFakeMacosBundle(options: { includeDaemonApp?: boolean } = {}): {
  rootDir: string;
  userDataDir: string;
  appPath: string;
  execPath: string;
  entryPath: string;
  daemonAppPath: string;
} {
  const rootDir = makeTempDir("moshi-electron-daemon-");
  const userDataDir = join(rootDir, "userData");
  mkdirSync(userDataDir, { recursive: true });

  const appBundle = join(rootDir, "Moshi Hub.app");
  const execPath = join(appBundle, "Contents", "MacOS", "Moshi Hub");
  mkdirSync(join(appBundle, "Contents", "MacOS"), { recursive: true });
  writeFileSync(execPath, "#!/bin/sh\n");

  const frameworksDir = join(appBundle, "Contents", "Frameworks");
  mkdirSync(frameworksDir, { recursive: true });
  for (const framework of MACOS_DAEMON_FRAMEWORKS) {
    const frameworkDir = join(frameworksDir, framework);
    mkdirSync(frameworkDir, { recursive: true });
    writeFileSync(join(frameworkDir, "marker"), framework);
  }

  const daemonAppPath = join(frameworksDir, MACOS_DAEMON_APP_NAME);
  if (options.includeDaemonApp ?? true) {
    mkdirSync(join(daemonAppPath, "Contents", "MacOS"), { recursive: true });
    writeFileSync(join(daemonAppPath, "Contents", "Info.plist"), "<plist/>");
    writeFileSync(join(daemonAppPath, "Contents", "MacOS", MACOS_DAEMON_EXECUTABLE_NAME), "#!/bin/sh\n");
  }

  const appPath = join(appBundle, "Contents", "Resources", "app.asar");
  const unpackedDir = join(appBundle, "Contents", "Resources", "app.asar.unpacked");
  const daemonDir = join(unpackedDir, "out", "daemon");
  mkdirSync(daemonDir, { recursive: true });
  const entryPath = join(daemonDir, "daemon-entry.js");
  writeFileSync(entryPath, "console.log('daemon');\n");
  writeFileSync(join(daemonDir, "moshi-pane.js"), "console.log('pane');\n");
  writeFileSync(join(daemonDir, "package.json"), JSON.stringify({ type: "commonjs" }));

  const nodePtyDir = join(unpackedDir, "node_modules", "node-pty");
  mkdirSync(nodePtyDir, { recursive: true });
  writeFileSync(join(nodePtyDir, "package.json"), JSON.stringify({ name: "node-pty", version: "1.1.0" }));

  return { rootDir, userDataDir, appPath, execPath, entryPath, daemonAppPath };
}

function fakeAppFor(bundle: { userDataDir: string; appPath: string }, isPackaged: boolean, version = "0.9.5") {
  return {
    isPackaged,
    getAppPath: () => bundle.appPath,
    getPath: () => bundle.userDataDir,
    getVersion: () => version,
  };
}

function optionsOf(manager: ReturnType<typeof createDaemonManager>): DaemonManagerOptions {
  return (manager as unknown as { options: DaemonManagerOptions }).options;
}

function signMacosFixture(binary: string, executable: string, identifier: string): void {
  mkdirSync(dirname(binary), { recursive: true });
  copyFileSync(executable, binary);
  execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", identifier, binary], { stdio: "pipe" });
}

async function buildNodeDaemon(rootDir: string): Promise<string> {
  const outDir = join(rootDir, "node-daemon");
  symlinkSync(realpathSync(resolve("node_modules")), join(rootDir, "node_modules"));
  const { build } = await import("vite");
  await build({
    configFile: resolve("vite.daemon.config.ts"), logLevel: "silent",
    build: { outDir, emptyOutDir: true },
  });
  return join(outDir, "daemon-entry.js");
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("the daemon version of a build", () => {
  it("is the app version in a release", () => {
    expect(daemonVersionFor({ getVersion: () => "0.9.0", isPackaged: true }, "/x", () => 5)).toBe("0.9.0");
  });

  it("carries the daemon bundle's build time in development, so a rebuild is newer", () => {
    const dev = { getVersion: () => "0.9.0", isPackaged: false };
    const before = daemonVersionFor(dev, "/x", () => 1_763_000_000_000.5);
    const after = daemonVersionFor(dev, "/x", () => 1_763_000_100_000);
    expect(before).toBe("0.9.0-dev.1763000000000");
    expect(compareDaemonVersions(after, before)).toBe(1);
    // A development daemon from before builds were stamped is older too.
    expect(compareDaemonVersions(before, "0.9.0")).toBe(1);
    expect(daemonVersionFor(dev, "/missing", () => undefined)).toBe("0.9.0-dev");
  });
});

describe("resolveMacosDaemonHostPlan", () => {
  it("returns null in development mode", async () => {
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, false);
    expect(
      await resolveMacosDaemonHostPlan(app, bundle.entryPath, "0.9.5-dev.1", {
        platform: "darwin",
        execPath: bundle.execPath,
      }),
    ).toBeNull();
  });

  it("returns null on non-darwin platforms", async () => {
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, true);
    expect(
      await resolveMacosDaemonHostPlan(app, bundle.entryPath, "0.9.5", {
        platform: "linux",
        execPath: bundle.execPath,
      }),
    ).toBeNull();
  });

  it("returns null when bundled Moshi Hub Daemon.app is missing", async () => {
    const bundle = createFakeMacosBundle({ includeDaemonApp: false });
    const app = fakeAppFor(bundle, true);
    expect(
      await resolveMacosDaemonHostPlan(app, bundle.entryPath, "0.9.5", {
        platform: "darwin",
        execPath: bundle.execPath,
      }),
    ).toBeNull();
  });

  it("returns hostRootDir, ownHostDir, and sources for a packaged macOS bundle", async () => {
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, true);
    const plan = await resolveMacosDaemonHostPlan(app, bundle.entryPath, "0.9.5", {
      platform: "darwin",
      execPath: bundle.execPath,
    });
    expect(plan).not.toBeNull();
    expect(plan!.hostRootDir).toBe(daemonHostRootDirFor(bundle.userDataDir));
    expect(plan!.ownHostDir.startsWith(`${plan!.hostRootDir}/host-0.9.5-`)).toBe(true);
    expect(plan!.sources.daemonAppPath).toBe(bundle.daemonAppPath);
    expect(existsSync(plan!.ownHostDir)).toBe(false);
  });
});

describe.skipIf(process.platform !== "darwin")("createDaemonManager macOS isolated host wiring", () => {
  it("passes prepareLaunch, daemonHostRootDir, and ownHostDir and materializes lazily with memoization", async () => {
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, true);
    const expectedPlan = await resolveMacosDaemonHostPlan(app, daemonEntryPath(app), "0.9.5", {
      platform: "darwin",
      execPath: bundle.execPath,
    });
    expect(expectedPlan).not.toBeNull();

    const manager = createDaemonManager(app, { execPath: bundle.execPath });
    const options = optionsOf(manager);

    await vi.waitFor(() => expect(options.daemonHostRootDir).toBe(expectedPlan!.hostRootDir), { timeout: 10_000 });
    expect(options.ownHostDir).toBe(expectedPlan!.ownHostDir);
    expect(typeof options.prepareLaunch).toBe("function");
    // Materialization must be lazy: nothing is copied during createDaemonManager().
    expect(existsSync(expectedPlan!.hostRootDir)).toBe(false);
    expect(existsSync(expectedPlan!.ownHostDir)).toBe(false);

    const first = await options.prepareLaunch!();
    expect(existsSync(expectedPlan!.ownHostDir)).toBe(true);
    expect(first.execPath.startsWith(expectedPlan!.ownHostDir)).toBe(true);
    expect(first.entryPath.startsWith(expectedPlan!.ownHostDir)).toBe(true);
    expect(existsSync(first.execPath)).toBe(true);
    expect(existsSync(first.entryPath)).toBe(true);

    // Subsequent calls reuse the memoized result without re-materializing.
    rmSync(expectedPlan!.ownHostDir, { recursive: true, force: true });
    const second = await options.prepareLaunch!();
    expect(second).toBe(first);
    expect(existsSync(expectedPlan!.ownHostDir)).toBe(false);
  });

  it("falls back to direct launch with a warning if materialization fails", async () => {
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const manager = createDaemonManager(app, { execPath: bundle.execPath });
    const options = optionsOf(manager);
    expect(typeof options.prepareLaunch).toBe("function");

    await vi.waitFor(() => expect(options.ownHostDir).toBeDefined(), { timeout: 10_000 });
    // Break the source bundle before launch so materializeMacosDaemonHost throws.
    rmSync(bundle.daemonAppPath, { recursive: true, force: true });

    const fallback = await options.prepareLaunch!();
    expect(fallback).toEqual({
      execPath: bundle.execPath,
      entryPath: daemonEntryPath(app),
    });
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("does not configure isolated host options in development mode", () => {
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, false);
    const manager = createDaemonManager(app, { execPath: bundle.execPath });
    const options = optionsOf(manager);

    expect(options.prepareLaunch).toBeUndefined();
    expect(options.daemonHostRootDir).toBeUndefined();
    expect(options.ownHostDir).toBeUndefined();
  });

  it("selects Node when an explicitly requested Rust binary is missing or damaged", () => {
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", "rust");
    const bundle = createFakeMacosBundle();
    const app = fakeAppFor(bundle, true);
    const binary = join(dirname(bundle.appPath), "bin", "moshi-daemon");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(optionsOf(createDaemonManager(app, { execPath: bundle.execPath })).engine).toBeUndefined();
    mkdirSync(dirname(binary));
    writeFileSync(binary, "corrupt");
    expect(optionsOf(createDaemonManager(app, { execPath: bundle.execPath })).engine).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    { marker: "  NoDe\n", env: undefined, rust: false },
    { marker: "  RuSt\n", env: undefined, rust: true },
    { marker: "rust", env: "  nOdE \n", rust: false },
    { marker: "node", env: "  rUsT \n", rust: true },
    { marker: "node", env: "unknown-engine", rust: false },
  ])("resolves marked engine $marker with environment $env", ({ marker, env, rust }) => {
    const bundle = createFakeMacosBundle();
    const binary = join(dirname(bundle.appPath), "bin", "moshi-daemon");
    signMacosFixture(binary, "/bin/echo", "com.moshihub.wp14.engine-fixture");
    writeFileSync(join(bundle.userDataDir, "local-daemon-engine"), marker);
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", env);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const manager = createDaemonManager(fakeAppFor(bundle, true), { execPath: bundle.execPath });
    expect(optionsOf(manager).engine).toBe(rust ? "rust" : undefined);
    if (env === "unknown-engine") {
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('MOSHI_LOCAL_DAEMON_ENGINE value "unknown-engine"'));
    } else {
      expect(warn).not.toHaveBeenCalled();
    }
    manager.stop();
  });
});

describe("Windows local daemon routing", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", undefined);
  });
  afterEach(() => Object.defineProperty(process, "platform", platform));

  function windowsFixture(marker: string | undefined, env?: string) {
    const userDataDir = makeTempDir("moshi-windows-route-");
    const appPath = join(userDataDir, "resources", "app.asar");
    const markerPath = join(userDataDir, "local-daemon-engine");
    if (marker !== undefined) writeFileSync(markerPath, marker);
    if (env !== undefined) vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", env);
    const host = { binaryPath: join(userDataDir, "moshi-daemon.exe"), fingerprint: "a".repeat(64) };
    const prepare = vi.spyOn(windowsHost, "prepareWindowsRustDaemonHost").mockResolvedValue(host);
    vi.spyOn(windowsHost, "windowsRustLaunchTarget").mockReturnValue({
      kind: "rust", engine: "rust", binaryPath: host.binaryPath,
    });
    const launch = vi.spyOn(daemonLauncher, "launchDaemon");
    const manager = createDaemonManager(fakeAppFor({ userDataDir, appPath }, true));
    return { appPath, userDataDir, markerPath, host, prepare, launch, manager };
  }

  it.each([
    { marker: undefined, env: undefined, engine: "node" },
    { marker: "  Rust\n", env: undefined, engine: "rust" },
    { marker: "rust", env: "node", engine: "node" },
    { marker: "node", env: "rust", engine: "rust" },
  ])("launches $engine for marker $marker and environment $env", async ({ marker, env, engine }) => {
    const { appPath, userDataDir, host, prepare, launch, manager } = windowsFixture(marker, env);
    launch.mockImplementation(async () => ({ pid: 1, ready: {} as never }));
    try {
      const endpoint = await optionsOf(manager).endpoints!.own();
      expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        daemonVersion: engine === "rust" ? "0.9.5+rust" : "0.9.5",
        target: engine === "rust"
          ? { kind: "rust", engine, binaryPath: host.binaryPath }
          : expect.objectContaining({ kind: "node", engine }),
      }));
      expect(endpoint.socketPath).toBe(daemonEndpointPaths(endpoint.runtimeDir, endpoint.daemonVersion, 1, "win32").socketPath);
      if (engine === "rust") {
        expect(prepare).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ appPath, userDataDir, packaged: true }));
        await expect(endpoint.windowsRustHost!()).resolves.toBe(host);
        expect(prepare).toHaveBeenCalledTimes(1);
      } else {
        expect(prepare).not.toHaveBeenCalled();
        expect(endpoint.windowsRustHost).toBeUndefined();
      }
    } finally {
      manager.stop();
    }
  });

  it("requires SID verification when adopting an occupied Windows Rust endpoint", async () => {
    const { launch, markerPath, manager } = windowsFixture("rust");
    launch.mockRejectedValue(new DaemonEndpointOccupiedError());
    const connect = vi.spyOn(DaemonClient.prototype, "connect").mockImplementation(function (this: DaemonClient) {
      expect(this.socketPath).toMatch(/moshi-hub-[0-9a-f]{24}$/u);
      const options = (this as unknown as { options: { windowsRustHost?: unknown } }).options;
      expect(options.windowsRustHost).toEqual(expect.any(Function));
      return Promise.reject(new Error("owner SID mismatch"));
    });
    try {
      await expect(manager.start()).rejects.toBeInstanceOf(DaemonEndpointOccupiedError);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(readFileSync(markerPath, "utf8")).toBe("rust");
    } finally {
      manager.stop();
    }
  });

  it.each(["prepare", "launch"])("starts Node once when Windows Rust fails during %s", async (phase) => {
    const { host, markerPath, prepare, launch, manager } = windowsFixture("rust");
    const failure = new Error("fixture Rust startup failure");
    if (phase === "prepare") prepare.mockRejectedValue(failure);
    const engines: string[] = [];
    launch.mockImplementation(async (options) => {
      if (!("target" in options)) throw new Error("expected a local launch target");
      engines.push(options.target.engine);
      if (options.target.engine === "rust") throw failure;
      if (phase === "launch") expect(options.target.env?.MOSHI_DAEMON_WINDOWS_BRIDGE).toBe(host.binaryPath);
      return { pid: 1, ready: {} as never };
    });
    const identity = {
      pid: 1, launchNonce: "test", daemonVersion: "0.9.5", protocolVersion: PROTOCOL_VERSION,
      startedAtMs: 1, capabilities: [],
    };
    const connect = vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue(identity);
    vi.spyOn(DaemonClient.prototype, "request").mockImplementation(async (method) => {
      if (method === "ping") return { ...identity, acceptingTerminals: true, terminals: 0 };
      if (method === "restoreOrphans") return { restored: [] };
      throw new Error(`unexpected request ${method}`);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await manager.start();
      expect(engines).toEqual(phase === "launch" ? ["rust", "node"] : ["node"]);
      expect(connect).toHaveBeenCalledTimes(1);
      expect(manager.ownPaths.daemonVersion).toBe("0.9.5");
      expect(readFileSync(markerPath, "utf8")).toBe("node\n");
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Windows Rust daemon failed to start"), failure);
    } finally {
      manager.stop();
    }
  });
});

describe("Linux local daemon routing", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", undefined);
    vi.stubEnv("MOSHI_LOCAL_RUST_DAEMON_BIN", undefined);
  });
  afterEach(() => Object.defineProperty(process, "platform", platform));

  function makeElf64(arch: "x64" | "arm64" = process.arch === "arm64" ? "arm64" : "x64", type: 2 | 3 = 3): Buffer {
    const buf = Buffer.alloc(64);
    buf[0] = 0x7f;
    buf[1] = 0x45;
    buf[2] = 0x4c;
    buf[3] = 0x46;
    buf[4] = 2; // ELFCLASS64
    buf[5] = 1; // ELFDATA2LSB
    buf.writeUInt16LE(type, 16);
    buf.writeUInt16LE(arch === "arm64" ? 0xb7 : 0x3e, 18);
    return buf;
  }

  it("validates ELF64 executable headers for x64 and arm64", () => {
    expect(hasLinuxExecutableArchitecture(makeElf64("x64", 3), "x64")).toBe(true);
    expect(hasLinuxExecutableArchitecture(makeElf64("x64", 2), "x64")).toBe(true);
    expect(hasLinuxExecutableArchitecture(makeElf64("arm64", 3), "arm64")).toBe(true);
    expect(hasLinuxExecutableArchitecture(makeElf64("x64", 3), "arm64")).toBe(false);
    expect(hasLinuxExecutableArchitecture(Buffer.from("#!/bin/sh\n"), "x64")).toBe(false);
    expect(hasLinuxExecutableArchitecture(Buffer.alloc(10), "x64")).toBe(false);
  });

  it("resolves packaged resources/bin and dev build Linux Rust daemon paths", () => {
    const root = makeTempDir("moshi-linux-resolve-");
    expect(resolveLinuxRustDaemonSource({ packaged: true, appPath: join(root, "resources", "app.asar") }))
      .toBe(join(root, "resources", "bin", "moshi-daemon"));

    const devApp = join(root, "dev-app");
    const devResources = join(devApp, "resources", "bin", "moshi-daemon");
    mkdirSync(dirname(devResources), { recursive: true });
    writeFileSync(devResources, makeElf64());
    expect(resolveLinuxRustDaemonSource({ packaged: false, appPath: devApp })).toBe(devResources);

    const devBuild = join(devApp, "build", "runtime", "bin", "moshi-daemon");
    mkdirSync(dirname(devBuild), { recursive: true });
    writeFileSync(devBuild, makeElf64());
    expect(resolveLinuxRustDaemonSource({ packaged: false, appPath: devApp })).toBe(devBuild);

    const override = join(root, "custom-daemon");
    expect(resolveLinuxRustDaemonSource({ packaged: false, appPath: devApp, override })).toBe(resolve(override));
  });

  it("launches bundled Linux Rust daemon and honors MOSHI_LOCAL_DAEMON_ENGINE=node opt-out", async () => {
    const root = makeTempDir("moshi-linux-route-");
    const userDataDir = join(root, "profile");
    const appPath = join(root, "resources", "app.asar");
    const binary = join(root, "resources", "bin", "moshi-daemon");
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, makeElf64());
    chmodSync(binary, 0o755);

    const launch = vi.spyOn(daemonLauncher, "launchDaemon").mockResolvedValue({ pid: 1, ready: {} as never });
    const app = fakeAppFor({ userDataDir, appPath }, true);

    const rustManager = createDaemonManager(app);
    try {
      expect(optionsOf(rustManager).engine).toBe("rust");
      const endpoint = await optionsOf(rustManager).endpoints!.own();
      expect(endpoint.daemonVersion).toBe("0.9.5+rust");
      expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        daemonVersion: "0.9.5+rust",
        target: { kind: "rust", engine: "rust", binaryPath: resolve(binary) },
      }));
    } finally {
      rustManager.stop();
    }

    launch.mockClear();
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", "node");
    const nodeManager = createDaemonManager(app);
    try {
      expect(optionsOf(nodeManager).engine).toBeUndefined();
      const endpoint = await optionsOf(nodeManager).endpoints!.own();
      expect(endpoint.daemonVersion).toBe("0.9.5");
      expect(launch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        daemonVersion: "0.9.5",
        target: expect.objectContaining({ kind: "node", engine: "node" }),
      }));
    } finally {
      nodeManager.stop();
    }
  });

  it("falls back safely to Node when Linux Rust binary is missing, non-executable, or corrupt", () => {
    const root = makeTempDir("moshi-linux-invalid-");
    const userDataDir = join(root, "profile");
    const appPath = join(root, "resources", "app.asar");
    const binary = join(root, "resources", "bin", "moshi-daemon");
    mkdirSync(userDataDir, { recursive: true });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const app = fakeAppFor({ userDataDir, appPath }, true);

    // Missing binary with default engine silently falls back to Node.
    const missingDefault = createDaemonManager(app);
    expect(optionsOf(missingDefault).engine).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    missingDefault.stop();

    // Corrupt binary logs a warning and falls back to Node.
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, "not-an-elf");
    chmodSync(binary, 0o755);
    const corrupt = createDaemonManager(app);
    expect(optionsOf(corrupt).engine).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    corrupt.stop();

    // Non-executable ELF logs a warning and falls back to Node.
    writeFileSync(binary, makeElf64());
    chmodSync(binary, 0o644);
    const nonExec = createDaemonManager(app);
    expect(optionsOf(nonExec).engine).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(2);
    nonExec.stop();
  });

  it("falls back to Node at runtime if Linux Rust daemon fails during launch", async () => {
    const root = makeTempDir("moshi-linux-fallback-");
    const userDataDir = join(root, "profile");
    const appPath = join(root, "resources", "app.asar");
    const binary = join(root, "resources", "bin", "moshi-daemon");
    mkdirSync(userDataDir, { recursive: true });
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, makeElf64());
    chmodSync(binary, 0o755);

    const failure = new Error("fixture Linux Rust launch failure");
    const engines: string[] = [];
    vi.spyOn(daemonLauncher, "launchDaemon").mockImplementation(async (options) => {
      if (!("target" in options)) throw new Error("expected a local launch target");
      engines.push(options.target.engine);
      if (options.target.engine === "rust") throw failure;
      return { pid: 1, ready: {} as never };
    });
    const identity = {
      pid: 1, launchNonce: "test", daemonVersion: "0.9.5", protocolVersion: PROTOCOL_VERSION,
      startedAtMs: 1, capabilities: [],
    };
    vi.spyOn(DaemonClient.prototype, "connect").mockResolvedValue(identity);
    vi.spyOn(DaemonClient.prototype, "request").mockImplementation(async (method) => {
      if (method === "ping") return { ...identity, acceptingTerminals: true, terminals: 0 };
      if (method === "restoreOrphans") return { restored: [] };
      throw new Error(`unexpected request ${method}`);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const manager = createDaemonManager(fakeAppFor({ userDataDir, appPath }, true));
    try {
      await manager.start();
      expect(engines).toEqual(["rust", "node"]);
      expect(manager.ownPaths.daemonVersion).toBe("0.9.5");
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Linux Rust daemon failed to start"), failure);
    } finally {
      manager.stop();
    }
  });
});

describe.skipIf(process.platform !== "darwin")("local Rust runtime fallback", () => {
  let bundleRoot: string;
  let entryPath: string;
  let nativeFixture: string;

  beforeAll(async () => {
    bundleRoot = mkdtempSync(join(tmpdir(), "moshi-fallback-node-"));
    nativeFixture = join(bundleRoot, "native-fixture");
    const arch = process.arch === "arm64" ? "arm64" : "x86_64";
    execFileSync("/usr/bin/cc", ["-arch", arch, "-x", "c", "-o", nativeFixture, "-"], {
      input: `#include <unistd.h>
        int main(int argc, char **argv) {
          if (argc < 2) return 127;
          argv[0] = "/bin/sh";
          execv(argv[0], argv);
          return 127;
        }`,
      stdio: ["pipe", "pipe", "pipe"],
    });
    entryPath = await buildNodeDaemon(bundleRoot);
  });
  afterAll(() => rmSync(bundleRoot, { recursive: true, force: true }));

  function rustLaunchFixture(script: string, startupTimeoutMs = 15_000) {
    const root = makeTempDir("moshi-rust-fallback-");
    const userDataDir = join(root, "profile");
    const runtimeDir = daemonRuntimeDirFor(userDataDir);
    const app = fakeAppFor({ appPath: root, userDataDir }, false);
    const binary = join(root, "moshi-daemon");
    // The signed Mach-O fixture runs the script named by the launcher's `daemon` argument.
    signMacosFixture(binary, nativeFixture, "com.moshihub.wp14.launch-fixture");
    // macOS scans a new program before its first run, for longer than a short startup limit.
    spawnSync(binary);
    const newer = new Date(Date.now() + 60_000);
    utimesSync(binary, newer, newer);
    mkdirSync(runtimeDir, { recursive: true });
    writeFileSync(join(runtimeDir, "daemon"), script);
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", "rust");
    vi.stubEnv("MOSHI_LOCAL_RUST_DAEMON_BIN", binary);
    const manager = createDaemonManager(app, {
      entryPath, execPath: process.execPath, env: { ...process.env, HOME: root, WP14_TEST_NODE: process.execPath },
      extraArgs: ["--shell", "/bin/sh"], startupTimeoutMs,
    });
    const nodeVersion = daemonVersionFor(app, entryPath);
    const rustVersion = `${daemonVersionFor(app, binary)}+rust`;
    expect(optionsOf(manager).engine).toBe("rust");
    // Constructing the manager no longer signs or stages a binary.
    expect(existsSync(daemonHostRootDirFor(userDataDir))).toBe(false);
    return { manager, root, runtimeDir, nodeVersion, rustVersion };
  }

  it.each([
    { command: "exit 42", message: "exited during startup with code 42", startFirst: false },
    { command: 'exec "$WP14_TEST_NODE" incomplete-startup.cjs', message: "startup timed out", startFirst: true },
  ])("starts Node and creates real PTYs when Rust reports $message", async ({ command, message, startFirst }) => {
    const { manager, root, runtimeDir, nodeVersion, rustVersion } = rustLaunchFixture(`echo 'rust startup diagnostic' >&2\n${command}\n`,
      startFirst ? 6_000 : undefined);
    const nodePaths = daemonEndpointPaths(runtimeDir, nodeVersion);
    const rustPaths = daemonEndpointPaths(runtimeDir, rustVersion);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      if (startFirst) {
        // The timed-out child has already published an endpoint, but needs time to shut it down.
        ensureDaemonSocketDir(rustPaths.socketPath);
        writeFileSync(join(runtimeDir, "incomplete-startup.cjs"), `
          const fs = require('node:fs');
          const server = require('node:net').createServer((socket) => socket.destroy());
          server.listen(${JSON.stringify(rustPaths.socketPath)}, () => {
            fs.writeFileSync(${JSON.stringify(rustPaths.tokenPath)}, 'fixture-token', { mode: 0o600 });
          });
          process.on('SIGTERM', () => setTimeout(() => server.close(() => process.exit(0)), 250));
        `);
        await manager.start();
        expect(existsSync(rustPaths.tokenPath)).toBe(true);
      }
      const create = (id: string) => manager.createTerminal({ id, cwd: root, cols: 80, rows: 24, command: "exec /bin/cat" });
      const terminals = await Promise.all([create("fallback-one"), create("fallback-two")]);
      expect(terminals.map(({ daemonVersion }) => daemonVersion)).toEqual([nodeVersion, nodeVersion]);
      expect(manager.ownPaths).toMatchObject(nodePaths);
      expect(await manager.listDaemonDiagnostics()).toEqual([
        expect.objectContaining({ engine: "node", terminals: 2, acceptingTerminals: true }),
      ]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("Falling back to Node"),
        expect.objectContaining({ message: expect.stringContaining(message) }));
      expect(readFileSync(rustPaths.logPath, "utf8")).toBe("rust startup diagnostic\n");
    } finally {
      const node = readDaemonPidFile(nodePaths.pidPath);
      await manager.shutdownDaemons({ killTerminals: true });
      if (node) await vi.waitFor(() => expect(processIsGone(node.pid)).toBe(true), { timeout: 2_000 });
    }
  }, 30_000);

  it("keeps the occupied-endpoint error when Rust's endpoint cannot be adopted", async () => {
    const { manager, runtimeDir, nodeVersion } = rustLaunchFixture(`
      printf '%s\\n' 'MOSHI_DAEMON_UNAVAILABLE {"reason":"occupied"}'
      exit 20
    `);
    try {
      await expect(manager.start()).rejects.toBeInstanceOf(DaemonEndpointOccupiedError);
      expect(existsSync(daemonEndpointPaths(runtimeDir, nodeVersion).pidPath)).toBe(false);
    } finally {
      await manager.shutdownDaemons({ killTerminals: true });
    }
  });
});

const rustBuildScript = resolve("scripts/build-local-rust-daemon.mjs");
const configuredRustBinary = process.env.MOSHI_LOCAL_RUST_DAEMON_BIN;
const prebuiltRustBinary = configuredRustBinary && existsSync(configuredRustBinary) ? configuredRustBinary : undefined;
const canTestRustUpgrade = process.platform === "darwin" && (prebuiltRustBinary !== undefined ||
  spawnSync(process.execPath, [rustBuildScript, "--check-cargo"], { timeout: 20_000, stdio: "ignore" }).status === 0);

it.skipIf(!canTestRustUpgrade)("keeps real PTYs through a ZIP app replacement and Rust → Node → Rust", async () => {
  const rootDir = makeTempDir("moshi-zip-daemon-");
  const userDataDir = join(rootDir, "profile");
  const runtimeDir = daemonRuntimeDirFor(userDataDir);
  const appDir = join(rootDir, "Moshi Hub.app");
  const bundle = { appPath: join(appDir, "Contents", "Resources", "app.asar"), userDataDir };
  const binary = join(dirname(bundle.appPath), "bin", "moshi-daemon");
  mkdirSync(dirname(binary), { recursive: true });
  mkdirSync(join(appDir, "Contents", "MacOS"));
  copyFileSync("/bin/echo", join(appDir, "Contents", "MacOS", "Moshi Hub"));
  const signFixture = (app: string, version: string) => {
    writeFileSync(join(app, "Contents", "Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
      <plist version="1.0"><dict>
      <key>CFBundleExecutable</key><string>Moshi Hub</string>
      <key>CFBundleIdentifier</key><string>com.moshihub.wp14.fixture</string>
      <key>CFBundlePackageType</key><string>APPL</string>
      <key>CFBundleShortVersionString</key><string>${version}</string>
      <key>CFBundleVersion</key><string>${version}</string>
      </dict></plist>`);
    execFileSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", "--timestamp=none", app], { stdio: "pipe" });
    execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", app], { stdio: "pipe" });
  };
  // Build in Cargo's external target directory. Use a temp output so the test does not depend
  // on a staged package resource or mutate the worktree's staging directory.
  const buildOutput = join(rootDir, "moshi-daemon");
  if (prebuiltRustBinary) copyFileSync(prebuiltRustBinary, buildOutput);
  else {
    execFileSync(process.execPath, [rustBuildScript, buildOutput], {
      timeout: 180_000, killSignal: "SIGKILL", stdio: "pipe",
    });
  }
  copyFileSync(buildOutput, binary);
  const afterPack = createRequire(import.meta.url)("../../../scripts/after-pack.cjs");
  expect(afterPack.prepareMacosRustDaemon(appDir, rootDir, process.arch, true)).toBe(binary);
  signFixture(appDir, "0.9.5");
  expect(execFileSync(binary, ["version"], { encoding: "utf8", timeout: 10_000 }).trim()).toMatch(/^\d+\.\d+\.\d+$/u);

  const entryPath = await buildNodeDaemon(rootDir);
  const home = join(rootDir, "home");
  mkdirSync(home);
  const managers: ReturnType<typeof createDaemonManager>[] = [];
  const makeManager = (engine: "node" | "rust" | undefined, version: string, packaged = true) => {
    vi.stubEnv("MOSHI_LOCAL_DAEMON_ENGINE", engine);
    const manager = createDaemonManager(fakeAppFor(bundle, packaged, version), {
      execPath: process.execPath, entryPath,
      env: { ...process.env, HOME: home }, extraArgs: ["--shell", "/bin/sh"],
    });
    managers.push(manager);
    return manager;
  };
  const create = (manager: ReturnType<typeof createDaemonManager>, id: string) => manager.createTerminal({
    id, cwd: home, cols: 80, rows: 24, command: "stty -echo; exec /bin/cat",
  });
  const hostRootDir = daemonHostRootDirFor(userDataDir);
  const fingerprint = createHash("sha256").update(readFileSync(binary)).digest("hex").slice(0, 16);
  const materialized = join(hostRootDir, `rust-${fingerprint}`, "moshi-daemon");

  try {
    vi.stubEnv("MOSHI_LOCAL_RUST_DAEMON_BIN", buildOutput);
    const dev = makeManager("rust", "0.9.5", false);
    expect(optionsOf(dev).engine).toBe("rust");
    dev.stop();

    const first = makeManager(undefined, "0.9.5");
    const original = await create(first, "original");
    const paths = first.ownPaths;
    const identity = readDaemonPidFile(paths.pidPath)!;
    expect(original.daemonVersion).toBe("0.9.5+rust");
    expect(existsSync(materialized)).toBe(true);
    const registry = join(home, ".moshi", "daemons");
    const lines = readFileSync(join(registry, readdirSync(registry)[0]), "utf8").trimEnd().split("\n");
    expect(realpathSync(lines[0])).toBe(realpathSync(materialized));
    expect(lines.slice(1)).toEqual([join(runtimeDir, "moshi-pane.shim"), paths.socketPath, paths.tokenPath]);
    const foreground = await vi.waitFor(async () => {
      const info = await first.request("processInfo", { id: original.id });
      expect(info.foreground).toBe("cat");
      expect(info.foregroundPid).toBe(info.pid);
      return info;
    });
    const parentPid = () => Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(foreground.pid)], { encoding: "utf8" }));
    expect(parentPid()).toBe(identity.pid);
    first.stop();

    const newBundle = join(rootDir, "update", "Moshi Hub.app");
    mkdirSync(dirname(newBundle));
    cpSync(appDir, newBundle, { recursive: true });
    const updatedBinary = join(newBundle, "Contents", "Resources", "bin", "moshi-daemon");
    execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--sign", "-", "--identifier", "com.moshihub.wp14.update", updatedBinary], { stdio: "pipe" });
    signFixture(newBundle, "0.9.6");
    const updatedHash = createHash("sha256").update(readFileSync(updatedBinary)).digest("hex").slice(0, 16);
    expect(updatedHash).not.toBe(fingerprint);
    const zip = join(rootDir, "update.zip");
    execFileSync("/usr/bin/ditto", ["-c", "-k", "--keepParent", newBundle, zip]);
    const extracted = join(rootDir, "extracted");
    execFileSync("/usr/bin/ditto", ["-x", "-k", zip, extracted]);
    const oldApp = join(rootDir, "replaced.app");
    renameSync(appDir, oldApp);
    renameSync(join(extracted, "Moshi Hub.app"), appDir);
    rmSync(oldApp, { recursive: true });

    const afterZip = makeManager(undefined, "0.9.6");
    await afterZip.start();
    const movedPaths = afterZip.ownPaths;
    expect(movedPaths.daemonVersion).toBe("0.9.6+rust");
    const movedIdentity = readDaemonPidFile(movedPaths.pidPath)!;
    expect(movedIdentity.pid).not.toBe(identity.pid);
    await vi.waitFor(() => expect(processIsGone(identity.pid)).toBe(true), { timeout: 5_000 });
    expect(parentPid()).not.toBe(identity.pid);
    expect(realpathSync(lines[0])).toBe(realpathSync(join(hostRootDir, `rust-${updatedHash}`, "moshi-daemon")));
    expect((await afterZip.request("info", { id: original.id })).daemon).toEqual(original.daemon);
    expect(await afterZip.request("processInfo", { id: original.id })).toEqual(foreground);
    afterZip.stop();

    const rollback = makeManager("node", "0.9.6");
    const node = await create(rollback, "node-cat");
    expect(node.daemonVersion).toBe("0.9.6");
    const nodeForeground = await vi.waitFor(async () => {
      const info = await rollback.request("processInfo", { id: node.id });
      expect(info.foreground).toBe("cat");
      expect(info.foregroundPid).toBe(info.pid);
      expect(info.cwd).toBe(realpathSync(home));
      return info;
    });
    expect((await rollback.listDaemonDiagnostics()).find(({ pid }) => pid === movedIdentity.pid)).toMatchObject({
      engine: "rust", terminals: 1, acceptingTerminals: false,
    });
    rollback.stop();

    const upgraded = makeManager("rust", "0.9.6");
    const fresh = await create(upgraded, "fresh-rust");
    expect(fresh.daemonVersion).toBe("0.9.6+rust.local.1");
    expect(existsSync(join(hostRootDir, `rust-${updatedHash}`, "moshi-daemon"))).toBe(true);
    expect(await upgraded.listTerminals()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: original.id, coldRestored: false, daemonVersion: movedPaths.daemonVersion }),
      expect.objectContaining({ id: node.id, coldRestored: false, daemonVersion: node.daemonVersion }),
    ]));
    expect(readDaemonPidFile(movedPaths.pidPath)).toEqual(movedIdentity);
    expect(await upgraded.request("processInfo", { id: original.id })).toEqual(foreground);
    expect(await upgraded.request("processInfo", { id: node.id })).toEqual(nodeForeground);
    expect(parentPid()).not.toBe(identity.pid);
    expect(existsSync(materialized)).toBe(true);
    let live = "";
    await upgraded.attach(original.id, { onData: (data) => { live += data; } });
    await upgraded.request("write", { id: original.id, data: "still-the-same-cat\n" });
    await vi.waitFor(() => expect(live).toContain("still-the-same-cat"), { timeout: 10_000 });

    // Returning to a retired engine on the same build must allocate a different endpoint.
    upgraded.stop();
    const nodeAgain = makeManager("node", "0.9.6");
    expect((await create(nodeAgain, "node-again")).daemonVersion).toBe("0.9.6.local.1");
    nodeAgain.stop();
    const rustAgain = makeManager("rust", "0.9.6");
    expect((await create(rustAgain, "rust-again")).daemonVersion).toBe("0.9.6+rust.local.2");
    expect(await rustAgain.request("processInfo", { id: original.id })).toEqual(foreground);
  } finally {
    for (const manager of managers) await manager.shutdownDaemons({ killTerminals: true });
    for (const name of existsSync(runtimeDir) ? readdirSync(runtimeDir) : []) {
      if (!name.endsWith(".pid")) continue;
      const record = readDaemonPidFile(join(runtimeDir, name));
      if (record && !processIsGone(record.pid)) process.kill(record.pid, "SIGTERM");
    }
  }
}, 240_000);

describe.each(["linux", "win32"] as const)("createDaemonManager %s host wiring", (platform) => {
  it("uses the packaged executable and unpacked entry directly", () => {
    const dir = makeTempDir("moshi-direct-daemon-");
    const app = fakeAppFor({ userDataDir: join(dir, "profile"), appPath: join(dir, "resources", "app.asar") }, true);
    const execPath = join(dir, platform === "win32" ? "Moshi Hub.exe" : "moshi-hub");
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { value: platform });
    try {
      const manager = createDaemonManager(app, { execPath });
      const options = optionsOf(manager);
      expect(options.entryPath).toBe(join(dir, "resources", "app.asar.unpacked", "out", "daemon", "daemon-entry.js"));
      expect(options.execPath).toBe(execPath);
      expect(options.runtimeDir).toBe(daemonRuntimeDirFor(app.getPath(), platform));
      expect(options.prepareLaunch).toBeUndefined();
      expect(options.daemonHostRootDir).toBeUndefined();
      expect(isDaemonNamedPipe(manager.ownPaths.socketPath)).toBe(platform === "win32");
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  });
});

describe("detached Electron-as-Node launcher", () => {
  function entryFixture(behavior: string) {
    const dir = makeTempDir("moshi detached launcher ");
    const entryPath = join(dir, "daemon-entry.cjs");
    const runtimeDir = join(dir, "runtime");
    const daemonVersion = "1.0.0";
    const paths = daemonEndpointPaths(runtimeDir, daemonVersion);
    writeFileSync(entryPath, `
      const args = process.argv.slice(2);
      const config = (name) => args[args.indexOf("--" + name) + 1];
      const { realpathSync } = require("node:fs");
      if (process.env.ELECTRON_RUN_AS_NODE !== "1" || config("ready") !== "ipc" ||
          realpathSync(process.cwd()) !== realpathSync(config("runtime-dir"))) process.exit(99);
      const ready = {
        type: "ready", pid: process.pid, startedAtMs: Date.now(), launchNonce: config("launch-nonce"),
        daemonVersion: config("daemon-version"), protocolVersion: ${PROTOCOL_VERSION},
        socketPath: ${JSON.stringify(paths.socketPath)}, tokenPath: ${JSON.stringify(paths.tokenPath)}
      };
      ${behavior}
    `);
    return { entryPath, runtimeDir, daemonVersion, execPath: process.execPath };
  }

  it("releases the launch IPC without exiting the detached child", async () => {
    const options = entryFixture("setInterval(() => {}, 1_000); process.send(ready);");
    const child = await launchDaemon(options);
    try {
      expect(child.ready.socketPath).toBe(daemonEndpointPaths(options.runtimeDir, options.daemonVersion).socketPath);
      expect(processIsGone(child.pid)).toBe(false);
    } finally {
      if (!processIsGone(child.pid)) process.kill(child.pid, "SIGKILL");
    }
  });

  it("rejects readiness with a mismatched nonce and terminates the startup child", async () => {
    const options = entryFixture(`
      require("node:fs").writeFileSync("child.pid", String(process.pid));
      process.send({ ...ready, launchNonce: "mismatch" });
      setInterval(() => {}, 1_000);
    `);
    await expect(launchDaemon(options)).rejects.toThrow(/does not match the launched child/);
    const pid = Number(readFileSync(join(options.runtimeDir, "child.pid"), "utf8"));
    await vi.waitFor(() => expect(processIsGone(pid)).toBe(true), { timeout: 10_000 });
  });

  it("reports an occupied endpoint if the child exits before it can be adopted", async () => {
    const options = entryFixture("process.exit(20);");
    await expect(launchDaemon(options)).rejects.toBeInstanceOf(DaemonEndpointOccupiedError);
  });

  it("reports inconclusive endpoint ownership as a startup failure", async () => {
    const options = entryFixture('process.send({ type: "endpoint-unavailable", reason: "inconclusive" });');
    await expect(launchDaemon(options)).rejects.toThrow(/could not take the endpoint: inconclusive/);
  });
});

it.skipIf(process.platform !== "win32")("starts a Windows daemon, authenticates over its pipe and shuts it down", async () => {
  const dir = makeTempDir("moshi-native-daemon-");
  const bundle = join(dir, "bundle");
  const runtimeDir = join(dir, "profile", "daemon");
  symlinkSync(realpathSync(resolve("node_modules")), join(dir, "node_modules"), "junction");
  const { build } = await import("vite");
  await build({
    configFile: resolve("vite.daemon.config.ts"), logLevel: "silent",
    build: { outDir: bundle, emptyOutDir: true },
  });
  const options = {
    entryPath: join(bundle, "daemon-entry.js"), runtimeDir, daemonVersion: "1.0.0",
    execPath: process.execPath, extraArgs: ["--no-restore"],
  };
  const manager = createDaemonManager(fakeAppFor({ userDataDir: dir, appPath: dir }, false), options);
  let pid: number | undefined;
  try {
    await manager.start();
    const paths = manager.ownPaths;
    const record = readDaemonPidFile(paths.pidPath);
    pid = record?.pid;
    if (!record || !pid) throw new Error("Windows daemon did not publish a PID record");
    expect(isDaemonNamedPipe(paths.socketPath)).toBe(true);
    const processStarted = await processStartTimeMs(pid);
    expect(processStarted).toBeGreaterThan(0);
    expect(processStarted).toBeLessThanOrEqual(record.startedAtMs + 3_000);
    await expect(probeSocketConnect(paths.socketPath)).resolves.toBe("connected");
    const client = new DaemonClient({ socketPath: paths.socketPath, tokenPath: paths.tokenPath });
    try {
      await expect(client.connect()).resolves.toMatchObject({ pid, launchNonce: record.launchNonce });
      const terminal = await client.request("create", {
        cols: 80, rows: 24, cwd: dir, command: "echo windows-daemon-ready & pause",
      });
      await vi.waitFor(async () => {
        const capture = await client.request("capture", { id: terminal.id });
        expect(capture.text).toContain("windows-daemon-ready");
      }, { timeout: 10_000 });
    } finally {
      client.disconnect();
    }
    const wrongToken = join(dir, "wrong-token");
    writeFileSync(wrongToken, "wrong");
    const unauthenticated = new DaemonClient({ socketPath: paths.socketPath, tokenPath: wrongToken });
    try {
      await expect(unauthenticated.connect()).rejects.toThrow(/auth|token/i);
    } finally {
      unauthenticated.disconnect();
    }
    await expect(launchDaemon(options)).rejects.toBeInstanceOf(DaemonEndpointOccupiedError);
    await manager.shutdownDaemons({ killTerminals: true });
    await vi.waitFor(async () => {
      expect(readDaemonPidFile(paths.pidPath)).toBeNull();
      expect(processIsGone(pid!)).toBe(true);
      expect(await probeSocketConnect(paths.socketPath)).toBe("missing");
    });
  } finally {
    await manager.shutdownDaemons({ killTerminals: true });
    pid ??= readDaemonPidFile(manager.ownPaths.pidPath)?.pid;
    if (pid && !processIsGone(pid)) process.kill(pid, "SIGKILL");
  }
}, 60_000);
