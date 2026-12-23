import { execFileSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, lstat, open, readFile, rm, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type {} from "electron"; // Electron augments NodeJS.Process. Unit tests still run in Node.
import { z } from "zod";
import {
  VOICE_RUNTIME_PROTOCOL,
  voiceRuntimeManifestSchema,
  voiceRuntimeSha256Schema,
  voiceRuntimeVersionIdSchema,
  type VoiceRuntimeInstallStatus,
  type VoiceRuntimeManifest,
} from "../../shared/voice-runtime-manifest";
import { supportsManagedMlx, voiceRuntimeFileHash } from "./qwen-runtime-manager";
import { VoiceRuntimeInstaller, type VoiceRuntimeInstallerOptions } from "./voice-runtime-installer";

export interface VoiceRuntimePaths {
  uv: string;
  livekitServer: string;
  livekitVoice: string;
  qwenVoice: string;
}

const overrideVariables = {
  uv: "MOSHI_UV_BINARY",
  livekitServer: "MOSHI_LIVEKIT_BINARY",
  livekitVoice: "MOSHI_LIVEKIT_VOICE_DIR",
  qwenVoice: "MOSHI_QWEN_VOICE_DIR",
} as const satisfies Record<keyof VoiceRuntimePaths, string>;
const components = Object.keys(overrideVariables) as (keyof VoiceRuntimePaths)[];

const serviceFiles = {
  livekitVoice: ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "uv.lock", "livekit.local.yaml"],
  qwenVoice: ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"],
} as const;
type Service = "localVoiceStack" | "qwenVoice";

const pointersSchema = z.strictObject({
  current: voiceRuntimeVersionIdSchema.optional(),
  previous: voiceRuntimeVersionIdSchema.optional(),
  pending: voiceRuntimeVersionIdSchema.nullable().optional(),
});
export type VoiceRuntimePointers = z.infer<typeof pointersSchema>;

export interface VoiceRuntimeResolverOptions {
  dataDirectory: string;
  resourcesPath?: string;
  customPaths?: Partial<VoiceRuntimePaths>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  arch?: NodeJS.Architecture;
  macOsVersion?: string;
  /** Full HTTPS archive URL. Overrides the first URL in the trusted release manifest. */
  downloadMirrorUrl?: string;
}

export interface VoiceRuntimeResolution {
  status: VoiceRuntimeInstallStatus;
  paths: Partial<VoiceRuntimePaths>;
  sources: Partial<Record<keyof VoiceRuntimePaths, "custom" | "extension" | "bundled">>;
  /** Use this hash for the verified extension's venv, or hash the selected custom/bundled lock. */
  uvLockSha256?: string;
}

export interface VoiceRuntimeDownloadStatus {
  runtimeState?: "needs_download";
}

export interface VoiceRuntimeMirrors {
  pythonInstallMirror: string;
  indexUrl: string;
  huggingFaceEndpoint: string;
  ollamaHost?: string;
  /** Ollama model registry and optional namespace, e.g. registry.example/voice. */
  ollamaMirror?: string;
}

export function buildVoiceRuntimeMirrorEnv(
  mirrors: VoiceRuntimeMirrors,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return {
    ...base,
    UV_PYTHON_INSTALL_MIRROR: base.UV_PYTHON_INSTALL_MIRROR || mirrors.pythonInstallMirror,
    UV_INDEX_URL: base.UV_INDEX_URL || mirrors.indexUrl,
    HF_ENDPOINT: base.HF_ENDPOINT || mirrors.huggingFaceEndpoint,
    OLLAMA_HOST: base.OLLAMA_HOST || mirrors.ollamaHost || "127.0.0.1:11434",
    OLLAMA_MIRROR: base.OLLAMA_MIRROR || mirrors.ollamaMirror,
  };
}

/** OLLAMA_MIRROR is an App setting. Ollama selects a registry from the model name. */
export function voiceRuntimeOllamaModel(model: string, env: NodeJS.ProcessEnv): string {
  const mirror = env.OLLAMA_MIRROR?.trim().replace(/\/+$/u, "");
  if (!mirror) return model;
  if (!/^[a-z0-9.-]+(?::\d+)?(?:\/[a-z0-9_-]+)*$/iu.test(mirror) ||
      !/^[a-z0-9][a-z0-9_.-]*(?::[a-z0-9_.-]+)?$/iu.test(model)) {
    throw new Error("Invalid Ollama registry, namespace or unqualified model name");
  }
  return `${mirror.includes("/") ? mirror : `${mirror}/library`}/${model}`;
}

export function voiceRuntimeVersionId(manifest: VoiceRuntimeManifest): string {
  return voiceRuntimeVersionIdSchema.parse(`${manifest.version}-${manifest.sha256.slice(0, 8)}`);
}

export function extensionRuntimePaths(directory: string): VoiceRuntimePaths {
  return {
    uv: join(directory, "uv"),
    livekitServer: join(directory, "livekit-server"),
    livekitVoice: join(directory, "livekit-voice"),
    qwenVoice: join(directory, "qwen-voice"),
  };
}

async function isPayloadFile(path: string, executable = false): Promise<boolean> {
  const info = await lstat(path).catch(() => undefined);
  if (!info?.isFile()) return false;
  return !executable || access(path, constants.X_OK).then(() => true, () => false);
}

async function hasComponent(
  name: keyof VoiceRuntimePaths,
  path: string,
  managed = false,
): Promise<boolean> {
  if (name === "uv" || name === "livekitServer") {
    if (managed) return isPayloadFile(path, true);
    return access(path, constants.X_OK).then(async () => (await stat(path)).isFile()).catch(() => false);
  }
  if (managed && !(await lstat(path).catch(() => undefined))?.isDirectory()) return false;
  return (await Promise.all(serviceFiles[name].map((file) => isPayloadFile(join(path, file))))).every(Boolean);
}

export async function assertVoiceRuntimeLayout(paths: VoiceRuntimePaths): Promise<void> {
  for (const name of components) {
    if (!await hasComponent(name, paths[name], true)) {
      throw new Error(`Incomplete voice runtime component: ${name}`);
    }
  }
}

export function voiceRuntimeErrorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function nativeMacOsVersion(): string {
  if (process.getSystemVersion) return process.getSystemVersion();
  try {
    return execFileSync("/usr/bin/sw_vers", ["-productVersion"], { encoding: "utf8", timeout: 2_000 }).trim();
  } catch {
    return "";
  }
}

function meetsMinimum(version: string, minimum: string): boolean {
  if (!/^\d+(?:\.\d+){0,2}$/u.test(version)) return false;
  const actual = version.split(".").map(Number);
  const required = minimum.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (actual[index] ?? 0) - (required[index] ?? 0);
    if (difference) return difference > 0;
  }
  return true;
}

class DownloadSizeError extends Error {
  constructor() { super("Voice runtime package size mismatch"); }
}

async function partialSize(path: string): Promise<number> {
  const info = await lstat(path).catch((error: unknown) => {
    if (voiceRuntimeErrorCode(error) !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return 0;
  if (!info.isFile() || info.nlink !== 1) throw new Error("Unsafe voice runtime partial download");
  return info.size;
}

async function writePartial(response: Response, path: string, offset: number, size: number, signal?: AbortSignal): Promise<void> {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK |
    (offset ? constants.O_APPEND : constants.O_TRUNC);
  let bytes = offset;
  const bound = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > size) return callback(new DownloadSizeError());
      callback(null, chunk);
    },
  });
  const handle = await open(path, flags, 0o600);
  try {
    await pipeline(
      Readable.fromWeb(response.body! as Parameters<typeof Readable.fromWeb>[0]), bound,
      handle.createWriteStream(), { signal },
    );
  } finally {
    await handle.close();
  }
  if (bytes !== size) throw new Error("Incomplete voice runtime download");
}

/** Called by the installer while it owns the profile's install lock. */
function resumableVoiceRuntimeFetch(root: string, manifest: VoiceRuntimeManifest, fetch: typeof globalThis.fetch): typeof globalThis.fetch {
  const { sha256, sizeBytes } = manifest;
  const partial = join(root, `${sha256}.part`);
  return async (url, init) => {
    const signal = init?.signal ?? undefined;
    let offset = await partialSize(partial);
    if (offset > sizeBytes) {
      await rm(partial);
      offset = 0;
    }
    for (;;) {
      signal?.throwIfAborted();
      let resumed = offset > 0;
      if (offset < sizeBytes) {
        const headers = new Headers(init?.headers);
        headers.set("Accept-Encoding", "identity");
        if (offset) headers.set("Range", `bytes=${offset}-`);
        const response = await fetch(url, { ...init, headers });
        const range = `bytes ${offset}-${sizeBytes - 1}/${sizeBytes}`;
        if (offset && (response.status === 416 || (response.status === 206 && response.headers.get("content-range") !== range))) {
          await response.body?.cancel();
          await rm(partial);
          offset = 0;
          continue;
        }
        if (!response.ok) return response; // The installer handles HTTPS redirects and mirrors.
        if (!response.body || (response.status !== 200 && !(offset && response.status === 206))) {
          await response.body?.cancel();
          throw new Error("Unexpected response for voice runtime download");
        }
        resumed = offset > 0 && response.status === 206;
        try {
          await writePartial(response, partial, resumed ? offset : 0, sizeBytes, signal);
        } catch (error) {
          if (!(error instanceof DownloadSizeError)) throw error;
          await rm(partial, { force: true });
          if (!resumed) throw error;
          offset = 0;
          continue;
        }
      }
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(partial, { signal })) hash.update(chunk);
      if (hash.digest("hex") !== sha256) {
        await rm(partial);
        if (!resumed) throw new Error("Voice runtime package SHA-256 mismatch");
        offset = 0;
        continue;
      }
      signal?.throwIfAborted();
      const handle = await open(partial, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        // The verified bytes stay readable through the handle until the installer has copied them.
        await rm(partial);
        const body = Readable.toWeb(handle.createReadStream({ signal }));
        return new Response(body as ReadableStream<Uint8Array>);
      } catch (error) {
        await handle.close();
        throw error;
      }
    }
  };
}

export class VoiceRuntimeResolver {
  readonly root: string;
  readonly pointerPath: string;
  readonly dataRoots: Readonly<Record<Service, string>>;
  readonly platformSupported: boolean;
  private readonly legacyRoot: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runningProcesses = new Set<Promise<void>>();
  private macOsVersion?: string;

  constructor(private readonly options: VoiceRuntimeResolverOptions) {
    const dataDirectory = resolve(options.dataDirectory);
    this.root = join(dataDirectory, "runtimes", "local-voice-runtime");
    this.legacyRoot = join(dataDirectory, "extensions", "local-voice-runtime");
    this.pointerPath = join(this.root, "current.json");
    this.dataRoots = Object.freeze({
      localVoiceStack: join(dataDirectory, "local-voice-stack"),
      qwenVoice: join(dataDirectory, "qwen-voice"),
    });
    this.env = options.env ?? process.env;
    this.platformSupported = supportsManagedMlx(options.platform, options.arch);
  }

  /** Use the existing signed installer for locking, extraction, validation and publication. */
  createInstaller(options: Omit<VoiceRuntimeInstallerOptions, "resolver">): VoiceRuntimeInstaller {
    const manifest = voiceRuntimeManifestSchema.parse(options.manifest);
    const configured = this.env.MOSHI_VOICE_RUNTIME_MIRROR_URL || this.options.downloadMirrorUrl;
    if (configured) {
      const primary = new URL(configured).href;
      const mirrors = [...new Set([manifest.downloadUrls.primary, ...manifest.downloadUrls.mirrors].map((url) => new URL(url).href))]
        .filter((url) => url !== primary);
      manifest.downloadUrls = { primary, mirrors };
    }
    return new VoiceRuntimeInstaller({
      ...options, manifest, resolver: this,
      fetch: resumableVoiceRuntimeFetch(this.root, manifest, options.fetch ?? globalThis.fetch),
      stopServices: async () => {
        await options.stopServices();
        await this.waitForRuntimeProcesses();
      },
    });
  }

  trackRuntimeProcess(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => {
      child.once("exit", resolve);
      child.once("close", resolve);
    });
    this.runningProcesses.add(exited);
    void exited.then(() => this.runningProcesses.delete(exited));
  }

  private async waitForRuntimeProcesses(): Promise<void> {
    if (!this.runningProcesses.size) return;
    let timeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.all(this.runningProcesses),
        new Promise<never>((_resolve, reject) => {
          timeout = setTimeout(() => reject(new Error("Managed voice processes are still running")), 15_000);
          timeout.unref();
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  supportsMacOs(manifest: VoiceRuntimeManifest): boolean {
    if (!this.platformSupported) return false;
    this.macOsVersion ??= this.options.macOsVersion ?? nativeMacOsVersion();
    return meetsMinimum(this.macOsVersion, manifest.minMacOsVersion);
  }

  venvPathForLockHash(lockHash: string, service: Service = "localVoiceStack"): string {
    const hash = voiceRuntimeSha256Schema.parse(lockHash);
    if (!Object.hasOwn(this.dataRoots, service)) throw new Error("Unknown voice runtime service");
    return join(this.root, ".venvs", service, hash);
  }

  /** An existing venv has absolute paths. Reuse it in place only for a matching dependency file. */
  async legacyVenv(service: Service, lockHash: string, requirementsHash?: string): Promise<string | undefined> {
    const root = this.dataRoots[service];
    const isQwen = service === "qwenVoice";
    const oldHashed = join(this.legacyRoot, ".venvs", service, voiceRuntimeSha256Schema.parse(lockHash));
    const bundled = join(root, ".venv");
    try {
      if (isQwen) {
        const marker = JSON.parse(await readFile(join(root, "installed.json"), "utf8")) as { requirementsHash?: string; venv?: string };
        if (marker.venv === oldHashed && marker.requirementsHash === requirementsHash && (await stat(join(oldHashed, "bin", "python"))).isFile()) return oldHashed;
        if (marker.venv !== undefined && (marker.venv !== bundled || marker.requirementsHash !== requirementsHash)) return;
        if (await voiceRuntimeFileHash(join(root, "service", "requirements.txt")) !== requirementsHash) return;
      } else {
        const marker = JSON.parse(await readFile(join(root, "recognition.json"), "utf8")) as { lock?: string };
        if (marker.lock !== lockHash || await voiceRuntimeFileHash(join(root, "agent", "uv.lock")) !== lockHash) return;
        if ((await stat(join(oldHashed, "bin", "python")).catch(() => undefined))?.isFile()) return oldHashed;
      }
      if ((await stat(join(bundled, "bin", "python"))).isFile()) return bundled;
    } catch { /* A profile with incomplete legacy caches can use a fresh venv. */ }
  }

  /** Reuse both legacy cache roots in place. Their mutable venvs stay separate from the extension. */
  environmentForRuntime(service: Service, lockHash: string, mirrors?: VoiceRuntimeMirrors): NodeJS.ProcessEnv {
    const root = this.dataRoots[service];
    const env = mirrors ? buildVoiceRuntimeMirrorEnv(mirrors, this.env) : this.env;
    const loopback = (value?: string): string => [...new Set([
      ...(value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean), "127.0.0.1", "localhost", "::1",
    ])].join(",");
    return {
      ...env,
      NO_PROXY: loopback(env.NO_PROXY),
      no_proxy: loopback(env.no_proxy ?? env.NO_PROXY),
      UV_CACHE_DIR: join(root, "uv-cache"),
      UV_PYTHON_INSTALL_DIR: join(root, "python"),
      UV_PROJECT_ENVIRONMENT: this.venvPathForLockHash(lockHash, service),
      UV_MANAGED_PYTHON: "1",
      HF_HOME: join(root, "hf-cache"),
      HF_HUB_DISABLE_TELEMETRY: "1",
      OLLAMA_MODELS: join(this.dataRoots.localVoiceStack, "ollama-models"),
    };
  }

  async readPointers(): Promise<VoiceRuntimePointers> {
    try {
      return pointersSchema.parse(JSON.parse(await readFile(this.pointerPath, "utf8")));
    } catch (error) {
      if (voiceRuntimeErrorCode(error) !== "ENOENT") throw error;
    }
    try {
      return pointersSchema.parse(JSON.parse(await readFile(join(this.legacyRoot, "current.json"), "utf8")));
    } catch (error) {
      if (voiceRuntimeErrorCode(error) === "ENOENT") return {};
      throw error;
    }
  }

  private async readInstalledRuntime(id: string): Promise<{ manifest: VoiceRuntimeManifest; paths: VoiceRuntimePaths }> {
    const version = voiceRuntimeVersionIdSchema.parse(id);
    let directory = join(this.root, version);
    const info = await lstat(directory).catch(async (error: unknown) => {
      if (voiceRuntimeErrorCode(error) !== "ENOENT") throw error;
      directory = join(this.legacyRoot, version);
      return lstat(directory);
    });
    if (!info.isDirectory()) throw new Error("Invalid voice runtime version directory");
    const metadata = join(directory, "manifest.json");
    if (!await isPayloadFile(metadata)) throw new Error("Missing installed voice runtime manifest");
    const manifest = voiceRuntimeManifestSchema.parse(JSON.parse(await readFile(metadata, "utf8")));
    if (id !== voiceRuntimeVersionId(manifest)) throw new Error("Installed voice runtime identity mismatch");
    const paths = extensionRuntimePaths(directory);
    await assertVoiceRuntimeLayout(paths);
    if (manifest.runtimeProtocol === VOICE_RUNTIME_PROTOCOL && await voiceRuntimeFileHash(join(paths.livekitVoice, "uv.lock")) !== manifest.uvLockSha256) {
      throw new Error("Installed voice runtime uv.lock SHA-256 mismatch");
    }
    return { manifest, paths };
  }

  /** Published metadata is written by the installer only after validation and health checks. */
  async readInstalled(id: string): Promise<VoiceRuntimeManifest> {
    return (await this.readInstalledRuntime(id)).manifest;
  }

  async canRollback(pointers: VoiceRuntimePointers): Promise<boolean> {
    if (!pointers.previous || pointers.previous === pointers.current) return false;
    const previous = await this.readInstalled(pointers.previous).catch(() => undefined);
    return !!previous && previous.runtimeProtocol === VOICE_RUNTIME_PROTOCOL && this.supportsMacOs(previous);
  }

  bundledPaths(): VoiceRuntimePaths | undefined {
    const resources = this.options.resourcesPath ?? process.resourcesPath;
    if (!resources) return undefined;
    return {
      uv: join(resources, "qwen-runtime", "uv"),
      livekitServer: join(resources, "local-voice", "livekit-server"),
      livekitVoice: join(resources, "local-voice", "livekit-voice"),
      qwenVoice: join(resources, "qwen-voice"),
    };
  }

  private async customPath(name: keyof VoiceRuntimePaths, configured: string): Promise<string | undefined> {
    if ((name === "uv" || name === "livekitServer") && !isAbsolute(configured) && !configured.includes("/")) {
      for (const directory of (this.env.PATH ?? "").split(delimiter).filter(Boolean)) {
        const candidate = resolve(directory, configured);
        if (await hasComponent(name, candidate)) return candidate;
      }
      return undefined;
    }
    const candidate = resolve(configured);
    return await hasComponent(name, candidate) ? candidate : undefined;
  }

  async resolve(): Promise<VoiceRuntimeResolution> {
    const paths: VoiceRuntimeResolution["paths"] = {};
    const sources: VoiceRuntimeResolution["sources"] = {};
    const base = { runtimeProtocol: VOICE_RUNTIME_PROTOCOL, protocolSupported: true, supportsRollback: false } as const;
    const result: VoiceRuntimeResolution = { status: { ...base, state: "not-installed" }, paths, sources };
    if (!this.platformSupported) {
      return { ...result, status: { ...base, state: "unsupported-platform" } };
    }

    let pointers: VoiceRuntimePointers = {};
    let installed: Awaited<ReturnType<VoiceRuntimeResolver["readInstalledRuntime"]>> | undefined;
    let problem: Error | undefined;
    try {
      pointers = await this.readPointers();
      if (pointers.current) installed = await this.readInstalledRuntime(pointers.current);
    } catch (error) {
      if (voiceRuntimeErrorCode(error) !== "ENOENT") problem = error as Error;
    }

    const manifest = installed?.manifest;
    const installedPaths = manifest && manifest.runtimeProtocol === VOICE_RUNTIME_PROTOCOL && this.supportsMacOs(manifest)
      ? installed?.paths : undefined;
    const bundled = this.bundledPaths();
    let badOverride: string | undefined;
    for (const name of components) {
      const configured = this.env[overrideVariables[name]] || this.options.customPaths?.[name];
      if (configured) {
        const path = await this.customPath(name, configured);
        if (path) {
          paths[name] = path;
          sources[name] = "custom";
        } else {
          badOverride ??= `Configured voice runtime component is missing: ${name}`;
        }
      } else if (installedPaths) {
        paths[name] = installedPaths[name];
        sources[name] = "extension";
      } else if (bundled && await hasComponent(name, bundled[name])) {
        paths[name] = bundled[name];
        sources[name] = "bundled";
      }
    }

    const details = {
      ...base,
      supportsRollback: await this.canRollback(pointers),
      activeVersion: installedPaths ? manifest?.version : undefined,
      pendingVersion: pointers.pending,
    };
    result.uvLockSha256 = sources.livekitVoice === "extension" ? manifest?.uvLockSha256 : undefined;
    if (badOverride) result.status = { ...details, state: "error", message: badOverride };
    else if (manifest && manifest.runtimeProtocol !== VOICE_RUNTIME_PROTOCOL) {
      result.status = { ...details, state: "protocol-mismatch", protocolSupported: false, installedProtocol: manifest.runtimeProtocol };
    } else if (components.every((name) => paths[name])) {
      result.status = { ...details, state: "ready", source: Object.values(sources).includes("custom")
        ? "custom" : installedPaths ? "extension" : "bundled" };
    } else if (problem) result.status = { ...details, state: "error", message: problem.message };
    else if (manifest && !this.supportsMacOs(manifest)) result.status = { ...details, state: "unsupported-platform" };
    else result.status = { ...details, state: "not-installed" };
    return result;
  }
}
