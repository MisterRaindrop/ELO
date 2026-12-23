import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceRuntimeInstaller } from "../src/main/voice/voice-runtime-installer";
import { VoiceRuntimeResolver } from "../src/main/voice/runtime-resolver";
import { VOICE_RUNTIME_PROTOCOL, voiceRuntimeManifestSchema } from "../src/shared/voice-runtime-manifest";
import { buildVoiceRuntimeBundle } from "./build-voice-runtime-bundle.mjs";

const script = fileURLToPath(new URL("./build-voice-runtime-bundle.mjs", import.meta.url));
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const lock = "version = 1\nrevision = 2\n";
const release = {
  version: "3.2.1-RC.1",
  primaryUrl: "https://release.example/voice.tar.gz",
  mirrorUrls: ["https://mirror.example/voice.tar.gz"],
  minMacOsVersion: "13.0",
  artifactFormat: "tar.gz",
};
const filename = "moshi-local-voice-runtime-3.2.1-rc.1-darwin-arm64.tar.gz";
const payload = {
  "livekit-voice": ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py",
    "pyproject.toml", "uv.lock", "livekit.local.yaml"],
  "qwen-voice": ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py",
    "sentence_buffer.py", "download_models.py", "requirements.txt"],
};

describe.skipIf(process.platform === "win32")("standalone voice runtime bundle", () => {
  let folder: string;
  let stagedDir: string;
  let outDir: string;

  async function put(name: string, bytes = name, mode = 0o644) {
    const path = join(stagedDir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, bytes, { mode });
  }

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "moshi-voice-bundle-test-"));
    stagedDir = join(folder, "staged payload");
    outDir = join(folder, "release output");
    await put("uv", "fixture uv", 0o755);
    await put("livekit-server", "fixture LiveKit", 0o755);
    for (const [directory, files] of Object.entries(payload)) {
      for (const file of files) await put(`${directory}/${file}`, file === "uv.lock" ? lock : file);
    }
    await put("licenses/uv/LICENSE-MIT");
    await put("licenses/livekit-server/LICENSE");
    await put("manifest.json", "legacy staging manifest");
    await put("staging-manifest.json", JSON.stringify({
      platform: "darwin", arch: "arm64", uvLockSha256: sha256(lock),
      uv: { version: "0.12.13", sha256: sha256("fixture uv") },
      livekitServer: { version: "1.13.7", sha256: sha256("fixture LiveKit") },
    }));
  });

  afterEach(async () => {
    await rm(folder, { recursive: true, force: true });
  });

  it("publishes the CLI archive and its exact pins, and installs through the App's USTAR reader", async () => {
    const secondMirror = "https://backup.example/voice.tar.gz";
    execFileSync(process.execPath, [script, "--staged-dir", stagedDir, "--out", outDir,
      "--version", release.version, "--primary-url", release.primaryUrl, "--mirror-url", release.mirrorUrls[0],
      "--mirror-url", secondMirror, "--min-macos-version", release.minMacOsVersion,
      "--artifact-format", release.artifactFormat]);

    expect((await readdir(outDir)).sort()).toEqual(["SHA256SUMS", "manifest.json", filename]);
    const archive = join(outDir, filename);
    const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" }).trimEnd().split("\n");
    expect(entries.map((entry) => entry.replace(/\/$/u, "")).sort()).toEqual([
      "uv", "livekit-server", "licenses", "licenses/uv", "licenses/uv/LICENSE-MIT",
      "licenses/livekit-server", "licenses/livekit-server/LICENSE",
      ...Object.entries(payload).flatMap(([directory, files]) => [directory, ...files.map((file) => `${directory}/${file}`)]),
    ].sort());
    for (const entry of entries) {
      expect(posix.isAbsolute(entry)).toBe(false);
      expect(entry.split("/")).not.toContain("..");
      expect(posix.normalize(entry)).toBe(entry);
    }
    const manifestBytes = await readFile(join(outDir, "manifest.json"));
    const archiveBytes = await readFile(archive);
    const manifest = voiceRuntimeManifestSchema.parse(JSON.parse(manifestBytes.toString("utf8")));
    expect(manifest).toEqual({
      version: "3.2.1-rc.1", runtimeProtocol: VOICE_RUNTIME_PROTOCOL, platform: "darwin", arch: "arm64",
      artifactFormat: "tar.gz", minMacOsVersion: release.minMacOsVersion,
      sha256: sha256(archiveBytes), sizeBytes: archiveBytes.length, uvLockSha256: sha256(lock),
      downloadUrls: { primary: release.primaryUrl, mirrors: [...release.mirrorUrls, secondMirror] },
    });
    expect(await readFile(join(outDir, "SHA256SUMS"), "utf8")).toBe(
      `${sha256(archiveBytes)}  ${filename}\n${sha256(manifestBytes)}  manifest.json\n`,
    );

    const resolver = new VoiceRuntimeResolver({
      dataDirectory: join(folder, "app-data"), env: {}, platform: "darwin", arch: "arm64", macOsVersion: "14.5",
    });
    const installer = new VoiceRuntimeInstaller({
      resolver, manifest, verifyCodeSignature: vi.fn(), healthCheck: vi.fn(), stopServices: vi.fn(),
    });
    await expect(installer.install({ localPath: archive })).resolves.toBe("activated");
    const { paths } = await resolver.resolve();
    expect(await readFile(join(paths.livekitVoice!, "uv.lock"), "utf8")).toBe(lock);
  });

  it.each(["uv", "livekit-voice/uv.lock", "qwen-voice/live_control.py", "licenses"])(
    "fails without required entry %s", async (name) => {
      await rm(join(stagedDir, name), { recursive: true });
      await expect(buildVoiceRuntimeBundle({ ...release, stagedDir, outDir })).rejects.toThrow(name);
      expect(await readdir(folder)).toEqual(["staged payload"]);
    },
  );

  it.each([
    [{ primaryUrl: "http://release.example/voice.tar.gz" }, /https/u],
    [{ primaryUrl: "not a URL" }, /invalid URL/iu],
    [{ mirrorUrls: ["https://user:secret@mirror.example/voice.tar.gz"] }, /mirrors/u],
    [{ mirrorUrls: ["https://mirror.example/voice.tar.gz#fragment"] }, /mirrors/u],
    [{ mirrorUrls: ["https://RELEASE.example:443/voice.tar.gz"] }, /distinct/u],
    [{ mirrorUrls: [] }, /mirrors/u],
    [{ version: "../escape" }, /version/u],
  ] as const)("rejects invalid manifest metadata %j", async (overrides, message) => {
    await expect(buildVoiceRuntimeBundle({ ...release, ...overrides, stagedDir, outDir })).rejects.toThrow(message);
    expect(await readdir(folder)).toEqual(["staged payload"]);
  });

  it("rejects an artifact format that would mislabel the tarball", async () => {
    await expect(buildVoiceRuntimeBundle({ ...release, artifactFormat: "dmg", stagedDir, outDir }))
      .rejects.toThrow("--artifact-format tar.gz");
  });

  it("rejects unsafe paths and links before publishing", async () => {
    const outside = join(folder, "outside");
    const entry = join(stagedDir, "qwen-voice", "unexpected");
    await writeFile(outside, "outside payload");
    await symlink(outside, entry);
    await expect(buildVoiceRuntimeBundle({ ...release, stagedDir, outDir })).rejects.toThrow(/unsafe.*link/iu);
    await rm(entry);
    await link(outside, entry);
    await expect(buildVoiceRuntimeBundle({ ...release, stagedDir, outDir })).rejects.toThrow(/unsafe.*link/iu);
    await rm(entry);
    await put("qwen-voice/..\\outside");
    await expect(buildVoiceRuntimeBundle({ ...release, stagedDir, outDir })).rejects.toThrow(/unsafe.*path/iu);
    expect((await readdir(folder)).sort()).toEqual(["outside", "staged payload"]);
  });

  it("checks the staged lock against the metadata when present", async () => {
    await put("livekit-voice/uv.lock", "changed lock");
    await expect(buildVoiceRuntimeBundle({ ...release, stagedDir, outDir })).rejects.toThrow(/uv\.lock SHA-256/u);
    await rm(join(stagedDir, "staging-manifest.json"));
    const { manifest } = await buildVoiceRuntimeBundle({ ...release, stagedDir, outDir });
    expect(manifest.uvLockSha256).toBe(sha256("changed lock"));
  });

  it("keeps one complete output when two builds publish concurrently", async () => {
    const options = { ...release, stagedDir, outDir };
    await mkdir(outDir);
    const results = await Promise.allSettled([buildVoiceRuntimeBundle(options), buildVoiceRuntimeBundle(options)]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const manifest = voiceRuntimeManifestSchema.parse(JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8")));
    expect(manifest.sha256).toBe(sha256(await readFile(join(outDir, filename))));
    expect((await readdir(folder)).sort()).toEqual(["release output", "staged payload"]);
  });
});
