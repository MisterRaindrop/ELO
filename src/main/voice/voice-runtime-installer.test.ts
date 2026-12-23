import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VOICE_RUNTIME_PROTOCOL, voiceRuntimeManifestSchema, type VoiceRuntimeManifest } from "../../shared/voice-runtime-manifest";
import {
  buildVoiceRuntimeMirrorEnv,
  extensionRuntimePaths,
  VoiceRuntimeResolver,
  voiceRuntimeOllamaModel,
  voiceRuntimeVersionId,
  type VoiceRuntimeMirrors,
} from "./runtime-resolver";
import { VoiceRuntimeInstaller, type VoiceRuntimeInstallerOptions } from "./voice-runtime-installer";

const exec = promisify(execFile);
const primary = "https://release.example/voice";
const mirror = "https://mirror.example/voice";
const lockContent = "version = 1\n";
const files = {
  "livekit-voice": ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "uv.lock", "livekit.local.yaml"],
  "qwen-voice": ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"],
};
const sha256 = (value: Buffer | string): string => createHash("sha256").update(value).digest("hex");

function ustarEntry(name: string, content: string, type = "0", executable = false): Buffer {
  const header = Buffer.alloc(512);
  const body = Buffer.from(content);
  header.write(name);
  header.write(executable ? "0000755" : "0000644", 100);
  header.write(body.length.toString(8).padStart(11, "0"), 124);
  header.fill(" ", 148, 156);
  header.write(type, 156);
  if (type === "2" || type === "1") header.write("../outside", 157);
  header.write("ustar\0" + "00", 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

function fixture(version = "1.0.0", extra: Buffer[] = [], binary = "test binary") {
  const bytes = gzipSync(Buffer.concat([
    ustarEntry("uv", binary, "0", true),
    ustarEntry("livekit-server", binary, "0", true),
    ...Object.entries(files).flatMap(([service, names]) => names.map((name) =>
      ustarEntry(`${service}/${name}`, name === "uv.lock" ? lockContent : name))),
    ...extra,
    Buffer.alloc(1024),
  ]));
  const manifest: VoiceRuntimeManifest = {
    version, runtimeProtocol: VOICE_RUNTIME_PROTOCOL, platform: "darwin", arch: "arm64",
    artifactFormat: "tar.gz", minMacOsVersion: "13.0",
    sha256: sha256(bytes), sizeBytes: bytes.length, uvLockSha256: sha256(lockContent),
    downloadUrls: { primary, mirrors: [mirror] },
  };
  return { bytes, manifest };
}

function respond(bytes: Buffer): Response {
  return new Response(Uint8Array.from(bytes));
}

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function put(path: string, data = "file", mode = 0o600): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data, { mode });
}

async function populate(paths: ReturnType<typeof extensionRuntimePaths>): Promise<void> {
  await put(paths.uv, "bundled uv", 0o700);
  await put(paths.livekitServer, "bundled LiveKit", 0o700);
  for (const file of files["livekit-voice"]) await put(join(paths.livekitVoice, file));
  for (const file of files["qwen-voice"]) await put(join(paths.qwenVoice, file));
}

describe.skipIf(process.platform === "win32")("external local voice runtime", () => {
  let folder: string;
  let resolver: VoiceRuntimeResolver;
  let resourcesPath: string;
  let original: ReturnType<typeof fixture>;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "moshi-voice-extension-"));
    resourcesPath = join(folder, "resources");
    resolver = new VoiceRuntimeResolver({ dataDirectory: folder, resourcesPath, env: {}, platform: "darwin", arch: "arm64", macOsVersion: "14.5" });
    original = fixture();
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  function installer(manifest = original.manifest, patch: Partial<VoiceRuntimeInstallerOptions> = {}) {
    return new VoiceRuntimeInstaller({
      resolver, manifest, lockRetryMs: 5,
      verifyCodeSignature: vi.fn(async () => undefined),
      healthCheck: vi.fn(async () => undefined),
      stopServices: vi.fn(async () => undefined),
      fetch: vi.fn(async () => respond(original.bytes)),
      ...patch,
    });
  }

  it("validates release pins and distinguishes support from installation", async () => {
    expect((await resolver.resolve()).status).toMatchObject({ state: "not-installed", protocolSupported: true, runtimeProtocol: 1 });
    expect(voiceRuntimeManifestSchema.parse({ ...original.manifest, sha256: original.manifest.sha256.toUpperCase() }).sha256)
      .toBe(original.manifest.sha256);
    for (const bad of [
      { version: "../escape" }, { sha256: "abc" }, { uvLockSha256: "abc" }, { sizeBytes: 0 }, { arch: "x64" },
      { minMacOsVersion: "latest" }, { downloadUrls: { primary, mirrors: [] } },
      { downloadUrls: { primary, mirrors: [primary] } }, { downloadUrls: { primary, mirrors: ["http://mirror.example"] } },
    ]) expect(voiceRuntimeManifestSchema.safeParse({ ...original.manifest, ...bad }).success).toBe(false);

    for (const host of [{ platform: "linux" as const, arch: "arm64" as const }, { platform: "darwin" as const, arch: "x64" as const }]) {
      const other = new VoiceRuntimeResolver({ dataDirectory: folder, resourcesPath, ...host });
      expect((await other.resolve()).status.state).toBe("unsupported-platform");
      await expect(installer(original.manifest, { resolver: other }).install()).rejects.toThrow(/Apple Silicon/u);
    }
    const tooNew = installer({ ...original.manifest, minMacOsVersion: "14.5.1" });
    await expect(tooNew.install()).rejects.toThrow(/14.5.1/u);
    expect((await tooNew.status()).state).toBe("unsupported-platform");
  });

  it("selects legacy resources, then the selected extension, then explicit paths per component", async () => {
    const bundled = resolver.bundledPaths()!;
    await populate(bundled);
    expect(await resolver.resolve()).toMatchObject({ paths: bundled, status: { state: "ready", source: "bundled" } });
    await installer().install();
    const external = extensionRuntimePaths(join(resolver.root, voiceRuntimeVersionId(original.manifest)));
    expect(await resolver.resolve()).toMatchObject({
      paths: external, status: { state: "ready", source: "extension" }, uvLockSha256: original.manifest.uvLockSha256,
    });
    const custom = extensionRuntimePaths(join(folder, "custom"));
    await populate(custom);
    const configured = new VoiceRuntimeResolver({
      dataDirectory: folder, resourcesPath, platform: "darwin", arch: "arm64", macOsVersion: "14.5",
      env: { MOSHI_UV_BINARY: "uv", PATH: dirname(custom.uv), MOSHI_QWEN_VOICE_DIR: custom.qwenVoice },
      customPaths: { uv: bundled.uv, livekitVoice: custom.livekitVoice },
    });
    expect(await configured.resolve()).toMatchObject({
      paths: { ...custom, livekitServer: external.livekitServer },
      sources: { uv: "custom", livekitServer: "extension", livekitVoice: "custom", qwenVoice: "custom" },
    });
    expect((await configured.resolve()).uvLockSha256).toBeUndefined();
  });

  it("reports an incompatible installation while permitting bundled path fallback", async () => {
    const incompatible = { ...original.manifest, runtimeProtocol: 2 };
    const service = installer(incompatible);
    await expect(service.install()).rejects.toThrow(/protocol 2/u);
    expect(await service.status()).toMatchObject({ state: "protocol-mismatch", installedProtocol: 2, protocolSupported: false });
    const id = voiceRuntimeVersionId(incompatible);
    const directory = join(resolver.root, id);
    await populate(extensionRuntimePaths(directory));
    await put(join(directory, "manifest.json"), JSON.stringify(incompatible));
    await put(resolver.pointerPath, JSON.stringify({ current: id }));
    const bundled = resolver.bundledPaths()!;
    await populate(bundled);
    expect(await resolver.resolve()).toMatchObject({
      paths: bundled, status: { state: "protocol-mismatch", runtimeProtocol: 1, installedProtocol: 2 },
    });
  });

  it("falls back to the mirrors if the primary fails or returns bytes with the wrong hash", async () => {
    const bad = Buffer.from(original.bytes);
    bad[0] ^= 1;
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(respond(bad)).mockResolvedValueOnce(respond(original.bytes));
    const verifyCodeSignature = vi.fn(async () => undefined);
    await expect(installer(original.manifest, { fetch, verifyCodeSignature }).install()).resolves.toBe("activated");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([primary, mirror]);
    expect(verifyCodeSignature).toHaveBeenCalledTimes(1);
  });

  it("can prefer the mirror and rejects a downgrade redirect before fetching it", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.redirect("http://mirror.example/unsafe"))
      .mockResolvedValueOnce(respond(original.bytes));
    await expect(installer(original.manifest, { fetch }).install({ preferMirror: true })).resolves.toBe("activated");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([mirror, primary]);
  });

  it("imports a local archive without network access through the same verification chain", async () => {
    const localPath = join(folder, "import.tar.gz");
    await writeFile(localPath, original.bytes);
    const fetch = vi.fn<typeof globalThis.fetch>();
    const verifyCodeSignature = vi.fn(async () => undefined);
    const healthCheck = vi.fn<NonNullable<VoiceRuntimeInstallerOptions["healthCheck"]>>(async () => undefined);
    await expect(installer(original.manifest, { fetch, verifyCodeSignature, healthCheck }).install({ localPath })).resolves.toBe("activated");
    expect(fetch).not.toHaveBeenCalled();
    expect(verifyCodeSignature).toHaveBeenCalledBefore(healthCheck);
    expect(healthCheck.mock.calls[0][0].localVoiceEnv.UV_PROJECT_ENVIRONMENT).toBe(resolver.venvPathForLockHash(original.manifest.uvLockSha256));
  });

  it("accepts a release-shaped archive produced by system tar", async () => {
    const source = join(folder, "release");
    await populate(extensionRuntimePaths(source));
    await writeFile(join(source, "livekit-voice", "uv.lock"), lockContent);
    const localPath = join(folder, "real.tar.gz");
    await exec("tar", ["--format", "ustar", "-czf", localPath, "-C", source, "."], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
    const bytes = await readFile(localPath);
    const manifest = { ...original.manifest, sha256: sha256(bytes), sizeBytes: bytes.length };
    await expect(installer(manifest).install({ localPath })).resolves.toBe("activated");
  });

  it("rejects short, oversized and corrupt packages before signature or health checks", async () => {
    const localPath = join(folder, "bad.tar.gz");
    const verifyCodeSignature = vi.fn(async () => undefined);
    const healthCheck = vi.fn(async () => undefined);
    const service = installer(original.manifest, { verifyCodeSignature, healthCheck });
    for (const bytes of [original.bytes.subarray(1), Buffer.concat([original.bytes, Buffer.from("extra")])]) {
      await writeFile(localPath, bytes);
      await expect(service.install({ localPath })).rejects.toThrow(/size mismatch/u);
    }
    const bad = Buffer.from(original.bytes);
    bad[0] ^= 1;
    await writeFile(localPath, bad);
    await expect(service.install({ localPath })).rejects.toThrow(/package SHA-256 mismatch/u);
    expect(verifyCodeSignature).not.toHaveBeenCalled();
    expect(healthCheck).not.toHaveBeenCalled();
    expect(await readdir(resolver.root)).toEqual([]);
  });

  it("fails closed on signature and uv.lock checks", async () => {
    const healthCheck = vi.fn(async () => undefined);
    const untrusted = installer(original.manifest, {
      verifyCodeSignature: async () => { throw new Error("Unexpected Team ID"); }, healthCheck,
    });
    await expect(untrusted.install()).rejects.toThrow("Unexpected Team ID");
    await expect(installer(original.manifest, { verifyCodeSignature: undefined, healthCheck }).install()).rejects.toThrow(/Team ID/u);
    await expect(installer({ ...original.manifest, uvLockSha256: "e".repeat(64) }, { healthCheck }).install())
      .rejects.toThrow(/uv.lock SHA-256 mismatch/u);
    expect(healthCheck).not.toHaveBeenCalled();
    expect(await readdir(resolver.root)).toEqual([]);
  });

  it.skipIf(process.platform !== "darwin")("rejects an unsigned binary through native codesign", async () => {
    const healthCheck = vi.fn(async () => undefined);
    await expect(installer(original.manifest, {
      verifyCodeSignature: undefined, expectedTeamId: "ABCDE12345", healthCheck,
    }).install()).rejects.toThrow(/codesign/u);
    expect(healthCheck).not.toHaveBeenCalled();
    expect(await resolver.readPointers()).toEqual({});
  });

  it.each([
    ["../outside", "0", "Unsafe path"],
    ["/absolute", "0", "Unsafe path"],
    ["livekit-voice/../outside", "0", "Unsafe path"],
    ["symlink", "2", "Unsafe file type"],
    ["hardlink", "1", "Unsafe file type"],
    ["path-override", "x", "Unsafe file type"],
  ])("rejects an unsafe archive member %s before signature checking", async (name, type, message) => {
    const invalid = fixture("1.0.1", [ustarEntry(name, "", type)]);
    const verifyCodeSignature = vi.fn(async () => undefined);
    await expect(installer(invalid.manifest, { fetch: async () => respond(invalid.bytes), verifyCodeSignature }).install()).rejects.toThrow(message);
    expect(verifyCodeSignature).not.toHaveBeenCalled();
    expect(await readdir(resolver.root)).toEqual([]);
  });

  it("serializes installers and allows a waiter to cancel without releasing the holder's lock", async () => {
    const entered = latch();
    const release = latch();
    const hold = installer(original.manifest, { healthCheck: async () => { entered.resolve(); await release.promise; } });
    const inProgress = hold.install();
    await entered.promise;
    expect((await hold.status()).state).toBe("installing");
    const fetch = vi.fn(async () => respond(original.bytes));
    const pending = installer(original.manifest, { fetch });
    const controller = new AbortController();
    const waiting = pending.install({ signal: controller.signal });
    const rejected = expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(installer(original.manifest, { lockStaleMs: 0, lockWaitMs: 15 }).install()).rejects.toThrow(/lock is busy/u);
    controller.abort();
    await rejected;
    expect(fetch).not.toHaveBeenCalled();
    expect(await resolver.readPointers()).toEqual({});
    release.resolve();
    await expect(inProgress).resolves.toBe("activated");
    await expect(pending.install()).resolves.toBe("unchanged");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("takes over an expired dead owner's lock and clears partial staging", async () => {
    const stale = join(resolver.root, ".install-lock", "lease-2147483647-dead");
    await put(stale);
    await utimes(stale, new Date(0), new Date(0));
    await put(join(resolver.root, ".staging-aabbcc", "partial"));
    await expect(installer(original.manifest, { lockStaleMs: 10 }).install()).resolves.toBe("activated");
    expect((await readdir(resolver.root)).sort()).toEqual([voiceRuntimeVersionId(original.manifest), "current.json"].sort());
  });

  it("cancels a streaming download, cleans staging and can retry", async () => {
    const downloading = latch();
    const cancellation = new AbortController();
    const cancel = vi.fn();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        pull() { downloading.resolve(); },
        cancel,
      }, { highWaterMark: 0 })))
      .mockResolvedValueOnce(respond(original.bytes));
    const service = installer(original.manifest, { fetch });
    const attempt = service.install({ signal: cancellation.signal });
    const rejected = expect(attempt).rejects.toMatchObject({ name: "AbortError" });
    await downloading.promise;
    cancellation.abort();
    await rejected;
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await readdir(resolver.root)).toEqual([]);
    await expect(service.install()).resolves.toBe("activated");
  });

  it("keeps the previous healthy version through failed health checks and atomically rolls back", async () => {
    const first = voiceRuntimeVersionId(original.manifest);
    await installer().install();
    const next = fixture("1.1.0", [], "next");
    const second = voiceRuntimeVersionId(next.manifest);
    const fetch = async () => respond(next.bytes);
    await expect(installer(next.manifest, { fetch, healthCheck: async () => { throw new Error("Unhealthy"); } }).install())
      .rejects.toThrow("Unhealthy");
    expect(await resolver.readPointers()).toEqual({ current: first });
    expect(await readdir(resolver.root)).not.toContain(second);

    const entered = latch();
    const release = latch();
    const upgrade = installer(next.manifest, { fetch, healthCheck: async () => { entered.resolve(); await release.promise; } });
    const installing = upgrade.install();
    await entered.promise;
    expect(await resolver.readPointers()).toEqual({ current: first });
    release.resolve();
    await expect(installing).resolves.toBe("activated");
    expect(await resolver.readPointers()).toEqual({ current: second, previous: first });
    expect(await upgrade.status()).toMatchObject({ state: "ready", supportsRollback: true });
    await expect(upgrade.rollback()).resolves.toBe("activated");
    expect(await resolver.readPointers()).toEqual({ current: first, previous: second });

    await populate(resolver.bundledPaths()!);
    await expect(upgrade.useBundledRuntime()).resolves.toBe("activated");
    expect(await resolver.readPointers()).toEqual({ previous: first });
    expect((await upgrade.status())).toMatchObject({ source: "bundled", supportsRollback: true });
  });

  it("persists deferral across instances and switches once the call ends", async () => {
    await installer().install();
    let active = true;
    const next = fixture("1.1.0");
    const second = voiceRuntimeVersionId(next.manifest);
    const first = voiceRuntimeVersionId(original.manifest);
    const stopServices = vi.fn(async () => undefined);
    const options = { fetch: async () => respond(next.bytes), isCallActive: () => active, stopServices };
    await expect(installer(next.manifest, options).install()).resolves.toBe("deferred");
    expect(await resolver.readPointers()).toEqual({ current: first, pending: second });
    const restarted = installer(next.manifest, options);
    await expect(restarted.applyPendingSwitch()).resolves.toBe("deferred");
    expect(stopServices).not.toHaveBeenCalled();
    active = false;
    await expect(restarted.applyPendingSwitch()).resolves.toBe("activated");
    expect(stopServices).toHaveBeenCalledOnce();
    expect(await resolver.readPointers()).toEqual({ current: second, previous: first });
    await expect(restarted.applyPendingSwitch()).resolves.toBe("unchanged");
  });

  it("keeps the current pointer if installation is cancelled during service shutdown", async () => {
    await installer().install();
    const controller = new AbortController();
    const next = fixture("1.1.0");
    const stopServices = vi.fn(async () => { controller.abort(); });
    await expect(installer(next.manifest, { fetch: async () => respond(next.bytes), stopServices })
      .install({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    expect(await resolver.readPointers()).toEqual({ current: voiceRuntimeVersionId(original.manifest) });
  });

  it("uninstalls runtime files after stopping services and clears the two model caches separately", async () => {
    await installer().install();
    const { localVoiceStack, qwenVoice } = resolver.dataRoots;
    const models = [join(localVoiceStack, "hf-cache", "whisper"), join(localVoiceStack, "ollama-models", "model"),
      join(qwenVoice, "hf-cache", "qwen")];
    const runtimes = [join(localVoiceStack, ".venv", "python"), join(qwenVoice, "service", "worker.py"),
      join(resolver.venvPathForLockHash(original.manifest.uvLockSha256), "bin", "python")];
    const settings = [join(localVoiceStack, "config.json"), join(qwenVoice, "access-token")];
    await Promise.all([...models, ...runtimes, ...settings].map((path) => put(path)));
    let stopped = false;
    const service = installer(original.manifest, {
      stopServices: async () => {
        if (!stopped) expect((await readFile(runtimes[2], "utf8"))).toBe("file");
        expect((await readFile(models[2], "utf8"))).toBe("file");
        stopped = true;
      },
    });
    await service.uninstallRuntime();
    expect(stopped).toBe(true);
    for (const path of runtimes) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    for (const path of [...models, ...settings]) await expect(readFile(path, "utf8")).resolves.toBe("file");
    expect(await resolver.readPointers()).toEqual({});
    await service.clearModelCaches();
    for (const path of models) await expect(readFile(path)).rejects.toMatchObject({ code: "ENOENT" });
    for (const path of settings) await expect(readFile(path, "utf8")).resolves.toBe("file");
  });

  it("keeps the runtime during cache-only cleanup and never follows cache symlinks", async () => {
    await installer().install();
    const outside = join(folder, "outside");
    await put(join(outside, "model"));
    await mkdir(resolver.dataRoots.qwenVoice);
    await symlink(outside, join(resolver.dataRoots.qwenVoice, "hf-cache"), "dir");
    await installer().clearModelCaches();
    await expect(readFile(join(outside, "model"), "utf8")).resolves.toBe("file");
    expect((await resolver.resolve()).status).toMatchObject({ state: "ready", source: "extension" });
  });

  it("leaves both runtime and model files intact if managed processes cannot stop", async () => {
    await installer().install();
    const path = join(resolver.dataRoots.qwenVoice, "hf-cache", "model");
    await put(path);
    const service = installer(original.manifest, {
      stopServices: async () => { throw new Error("Managed process still running"); },
    });
    await expect(service.uninstallRuntime()).rejects.toThrow("Managed process still running");
    await expect(service.clearModelCaches()).rejects.toThrow("Managed process still running");
    await expect(readFile(path, "utf8")).resolves.toBe("file");
    expect(await resolver.readPointers()).toEqual({ current: voiceRuntimeVersionId(original.manifest) });
  });

  it("isolates venvs by full lock hash and reuses each service's original model cache through mirror env", () => {
    const mirrors: VoiceRuntimeMirrors = {
      pythonInstallMirror: "https://mirror.example/python",
      indexUrl: "https://mirror.example/simple",
      huggingFaceEndpoint: "https://mirror.example/hf",
      ollamaHost: "127.0.0.1:11435",
      ollamaMirror: "registry.example/voice",
    };
    const env = buildVoiceRuntimeMirrorEnv(mirrors, { HF_ENDPOINT: "https://custom.example", NO_PROXY: "work.example" });
    expect(env).toMatchObject({
      UV_PYTHON_INSTALL_MIRROR: mirrors.pythonInstallMirror, UV_INDEX_URL: mirrors.indexUrl,
      HF_ENDPOINT: "https://custom.example", OLLAMA_HOST: mirrors.ollamaHost, OLLAMA_MIRROR: mirrors.ollamaMirror,
    });
    expect(voiceRuntimeOllamaModel("qwen3:8b", env)).toBe("registry.example/voice/qwen3:8b");
    const { localVoiceStack, qwenVoice } = resolver.dataRoots;
    const hash = original.manifest.uvLockSha256;
    expect(resolver.environmentForRuntime("localVoiceStack", hash, mirrors)).toMatchObject({
      HF_HOME: join(localVoiceStack, "hf-cache"), HF_ENDPOINT: mirrors.huggingFaceEndpoint,
      OLLAMA_MODELS: join(localVoiceStack, "ollama-models"), NO_PROXY: "127.0.0.1,localhost,::1",
    });
    expect(resolver.environmentForRuntime("qwenVoice", hash, mirrors).HF_HOME).toBe(join(qwenVoice, "hf-cache"));
    expect(resolver.venvPathForLockHash(hash)).not.toBe(resolver.venvPathForLockHash(hash, "qwenVoice"));
    expect(resolver.venvPathForLockHash(hash)).not.toBe(resolver.venvPathForLockHash(sha256("another lock")));
    expect(() => resolver.venvPathForLockHash("../escape")).toThrow();
  });
});
