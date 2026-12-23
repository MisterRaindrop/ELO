// Isolated macOS daemon host materializer and stale-host cleanup.
//
// Packaged macOS apps get replaced in place during auto-updates (Squirrel / ShipIt). A long-lived
// Moshi daemon running out of the app bundle would lose its frameworks, helper binary, or native
// node-pty files when the bundle is swapped or deleted. Materializing the daemon helper app,
// Electron frameworks, daemon bundle, and node-pty under `<userData>/daemon-host/macos/host-*`
// (inside `app.noindex` so Spotlight skips it) decouples running daemons from bundle updates.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { promises as fs } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { processIsGone, readDaemonPidFile } from "../../daemon/endpoint/daemon-pid-file";

export const MACOS_DAEMON_APP_NAME = "Moshi Hub Daemon.app";
export const MACOS_RUST_DAEMON_NAME = "moshi-daemon";
// Electron's macOS startup only walks up to Electron Framework.framework in
// Contents/Frameworks/ when the helper executable name ends with " Helper".
export const MACOS_DAEMON_EXECUTABLE_NAME = "Moshi Hub Daemon Helper";
export const MACOS_DAEMON_BUNDLE_ID = "com.misterraindrop.moshihub.daemon";
export const MACOS_DAEMON_FRAMEWORKS = [
  "Electron Framework.framework",
  "Squirrel.framework",
  "ReactiveObjC.framework",
  "Mantle.framework",
] as const;

export type BundledMacosDaemonHostSources = {
  appBundlePath: string;
  daemonAppPath: string;
  frameworksDir: string;
  daemonDir: string;
  nodePtyDir: string;
};

export type MaterializedMacosDaemonHost = {
  hostDir: string;
  execPath: string;
  entryPath: string;
  paneToolPath: string;
  fingerprint: string;
};

export type DeadMacosDaemonHostsOptions = {
  hostRootDir: string;
  runtimeDir: string;
  ownHostDir?: string;
  now?: () => number;
  stagingGraceMs?: number;
  listLiveProcessArgs?: () => string[] | null | Promise<string[] | null>;
};

type ReadyMarkerRecord = {
  daemonVersion: string;
  fingerprint: string;
  createdAtMs?: number;
};

const VERSION_SANITIZE_PATTERN = /[^0-9A-Za-z.+_-]/gu;
const APP_BUNDLE_EXEC_PATTERN = /^(.+\.app)\/Contents\/MacOS\/[^/]+$/u;
const READY_MARKER_FILE = ".ready.json";
const DEFAULT_STAGING_GRACE_MS = 10 * 60_000;

const OPTIONAL_NODE_PTY_BINARIES = [
  "build/Release/pty.node",
  "build/Release/spawn-helper",
  "prebuilds/darwin-arm64/pty.node",
  "prebuilds/darwin-arm64/spawn-helper",
  "prebuilds/darwin-x64/pty.node",
  "prebuilds/darwin-x64/spawn-helper",
] as const;

export function daemonHostRootDirFor(userDataDir: string): string {
  return join(userDataDir, "daemon-host", "macos");
}

const MACHO_CPU = { arm64: 0x0100000c, x64: 0x01000007 } as const;

function hasMacosExecutableSlice(binary: Buffer, arch: string): boolean {
  const cpu = MACHO_CPU[arch as keyof typeof MACHO_CPU];
  if (cpu === undefined || binary.length < 32) return false;
  const executableSlice = (offset: number, size: number): boolean =>
    size >= 32 && offset <= binary.length - size &&
    binary.readUInt32LE(offset) === 0xfeedfacf && binary.readUInt32LE(offset + 4) === cpu &&
    binary.readUInt32LE(offset + 12) === 2; // MH_EXECUTE

  const magic = binary.readUInt32BE(0);
  if (magic !== 0xcafebabe && magic !== 0xcafebabf) return executableSlice(0, binary.length);
  const count = binary.readUInt32BE(4);
  const wide = magic === 0xcafebabf;
  const recordSize = wide ? 32 : 20;
  const tableEnd = 8 + count * recordSize;
  if (tableEnd > binary.length) return false;
  for (let entry = 8; entry < tableEnd; entry += recordSize) {
    if (binary.readUInt32BE(entry) !== cpu) continue;
    const offset = wide ? Number(binary.readBigUInt64BE(entry + 8)) : binary.readUInt32BE(entry + 8);
    const size = wide ? Number(binary.readBigUInt64BE(entry + 16)) : binary.readUInt32BE(entry + 12);
    if (offset >= tableEnd && executableSlice(offset, size)) return true;
  }
  return false;
}

type MaterializedMacosRustDaemon = { binaryPath: string; fingerprint: string };

const runFile = promisify(execFile);

async function verifyRustSignature(binaryPath: string): Promise<void> {
  await runFile("/usr/bin/codesign", ["--verify", "--strict", binaryPath], {
    timeout: 5_000, killSignal: "SIGKILL",
  });
}

export async function verifyMaterializedMacosRustDaemon(host: MaterializedMacosRustDaemon): Promise<void> {
  const stat = await fs.lstat(host.binaryPath);
  if (!stat.isFile() || (stat.mode & 0o7777) !== 0o755 ||
      createHash("sha256").update(await fs.readFile(host.binaryPath)).digest("hex") !== host.fingerprint) {
    throw new Error(`Materialized Rust daemon differs from the signed binary: ${host.binaryPath}`);
  }
  await verifyRustSignature(host.binaryPath);
}

export async function materializeMacosRustDaemon(hostRootDir: string, source: string): Promise<MaterializedMacosRustDaemon> {
  if (!(await fs.lstat(source)).isFile()) throw new Error(`Expected a regular Rust daemon binary: ${source}`);
  const bytes = await fs.readFile(source);
  if (!hasMacosExecutableSlice(bytes, process.arch)) {
    throw new Error(`Expected a Mach-O Rust daemon executable for ${process.arch}: ${source}`);
  }
  const fingerprint = createHash("sha256").update(bytes).digest("hex");
  const hostDir = join(hostRootDir, `rust-${fingerprint.slice(0, 16)}`);
  const binaryPath = join(hostDir, MACOS_RUST_DAEMON_NAME);
  const host = { binaryPath, fingerprint };
  await fs.mkdir(hostDir, { recursive: true, mode: 0o700 });
  if (!(await fs.lstat(hostDir)).isDirectory()) throw new Error(`Expected a Rust daemon host directory: ${hostDir}`);
  try {
    await verifyMaterializedMacosRustDaemon(host);
    return host;
  } catch {
    // A missing or invalid copy can be replaced once the staged executable passes codesign.
  }

  const staged = join(hostDir, `.moshi-daemon-${randomUUID()}`);
  try {
    await fs.writeFile(staged, bytes, { flag: "wx", mode: 0o600 });
    await fs.chmod(staged, 0o755);
    await verifyRustSignature(staged);
    // A rename preserves the old inode for any running daemon. Concurrent writers of the
    // same binary can publish independently once each has verified its staged copy.
    await fs.rename(staged, binaryPath);
  } finally {
    await fs.rm(staged, { force: true });
  }
  return host;
}

export async function resolveBundledMacosDaemonHostSources(
  entryPath: string,
  execPath: string,
): Promise<BundledMacosDaemonHostSources | null> {
  const match = APP_BUNDLE_EXEC_PATTERN.exec(resolve(execPath));
  if (!match) return null;

  const appBundlePath = match[1];
  const frameworksDir = join(appBundlePath, "Contents", "Frameworks");
  const daemonAppPath = join(frameworksDir, MACOS_DAEMON_APP_NAME);
  const daemonDir = dirname(resolve(entryPath));
  const nodePtyDir = resolve(daemonDir, "..", "..", "node_modules", "node-pty");

  const requiredPaths: string[] = [
    daemonAppPath,
    join(daemonAppPath, "Contents", "MacOS", MACOS_DAEMON_EXECUTABLE_NAME),
    ...MACOS_DAEMON_FRAMEWORKS.map((framework) => join(frameworksDir, framework)),
    join(daemonDir, "daemon-entry.js"),
    join(daemonDir, "moshi-pane.js"),
    join(daemonDir, "package.json"),
    nodePtyDir,
  ];

  try {
    await Promise.all(requiredPaths.map((path) => fs.access(path)));
  } catch {
    return null;
  }

  return {
    appBundlePath,
    daemonAppPath,
    frameworksDir,
    daemonDir,
    nodePtyDir,
  };
}

async function hashFileEntry(
  hash: ReturnType<typeof createHash>,
  label: string,
  filePath: string,
  optional: boolean,
): Promise<void> {
  let content: Buffer;
  try {
    content = await fs.readFile(filePath);
  } catch (error) {
    if (optional && isErrorCode(error, "ENOENT")) {
      return;
    }
    throw error;
  }
  hash.update(`file:${label}\0${content.byteLength}\0`);
  hash.update(content);
  hash.update("\0");
}

export async function computeDaemonHostFingerprint(
  daemonVersion: string,
  sources: BundledMacosDaemonHostSources,
): Promise<string> {
  const hash = createHash("sha256");
  const versionBytes = Buffer.from(daemonVersion, "utf8");
  hash.update(`version\0${versionBytes.byteLength}\0`);
  hash.update(versionBytes);
  hash.update("\0");

  await hashFileEntry(hash, "daemon-app/Contents/Info.plist", join(sources.daemonAppPath, "Contents", "Info.plist"), true);
  await hashFileEntry(
    hash,
    `daemon-app/Contents/MacOS/${MACOS_DAEMON_EXECUTABLE_NAME}`,
    join(sources.daemonAppPath, "Contents", "MacOS", MACOS_DAEMON_EXECUTABLE_NAME),
    false,
  );
  await hashFileEntry(hash, "daemon/daemon-entry.js", join(sources.daemonDir, "daemon-entry.js"), false);
  await hashFileEntry(hash, "daemon/moshi-pane.js", join(sources.daemonDir, "moshi-pane.js"), false);
  await hashFileEntry(hash, "daemon/package.json", join(sources.daemonDir, "package.json"), false);
  await hashFileEntry(hash, "node-pty/package.json", join(sources.nodePtyDir, "package.json"), true);

  for (const relativeBinary of OPTIONAL_NODE_PTY_BINARIES) {
    await hashFileEntry(hash, `node-pty/${relativeBinary}`, join(sources.nodePtyDir, relativeBinary), true);
  }

  return hash.digest("hex").slice(0, 12);
}

export function daemonHostDirFor(
  hostRootDir: string,
  daemonVersion: string,
  fingerprint: string,
): string {
  const safeVersion = daemonVersion.replace(VERSION_SANITIZE_PATTERN, "_");
  return join(hostRootDir, `host-${safeVersion}-${fingerprint}`);
}

function hostPathsFor(hostDir: string): {
  appNoIndex: string;
  frameworksDir: string;
  execPath: string;
  entryPath: string;
  paneToolPath: string;
  readyMarker: string;
} {
  const appNoIndex = join(hostDir, "app.noindex");
  // Electron's helper framework lookup expects the helper bundle and sibling
  // frameworks inside a `Contents/Frameworks` directory.
  const frameworksDir = join(appNoIndex, "Contents", "Frameworks");
  return {
    appNoIndex,
    frameworksDir,
    execPath: join(frameworksDir, MACOS_DAEMON_APP_NAME, "Contents", "MacOS", MACOS_DAEMON_EXECUTABLE_NAME),
    entryPath: join(appNoIndex, "runtime", "out", "daemon", "daemon-entry.js"),
    paneToolPath: join(appNoIndex, "runtime", "out", "daemon", "moshi-pane.js"),
    readyMarker: join(hostDir, READY_MARKER_FILE),
  };
}

async function readReadyMarker(hostDir: string): Promise<ReadyMarkerRecord | null> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(join(hostDir, READY_MARKER_FILE), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Partial<ReadyMarkerRecord>;
    if (typeof record.daemonVersion !== "string" || typeof record.fingerprint !== "string") {
      return null;
    }
    return {
      daemonVersion: record.daemonVersion,
      fingerprint: record.fingerprint,
      ...(typeof record.createdAtMs === "number" ? { createdAtMs: record.createdAtMs } : {}),
    };
  } catch {
    return null;
  }
}

async function isMaterializedHostReady(hostDir: string, expectedFingerprint: string): Promise<boolean> {
  const ready = await readReadyMarker(hostDir);
  if (!ready || ready.fingerprint !== expectedFingerprint) return false;
  const { frameworksDir, execPath, entryPath, paneToolPath } = hostPathsFor(hostDir);
  const paths = [execPath, entryPath, paneToolPath, ...MACOS_DAEMON_FRAMEWORKS.map((name) => join(frameworksDir, name))];
  try {
    await Promise.all(paths.map((path) => fs.access(path)));
    return true;
  } catch {
    return false;
  }
}

function isErrorCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === code;
}

async function cloneTree(src: string, dest: string): Promise<void> {
  const normalizedSrc = resolve(src);
  try {
    // APFS copy-on-write clone preserving symlinks and permissions.
    await runFile("/bin/cp", ["-cpR", normalizedSrc, dest]);
  } catch {
    // Fall back to regular recursive copy (e.g., cross-volume or non-APFS). Remove any partial
    // destination first so `cp -pR` does not nest `src` inside an existing directory.
    await fs.rm(dest, { recursive: true, force: true });
    await runFile("/bin/cp", ["-pR", normalizedSrc, dest]);
  }
}

export async function materializeMacosDaemonHost(options: {
  hostRootDir: string;
  daemonVersion: string;
  sources: BundledMacosDaemonHostSources;
  now?: () => number;
  fingerprint?: string;
}): Promise<MaterializedMacosDaemonHost> {
  const { hostRootDir, daemonVersion, sources } = options;
  const now = options.now ?? Date.now;
  const fingerprint = options.fingerprint ?? await computeDaemonHostFingerprint(daemonVersion, sources);
  const hostDir = daemonHostDirFor(hostRootDir, daemonVersion, fingerprint);
  const { execPath, entryPath, paneToolPath } = hostPathsFor(hostDir);

  if (await isMaterializedHostReady(hostDir, fingerprint)) {
    return { hostDir, execPath, entryPath, paneToolPath, fingerprint };
  }

  await fs.mkdir(hostRootDir, { recursive: true, mode: 0o700 });
  const stageDir = join(hostRootDir, `.staging-${process.pid}-${randomUUID()}`);

  try {
    const stageAppNoIndex = join(stageDir, "app.noindex");
    const stageFrameworksDir = join(stageAppNoIndex, "Contents", "Frameworks");
    await fs.mkdir(stageFrameworksDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(join(stageAppNoIndex, "runtime", "out"), { recursive: true, mode: 0o700 });
    await fs.mkdir(join(stageAppNoIndex, "runtime", "node_modules"), { recursive: true, mode: 0o700 });

    await cloneTree(sources.daemonAppPath, join(stageFrameworksDir, MACOS_DAEMON_APP_NAME));
    for (const framework of MACOS_DAEMON_FRAMEWORKS) {
      await cloneTree(join(sources.frameworksDir, framework), join(stageFrameworksDir, framework));
    }
    await cloneTree(sources.daemonDir, join(stageAppNoIndex, "runtime", "out", "daemon"));
    await cloneTree(sources.nodePtyDir, join(stageAppNoIndex, "runtime", "node_modules", "node-pty"));

    const readyRecord: ReadyMarkerRecord = {
      daemonVersion,
      fingerprint,
      createdAtMs: now(),
    };
    await fs.writeFile(join(stageDir, READY_MARKER_FILE), JSON.stringify(readyRecord), { mode: 0o600 });

    try {
      await fs.rename(stageDir, hostDir);
    } catch (error) {
      if (
        (isErrorCode(error, "EEXIST") || isErrorCode(error, "ENOTEMPTY")) &&
        await isMaterializedHostReady(hostDir, fingerprint)
      ) {
        await fs.rm(stageDir, { recursive: true, force: true });
        return { hostDir, execPath, entryPath, paneToolPath, fingerprint };
      }
      throw error;
    }

    return { hostDir, execPath, entryPath, paneToolPath, fingerprint };
  } catch (error) {
    try {
      await fs.rm(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort staging cleanup before propagating failure.
    }
    throw error;
  }
}

async function defaultListLiveProcessArgs(): Promise<string[] | null> {
  try {
    const output = await runFile("/bin/ps", ["-Ao", "args="], {
      encoding: "utf8",
      timeout: 3_000,
    });
    return output.stdout.split(/\r?\n/u).filter((line) => line.length > 0);
  } catch {
    return null;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch {
    return false;
  }
}

async function hostReferencedByLiveProcess(entryPath: string, liveProcessArgs: readonly string[]): Promise<boolean> {
  const hostName = basename(entryPath);
  const candidates = new Set<string>([
    entryPath,
    resolve(entryPath),
    `daemon-host/macos/${hostName}`,
  ]);
  try {
    candidates.add(await fs.realpath(entryPath));
  } catch {
    // Ignore if path cannot be resolved via realpath.
  }

  for (const argsLine of liveProcessArgs) {
    for (const candidate of candidates) {
      if (argsLine.includes(candidate)) {
        return true;
      }
    }
  }
  return false;
}

export async function removeDeadMacosDaemonHosts(options: DeadMacosDaemonHostsOptions): Promise<void> {
  const {
    hostRootDir,
    runtimeDir,
    ownHostDir,
    now = Date.now,
    stagingGraceMs = DEFAULT_STAGING_GRACE_MS,
    listLiveProcessArgs = defaultListLiveProcessArgs,
  } = options;

  let entries: string[];
  try {
    entries = await fs.readdir(hostRootDir);
  } catch {
    return;
  }

  // One signed Rust binary can back multiple endpoint versions and hook callers. Until there
  // is ownership evidence for the whole generation, keep rust-* out of Node host cleanup.
  const hostEntries: string[] = [];
  for (const entry of entries) {
    if (entry.startsWith(".staging-")) {
      const stagePath = join(hostRootDir, entry);
      try {
        const stat = await fs.lstat(stagePath);
        if (now() - stat.mtimeMs >= stagingGraceMs) {
          await fs.rm(stagePath, { recursive: true, force: true });
        }
      } catch {
        // Ignore entries removed concurrently or inaccessible.
      }
      continue;
    }
    if (entry.startsWith("host-")) {
      hostEntries.push(entry);
    }
  }

  if (hostEntries.length === 0) return;

  const resolvedOwnHostDir = ownHostDir !== undefined ? resolve(ownHostDir) : undefined;
  let liveProcessArgs: string[] | null | undefined;

  for (const entry of hostEntries) {
    const entryPath = join(hostRootDir, entry);
    if (resolvedOwnHostDir !== undefined && resolve(entryPath) === resolvedOwnHostDir) {
      continue;
    }

    if (liveProcessArgs === undefined) {
      liveProcessArgs = await listLiveProcessArgs();
    }
    // Fail-closed: if we cannot inspect running processes, do not delete any host directories.
    if (liveProcessArgs === null) {
      return;
    }

    if (await hostReferencedByLiveProcess(entryPath, liveProcessArgs)) {
      continue;
    }

    const ready = await readReadyMarker(entryPath);
    if (ready !== null) {
      const endpointPaths = daemonEndpointPaths(runtimeDir, ready.daemonVersion);
      if (await pathExists(endpointPaths.tokenPath)) {
        continue;
      }
      const pidFile = readDaemonPidFile(endpointPaths.pidPath);
      if (pidFile !== null && !processIsGone(pidFile.pid)) {
        continue;
      }
    }

    try {
      await fs.rm(entryPath, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of individual dead host directories.
    }
  }
}
