import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VoiceRuntimeManifest } from "../../shared/voice-runtime-manifest";
import { VoiceRuntimeResolver, voiceRuntimeVersionId } from "./runtime-resolver";

const primary = "https://release.example/runtime.tar.gz";
const mirror = "https://mirror.example/runtime.tar.gz";
const lock = "version = 1\n";
const hash = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

function entry(name: string, content: string, type = "0", executable = false): Buffer {
  const header = Buffer.alloc(512);
  const body = Buffer.from(content);
  header.write(name);
  header.write(executable ? "0000755" : "0000644", 100);
  header.write(body.length.toString(8).padStart(11, "0"), 124);
  header.fill(32, 148, 156);
  header.write(type, 156);
  if (type === "2") header.write("../../outside", 157);
  header.write("ustar\0" + "00", 257);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, "0") + "\0 ", 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}

function release(version = "1.0.0", extra: Buffer[] = []) {
  const files = {
    "livekit-voice": ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "uv.lock", "livekit.local.yaml"],
    "qwen-voice": ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"],
  };
  const bytes = gzipSync(Buffer.concat([
    entry("uv", `uv ${version}`, "0", true),
    entry("livekit-server", `LiveKit ${version}`, "0", true),
    ...Object.entries(files).flatMap(([directory, names]) => names.map((name) =>
      entry(`${directory}/${name}`, name === "uv.lock" ? lock : name))),
    ...extra, Buffer.alloc(1024),
  ]));
  const manifest: VoiceRuntimeManifest = {
    version, platform: "darwin", arch: "arm64", minMacOsVersion: "13.0", runtimeProtocol: 1,
    artifactFormat: "tar.gz", sha256: hash(bytes), sizeBytes: bytes.length, uvLockSha256: hash(lock),
    downloadUrls: { primary, mirrors: [mirror] },
  };
  return { manifest, bytes, id: voiceRuntimeVersionId(manifest) };
}

const response = (bytes: Buffer, init?: ResponseInit): Response => new Response(new Uint8Array(bytes), init);
const signatureCheck = vi.fn(async () => undefined);

describe.skipIf(process.platform === "win32")("standalone voice runtime", () => {
  let dataDirectory: string;
  let resolver: VoiceRuntimeResolver;
  const options = { platform: "darwin", arch: "arm64", macOsVersion: "14.5", env: {} } as const;
  const original = release();

  beforeEach(async () => {
    dataDirectory = await mkdtemp(join(tmpdir(), "voice-runtime-resolver-"));
    resolver = new VoiceRuntimeResolver({ ...options, dataDirectory, resourcesPath: join(dataDirectory, "missing") });
    signatureCheck.mockClear();
  });
  afterEach(async () => { await rm(dataDirectory, { recursive: true, force: true }); });

  function installer(manifest: VoiceRuntimeManifest, fetch: typeof globalThis.fetch, stopServices = async () => {}) {
    return resolver.createInstaller({ manifest, fetch, stopServices, verifyCodeSignature: signatureCheck, healthCheck: async () => {} });
  }

  it("requires a trusted SHA-256 and rejects mismatched bytes before extraction", async () => {
    const missing = { ...original.manifest, sha256: undefined } as unknown as VoiceRuntimeManifest;
    const fetch = vi.fn(async () => response(original.bytes));
    expect(() => installer(missing, fetch)).toThrow(/sha256/u);
    expect(fetch).not.toHaveBeenCalled();
    await expect(installer({ ...original.manifest, sha256: "a".repeat(64) }, fetch).install())
      .rejects.toThrow(/SHA-256 mismatch/u);
    expect(await resolver.readPointers()).toEqual({});
    expect(signatureCheck).not.toHaveBeenCalled();
  });

  it.each([
    [entry("../../outside", "escape"), /Unsafe path/u],
    [entry("symlink", "", "2"), /Unsafe file type or link/u],
  ])("rejects hostile tar entries even with matching release pins", async (bad, message) => {
    const artifact = release("1.0.1", [bad]);
    const path = join(dataDirectory, "offline.tar.gz");
    await writeFile(path, artifact.bytes);
    await expect(installer(artifact.manifest, vi.fn()).install({ localPath: path })).rejects.toThrow(message);
    expect(signatureCheck).not.toHaveBeenCalled();
    expect(await resolver.readPointers()).toEqual({});
  });

  it("imports an offline artifact without hitting the network or requiring extraResources", async () => {
    expect((await resolver.resolve()).status.state).toBe("not-installed");
    const archive = join(dataDirectory, "offline.tar.gz");
    await writeFile(archive, original.bytes);
    const fetch = vi.fn();
    await expect(installer(original.manifest, fetch).install({ localPath: archive })).resolves.toBe("activated");
    const directory = join(dataDirectory, "runtimes", "local-voice-runtime", original.id);
    expect(await resolver.resolve()).toMatchObject({ status: { state: "ready", source: "extension" }, paths: { uv: join(directory, "uv") } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("persists a cancelled transfer and sends a Range request on retry", async () => {
    const offset = Math.floor(original.bytes.length / 2);
    const partial = join(resolver.root, `${original.manifest.sha256}.part`);
    const controller = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(async () => new Response(new ReadableStream({
        start(stream) { stream.enqueue(new Uint8Array(original.bytes.subarray(0, offset))); },
      })))
      .mockImplementationOnce(async (_url, init) => {
        expect(new Headers(init?.headers).get("range")).toBe(`bytes=${offset}-`);
        return response(original.bytes.subarray(offset), {
          status: 206, headers: { "Content-Range": `bytes ${offset}-${original.bytes.length - 1}/${original.bytes.length}` },
        });
      });
    const runtime = installer(original.manifest, fetch);
    const cancelled = expect(runtime.install({ signal: controller.signal })).rejects.toMatchObject({ name: "AbortError" });
    try {
      await vi.waitFor(async () => expect((await stat(partial)).size).toBe(offset));
    } finally { controller.abort(); }
    await cancelled;
    expect(await resolver.readPointers()).toEqual({});
    await expect(runtime.install()).resolves.toBe("activated");
    await expect(stat(partial)).rejects.toMatchObject({ code: "ENOENT" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each(["wrong-range", "stale-prefix", "ignored-range"])("restarts a %s transfer from byte zero", async (testCase) => {
    const offset = 37;
    await mkdir(resolver.root, { recursive: true });
    await writeFile(join(resolver.root, `${original.manifest.sha256}.part`), Buffer.alloc(offset));
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async (_url, init) => {
      expect(new Headers(init?.headers).get("range")).toBe(`bytes=${offset}-`);
      if (testCase === "ignored-range") return response(original.bytes);
      const start = testCase === "wrong-range" ? offset + 1 : offset;
      return response(original.bytes.subarray(start), {
        status: 206, headers: { "Content-Range": `bytes ${start}-${original.bytes.length - 1}/${original.bytes.length}` },
      });
    }).mockImplementationOnce(async (_url, init) => {
      expect(new Headers(init?.headers).has("range")).toBe(false);
      return response(original.bytes);
    });
    await expect(installer(original.manifest, fetch).install()).resolves.toBe("activated");
    expect(fetch).toHaveBeenCalledTimes(testCase === "ignored-range" ? 1 : 2);
  });

  it("tries an explicit HTTPS mirror and uses the trusted origin after a pin mismatch", async () => {
    const custom = "https://custom.example/voice.tar.gz";
    resolver = new VoiceRuntimeResolver({ ...options, dataDirectory, downloadMirrorUrl: custom });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(response(Buffer.alloc(original.bytes.length)))
      .mockResolvedValueOnce(response(original.bytes));
    await expect(installer(original.manifest, fetch).install()).resolves.toBe("activated");
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([custom, primary]);
  });

  it("publishes both pointers together after a process exits and keeps its old directory for rollback", async () => {
    await installer(original.manifest, async () => response(original.bytes)).install();
    const next = release("1.1.0");
    const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
    resolver.trackRuntimeProcess(child as unknown as import("node:child_process").ChildProcess);
    const stop = vi.fn(async () => {});
    const installing = installer(next.manifest, async () => response(next.bytes), stop).install();
    try {
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      expect(await resolver.readPointers()).toEqual({ current: original.id });
      await expect(readFile(join(resolver.root, original.id, "uv"), "utf8")).resolves.toBe("uv 1.0.0");
    } finally { child.emit("exit", 0); }
    await expect(installing).resolves.toBe("activated");
    expect(await resolver.readPointers()).toEqual({ current: next.id, previous: original.id });
    await expect(readFile(join(resolver.root, original.id, "uv"), "utf8")).resolves.toBe("uv 1.0.0");
  });

  it("keeps the previous directory readable across the pointer swap for a worker holding its files", async () => {
    await installer(original.manifest, async () => response(original.bytes)).install();
    const oldExecutable = join(resolver.root, original.id, "livekit-server");
    const held = await open(oldExecutable);
    try {
      const next = release("1.1.0");
      await expect(installer(next.manifest, async () => response(next.bytes)).install()).resolves.toBe("activated");
      expect(await resolver.readPointers()).toEqual({ current: next.id, previous: original.id });
      await expect(held.readFile("utf8")).resolves.toBe("LiveKit 1.0.0");
      await expect(readFile(oldExecutable, "utf8")).resolves.toBe("LiveKit 1.0.0");
    } finally { await held.close(); }
  });

  it("reads an older installed version when the profile has no new runtime pointer", async () => {
    await installer(original.manifest, async () => response(original.bytes)).install();
    const legacy = join(dataDirectory, "extensions", "local-voice-runtime");
    await mkdir(join(dataDirectory, "extensions"));
    await rename(resolver.root, legacy);
    expect(await resolver.resolve()).toMatchObject({ status: { state: "ready" }, paths: { uv: join(legacy, original.id, "uv") } });
    await installer(original.manifest, vi.fn()).uninstallRuntime();
    expect((await resolver.resolve()).status.state).toBe("not-installed");
  });
});
