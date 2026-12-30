// Validate the shared release manifest and verify archives before upload to a remote host.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
// @ts-expect-error The same Node ESM validator is loaded by the CLI, Vite and Electron.
import { normalizeRemoteDaemonManifest } from "../../../scripts/remote-daemon/daemon-build-inputs.mjs";
import { daemonEndpointName } from "../../daemon/daemon-paths";

export type RemoteDaemonTarget = "linux-x64" | "linux-arm64" | "darwin-x64" | "darwin-arm64";

export type RemoteDaemonEngine = "node" | "rust";
export type RemoteDaemonArchive = { file: string; sha256: string; size: number };
export type RemoteNodeRuntime = RemoteDaemonArchive & { dirName: string; executableSha256: string };

type BuildFiles = { daemon: RemoteDaemonArchive; installId: string };
export type RemoteDaemonTargetFiles = BuildFiles & (
  | { engine: "node"; runtime: RemoteNodeRuntime; sourceHash?: string; executableSha256?: string }
  | { engine: "rust"; runtime?: never; sourceHash: string; executableSha256: string }
);
export type RemoteDaemonManifest = {
  schema: 1 | 2;
  version: string;
  buildMode?: "release" | "development";
  protocolVersion: number;
  glibcFloor?: string;
  nodeVersion?: string;
  targets: Record<string, Partial<Record<RemoteDaemonEngine, RemoteDaemonTargetFiles>>>;
};

type LegacyManifest = Omit<RemoteDaemonManifest, "schema" | "targets"> & {
  schema: 1;
  sourceHash?: string;
  targets: Record<string, { daemon: RemoteDaemonArchive; node: RemoteNodeRuntime }>;
};

export type RemoteDaemonEngineSetting = RemoteDaemonEngine | "auto";

export interface RemoteDaemonEngineOptions {
  /** Explicit environment variable override (defaults to `process.env.MOSHI_REMOTE_DAEMON_ENGINE`). */
  envValue?: string;
  /** Persisted Settings override so users can roll back or opt in without env vars. */
  settingOverride?: RemoteDaemonEngineSetting | string | null;
}

function parseRemoteDaemonEngine(value: string | null | undefined): RemoteDaemonEngine | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "rust" || normalized === "node" ? normalized : undefined;
}

/**
 * Selects the remote daemon engine with precedence:
 * 1. Explicit `MOSHI_REMOTE_DAEMON_ENGINE` env var (`rust` or `node`)
 * 2. Persisted Settings override (`rust` or `node`; `"auto"` / unset defers to default)
 * 3. Default (`"node"` until the Gate 1 grayscale switch)
 */
export function remoteDaemonEngine(
  valueOrOptions?: string | RemoteDaemonEngineOptions,
  settingOverride?: RemoteDaemonEngineSetting | string | null,
): RemoteDaemonEngine {
  let envValue: string | undefined;
  let persistedOverride: string | null | undefined;
  if (typeof valueOrOptions === "object" && valueOrOptions !== null) {
    envValue = "envValue" in valueOrOptions ? valueOrOptions.envValue : process.env.MOSHI_REMOTE_DAEMON_ENGINE;
    persistedOverride = valueOrOptions.settingOverride;
  } else {
    envValue = valueOrOptions === undefined ? process.env.MOSHI_REMOTE_DAEMON_ENGINE : valueOrOptions;
    persistedOverride = settingOverride;
  }
  return parseRemoteDaemonEngine(envValue)
    ?? parseRemoteDaemonEngine(persistedOverride)
    ?? "node";
}

export class RemoteDaemonArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteDaemonArtifactError";
  }
}

export function parseRemoteDaemonManifest(text: string): RemoteDaemonManifest {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new RemoteDaemonArtifactError("manifest.json is not JSON");
  }
  try {
    return normalizeRemoteDaemonManifest(json) as RemoteDaemonManifest;
  } catch (error) {
    throw new RemoteDaemonArtifactError(`manifest.json is invalid: ${(error as Error).message}`);
  }
}

/** The daemon's endpoint name on the host, built from the immutable installation identity. */
export function remoteEndpointName(manifest: { version: string; protocolVersion: number }): string {
  return daemonEndpointName(manifest.version, manifest.protocolVersion);
}

/** Legacy manifests retain the same version across targets. V2 identities are per target and engine. */
export function remoteDaemonVersion(manifest: RemoteDaemonManifest | LegacyManifest, target?: RemoteDaemonTarget, engine: RemoteDaemonEngine = "node"): string {
  if (manifest.schema === 1) {
    const node = Object.values(manifest.targets)[0]?.node;
    if (!node) return manifest.version;
    if ("installId" in node) return node.installId;
    const normalized = normalizeRemoteDaemonManifest(manifest) as RemoteDaemonManifest;
    return Object.values(normalized.targets)[0].node!.installId;
  }
  if (!target) throw new RemoteDaemonArtifactError("A remote target is required for a schema 2 installId");
  const files = manifest.targets[target]?.[engine];
  if (!files) throw new RemoteDaemonArtifactError(`This build has no ${target} ${engine} daemon`);
  return files.installId;
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** One build's artifacts on this Mac. */
export class RemoteDaemonArtifacts {
  private readonly verified = new Map<string, Promise<void>>();

  private constructor(
    readonly directory: string,
    readonly manifest: RemoteDaemonManifest,
  ) {}

  static async load(directory: string): Promise<RemoteDaemonArtifacts> {
    let text: string;
    try {
      text = await readFile(join(directory, "manifest.json"), "utf8");
    } catch {
      throw new RemoteDaemonArtifactError(`No remote daemon build in ${directory} (manifest.json is missing)`);
    }
    return new RemoteDaemonArtifacts(directory, parseRemoteDaemonManifest(text));
  }

  /** The same, read synchronously (the manifest is small; its files are checked when uploaded). */
  static loadSync(directory: string): RemoteDaemonArtifacts {
    let text: string;
    try {
      text = readFileSync(join(directory, "manifest.json"), "utf8");
    } catch {
      throw new RemoteDaemonArtifactError(`No remote daemon build in ${directory} (manifest.json is missing)`);
    }
    return new RemoteDaemonArtifacts(directory, parseRemoteDaemonManifest(text));
  }

  target(target: RemoteDaemonTarget, engine: RemoteDaemonEngine = "node"): RemoteDaemonTargetFiles {
    const files = this.manifest.targets[target]?.[engine];
    if (!files) throw new RemoteDaemonArtifactError(`This build has no ${target} ${engine} daemon`);
    return files;
  }

  /** Local path of one file, once its size and sha256 match the manifest (checked once). */
  async verifiedPath(file: RemoteDaemonArchive): Promise<string> {
    const path = join(this.directory, file.file);
    let check = this.verified.get(path);
    if (!check) {
      check = (async () => {
        const info = await stat(path).catch(() => null);
        if (!info?.isFile()) throw new RemoteDaemonArtifactError(`${file.file} is missing`);
        if (info.size !== file.size) throw new RemoteDaemonArtifactError(`${file.file} has ${info.size} bytes, the manifest says ${file.size}`);
        if ((await sha256File(path)) !== file.sha256) throw new RemoteDaemonArtifactError(`${file.file} does not match its sha256 in the manifest`);
      })();
      this.verified.set(path, check);
      check.catch(() => this.verified.delete(path));
    }
    await check;
    return path;
  }
}
