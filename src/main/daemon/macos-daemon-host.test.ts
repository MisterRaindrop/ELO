import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { serializeDaemonPidFile } from "../../daemon/endpoint/daemon-pid-file";
import {
  MACOS_DAEMON_APP_NAME,
  MACOS_DAEMON_EXECUTABLE_NAME,
  MACOS_DAEMON_FRAMEWORKS,
  computeDaemonHostFingerprint,
  daemonHostDirFor,
  daemonHostRootDirFor,
  materializeMacosDaemonHost,
  materializeMacosRustDaemon,
  removeDeadMacosDaemonHosts,
  resolveBundledMacosDaemonHostSources,
} from "./macos-daemon-host";

type MockBundleFixture = {
  appBundlePath: string;
  execPath: string;
  entryPath: string;
  frameworksDir: string;
  daemonAppPath: string;
  daemonDir: string;
  nodePtyDir: string;
};

function createMockBundledApp(rootDir: string): MockBundleFixture {
  const appBundlePath = join(rootDir, "Moshi Hub.app");
  const execPath = join(appBundlePath, "Contents", "MacOS", "Moshi Hub");
  const frameworksDir = join(appBundlePath, "Contents", "Frameworks");
  const daemonAppPath = join(frameworksDir, MACOS_DAEMON_APP_NAME);
  const daemonExecPath = join(daemonAppPath, "Contents", "MacOS", MACOS_DAEMON_EXECUTABLE_NAME);
  const daemonDir = join(appBundlePath, "Contents", "Resources", "app.asar.unpacked", "out", "daemon");
  const entryPath = join(daemonDir, "daemon-entry.js");
  const nodePtyDir = join(appBundlePath, "Contents", "Resources", "app.asar.unpacked", "node_modules", "node-pty");

  mkdirSync(join(appBundlePath, "Contents", "MacOS"), { recursive: true });
  writeFileSync(execPath, "#!/bin/sh\necho main\n");
  chmodSync(execPath, 0o755);

  mkdirSync(join(daemonAppPath, "Contents", "MacOS"), { recursive: true });
  writeFileSync(join(daemonAppPath, "Contents", "Info.plist"), "<plist><dict><key>CFBundleIdentifier</key></dict></plist>");
  writeFileSync(daemonExecPath, "#!/bin/sh\necho daemon\n");
  chmodSync(daemonExecPath, 0o755);

  for (const framework of MACOS_DAEMON_FRAMEWORKS) {
    const fwDir = join(frameworksDir, framework);
    const binName = framework.replace(/\.framework$/u, "");
    const versionADir = join(fwDir, "Versions", "A");
    mkdirSync(versionADir, { recursive: true });
    writeFileSync(join(versionADir, binName), `binary:${framework}`);
    chmodSync(join(versionADir, binName), 0o755);
    symlinkSync("A", join(fwDir, "Versions", "Current"));
    symlinkSync(`Versions/Current/${binName}`, join(fwDir, binName));
  }

  mkdirSync(daemonDir, { recursive: true });
  writeFileSync(entryPath, "console.log('daemon-entry');\n");
  writeFileSync(join(daemonDir, "moshi-pane.js"), "console.log('moshi-pane');\n");
  writeFileSync(join(daemonDir, "package.json"), JSON.stringify({ type: "commonjs" }));

  const prebuildDir = join(nodePtyDir, "prebuilds", "darwin-arm64");
  mkdirSync(prebuildDir, { recursive: true });
  writeFileSync(join(nodePtyDir, "package.json"), JSON.stringify({ name: "node-pty", version: "1.0.0" }));
  writeFileSync(join(prebuildDir, "pty.node"), "native-pty-binary");
  writeFileSync(join(prebuildDir, "spawn-helper"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(prebuildDir, "spawn-helper"), 0o755);

  return {
    appBundlePath,
    execPath,
    entryPath,
    frameworksDir,
    daemonAppPath,
    daemonDir,
    nodePtyDir,
  };
}

describe.skipIf(process.platform === "win32")("macos-daemon-host", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = mkdtempSync(join(tmpdir(), "moshi-daemon-host-"));
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== "darwin").each(["bytes", "mode"] as const)("atomically repairs an installed Rust daemon with invalid %s", async (damage) => {
    const source = join(tmpRoot, "signed-daemon");
    copyFileSync("/bin/echo", source);
    execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--sign", "-", source], { stdio: "pipe" });
    const bytes = readFileSync(source);
    const fingerprint = createHash("sha256").update(bytes).digest("hex");
    const hostRoot = daemonHostRootDirFor(tmpRoot);
    const host = await materializeMacosRustDaemon(hostRoot, source);
    const hostDir = join(hostRoot, `rust-${fingerprint.slice(0, 16)}`);
    expect(host).toEqual({ binaryPath: join(hostDir, "moshi-daemon"), fingerprint });
    expect(readFileSync(host.binaryPath).equals(bytes)).toBe(true);
    expect(statSync(host.binaryPath).mode & 0o7777).toBe(0o755);
    expect(readdirSync(hostDir)).toEqual(["moshi-daemon"]);
    const originalInode = statSync(host.binaryPath).ino;
    expect(await materializeMacosRustDaemon(hostRoot, source)).toEqual(host);
    expect(statSync(host.binaryPath).ino).toBe(originalInode);

    if (damage === "bytes") writeFileSync(host.binaryPath, "corrupt");
    else chmodSync(host.binaryPath, 0o644);
    const oldFd = openSync(host.binaryPath, "r");
    try {
      expect(await materializeMacosRustDaemon(hostRoot, source)).toEqual(host);
      const repaired = statSync(host.binaryPath);
      expect(repaired.ino).not.toBe(originalInode);
      expect(fstatSync(oldFd).ino).toBe(originalInode);
      expect(repaired.mode & 0o7777).toBe(0o755);
      expect(readFileSync(host.binaryPath)).toEqual(bytes);
      expect(readFileSync(oldFd)).toEqual(damage === "bytes" ? Buffer.from("corrupt") : bytes);
      expect(readdirSync(hostDir)).toEqual(["moshi-daemon"]);
      execFileSync("/usr/bin/codesign", ["--verify", "--strict", host.binaryPath], { stdio: "pipe" });
    } finally {
      closeSync(oldFd);
    }
  });

  it.skipIf(process.platform !== "darwin")("rejects non-Mach-O, wrong architecture, and unsigned executables", async () => {
    const source = join(tmpRoot, "bad-daemon");
    const hostRoot = daemonHostRootDirFor(tmpRoot);
    writeFileSync(source, "damaged");
    await expect(materializeMacosRustDaemon(hostRoot, source)).rejects.toThrow(/Expected a Mach-O/);
    const wrongArch = Buffer.alloc(32);
    wrongArch.writeUInt32LE(0xfeedfacf);
    wrongArch.writeUInt32LE(process.arch === "arm64" ? 0x01000007 : 0x0100000c, 4);
    wrongArch.writeUInt32LE(2, 12);
    writeFileSync(source, wrongArch);
    await expect(materializeMacosRustDaemon(hostRoot, source)).rejects.toThrow(/Expected a Mach-O/);
    expect(existsSync(hostRoot)).toBe(false);
    copyFileSync("/bin/echo", source);
    execFileSync("/usr/bin/codesign", ["--remove-signature", source], { stdio: "pipe" });
    await expect(materializeMacosRustDaemon(hostRoot, source)).rejects.toThrow(/code object is not signed/);
    expect(readdirSync(join(hostRoot, readdirSync(hostRoot)[0]))).toEqual([]);
  });

  it("retains Rust generations whether a process reference is live or ownership is unknown", async () => {
    const hostRootDir = daemonHostRootDirFor(tmpRoot);
    const live = join(hostRootDir, "rust-abcdef0123456789");
    const unknown = join(hostRootDir, "rust-0123456789abcdef");
    mkdirSync(live, { recursive: true });
    mkdirSync(unknown);
    mkdirSync(join(hostRootDir, "host-obsolete"));
    const runtimeDir = join(tmpRoot, "daemon");
    await removeDeadMacosDaemonHosts({ hostRootDir, runtimeDir, listLiveProcessArgs: () => null });
    await removeDeadMacosDaemonHosts({ hostRootDir, runtimeDir, listLiveProcessArgs: () => [`${live}/moshi-daemon daemon`] });
    expect(readdirSync(hostRootDir).sort()).toEqual(["rust-0123456789abcdef", "rust-abcdef0123456789"]);
  });

  it("builds host root and sanitized host directory paths", () => {
    const root = daemonHostRootDirFor("/Users/test/Library/Application Support/Moshi Hub");
    expect(root).toBe("/Users/test/Library/Application Support/Moshi Hub/daemon-host/macos");
    expect(daemonHostDirFor(root, "1.2.3/dev:beta", "0123456789ab")).toBe(
      join(root, "host-1.2.3_dev_beta-0123456789ab"),
    );
  });

  describe("resolveBundledMacosDaemonHostSources", () => {
    it("resolves all paths for a valid packaged macOS bundle", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      const sources = await resolveBundledMacosDaemonHostSources(fixture.entryPath, fixture.execPath);
      expect(sources).toEqual({
        appBundlePath: fixture.appBundlePath,
        daemonAppPath: fixture.daemonAppPath,
        frameworksDir: fixture.frameworksDir,
        daemonDir: fixture.daemonDir,
        nodePtyDir: fixture.nodePtyDir,
      });
    });

    it("returns null for non-bundle dev paths", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      expect(await resolveBundledMacosDaemonHostSources(fixture.entryPath, "/usr/local/bin/electron")).toBeNull();
    });

    it("returns null when the bundled daemon app is missing", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      rmSync(fixture.daemonAppPath, { recursive: true, force: true });
      expect(await resolveBundledMacosDaemonHostSources(fixture.entryPath, fixture.execPath)).toBeNull();
    });

    it("returns null when any required framework is missing", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      rmSync(join(fixture.frameworksDir, MACOS_DAEMON_FRAMEWORKS[2]), { recursive: true, force: true });
      expect(await resolveBundledMacosDaemonHostSources(fixture.entryPath, fixture.execPath)).toBeNull();
    });

    it("returns null when daemon files or node-pty are missing", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      rmSync(join(fixture.daemonDir, "moshi-pane.js"));
      expect(await resolveBundledMacosDaemonHostSources(fixture.entryPath, fixture.execPath)).toBeNull();
    });
  });

  describe("computeDaemonHostFingerprint", () => {
    it("changes when daemon-entry.js or daemonVersion changes", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      const sources = (await resolveBundledMacosDaemonHostSources(fixture.entryPath, fixture.execPath))!;
      const base = await computeDaemonHostFingerprint("1.0.0", sources);
      expect(base).toMatch(/^[0-9a-f]{12}$/u);
      expect(await computeDaemonHostFingerprint("1.0.0", sources)).toBe(base);

      const diffVersion = await computeDaemonHostFingerprint("1.0.1", sources);
      expect(diffVersion).not.toBe(base);

      writeFileSync(fixture.entryPath, "console.log('daemon-entry-updated');\n");
      const diffEntry = await computeDaemonHostFingerprint("1.0.0", sources);
      expect(diffEntry).not.toBe(base);

      writeFileSync(join(fixture.nodePtyDir, "prebuilds", "darwin-arm64", "spawn-helper"), "#!/bin/sh\nexit 1\n");
      const diffNative = await computeDaemonHostFingerprint("1.0.0", sources);
      expect(diffNative).not.toBe(diffEntry);
    });
  });

  describe("materializeMacosDaemonHost", () => {
    it("materializes the isolated host layout, preserves symlinks & executable bits, is idempotent, and survives source deletion", async () => {
      const fixture = createMockBundledApp(tmpRoot);
      const sources = (await resolveBundledMacosDaemonHostSources(fixture.entryPath, fixture.execPath))!;
      const hostRootDir = daemonHostRootDirFor(join(tmpRoot, "userData"));

      const first = await materializeMacosDaemonHost({
        hostRootDir,
        daemonVersion: "2.0.0",
        sources,
        now: () => 1_700_000_000_000,
      });

      const appNoIndex = join(first.hostDir, "app.noindex");
      const frameworksDir = join(appNoIndex, "Contents", "Frameworks");
      expect(first.execPath).toBe(join(frameworksDir, MACOS_DAEMON_APP_NAME, "Contents", "MacOS", MACOS_DAEMON_EXECUTABLE_NAME));
      expect(first.entryPath).toBe(join(appNoIndex, "runtime", "out", "daemon", "daemon-entry.js"));
      expect(first.paneToolPath).toBe(join(appNoIndex, "runtime", "out", "daemon", "moshi-pane.js"));
      expect(existsSync(first.execPath)).toBe(true);
      expect(existsSync(first.entryPath)).toBe(true);
      expect(existsSync(first.paneToolPath)).toBe(true);
      expect(existsSync(join(appNoIndex, "runtime", "out", "daemon", "package.json"))).toBe(true);
      expect(existsSync(join(appNoIndex, "runtime", "node_modules", "node-pty", "package.json"))).toBe(true);

      // Executable bits preserved.
      expect(statSync(first.execPath).mode & 0o111).not.toBe(0);
      const materializedSpawnHelper = join(
        appNoIndex,
        "runtime",
        "node_modules",
        "node-pty",
        "prebuilds",
        "darwin-arm64",
        "spawn-helper",
      );
      expect(statSync(materializedSpawnHelper).mode & 0o111).not.toBe(0);

      // Framework symlinks preserved (not dereferenced).
      for (const framework of MACOS_DAEMON_FRAMEWORKS) {
        const fwDir = join(frameworksDir, framework);
        const currentLink = join(fwDir, "Versions", "Current");
        expect(lstatSync(currentLink).isSymbolicLink()).toBe(true);
        expect(readlinkSync(currentLink)).toBe("A");
      }

      // Ready marker recorded.
      const ready = JSON.parse(readFileSync(join(first.hostDir, ".ready.json"), "utf8")) as {
        daemonVersion: string;
        fingerprint: string;
        createdAtMs: number;
      };
      expect(ready).toEqual({
        daemonVersion: "2.0.0",
        fingerprint: first.fingerprint,
        createdAtMs: 1_700_000_000_000,
      });

      // Idempotent fast path: repeating does not rebuild or rewrite `.ready.json`.
      const second = await materializeMacosDaemonHost({
        hostRootDir,
        daemonVersion: "2.0.0",
        sources,
        now: () => 1_700_999_999_999,
      });
      expect(second).toEqual(first);
      expect(JSON.parse(readFileSync(join(first.hostDir, ".ready.json"), "utf8")).createdAtMs).toBe(1_700_000_000_000);

      // Deleting the original `.app` bundle completely leaves the materialized host intact.
      rmSync(fixture.appBundlePath, { recursive: true, force: true });
      expect(existsSync(fixture.appBundlePath)).toBe(false);
      expect(readFileSync(first.entryPath, "utf8")).toBe("console.log('daemon-entry');\n");
      expect(readFileSync(first.execPath, "utf8")).toContain("echo daemon");
      expect(
        readFileSync(join(frameworksDir, "Electron Framework.framework", "Electron Framework"), "utf8"),
      ).toBe("binary:Electron Framework.framework");
    });
  });

  describe("removeDeadMacosDaemonHosts", () => {
    const writeFakeHost = (hostRootDir: string, version: string, fingerprint: string): string => {
      const hostDir = daemonHostDirFor(hostRootDir, version, fingerprint);
      mkdirSync(join(hostDir, "app.noindex"), { recursive: true });
      writeFileSync(
        join(hostDir, ".ready.json"),
        JSON.stringify({ daemonVersion: version, fingerprint, createdAtMs: 1_000 }),
      );
      return hostDir;
    };

    it("removes dead old hosts while preserving ownHostDir, live process hosts, token/live-pid hosts, and fresh staging dirs", async () => {
      const userDataDir = join(tmpRoot, "userData");
      const hostRootDir = daemonHostRootDirFor(userDataDir);
      const runtimeDir = join(userDataDir, "daemon");
      mkdirSync(hostRootDir, { recursive: true });
      mkdirSync(runtimeDir, { recursive: true });

      const deadHost = writeFakeHost(hostRootDir, "1.0.0", "aaaaaaaaaaaa");
      const deadWithStalePidHost = writeFakeHost(hostRootDir, "1.0.1", "bbbbbbbbbbbb");
      const ownHost = writeFakeHost(hostRootDir, "2.0.0", "cccccccccccc");
      const liveArgHost = writeFakeHost(hostRootDir, "1.1.0", "dddddddddddd");
      const tokenHost = writeFakeHost(hostRootDir, "1.2.0", "eeeeeeeeeeee");
      const livePidHost = writeFakeHost(hostRootDir, "1.3.0", "ffffffffffff");

      // Stale PID (non-existent PID).
      writeFileSync(
        daemonEndpointPaths(runtimeDir, "1.0.1").pidPath,
        serializeDaemonPidFile({ pid: 999_999, startedAtMs: 1_000, launchNonce: "dead" }),
      );
      // Active token file.
      writeFileSync(daemonEndpointPaths(runtimeDir, "1.2.0").tokenPath, "secret-token");
      // Live PID (current test process).
      writeFileSync(
        daemonEndpointPaths(runtimeDir, "1.3.0").pidPath,
        serializeDaemonPidFile({ pid: process.pid, startedAtMs: 1_000, launchNonce: "live" }),
      );

      // Staging directories: one expired, one fresh.
      const nowMs = 1_700_000_000_000;
      const oldStaging = join(hostRootDir, ".staging-123-old");
      const freshStaging = join(hostRootDir, ".staging-123-fresh");
      mkdirSync(oldStaging, { recursive: true });
      mkdirSync(freshStaging, { recursive: true });
      const oldSec = (nowMs - 20 * 60_000) / 1_000;
      const freshSec = (nowMs - 60_000) / 1_000;
      utimesSync(oldStaging, oldSec, oldSec);
      utimesSync(freshStaging, freshSec, freshSec);

      await removeDeadMacosDaemonHosts({
        hostRootDir,
        runtimeDir,
        ownHostDir: ownHost,
        now: () => nowMs,
        listLiveProcessArgs: () => [
          `${liveArgHost}/app.noindex/${MACOS_DAEMON_APP_NAME}/Contents/MacOS/${MACOS_DAEMON_EXECUTABLE_NAME} ${liveArgHost}/app.noindex/runtime/out/daemon/daemon-entry.js`,
        ],
      });

      expect(existsSync(deadHost)).toBe(false);
      expect(existsSync(deadWithStalePidHost)).toBe(false);
      expect(existsSync(ownHost)).toBe(true);
      expect(existsSync(liveArgHost)).toBe(true);
      expect(existsSync(tokenHost)).toBe(true);
      expect(existsSync(livePidHost)).toBe(true);
      expect(existsSync(oldStaging)).toBe(false);
      expect(existsSync(freshStaging)).toBe(true);
    });

    it("fails closed when listLiveProcessArgs returns null", async () => {
      const userDataDir = join(tmpRoot, "userData");
      const hostRootDir = daemonHostRootDirFor(userDataDir);
      const runtimeDir = join(userDataDir, "daemon");
      mkdirSync(hostRootDir, { recursive: true });
      mkdirSync(runtimeDir, { recursive: true });

      const deadHost = writeFakeHost(hostRootDir, "1.0.0", "111111111111");

      await removeDeadMacosDaemonHosts({
        hostRootDir,
        runtimeDir,
        listLiveProcessArgs: () => null,
      });

      expect(existsSync(deadHost)).toBe(true);
    });
  });
});
