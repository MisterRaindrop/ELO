import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import {
  VOICE_RUNTIME_PROTOCOL,
  voiceRuntimeManifestSchema,
  voiceRuntimeVersionIdSchema,
  type VoiceRuntimeInstallStatus,
  type VoiceRuntimeManifest,
} from "../../shared/voice-runtime-manifest";
import {
  assertVoiceRuntimeLayout,
  extensionRuntimePaths,
  voiceRuntimeErrorCode,
  voiceRuntimeVersionId,
  type VoiceRuntimeMirrors,
  type VoiceRuntimePaths,
  type VoiceRuntimePointers,
  type VoiceRuntimeResolver,
} from "./runtime-resolver";

const run = promisify(execFile);
const leaseName = /^lease-([1-9][0-9]*)-[a-f0-9-]+$/u;
const stagingName = /^\.staging-[a-z0-9]{6}$/iu;
const tarBlock = 512;
const nativeTimeout = 60_000;

interface RuntimeCheckContext {
  manifest: VoiceRuntimeManifest;
  directory: string;
  paths: VoiceRuntimePaths;
  signal?: AbortSignal;
}

export interface VoiceRuntimeHealthContext extends RuntimeCheckContext {
  localVoiceEnv: NodeJS.ProcessEnv;
  qwenVoiceEnv: NodeJS.ProcessEnv;
}

export interface VoiceRuntimeInstallerOptions {
  resolver: VoiceRuntimeResolver;
  /** The release manifest embedded in the signed App. */
  manifest: VoiceRuntimeManifest;
  /** The App's Developer ID Team ID, supplied by the trusted caller. */
  expectedTeamId?: string;
  verifyCodeSignature?: (context: RuntimeCheckContext) => Promise<void>;
  healthCheck?: (context: VoiceRuntimeHealthContext) => Promise<void>;
  stopServices: () => Promise<void>;
  isCallActive?: () => boolean;
  deferSwitchWhileActive?: boolean;
  mirrors?: VoiceRuntimeMirrors;
  fetch?: typeof fetch;
  lockStaleMs?: number;
  lockWaitMs?: number;
  lockRetryMs?: number;
}

export interface VoiceRuntimeInstallRequest {
  localPath?: string;
  preferMirror?: boolean;
  signal?: AbortSignal;
}

export type VoiceRuntimeSwitchResult = "activated" | "deferred" | "unchanged";

class RuntimeProtocolError extends Error {
  constructor(readonly installedProtocol: number) {
    super(`Voice runtime protocol ${installedProtocol} is incompatible with App protocol ${VOICE_RUNTIME_PROTOCOL}`);
  }
}

class UnsupportedRuntimeError extends Error {}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function assertDirectory(path: string): Promise<void> {
  if (!(await lstat(path)).isDirectory()) throw new Error(`Expected a real directory: ${path}`);
}

function assertSafeMode(mode: number): void {
  if (mode & 0o7000) throw new Error("Unsafe mode in voice runtime package");
}

/** Validate mounted DMGs before copying. Also flush the staged tree before publishing it. */
async function inspectTree(directory: string, signal?: AbortSignal, flush = false): Promise<void> {
  for (const child of await readdir(directory)) {
    signal?.throwIfAborted();
    const path = join(directory, child);
    const info = await lstat(path);
    assertSafeMode(info.mode);
    if (info.isDirectory()) {
      await inspectTree(path, signal, flush);
    } else if (!info.isFile() || info.nlink !== 1) {
      throw new Error(`Unsafe file type or link in voice runtime package: ${child}`);
    } else if (flush) {
      await syncPath(path);
    }
  }
  if (flush) await syncPath(directory);
}

/** Read one bounded slice at a time, including when a tar record spans gzip chunks. */
class TarReader {
  private buffer: Buffer = Buffer.alloc(0);
  private readonly chunks: AsyncIterator<Buffer>;

  constructor(source: AsyncIterable<Buffer>) {
    this.chunks = source[Symbol.asyncIterator]();
  }

  async read(size: number, allowEnd = false): Promise<Buffer | undefined> {
    const parts: Buffer[] = [];
    while (size > 0) {
      if (!this.buffer.length) {
        const next = await this.chunks.next();
        if (next.done) {
          if (allowEnd && !parts.length) return undefined;
          throw new Error("Truncated voice runtime tar archive");
        }
        this.buffer = next.value;
      }
      const length = Math.min(size, this.buffer.length);
      parts.push(this.buffer.subarray(0, length));
      this.buffer = this.buffer.subarray(length);
      size -= length;
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  }
}

function tarString(field: Buffer): string {
  const end = field.indexOf(0);
  return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? field : field.subarray(0, end));
}

function tarNumber(field: Buffer): number {
  const digits = tarString(field).trim();
  if (!/^[0-7]+$/u.test(digits)) throw new Error("Invalid voice runtime tar header");
  const value = Number.parseInt(digits, 8);
  if (!Number.isSafeInteger(value)) throw new Error("Invalid voice runtime tar number");
  return value;
}

function tarEntryPath(name: string, isDirectory: boolean): string[] {
  const parts = name.replace(/^(?:\.\/)+/u, "").replace(/\/$/u, "").split("/");
  if (isDirectory && (!parts[0] || parts[0] === ".") && parts.length === 1 && /^\.(?:\/)?$/u.test(name)) {
    return [];
  }
  if (/[\\:\x00-\x1f\x7f]/u.test(name) || parts.some((part) => !part || part === "." || part === "..")) {
    throw new Error(`Unsafe path in voice runtime tar archive: ${JSON.stringify(name)}`);
  }
  return parts;
}

/** Release tarballs use USTAR with regular files and directories. Links and path extensions are rejected. */
async function extractTar(archive: string, destination: string, signal?: AbortSignal): Promise<void> {
  await pipeline(createReadStream(archive), createGunzip(), async (source) => {
    const reader = new TarReader(source);
    let trailingBlocks = 0;
    for (let header = await reader.read(tarBlock, true); header; header = await reader.read(tarBlock, true)) {
      signal?.throwIfAborted();
      if (header.every((byte) => byte === 0)) {
        trailingBlocks++;
        continue;
      }
      if (trailingBlocks || tarString(header.subarray(257, 263)).trimEnd() !== "ustar") {
        throw new Error("Expected a USTAR voice runtime archive");
      }
      const expected = tarNumber(header.subarray(148, 156));
      const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
      if (checksum !== expected) throw new Error("Invalid voice runtime tar header checksum");
      const type = header[156];
      const directory = type === 53;
      if (!directory && type !== 0 && type !== 48) throw new Error("Unsafe file type or link in voice runtime tar archive");
      const prefix = tarString(header.subarray(345, 500));
      const name = tarString(header.subarray(0, 100));
      const parts = tarEntryPath(prefix ? `${prefix}/${name}` : name, directory);
      const path = join(destination, ...parts);
      const mode = tarNumber(header.subarray(100, 108));
      const size = tarNumber(header.subarray(124, 136));
      assertSafeMode(mode);
      if (directory) {
        if (size !== 0) throw new Error("Invalid directory record in voice runtime tar archive");
        await mkdir(path, { recursive: true, mode: 0o700 });
        continue;
      }
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const file = await open(path, "wx", mode & 0o100 ? 0o700 : 0o600);
      try {
        for (let remaining = size; remaining > 0;) {
          signal?.throwIfAborted();
          const chunk = (await reader.read(Math.min(remaining, 64 * 1024)))!;
          await file.writeFile(chunk);
          remaining -= chunk.length;
        }
      } finally {
        await file.close();
      }
      await reader.read((tarBlock - size % tarBlock) % tarBlock);
    }
    if (trailingBlocks < 2) throw new Error("Missing end of voice runtime tar archive");
  }, { signal });
}

async function extractDmg(archive: string, destination: string, signal?: AbortSignal): Promise<void> {
  const mount = await mkdtemp(join(tmpdir(), "moshi-voice-dmg-"));
  let attached = false;
  try {
    signal?.throwIfAborted();
    // Wait for attach to finish so cancellation always has a known mount to detach.
    await run("/usr/bin/hdiutil", ["attach", "-readonly", "-nobrowse", "-noautoopen", "-mountpoint", mount, archive], { timeout: nativeTimeout });
    attached = true;
    await inspectTree(mount, signal);
    signal?.throwIfAborted();
    await run("/usr/bin/ditto", [mount, destination], { timeout: nativeTimeout, signal });
  } finally {
    if (attached) {
      await run("/usr/bin/hdiutil", ["detach", mount], { timeout: nativeTimeout })
        .catch(() => run("/usr/bin/hdiutil", ["detach", "-force", mount], { timeout: nativeTimeout }));
    }
    // A failed attach may still have mounted something. Never remove its contents.
    await rmdir(mount).catch((error: unknown) => {
      if (voiceRuntimeErrorCode(error) !== "ENOENT") throw error;
    });
  }
}

async function verifyCodeSignature(context: RuntimeCheckContext, teamId: string | undefined): Promise<void> {
  if (!teamId || !/^[A-Z0-9]{10}$/u.test(teamId)) throw new Error("Missing or invalid expected voice runtime Team ID");
  const requirement = `anchor apple generic and certificate leaf[subject.OU] = "${teamId}"`;
  for (const binary of [context.paths.uv, context.paths.livekitServer]) {
    await run("/usr/bin/codesign", ["--verify", "--strict", "-R", requirement, binary],
      { timeout: nativeTimeout, signal: context.signal });
  }
}

async function checkHealth(context: VoiceRuntimeHealthContext): Promise<void> {
  for (const binary of [context.paths.uv, context.paths.livekitServer]) {
    await run(binary, ["--version"], { timeout: 15_000, signal: context.signal });
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return voiceRuntimeErrorCode(error) !== "ESRCH";
  }
}

export class VoiceRuntimeInstaller {
  private readonly manifest: VoiceRuntimeManifest;
  private readonly resolver: VoiceRuntimeResolver;
  private readonly lockPath: string;
  private busy = 0;
  private lastError?: Error;

  constructor(private readonly options: VoiceRuntimeInstallerOptions) {
    this.manifest = voiceRuntimeManifestSchema.parse(options.manifest);
    this.resolver = options.resolver;
    this.lockPath = join(this.resolver.root, ".install-lock");
  }

  async status(): Promise<VoiceRuntimeInstallStatus> {
    const { status } = await this.resolver.resolve();
    if (status.state === "unsupported-platform") return status;
    if (this.busy) return { ...status, state: "installing", protocolSupported: true };
    // A failed upgrade leaves an already usable runtime available.
    if (status.state !== "not-installed") return status;
    if (!this.resolver.supportsMacOs(this.manifest)) return { ...status, state: "unsupported-platform" };
    if (!this.lastError) return status;
    if (this.lastError instanceof RuntimeProtocolError) {
      return { ...status, state: "protocol-mismatch", protocolSupported: false, installedProtocol: this.lastError.installedProtocol };
    }
    return { ...status, state: "error", message: this.lastError.message };
  }

  async install(request: VoiceRuntimeInstallRequest = {}): Promise<VoiceRuntimeSwitchResult> {
    const { signal } = request;
    this.busy++;
    try {
      this.assertCompatible(this.manifest);
      const result = await this.withLock(signal, async (work) => {
        const pointers = await this.resolver.readPointers();
        const id = voiceRuntimeVersionId(this.manifest);
        const final = join(this.resolver.root, id);
        const existing = await lstat(final).catch((error: unknown) => {
          if (voiceRuntimeErrorCode(error) !== "ENOENT") throw error;
          return undefined;
        });
        if (!existing || request.localPath !== undefined) {
          await this.stageRuntime(work, request);
        }
        if (existing) {
          const installed = await this.resolver.readInstalled(id);
          if (installed.sha256 !== this.manifest.sha256 || installed.uvLockSha256 !== this.manifest.uvLockSha256 ||
              installed.runtimeProtocol !== this.manifest.runtimeProtocol ||
              installed.minMacOsVersion !== this.manifest.minMacOsVersion) {
            throw new Error("Voice runtime immutable version identity collision");
          }
        } else {
          signal?.throwIfAborted();
          await rename(join(work, "payload"), final);
          await syncPath(this.resolver.root);
        }
        if (pointers.current === id) return "unchanged";
        return this.requestSwitch(pointers, id, work, signal);
      });
      this.lastError = undefined;
      return result;
    } catch (error) {
      if (!signal?.aborted) this.lastError = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      this.busy--;
    }
  }

  async applyPendingSwitch(signal?: AbortSignal): Promise<VoiceRuntimeSwitchResult> {
    return this.withLock(signal, async (work) => {
      const pointers = await this.resolver.readPointers();
      if (pointers.pending === undefined) return "unchanged";
      await this.assertSwitchTarget(pointers.pending);
      return this.requestSwitch(pointers, pointers.pending, work, signal);
    });
  }

  async rollback(signal?: AbortSignal): Promise<VoiceRuntimeSwitchResult> {
    return this.withLock(signal, async (work) => {
      const pointers = await this.resolver.readPointers();
      if (!pointers.previous || pointers.previous === pointers.current) throw new Error("No previous voice runtime to roll back to");
      await this.assertSwitchTarget(pointers.previous);
      return this.requestSwitch(pointers, pointers.previous, work, signal);
    });
  }

  async useBundledRuntime(signal?: AbortSignal): Promise<VoiceRuntimeSwitchResult> {
    return this.withLock(signal, async (work) => {
      const pointers = await this.resolver.readPointers();
      await this.assertSwitchTarget(null);
      return this.requestSwitch(pointers, null, work, signal);
    });
  }

  /** Stop managed processes before deleting binaries and venvs. Model caches and profile settings are kept. */
  async uninstallRuntime(signal?: AbortSignal): Promise<void> {
    await this.withLock(signal, async (work) => {
      await this.options.stopServices();
      signal?.throwIfAborted();
      // Withdraw the pointer before deleting anything a resolver might otherwise select.
      await this.writePointers({}, work, signal);
      for (const entry of await readdir(this.resolver.root)) {
        if (entry === ".venvs" || voiceRuntimeVersionIdSchema.safeParse(entry).success) {
          await rm(join(this.resolver.root, entry), { force: true, recursive: true });
        }
      }
      await this.removeFromDataRoot(this.resolver.dataRoots.localVoiceStack,
        [".venv", "agent", "python", "uv-cache", "recognition.json", "ollama", "ollama.json", "ollama-darwin.tgz"]);
      await this.removeFromDataRoot(this.resolver.dataRoots.qwenVoice,
        [".venv", "service", "python", "uv-cache", "installed.json"]);
    });
    this.lastError = undefined;
  }

  /** Separately requested model deletion, scoped to this profile's two legacy roots. */
  async clearModelCaches(signal?: AbortSignal): Promise<void> {
    await this.withLock(signal, async () => {
      await this.options.stopServices();
      signal?.throwIfAborted();
      await this.removeFromDataRoot(this.resolver.dataRoots.localVoiceStack, ["hf-cache", "ollama-models", "whisper.json"]);
      await this.removeFromDataRoot(this.resolver.dataRoots.qwenVoice, ["hf-cache"]);
    });
  }

  private async removeFromDataRoot(root: string, entries: string[]): Promise<void> {
    const info = await lstat(root).catch((error: unknown) => {
      if (voiceRuntimeErrorCode(error) !== "ENOENT") throw error;
      return undefined;
    });
    if (!info) return;
    if (!info.isDirectory()) throw new Error(`Expected a real voice data directory: ${root}`);
    for (const entry of entries) await rm(join(root, entry), { recursive: true, force: true });
  }

  private assertCompatible(manifest: VoiceRuntimeManifest): void {
    if (!this.resolver.supportsMacOs(manifest)) {
      throw new UnsupportedRuntimeError(`Voice runtime requires Apple Silicon and macOS ${manifest.minMacOsVersion} or later`);
    }
    if (manifest.runtimeProtocol !== VOICE_RUNTIME_PROTOCOL) throw new RuntimeProtocolError(manifest.runtimeProtocol);
  }

  private async assertSwitchTarget(target: string | null): Promise<void> {
    if (target !== null) {
      this.assertCompatible(await this.resolver.readInstalled(target));
      return;
    }
    const bundled = this.resolver.bundledPaths();
    if (!bundled) throw new Error("No bundled voice runtime");
    await assertVoiceRuntimeLayout(bundled);
  }

  private async requestSwitch(
    pointers: VoiceRuntimePointers,
    target: string | null,
    work: string,
    signal?: AbortSignal,
  ): Promise<VoiceRuntimeSwitchResult> {
    const current = target ?? undefined;
    if (pointers.current === current) {
      if (pointers.pending !== undefined) await this.writePointers({ ...pointers, pending: undefined }, work, signal);
      return "unchanged";
    }
    if (this.shouldDefer()) {
      if (pointers.pending !== target) await this.writePointers({ ...pointers, pending: target }, work, signal);
      return "deferred";
    }
    // Keep the previous healthy version even when the current App cannot speak its protocol.
    const old = pointers.current && await this.resolver.readInstalled(pointers.current).catch(() => undefined);
    const previous = old ? pointers.current : pointers.previous === current ? undefined : pointers.previous;
    if (this.shouldDefer()) {
      await this.writePointers({ ...pointers, pending: target }, work, signal);
      return "deferred";
    }
    signal?.throwIfAborted();
    await this.options.stopServices();
    if (!await this.writePointers({ current, previous }, work, signal, () => !this.shouldDefer())) {
      await this.writePointers({ ...pointers, pending: target }, work, signal);
      return "deferred";
    }
    return "activated";
  }

  private shouldDefer(): boolean {
    return this.options.deferSwitchWhileActive !== false && this.options.isCallActive?.() === true;
  }

  private async writePointers(
    pointers: VoiceRuntimePointers,
    work: string,
    signal?: AbortSignal,
    canCommit?: () => boolean,
  ): Promise<boolean> {
    const next = join(work, "current.json");
    await writeFile(next, JSON.stringify(pointers), { flag: "wx", mode: 0o600 });
    await syncPath(next);
    signal?.throwIfAborted();
    if (canCommit && !canCommit()) {
      await rm(next);
      return false;
    }
    renameSync(next, this.resolver.pointerPath);
    await syncPath(this.resolver.root);
    return true;
  }

  private async stageRuntime(work: string, request: VoiceRuntimeInstallRequest): Promise<void> {
    const { signal } = request;
    const archive = join(work, `artifact.${this.manifest.artifactFormat}`);
    const directory = join(work, "payload");
    await this.acquireArtifact(archive, request);
    await mkdir(directory, { mode: 0o700 });
    if (this.manifest.artifactFormat === "dmg") await extractDmg(archive, directory, signal);
    else await extractTar(archive, directory, signal);
    const paths = extensionRuntimePaths(directory);
    const context: RuntimeCheckContext = { manifest: this.manifest, paths, directory, signal };
    await assertVoiceRuntimeLayout(paths);
    await (this.options.verifyCodeSignature
      ? this.options.verifyCodeSignature(context)
      : verifyCodeSignature(context, this.options.expectedTeamId));
    const lock = createHash("sha256");
    for await (const chunk of createReadStream(join(paths.livekitVoice, "uv.lock"), { signal })) lock.update(chunk);
    if (lock.digest("hex") !== this.manifest.uvLockSha256) throw new Error("Voice runtime uv.lock SHA-256 mismatch");
    const health = this.options.healthCheck ?? checkHealth;
    signal?.throwIfAborted();
    await health({
      ...context,
      localVoiceEnv: this.resolver.environmentForRuntime("localVoiceStack", this.manifest.uvLockSha256, this.options.mirrors),
      qwenVoiceEnv: this.resolver.environmentForRuntime("qwenVoice", this.manifest.uvLockSha256, this.options.mirrors),
    });
    await writeFile(join(directory, "manifest.json"), JSON.stringify(this.manifest), { flag: "wx", mode: 0o600 });
    await inspectTree(directory, signal, true);
  }

  private async acquireArtifact(destination: string, request: VoiceRuntimeInstallRequest): Promise<void> {
    const { localPath, preferMirror, signal } = request;
    if (localPath !== undefined) {
      const input = await open(localPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        if (!(await input.stat()).isFile()) throw new Error("Local voice runtime package must be a regular file");
        await this.copyAndVerify(input.createReadStream({ autoClose: false }), destination, signal);
      } finally {
        await input.close();
      }
      return;
    }
    const { primary, mirrors } = this.manifest.downloadUrls;
    const urls = new Set(preferMirror ? [...mirrors, primary] : [primary, ...mirrors]);
    const errors: unknown[] = [];
    for (const url of urls) {
      signal?.throwIfAborted();
      const deadline = AbortSignal.timeout(10 * 60_000);
      const downloadSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
      try {
        const body = await this.download(url, downloadSignal);
        await this.copyAndVerify(body, destination, downloadSignal);
        return;
      } catch (error) {
        signal?.throwIfAborted();
        errors.push(error);
        await rm(destination, { force: true });
      }
    }
    throw new AggregateError(errors, `Voice runtime download failed: ${errors.map((error) => (error as Error).message).join("; ")}`);
  }

  private async download(url: string, signal: AbortSignal): Promise<Readable> {
    const fetch = this.options.fetch ?? globalThis.fetch;
    for (let redirects = 0; redirects <= 5; redirects++) {
      const response = await fetch(url, { signal, redirect: "manual" });
      if (response.ok && response.body) return Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      await response.body?.cancel();
      if (![301, 302, 303, 307, 308].includes(response.status)) throw new Error(`HTTP ${response.status}`);
      const location = response.headers.get("location");
      if (!location) throw new Error("Missing voice runtime download redirect location");
      const target = new URL(location, url);
      if (target.protocol !== "https:" || target.username || target.password) throw new Error("Unsafe voice runtime download redirect");
      url = target.href;
    }
    throw new Error("Too many voice runtime download redirects");
  }

  private async copyAndVerify(source: Readable, destination: string, signal?: AbortSignal): Promise<void> {
    const hash = createHash("sha256");
    const expected = this.manifest.sizeBytes;
    let bytes = 0;
    const verifier = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        if (bytes > expected) return callback(new Error("Voice runtime package size mismatch"));
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    await pipeline(source, verifier, createWriteStream(destination, { flags: "wx", mode: 0o600 }), { signal });
    if (bytes !== expected) throw new Error("Voice runtime package size mismatch");
    if (hash.digest("hex") !== this.manifest.sha256) throw new Error("Voice runtime package SHA-256 mismatch");
  }

  /**
   * Publish a pre-populated lock directory by rename. A contender cannot replace a
   * non-empty directory. Expiry reclaims locks left by dead owners, so a suspended
   * process cannot wake up and publish over the process that took its lock.
   */
  private async withLock<T>(signal: AbortSignal | undefined, action: (work: string) => Promise<T>): Promise<T> {
    signal?.throwIfAborted();
    if (!this.resolver.platformSupported) throw new UnsupportedRuntimeError("Voice runtime requires an Apple Silicon Mac");
    const root = this.resolver.root;
    await mkdir(dirname(root), { recursive: true, mode: 0o700 });
    await assertDirectory(dirname(root));
    await mkdir(root, { recursive: true, mode: 0o700 });
    await assertDirectory(root);
    const token = `lease-${process.pid}-${randomUUID()}`;
    const claim = join(root, `.${token}`);
    const deadline = Date.now() + (this.options.lockWaitMs ?? 5 * 60_000);
    let work: string | undefined;
    let acquired = false;
    try {
      mkdirSync(claim, { mode: 0o700 });
      writeFileSync(join(claim, token), "", { flag: "wx", mode: 0o600 });
      for (;;) {
        signal?.throwIfAborted();
        try {
          renameSync(claim, this.lockPath);
          acquired = true;
          break;
        } catch (error) {
          if (!["EEXIST", "ENOTEMPTY"].includes(voiceRuntimeErrorCode(error) ?? "")) throw error;
        }
        if (this.reapExpiredLock()) continue;
        if (Date.now() >= deadline) throw new Error("Voice runtime install lock is busy");
        await sleep(this.options.lockRetryMs ?? 100, undefined, { signal });
      }
      for (const entry of await readdir(root)) {
        if (stagingName.test(entry)) await rm(join(root, entry), { force: true, recursive: true });
      }
      signal?.throwIfAborted();
      work = await mkdtemp(join(root, ".staging-"));
      return await action(work);
    } finally {
      try {
        if (work) await rm(work, { force: true, recursive: true });
      } finally {
        if (acquired) this.releaseLock(token);
        else await rm(claim, { force: true, recursive: true });
      }
    }
  }

  private reapExpiredLock(): boolean {
    try {
      const tokens = readdirSync(this.lockPath);
      if (!tokens.length) return true; // The next atomic rename can replace an empty lock.
      if (tokens.length !== 1) throw new Error("Invalid voice runtime install lock");
      const token = tokens[0];
      const owner = leaseName.exec(token);
      if (!owner) throw new Error("Invalid voice runtime install lock owner");
      const age = Date.now() - statSync(join(this.lockPath, token)).mtimeMs;
      if (age < (this.options.lockStaleMs ?? 30_000) || processIsAlive(Number(owner[1]))) return false;
      this.releaseLock(token);
      return true;
    } catch (error) {
      if (voiceRuntimeErrorCode(error) === "ENOENT") return true;
      throw error;
    }
  }

  private releaseLock(token: string): void {
    try {
      unlinkSync(join(this.lockPath, token));
    } catch (error) {
      if (voiceRuntimeErrorCode(error) === "ENOENT") return;
      throw error;
    }
    try {
      rmdirSync(this.lockPath);
    } catch (error) {
      // A waiter may already have published its own non-empty lock.
      if (!["ENOENT", "EEXIST", "ENOTEMPTY"].includes(voiceRuntimeErrorCode(error) ?? "")) throw error;
    }
  }
}
