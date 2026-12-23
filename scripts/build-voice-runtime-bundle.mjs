#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, constants, copyFileSync, createReadStream, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { VOICE_RUNTIME_PROTOCOL, voiceRuntimeManifestSchema } from "../src/shared/voice-runtime-manifest.ts";

const script = fileURLToPath(import.meta.url);
const root = resolve(dirname(script), "..");
const executables = ["uv", "livekit-server"];
const directories = ["livekit-voice", "qwen-voice", "licenses"];
// Keep these files aligned with the installer's runtime layout.
const requiredFiles = {
  "livekit-voice": ["agent.py", "speaker_filter.py", "prepare_native.py", "download_models.py",
    "pyproject.toml", "uv.lock", "livekit.local.yaml"],
  "qwen-voice": ["base_live_server.py", "base_live_worker.py", "live_control.py", "ollama_reply_worker.py",
    "sentence_buffer.py", "download_models.py", "requirements.txt"],
};
const releaseSchema = voiceRuntimeManifestSchema.omit({ sha256: true, sizeBytes: true, uvLockSha256: true });
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function createVoiceRuntimeManifest(release, { sha256, sizeBytes, uvLockSha256 }) {
  return voiceRuntimeManifestSchema.parse({
    ...release, sha256, sizeBytes, uvLockSha256, runtimeProtocol: VOICE_RUNTIME_PROTOCOL,
  });
}

function copyEntry(staged, payload, entry) {
  const source = join(staged, entry);
  const destination = join(payload, entry);
  const info = lstatSync(source, { throwIfNoEntry: false });
  if (!info) throw new Error(`Missing staged runtime entry: ${entry}`);
  if (info.isDirectory()) {
    mkdirSync(destination);
    for (const name of readdirSync(source).sort()) {
      if (/[\\:\x00-\x1f\x7f]/u.test(name)) throw new Error(`Unsafe staged runtime path: ${JSON.stringify(name)}`);
      copyEntry(staged, payload, `${entry}/${name}`);
    }
  } else if (info.isFile() && info.nlink === 1) {
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
    chmodSync(destination, info.mode & 0o100 ? 0o755 : 0o644);
  } else {
    throw new Error(`Unsafe staged runtime file type or link: ${entry}`);
  }
}

function validatePayload(payload) {
  for (const name of executables) {
    const info = statSync(join(payload, name));
    if (!info.isFile() || !(info.mode & 0o100)) throw new Error(`Expected a staged executable: ${name}`);
  }
  for (const directory of directories) {
    if (!statSync(join(payload, directory)).isDirectory()) throw new Error(`Expected a staged directory: ${directory}`);
  }
  for (const [directory, files] of Object.entries(requiredFiles)) {
    for (const name of files) {
      if (!statSync(join(payload, directory, name), { throwIfNoEntry: false })?.isFile()) {
        throw new Error(`Missing staged runtime file: ${directory}/${name}`);
      }
    }
  }
  if (!readdirSync(join(payload, "licenses")).length) throw new Error("The staged licenses directory is empty");
}

function verifyStagingManifest(staged, uvLockSha256) {
  const path = join(staged, "staging-manifest.json");
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return;
  if (!info.isFile()) throw new Error("Expected staging-manifest.json to be a regular file");
  const metadata = JSON.parse(readFileSync(path, "utf8"));
  if (metadata?.platform !== "darwin" || metadata?.arch !== "arm64") {
    throw new Error("Staging metadata must target darwin-arm64");
  }
  if (metadata.uvLockSha256 !== uvLockSha256) {
    throw new Error("Staged livekit-voice/uv.lock SHA-256 differs from staging-manifest.json");
  }
  // Signing can change the staged executable hashes. The release pins the finished archive.
}

function assertOutsideStage(staged, out) {
  const path = relative(staged, out);
  if (!isAbsolute(path) && path.split(sep)[0] !== "..") throw new Error("The output must be outside the staged runtime");
}

export async function buildVoiceRuntimeBundle({
  stagedDir = join(root, "build", "runtime"), outDir, version, primaryUrl, mirrorUrls = [],
  minMacOsVersion, artifactFormat = "tar.gz",
}) {
  const release = releaseSchema.parse({
    version, runtimeProtocol: VOICE_RUNTIME_PROTOCOL, platform: "darwin", arch: "arm64",
    minMacOsVersion, artifactFormat, downloadUrls: { primary: primaryUrl, mirrors: mirrorUrls },
  });
  if (release.artifactFormat !== "tar.gz") throw new Error("The voice runtime bundle builder expects --artifact-format tar.gz");

  const staged = realpathSync(stagedDir);
  if (!statSync(staged).isDirectory()) throw new Error(`Expected a staged runtime directory: ${stagedDir}`);
  const out = resolve(outDir ?? join(root, "out", "voice-runtime", release.version));
  assertOutsideStage(staged, out);
  mkdirSync(dirname(out), { recursive: true });
  const parent = realpathSync(dirname(out));
  assertOutsideStage(staged, parent);
  const existing = lstatSync(out, { throwIfNoEntry: false });
  if (existing && (!existing.isDirectory() || readdirSync(out).length > 0)) {
    throw new Error(`Voice runtime output must be a new or empty directory: ${out}`);
  }

  const work = mkdtempSync(join(parent, ".voice-runtime-"));
  try {
    const payload = join(work, "payload");
    const publish = join(work, "publish");
    mkdirSync(payload);
    mkdirSync(publish);
    const entries = [...executables, ...directories];
    for (const entry of entries) copyEntry(staged, payload, entry);
    validatePayload(payload);
    const uvLockSha256 = sha256(readFileSync(join(payload, "livekit-voice", "uv.lock")));
    verifyStagingManifest(staged, uvLockSha256);

    const file = `moshi-local-voice-runtime-${release.version}-darwin-arm64.tar.gz`;
    const archive = join(publish, file);
    execFileSync("tar", ["--format=ustar", "-czf", archive, "-C", payload, "--", ...entries], {
      env: { ...process.env, COPYFILE_DISABLE: "1", TAR_OPTIONS: "" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive)) hash.update(chunk);
    const manifest = createVoiceRuntimeManifest(release, {
      sha256: hash.digest("hex"), sizeBytes: statSync(archive).size, uvLockSha256,
    });
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileSync(join(publish, "manifest.json"), manifestJson);
    writeFileSync(join(publish, "SHA256SUMS"), `${manifest.sha256}  ${file}\n${sha256(manifestJson)}  manifest.json\n`);
    // Publish the archive and both pins together. A competing publish makes the destination nonempty.
    renameSync(publish, out);
    return { archivePath: join(out, file), manifestPath: join(out, "manifest.json"), manifest };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function main(argv) {
  const { values } = parseArgs({ args: argv, options: {
    help: { type: "boolean", short: "h" },
    "staged-dir": { type: "string" },
    out: { type: "string" },
    version: { type: "string" },
    "primary-url": { type: "string" },
    "mirror-url": { type: "string", multiple: true },
    "min-macos-version": { type: "string" },
    "artifact-format": { type: "string" },
  } });
  if (values.help) {
    console.log(`Usage: node scripts/build-voice-runtime-bundle.mjs --version <version> \\
  --primary-url <https-url> --mirror-url <https-url> [--mirror-url <https-url>] \\
  --min-macos-version <version> [--artifact-format tar.gz] \\
  [--staged-dir build/runtime] [--out out/voice-runtime/<version>]
The output directory must be new or empty. Run prepare-local-voice-runtime.cjs to stage the payload.`);
    return;
  }
  const { archivePath, manifest } = await buildVoiceRuntimeBundle({
    stagedDir: values["staged-dir"], outDir: values.out, version: values.version,
    primaryUrl: values["primary-url"], mirrorUrls: values["mirror-url"],
    minMacOsVersion: values["min-macos-version"], artifactFormat: values["artifact-format"],
  });
  console.log(`${manifest.sha256}  ${archivePath}`);
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`[voice-runtime] ${error.message}`);
    process.exitCode = 1;
  });
}
