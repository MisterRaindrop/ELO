import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { promisify } from "node:util";
import type { LaunchTarget } from "./launch-target";

export const WINDOWS_RUST_DAEMON_NAME = "moshi-daemon.exe";
const MACHINE = { x64: 0x8664, arm64: 0xaa64 } as const;
const execFileAsync = promisify(execFile);

export type WindowsRustDaemonHost = { binaryPath: string; fingerprint: string };

// Only the detached Node daemon needs this helper for its cross-engine restore census.
export function windowsRustBridgeEnvironment(host: WindowsRustDaemonHost): NodeJS.ProcessEnv {
  return {
    MOSHI_DAEMON_WINDOWS_BRIDGE: host.binaryPath,
    MOSHI_DAEMON_WINDOWS_BRIDGE_SHA256: host.fingerprint,
  };
}

export function windowsRustBridgeFromEnvironment(env: NodeJS.ProcessEnv = process.env): WindowsRustDaemonHost {
  const { MOSHI_DAEMON_WINDOWS_BRIDGE: binaryPath, MOSHI_DAEMON_WINDOWS_BRIDGE_SHA256: fingerprint } = env;
  if (!binaryPath || !fingerprint || !/^[a-f0-9]{64}$/u.test(fingerprint)) {
    throw new Error("Windows Rust daemon requires a verified pipe connector");
  }
  return { binaryPath, fingerprint };
}

export function hasWindowsExecutableArchitecture(bytes: Buffer, arch: string): boolean {
  const machine = MACHINE[arch as keyof typeof MACHINE];
  if (!machine || bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) return false;
  const pe = bytes.readUInt32LE(0x3c);
  if (pe < 64 || pe > bytes.length - 24 || bytes.readUInt32LE(pe) !== 0x4550 ||
      bytes.readUInt16LE(pe + 4) !== machine) return false;
  const sections = bytes.readUInt16LE(pe + 6);
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const characteristics = bytes.readUInt16LE(pe + 22);
  const optional = pe + 24;
  return sections > 0 && optionalSize >= 112 && optional + optionalSize + sections * 40 <= bytes.length &&
    bytes.readUInt16LE(optional) === 0x20b && bytes.readUInt16LE(optional + 68) === 3 &&
    (characteristics & 2) !== 0 && (characteristics & 0x2000) === 0;
}

function hash(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyMaterializedWindowsRustDaemon(host: WindowsRustDaemonHost): void {
  if (!lstatSync(host.binaryPath).isFile() || hash(readFileSync(host.binaryPath)) !== host.fingerprint) {
    throw new Error(`Materialized Windows Rust daemon differs from the packaged binary: ${host.binaryPath}`);
  }
}

function readWindowsRustDaemon(source: string, arch: string): Buffer {
  if (!lstatSync(source).isFile()) throw new Error(`Expected a regular Windows Rust daemon binary: ${source}`);
  const bytes = readFileSync(source);
  if (!hasWindowsExecutableArchitecture(bytes, arch)) {
    throw new Error(`Expected a Windows PE console executable for ${arch}: ${source}`);
  }
  return bytes;
}

export function materializeWindowsRustDaemon(
  userDataDir: string,
  source: string,
  arch: string = process.arch,
): WindowsRustDaemonHost {
  const bytes = readWindowsRustDaemon(source, arch);
  return materializeWindowsRustDaemonBytes(userDataDir, bytes, hash(bytes));
}

function materializeWindowsRustDaemonBytes(
  userDataDir: string,
  bytes: Buffer,
  fingerprint: string,
): WindowsRustDaemonHost {
  const root = join(userDataDir, "daemon-host", "windows", `rust-${fingerprint}`);
  const host = { fingerprint, binaryPath: join(root, WINDOWS_RUST_DAEMON_NAME) };
  mkdirSync(root, { recursive: true });
  if (!lstatSync(root).isDirectory()) throw new Error(`Expected a Windows Rust daemon directory: ${root}`);
  try {
    verifyMaterializedWindowsRustDaemon(host);
    return host;
  } catch {
    // Atomically replace a missing or damaged cached executable with the packaged bytes.
  }

  const stage = join(root, `.staging-${randomUUID()}.exe`);
  try {
    writeFileSync(stage, bytes, { flag: "wx" });
    try {
      renameSync(stage, host.binaryPath);
    } catch (error) {
      // A concurrent app may have published and opened the destination already.
      try {
        verifyMaterializedWindowsRustDaemon(host);
        return host;
      } catch {
        throw error;
      }
    }
  } finally {
    rmSync(stage, { force: true });
  }
  verifyMaterializedWindowsRustDaemon(host);
  return host;
}

type WindowsRustDaemonSource = {
  packaged: boolean;
  appPath: string;
  override?: string;
};

export function resolveWindowsRustDaemonSource(options: WindowsRustDaemonSource): string {
  if (options.packaged) return join(dirname(options.appPath), "bin", WINDOWS_RUST_DAEMON_NAME);
  return resolve(options.override ?? join(options.appPath, "build", "runtime", "bin", WINDOWS_RUST_DAEMON_NAME));
}

async function probeWindowsRustDaemon(binaryPath: string): Promise<void> {
  const { stdout } = await execFileAsync(binaryPath, ["version"], {
    encoding: "utf8", timeout: 5_000, windowsHide: true,
  });
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(stdout.trim())) {
    throw new Error(`Windows Rust daemon returned an invalid version: ${binaryPath}`);
  }
}

/** Select one executable for both daemon startup and verified pipe bridges. */
export async function prepareWindowsRustDaemonHost(
  options: WindowsRustDaemonSource & { userDataDir: string; arch?: string },
  probe = probeWindowsRustDaemon,
): Promise<WindowsRustDaemonHost> {
  const source = resolveWindowsRustDaemonSource(options);
  const bytes = readWindowsRustDaemon(source, options.arch ?? process.arch);
  const fingerprint = hash(bytes);
  try {
    const host = materializeWindowsRustDaemonBytes(options.userDataDir, bytes, fingerprint);
    await probe(host.binaryPath);
    return host;
  } catch (error) {
    if (!options.packaged) throw error;
    // AppLocker or WDAC may allow the same signed bytes only in the installation directory.
    const installed = { binaryPath: source, fingerprint };
    try {
      verifyMaterializedWindowsRustDaemon(installed);
      await probe(installed.binaryPath);
      return installed;
    } catch (cause) {
      throw new AggregateError([error, cause], "Neither Windows Rust daemon path could be used");
    }
  }
}

export function windowsLocalDaemonEngine(
  userDataDir: string,
  envValue = process.env.MOSHI_LOCAL_DAEMON_ENGINE,
): "node" | "rust" {
  const parse = (text: string | undefined) => {
    const value = text?.trim().toLowerCase();
    return value === "node" || value === "rust" ? value : undefined;
  };
  const fromEnv = parse(envValue);
  if (fromEnv) return fromEnv;
  try {
    return parse(readFileSync(join(userDataDir, "local-daemon-engine"), "utf8")) ?? "node";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn("[daemon] Could not read the Windows local daemon engine selection:", error);
    }
    return "node";
  }
}

export function persistWindowsNodeFallback(userDataDir: string): void {
  const marker = join(userDataDir, "local-daemon-engine");
  const stage = `${marker}.${randomUUID()}`;
  try {
    writeFileSync(stage, "node\n", { flag: "wx" });
    renameSync(stage, marker);
  } finally {
    rmSync(stage, { force: true });
  }
}

export function windowsRustLaunchTarget(host: WindowsRustDaemonHost): LaunchTarget {
  verifyMaterializedWindowsRustDaemon(host);
  return { kind: "rust", engine: "rust", binaryPath: host.binaryPath };
}

/** The bridge forwards bytes on the same Windows handle whose owner it verified. */
export function connectVerifiedWindowsPipe(
  host: WindowsRustDaemonHost,
  pipe: string,
  timeoutMs: number,
  start = (binary: string, args: string[]): ChildProcessWithoutNullStreams =>
    spawn(binary, args, { stdio: "pipe", windowsHide: true }),
): Promise<Duplex> {
  const binary = host.binaryPath;
  verifyMaterializedWindowsRustDaemon(host);
  return new Promise((resolve, reject) => {
    const bridge = start(binary, ["bridge", pipe]);
    const marker = Buffer.from("MOSHI_BRIDGE_READY\n");
    let consumed = 0;
    let terminal: Duplex | undefined;
    let diagnostic = "";
    const timer = setTimeout(() => fail(new Error("Windows Named Pipe verification timed out")), timeoutMs);
    const cleanup = (): void => {
      clearTimeout(timer);
      bridge.stdout.off("data", onData);
    };
    const fail = (error: Error): void => {
      cleanup();
      if (terminal) terminal.destroy(error);
      else reject(error);
      bridge.kill();
    };
    const onData = (chunk: Buffer): void => {
      const count = Math.min(chunk.length, marker.length - consumed);
      if (!chunk.subarray(0, count).equals(marker.subarray(consumed, consumed + count))) {
        fail(new Error("Unexpected output from the Windows Named Pipe verifier"));
        return;
      }
      consumed += count;
      if (consumed !== marker.length) return;
      cleanup();
      bridge.stdout.pause();
      if (chunk.length > count) bridge.stdout.unshift(chunk.subarray(count));
      terminal = Duplex.from({ readable: bridge.stdout, writable: bridge.stdin });
      terminal.on("error", () => undefined);
      terminal.once("close", () => bridge.kill());
      // The caller writes hello only after this promise resolves. Keep the same
      // verified handle for all subsequent protocol bytes.
      resolve(terminal);
    };
    bridge.on("error", fail);
    bridge.stderr.on("data", (chunk: Buffer) => {
      diagnostic = (diagnostic + chunk.toString("utf8")).slice(-2048);
    });
    bridge.once("close", (code) => {
      if (!terminal || code !== 0) {
        fail(new Error(diagnostic.trim() || `Windows Named Pipe verifier exited with code ${code}`));
      }
    });
    // Avoid an unhandled EPIPE if the helper exits before its streams are paired.
    bridge.stdin.on("error", fail);
    bridge.stdout.on("error", fail);
    bridge.stderr.on("error", fail);
    bridge.stdout.on("data", onData);
  });
}
