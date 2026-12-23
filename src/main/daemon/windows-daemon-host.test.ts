import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  connectVerifiedWindowsPipe,
  hasWindowsExecutableArchitecture,
  materializeWindowsRustDaemon,
  persistWindowsNodeFallback,
  prepareWindowsRustDaemonHost,
  resolveWindowsRustDaemonSource,
  verifyMaterializedWindowsRustDaemon,
  windowsLocalDaemonEngine,
  windowsRustLaunchTarget,
} from "./windows-daemon-host";

function pe(machine: number): Buffer {
  const bytes = Buffer.alloc(256);
  bytes.writeUInt16LE(0x5a4d);
  bytes.writeUInt32LE(64, 0x3c);
  bytes.writeUInt32LE(0x4550, 64);
  bytes.writeUInt16LE(machine, 68);
  bytes.writeUInt16LE(1, 70);
  bytes.writeUInt16LE(112, 84);
  bytes.writeUInt16LE(2, 86);
  bytes.writeUInt16LE(0x20b, 88);
  bytes.writeUInt16LE(3, 88 + 68);
  return bytes;
}

describe("Windows Rust daemon host", () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "moshi-windows-host-"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.each([["x64", 0x8664], ["arm64", 0xaa64]])("locates and materializes the %s package binary", (arch, machine) => {
    const appPath = join(root, "resources", "app.asar");
    const source = resolveWindowsRustDaemonSource({ appPath, packaged: true });
    expect(source).toBe(join(root, "resources", "bin", "moshi-daemon.exe"));
    const bytes = pe(machine);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, bytes);

    const first = materializeWindowsRustDaemon(root, source, arch);
    expect(first.binaryPath).toContain(join("daemon-host", "windows"));
    expect(readFileSync(first.binaryPath)).toEqual(bytes);
    expect(materializeWindowsRustDaemon(root, source, arch)).toEqual(first);
    expect(windowsRustLaunchTarget(first)).toEqual({ kind: "rust", engine: "rust", binaryPath: first.binaryPath });
    writeFileSync(first.binaryPath, "different");
    expect(() => verifyMaterializedWindowsRustDaemon(first)).toThrow(/differs/);
    expect(materializeWindowsRustDaemon(root, source, arch)).toEqual(first);
    expect(readFileSync(first.binaryPath)).toEqual(bytes);
    expect(readdirSync(dirname(first.binaryPath))).toEqual(["moshi-daemon.exe"]);
  });

  it("rejects wrong-architecture binaries and malformed PE headers", () => {
    expect(hasWindowsExecutableArchitecture(pe(0x8664), "arm64")).toBe(false);
    const bytes = pe(0xaa64);
    expect(hasWindowsExecutableArchitecture(bytes.subarray(0, 75), "arm64")).toBe(false);
    bytes.writeUInt32LE(0xffffffff, 0x3c);
    expect(hasWindowsExecutableArchitecture(bytes, "arm64")).toBe(false);
    const gui = pe(0x8664);
    gui.writeUInt16LE(2, 88 + 68);
    expect(hasWindowsExecutableArchitecture(gui, "x64")).toBe(false);
  });

  it("uses the installed executable when policy blocks the AppData copy", async () => {
    const appPath = join(root, "resources", "app.asar");
    const source = resolveWindowsRustDaemonSource({ appPath, packaged: true });
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, pe(0x8664));
    const probe = vi.fn(async (binaryPath: string) => {
      if (binaryPath !== source) throw Object.assign(new Error("policy denied execution"), { code: "EACCES" });
    });
    const host = await prepareWindowsRustDaemonHost({ appPath, packaged: true, userDataDir: root, arch: "x64" }, probe);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probe.mock.calls[0][0]).toContain(join("daemon-host", "windows"));
    expect(probe.mock.calls[1][0]).toBe(source);
    expect(windowsRustLaunchTarget(host)).toMatchObject({ binaryPath: source });
  });

  it("rejects an installed fallback whose bytes changed after materialization", async () => {
    const appPath = join(root, "resources", "app.asar");
    const source = resolveWindowsRustDaemonSource({ appPath, packaged: true });
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, pe(0x8664));
    const probe = vi.fn(async () => {
      const changed = pe(0x8664);
      changed[255] = 1;
      writeFileSync(source, changed);
      throw new Error("policy denied execution");
    });
    await expect(prepareWindowsRustDaemonHost({ appPath, packaged: true, userDataDir: root, arch: "x64" }, probe))
      .rejects.toThrow("Neither Windows Rust daemon path could be used");
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("uses the development build or an explicit development override", () => {
    expect(resolveWindowsRustDaemonSource({ appPath: root, packaged: false }))
      .toBe(join(root, "build", "runtime", "bin", "moshi-daemon.exe"));
    const override = join(root, "custom.exe");
    expect(resolveWindowsRustDaemonSource({ appPath: root, packaged: false, override })).toBe(override);
  });

  it("persists Node fallback over a previous disk selection", () => {
    const marker = join(root, "local-daemon-engine");
    expect(windowsLocalDaemonEngine(root, "")).toBe("node");
    writeFileSync(marker, "rust\n");
    expect(windowsLocalDaemonEngine(root, "")).toBe("rust");
    expect(windowsLocalDaemonEngine(root, " NODE ")).toBe("node");
    persistWindowsNodeFallback(root);
    expect(readFileSync(marker, "utf8")).toBe("node\n");
    expect(windowsLocalDaemonEngine(root, "rust")).toBe("rust");
  });

  it("exposes the verified duplex only after the bridge reports readiness", async () => {
    const source = join(root, "fixture.exe");
    writeFileSync(source, pe(0x8664));
    const host = materializeWindowsRustDaemon(root, source, "x64");
    const pipe = "\\\\.\\pipe\\moshi-hub-fixture";
    const socket = await connectVerifiedWindowsPipe(host, pipe, 2000, (binary, args) => {
      expect(binary).toBe(host.binaryPath);
      expect(args).toEqual(["bridge", pipe]);
      return spawn(process.execPath, ["-e", `
        process.stdout.write("MOSHI_BRIDGE_");
        setTimeout(() => process.stdout.write("READY\\n"), 10);
        process.stdin.pipe(process.stdout);
      `], { stdio: "pipe" });
    });
    try {
      const received = once(socket, "data");
      socket.write("hello-frame");
      expect(String((await received)[0])).toBe("hello-frame");
    } finally {
      socket.destroy();
    }
  });

  it("rejects before exposing a writable stream when the bridge rejects the peer", async () => {
    const source = join(root, "fixture.exe");
    writeFileSync(source, pe(0x8664));
    const host = materializeWindowsRustDaemon(root, source, "x64");
    await expect(connectVerifiedWindowsPipe(host, "fixture", 2000, () =>
      spawn(process.execPath, ["-e", "console.error('owner mismatch'); process.exit(1)"], { stdio: "pipe" }),
    )).rejects.toThrow("owner mismatch");
  });
});
