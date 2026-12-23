import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VoiceRuntimeResolver } from "../src/main/voice/runtime-resolver";
import { voiceRuntimeManifestSchema } from "../src/shared/voice-runtime-manifest";

const exec = promisify(execFile);
const script = fileURLToPath(new URL("./prepare-local-voice-runtime.cjs", import.meta.url));
const archiveName = "moshi-local-voice-runtime-2.0.0-darwin-arm64.tar.gz";
const files = [
  "uv", "livekit-server", "licenses/uv/LICENSE", "licenses/livekit-server/LICENSE",
  ...["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py", "pyproject.toml", "uv.lock", "livekit.local.yaml"]
    .map((name) => `livekit-voice/${name}`),
  ...["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py", "sentence_buffer.py", "download_models.py", "requirements.txt"]
    .map((name) => `qwen-voice/${name}`),
];

describe.skipIf(process.platform !== "darwin")("prepare standalone voice runtime", () => {
  let directory: string;
  let staged: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "prepare-voice-runtime-"));
    staged = join(directory, "staged");
    for (const name of files) {
      const path = join(staged, name);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, name);
    }
  });
  afterEach(async () => { await rm(directory, { recursive: true, force: true }); });

  function prepare(out: string) {
    return exec(process.execPath, [script, "--standalone-archive", "--unsigned", "--platform", "darwin", "--arch", "arm64",
      "--staged-dir", staged, "--version", "2.0.0", "--min-macos-version", "13.0",
      "--primary-url", "https://release.example/runtime.tar.gz", "--mirror-url", "https://mirror.example/runtime.tar.gz", "--out", out]);
  }

  it("produces byte-identical archives for the same payload and verifies the final archive pins", async () => {
    const first = join(directory, "first");
    const second = join(directory, "second");
    await prepare(first);
    for (const name of files) await utimes(join(staged, name), new Date(9999), new Date(9999));
    await prepare(second);

    const archive = join(first, archiveName);
    const manifestPath = join(first, "manifest.json");
    const bytes = await readFile(archive);
    expect(await readFile(join(second, archiveName))).toEqual(bytes);
    expect(await readFile(join(second, "manifest.json"))).toEqual(await readFile(manifestPath));
    const manifest = voiceRuntimeManifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8")));
    expect(manifest.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
    expect(manifest.sizeBytes).toBe(bytes.length);
    await expect(exec(process.execPath, [script, "--verify-manifest", manifestPath])).resolves.toMatchObject({ stdout: expect.stringContaining("Verified") });

    const resolver = new VoiceRuntimeResolver({ dataDirectory: join(directory, "app"), platform: "darwin", arch: "arm64", macOsVersion: "14.5" });
    await expect(resolver.createInstaller({ manifest, fetch: vi.fn(), verifyCodeSignature: vi.fn(), healthCheck: vi.fn(), stopServices: vi.fn() })
      .install({ localPath: archive })).resolves.toBe("activated");

    bytes[0] ^= 1;
    await writeFile(archive, bytes);
    await expect(exec(process.execPath, [script, "--verify-manifest", manifestPath])).rejects.toThrow(/SHA-256 mismatch/u);
    await writeFile(manifestPath, JSON.stringify({ ...manifest, sha256: undefined }));
    await expect(exec(process.execPath, [script, "--verify-manifest", manifestPath])).rejects.toThrow(/sha256/u);
  }, 15_000);
});
