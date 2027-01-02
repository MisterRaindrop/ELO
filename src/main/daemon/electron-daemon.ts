// Electron-side wiring for the daemon: where the built entry lives and which profile directory
// the daemon belongs to. The development and release builds use different userData directories
// (runtime-profile.ts), so each gets its own daemon, socket and history.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { App } from "electron";
import { compareDaemonVersions, daemonEndpointPaths, daemonRuntimeDirFor, endpointNamePrefix, isLocalRustDaemonVersion } from "../../daemon/daemon-paths";
import { DaemonClient } from "./daemon-client";
import { DaemonEndpointOccupiedError, launchDaemon } from "./daemon-launcher";
import { DaemonManager, type DaemonEndpoint, type DaemonEndpointSource, type DaemonEngine, type DaemonManagerOptions } from "./daemon-manager";
import { removeDeadDaemonLeftovers } from "./daemon-leftovers";
import type { LaunchTarget } from "./launch-target";
import {
  MACOS_RUST_DAEMON_NAME,
  computeDaemonHostFingerprint,
  daemonHostDirFor,
  daemonHostRootDirFor,
  materializeMacosDaemonHost,
  materializeMacosRustDaemon,
  resolveBundledMacosDaemonHostSources,
  type BundledMacosDaemonHostSources,
  verifyMaterializedMacosRustDaemon,
} from "./macos-daemon-host";
import {
  persistWindowsNodeFallback,
  prepareWindowsRustDaemonHost,
  resolveWindowsRustDaemonSource,
  windowsLocalDaemonEngine,
  windowsRustBridgeEnvironment,
  windowsRustLaunchTarget,
  type WindowsRustDaemonHost,
} from "./windows-daemon-host";

export type MacosDaemonHostPlan = {
  hostRootDir: string;
  ownHostDir: string;
  fingerprint: string;
  sources: BundledMacosDaemonHostSources;
};

export const LINUX_RUST_DAEMON_NAME = "moshi-daemon";
const ELF_MACHINE = { x64: 0x3e, arm64: 0xb7 } as const;

export type LinuxRustDaemonSource = {
  packaged: boolean;
  appPath: string;
  override?: string;
};

export type VerifiedLinuxRustDaemon = {
  binaryPath: string;
  fingerprint: string;
};

/** Checks that a buffer starts with a little-endian 64-bit ELF executable (ET_EXEC or PIE ET_DYN) for arch. */
export function hasLinuxExecutableArchitecture(bytes: Buffer, arch: string = process.arch): boolean {
  const machine = ELF_MACHINE[arch as keyof typeof ELF_MACHINE];
  if (machine === undefined || bytes.length < 20) return false;
  if (bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46) return false;
  if (bytes[4] !== 2 || bytes[5] !== 1) return false;
  const type = bytes.readUInt16LE(16);
  if (type !== 2 && type !== 3) return false;
  return bytes.readUInt16LE(18) === machine;
}

/**
 * Resolves the candidate Linux local Rust daemon binary path:
 * - Packaged builds check `resources/bin/moshi-daemon` (next to `app.asar`).
 * - Dev builds check `MOSHI_LOCAL_RUST_DAEMON_BIN` override first, then `build/runtime/bin/moshi-daemon`,
 *   then `resources/bin/moshi-daemon`.
 */
export function resolveLinuxRustDaemonSource(options: LinuxRustDaemonSource): string {
  if (options.packaged) {
    return join(dirname(options.appPath), "bin", LINUX_RUST_DAEMON_NAME);
  }
  if (options.override) {
    return resolve(options.override);
  }
  const devBuild = join(options.appPath, "build", "runtime", "bin", LINUX_RUST_DAEMON_NAME);
  if (existsSync(devBuild)) return devBuild;
  const devResources = join(options.appPath, "resources", "bin", LINUX_RUST_DAEMON_NAME);
  if (existsSync(devResources)) return devResources;
  return devBuild;
}

export function verifyLinuxRustDaemonBinary(
  binaryPath: string,
  arch: string = process.arch,
  expectedFingerprint?: string,
): VerifiedLinuxRustDaemon {
  const stat = lstatSync(binaryPath);
  if (!stat.isFile()) {
    throw new Error(`Expected a regular Linux Rust daemon binary: ${binaryPath}`);
  }
  if ((stat.mode & 0o111) === 0) {
    throw new Error(`Linux Rust daemon binary is not executable: ${binaryPath}`);
  }
  const bytes = readFileSync(binaryPath);
  if (!hasLinuxExecutableArchitecture(bytes, arch)) {
    throw new Error(`Expected a Linux ELF64 executable for ${arch}: ${binaryPath}`);
  }
  const fingerprint = createHash("sha256").update(bytes).digest("hex");
  if (expectedFingerprint && fingerprint !== expectedFingerprint) {
    throw new Error(`Linux Rust daemon binary changed on disk: ${binaryPath}`);
  }
  return { binaryPath: resolve(binaryPath), fingerprint };
}

/** out/daemon/daemon-entry.js, read from app.asar.unpacked in a packaged build. */
export function daemonEntryPath(app: Pick<App, "getAppPath" | "isPackaged">): string {
  const entry = join(app.getAppPath(), "out", "daemon", "daemon-entry.js");
  return app.isPackaged ? entry.replace(/app\.asar([/\\])/u, "app.asar.unpacked$1") : entry;
}

/**
 * The version a build's daemon runs under (part of its socket name). A release uses the app
 * version. A development build adds the time its daemon bundle was built: rebuilding gives a newer
 * version, which takes over as a release does (daemon-manager.ts): the running daemon keeps its
 * terminals and takes new ones while it runs any; the rebuilt daemon starts once it runs none.
 */
export function daemonVersionFor(
  app: Pick<App, "getVersion" | "isPackaged">,
  entryPath: string,
  modifiedAt: (path: string) => number | undefined = (path) => {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return undefined;
    }
  },
): string {
  if (app.isPackaged) return app.getVersion();
  const built = modifiedAt(entryPath);
  return built === undefined ? `${app.getVersion()}-dev` : `${app.getVersion()}-dev.${Math.floor(built)}`;
}

/**
 * Computes the isolated macOS daemon-host plan for a packaged build, or `null` when the daemon
 * should launch directly from the current app bundle (dev builds, non-macOS, or missing bundle).
 */
export async function resolveMacosDaemonHostPlan(
  app: Pick<App, "getPath" | "isPackaged">,
  entryPath: string,
  daemonVersion: string,
  options?: { platform?: NodeJS.Platform; execPath?: string },
): Promise<MacosDaemonHostPlan | null> {
  if ((options?.platform ?? process.platform) !== "darwin" || !app.isPackaged) return null;
  const sources = await resolveBundledMacosDaemonHostSources(entryPath, options?.execPath ?? process.execPath);
  if (!sources) return null;
  const hostRootDir = daemonHostRootDirFor(app.getPath("userData"));
  const fingerprint = await computeDaemonHostFingerprint(daemonVersion, sources);
  return { hostRootDir, ownHostDir: daemonHostDirFor(hostRootDir, daemonVersion, fingerprint), sources, fingerprint };
}

function localDaemonEngine(userDataDir: string, envValue?: string): DaemonEngine | undefined {
  const parse = (value: string, source: string): DaemonEngine | undefined => {
    const engine = value.trim().toLowerCase();
    if (engine === "node" || engine === "rust") return engine;
    console.warn(`[daemon] Ignoring invalid ${source} value ${JSON.stringify(value)}. Expected node or rust.`);
    return undefined;
  };
  const fromEnv = envValue === undefined ? undefined : parse(envValue, "MOSHI_LOCAL_DAEMON_ENGINE");
  if (fromEnv) return fromEnv;
  const marker = join(userDataDir, "local-daemon-engine");
  try {
    return parse(readFileSync(marker, "utf8"), marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      console.warn(`[daemon] Could not read ${marker}:`, error);
    }
    return undefined;
  }
}

class LocalRustFallbackError extends Error {}

class LocalDaemonManager extends DaemonManager {
  private stopGeneration = 0;

  override async start(): Promise<void> {
    const generation = this.stopGeneration;
    try {
      await super.start();
    } catch (error) {
      if (!(error instanceof LocalRustFallbackError) || generation !== this.stopGeneration) throw error;
      await super.start();
    }
  }

  override stop(): void {
    this.stopGeneration += 1;
    super.stop();
  }

  override shutdownDaemons(options: { killTerminals: boolean }): Promise<void> {
    this.stopGeneration += 1;
    return super.shutdownDaemons(options);
  }

  override async createTerminal(request: Parameters<DaemonManager["createTerminal"]>[0]) {
    try {
      return await super.createTerminal(request);
    } catch (error) {
      // This error happens during daemon selection, before a create request can reach a PTY.
      if (!(error instanceof LocalRustFallbackError)) throw error;
      return super.createTerminal(request);
    }
  }
}

export function createDaemonManager(
  app: Pick<App, "getAppPath" | "getPath" | "getVersion" | "isPackaged">,
  overrides: Partial<DaemonManagerOptions> = {},
  localEngineEnv = process.env.MOSHI_LOCAL_DAEMON_ENGINE,
): DaemonManager {
  const entryPath = overrides.entryPath ?? daemonEntryPath(app);
  const userDataDir = app.getPath("userData");
  const runtimeDir = overrides.runtimeDir ?? daemonRuntimeDirFor(userDataDir);
  const daemonVersion = overrides.daemonVersion ?? daemonVersionFor(app, entryPath);
  const execPath = overrides.execPath ?? process.execPath;
  const hostPlan = process.platform === "darwin" && app.isPackaged
    ? resolveMacosDaemonHostPlan(app, entryPath, daemonVersion, { execPath }).catch((error) => {
        console.warn("[daemon] Could not fingerprint isolated macOS host. Using direct launch:", error);
        return null;
      })
    : undefined;
  let materializedTarget: Promise<{ execPath: string; entryPath: string }> | undefined;
  const prepareLaunch = overrides.prepareLaunch ?? (hostPlan ? () => {
    // Discovery and concurrent launches share one fingerprint and one staged copy.
    return materializedTarget ??= hostPlan.then(async (plan) => {
      if (!plan) return { execPath, entryPath };
      const host = await materializeMacosDaemonHost({ ...plan, daemonVersion });
      return { execPath: host.execPath, entryPath: host.entryPath };
    }).catch((error) => {
      materializedTarget = undefined;
      console.warn("[daemon] Failed to materialize isolated macOS daemon host; falling back to direct launch:", error);
      return { execPath, entryPath };
    });
  } : undefined);

  // Do not sweep a host directory until its protected generation is known.
  const cleanUp = async () => {
    const plan = await hostPlan;
    managerOptions.daemonHostRootDir = overrides.daemonHostRootDir ?? plan?.hostRootDir;
    managerOptions.ownHostDir = overrides.ownHostDir ?? plan?.ownHostDir;
    await removeDeadDaemonLeftovers({
      runtimeDir, ownVersion: daemonVersion,
      daemonHostRootDir: managerOptions.daemonHostRootDir,
      ownHostDir: managerOptions.ownHostDir,
    });
  };

  const macosLocal = process.platform === "darwin" && !overrides.endpoints && !overrides.engine;
  const localEngine = macosLocal ? localDaemonEngine(userDataDir, localEngineEnv) : undefined;
  const devRustBinary = !app.isPackaged ? process.env.MOSHI_LOCAL_RUST_DAEMON_BIN : undefined;
  const rustSource = macosLocal && localEngine !== "node"
    ? app.isPackaged
      ? join(dirname(app.getAppPath()), "bin", MACOS_RUST_DAEMON_NAME)
      : devRustBinary
    : undefined;
  // Do not hash, copy or run codesign just to discover an already running daemon.
  // A candidate is still fully verified before launch, with the same Node fallback.
  let rustCandidate: string | undefined;
  if (rustSource && (localEngine === "rust" || devRustBinary || existsSync(rustSource))) {
    try {
      const file = lstatSync(rustSource);
      if (!file.isFile() || file.size < 32) throw new Error("Missing or truncated macOS daemon");
      rustCandidate = resolve(rustSource);
    } catch (error) {
      console.warn("[daemon] Could not prepare the macOS Rust daemon. Using Node:", error);
    }
  } else if (macosLocal && localEngine === "rust") {
    console.warn("[daemon] No local Rust daemon binary configured. Using Node.");
  }
  let rustHost: ReturnType<typeof materializeMacosRustDaemon> | undefined;
  const buildVersion = rustCandidate && devRustBinary && !overrides.daemonVersion
    ? daemonVersionFor(app, devRustBinary)
    : daemonVersion;

  const managerOptions: DaemonManagerOptions = {
    ...overrides,
    runtimeDir,
    daemonVersion: buildVersion,
    entryPath,
    execPath,
    ...(rustCandidate ? { engine: "rust" } : {}),
    ...(prepareLaunch ? { prepareLaunch } : {}),
  };
  void cleanUp().catch(() => undefined);
  if (process.platform === "win32" && !overrides.endpoints && !overrides.engine) {
    const preferredEngine = windowsLocalDaemonEngine(userDataDir, localEngineEnv);
    const windowsSource = { packaged: app.isPackaged, appPath: app.getAppPath(), override: devRustBinary };
    const rustVersion = overrides.daemonVersion ?? daemonVersionFor(app, resolveWindowsRustDaemonSource(windowsSource));
    let host: Promise<WindowsRustDaemonHost> | undefined;
    const windowsRustHost = () => host ??= prepareWindowsRustDaemonHost({ ...windowsSource, userDataDir })
      .catch((error) => {
        host = undefined;
        throw error;
      });
    managerOptions.engine = preferredEngine;
    if (preferredEngine === "rust") managerOptions.daemonVersion = `${rustVersion}+rust`;
    managerOptions.endpoints = localEndpoints({
      runtimeDir: resolve(runtimeDir),
      nodeVersion: daemonVersion,
      rustVersion: `${rustVersion}+rust`,
      preferredEngine,
      env: overrides.env,
      extraArgs: overrides.extraArgs,
      startupTimeoutMs: overrides.startupTimeoutMs,
      cleanup: cleanUp,
      platformName: "Windows",
      windowsRustHost,
      useNode: () => {
        managerOptions.daemonVersion = daemonVersion;
        manager.setNewSessionTargetEngine("node");
        try {
          persistWindowsNodeFallback(userDataDir);
        } catch (error) {
          console.warn("[daemon] Could not persist the Windows Node fallback:", error);
        }
      },
      prepareTarget: async (engine) => {
        if (engine === "rust") return windowsRustLaunchTarget(await windowsRustHost());
        const node = await prepareLaunch?.() ?? { execPath, entryPath };
        const bridge = await host?.catch(() => undefined);
        return {
          kind: "node", engine, executable: node.execPath, entryPath: node.entryPath,
          ...(bridge ? { env: windowsRustBridgeEnvironment(bridge) } : {}),
        };
      },
    });
    const manager = new LocalDaemonManager(managerOptions);
    return manager;
  }
  if (process.platform === "linux" && !overrides.endpoints && !overrides.engine) {
    const linuxEngine = localDaemonEngine(userDataDir, localEngineEnv);
    const linuxSource = linuxEngine !== "node"
      ? resolveLinuxRustDaemonSource({ packaged: app.isPackaged, appPath: app.getAppPath(), override: devRustBinary })
      : undefined;
    let linuxRustHost: VerifiedLinuxRustDaemon | undefined;
    if (linuxSource && (linuxEngine === "rust" || devRustBinary || existsSync(linuxSource))) {
      try {
        linuxRustHost = verifyLinuxRustDaemonBinary(linuxSource);
      } catch (error) {
        console.warn("[daemon] Could not prepare the Linux Rust daemon. Using Node:", error);
      }
    } else if (linuxEngine === "rust") {
      console.warn("[daemon] No local Linux Rust daemon binary configured. Using Node.");
    }
    const linuxBuildVersion = linuxRustHost && !app.isPackaged && !overrides.daemonVersion
      ? daemonVersionFor(app, linuxRustHost.binaryPath)
      : daemonVersion;
    const preferredEngine: DaemonEngine = linuxRustHost ? "rust" : "node";
    if (linuxRustHost) {
      managerOptions.engine = "rust";
      managerOptions.daemonVersion = `${linuxBuildVersion}+rust`;
    }
    managerOptions.endpoints = localEndpoints({
      runtimeDir: resolve(runtimeDir),
      nodeVersion: daemonVersion,
      rustVersion: `${linuxBuildVersion}+rust`,
      preferredEngine,
      env: overrides.env,
      extraArgs: overrides.extraArgs,
      startupTimeoutMs: overrides.startupTimeoutMs,
      cleanup: cleanUp,
      platformName: "Linux",
      useNode: () => {
        managerOptions.daemonVersion = daemonVersion;
        manager.setNewSessionTargetEngine("node");
      },
      prepareTarget: async (engine) => {
        if (engine === "rust") {
          if (!linuxRustHost) throw new Error("The local Linux Rust daemon is unavailable");
          verifyLinuxRustDaemonBinary(linuxRustHost.binaryPath, process.arch, linuxRustHost.fingerprint);
          return { kind: "rust", engine, binaryPath: linuxRustHost.binaryPath };
        }
        const node = await prepareLaunch?.() ?? { execPath, entryPath };
        return { kind: "node", engine, executable: node.execPath, entryPath: node.entryPath };
      },
    });
    const manager = new LocalDaemonManager(managerOptions);
    return manager;
  }
  if (!macosLocal) return new DaemonManager(managerOptions);

  managerOptions.endpoints = localEndpoints({
    runtimeDir: resolve(runtimeDir),
    nodeVersion: daemonVersion,
    rustVersion: `${buildVersion}+rust`,
    preferredEngine: rustCandidate ? "rust" : "node",
    env: overrides.env,
    extraArgs: overrides.extraArgs,
    startupTimeoutMs: overrides.startupTimeoutMs,
    cleanup: cleanUp,
    platformName: "macOS",
    useNode: () => {
      managerOptions.daemonVersion = daemonVersion;
      manager.setNewSessionTargetEngine("node");
    },
    prepareTarget: async (engine) => {
      if (engine === "rust") {
        if (!rustCandidate) throw new Error("The local Rust daemon is unavailable");
        if (rustHost) {
          await verifyMaterializedMacosRustDaemon(await rustHost);
        } else {
          rustHost = materializeMacosRustDaemon(daemonHostRootDirFor(userDataDir), rustCandidate);
        }
        return { kind: "rust", engine, binaryPath: (await rustHost).binaryPath };
      }
      const node = await prepareLaunch?.() ?? { execPath, entryPath };
      return { kind: "node", engine, executable: node.execPath, entryPath: node.entryPath };
    },
  });
  const manager = new LocalDaemonManager(managerOptions);
  return manager;
}

function localEndpoints(options: {
  runtimeDir: string;
  nodeVersion: string;
  rustVersion: string;
  preferredEngine: DaemonEngine;
  env?: NodeJS.ProcessEnv;
  extraArgs?: string[];
  startupTimeoutMs?: number;
  cleanup: () => Promise<void>;
  platformName: "macOS" | "Windows" | "Linux";
  windowsRustHost?: () => Promise<WindowsRustDaemonHost>;
  useNode: () => void;
  prepareTarget: (engine: DaemonEngine) => Promise<LaunchTarget>;
}): DaemonEndpointSource {
  const { runtimeDir } = options;
  const prefix = endpointNamePrefix();
  const pathsFor = <Engine extends DaemonEngine>(version: string, engine: Engine) => ({
    ...daemonEndpointPaths(runtimeDir, version),
    engine,
    ...(engine === "rust" && options.windowsRustHost ? { windowsRustHost: options.windowsRustHost } : {}),
  });
  const discover = async (): Promise<DaemonEndpoint[]> => {
    let names: string[];
    try {
      names = readdirSync(runtimeDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return names.filter((file) => file.startsWith(prefix) && file.endsWith(".token")).map((file) => {
      const version = file.slice(prefix.length, -".token".length);
      return pathsFor(version, isLocalRustDaemonVersion(version) ? "rust" : "node");
    });
  };

  const launchEngine = async (engine: DaemonEngine): Promise<DaemonEndpoint & { engine: DaemonEngine }> => {
    const failLaunch = (error: unknown): never => {
      if (engine !== "rust" || error instanceof DaemonEndpointOccupiedError) throw error;
      const message = `The ${options.platformName} Rust daemon failed to start`;
      console.warn(`[daemon] ${message}. Falling back to Node:`, error);
      // DaemonManager verifies the launched engine. Reselect Node so it can adopt or launch
      // the real Node endpoint with its usual ownership checks.
      options.useNode();
      throw new LocalRustFallbackError(message, { cause: error });
    };
    const target = await options.prepareTarget(engine).catch(failLaunch);
    const version = engine === "rust" ? options.rustVersion : options.nodeVersion;
    // A retired daemon can still own live PTYs, including after switching back to its engine.
    // Let endpoint publication arbitrate concurrent launches of each successive generation.
    for (let generation = 0; ; generation += 1) {
      const daemonVersion = generation === 0 ? version : `${version}.local.${generation}`;
      const paths = pathsFor(daemonVersion, engine);
      try {
        await launchDaemon({
          target, runtimeDir, daemonVersion, env: options.env, extraArgs: options.extraArgs,
          startupTimeoutMs: options.startupTimeoutMs,
        });
        return paths;
      } catch (error) {
        if (!(error instanceof DaemonEndpointOccupiedError)) failLaunch(error);
        const client = new DaemonClient(paths);
        try {
          const identity = await client.connect();
          if (identity.daemonVersion !== daemonVersion ||
              ((identity as { engine?: string }).engine ?? "node") !== engine) {
            throw new Error("The occupied daemon endpoint belongs to a different build or engine");
          }
          const state = await client.request("ping");
          if (state.acceptingTerminals !== false) return paths;
        } catch (cause) {
          throw new DaemonEndpointOccupiedError({ cause });
        } finally {
          client.disconnect();
        }
      }
    }
  };
  return {
    local: true,
    isCurrentBuild: ({ engine, buildId }) => compareDaemonVersions(
      buildId, engine === "rust" ? options.rustVersion : options.nodeVersion,
    ) >= 0,
    own: () => launchEngine(options.preferredEngine),
    candidates: discover,
    others: discover,
    launchEngine,
    cleanup: options.cleanup,
    close: () => undefined,
  };
}

/**
 * Runs the hook tool (moshi-pane.js, next to the daemon entry) once and lets it exit at once, so
 * its first real run from a hook starts from a warm file cache: Codex gives a hook 2 s, and a cold
 * start under Electron-as-Node was measured at about 1.5 s. Best effort; nothing is reported.
 */
export function warmPaneTool(entryPath: string, execPath = process.execPath): void {
  const tool = join(dirname(entryPath), "moshi-pane.js");
  if (!existsSync(tool)) return;
  const child = execFile(execPath, [tool, "warm"], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    timeout: 5_000,
    windowsHide: true,
  }, () => undefined);
  child.unref();
}
