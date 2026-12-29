import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { gunzipSync } from "node:zlib";

const require = createRequire(import.meta.url);
const tar = createRequire(require.resolve("app-builder-lib"))("tar");
const project = fileURLToPath(new URL("../../", import.meta.url));
export const outputDir = join(project, "out", "uplink");
export const manifestName = "uplink-manifest.json";
const targets = [
  { arch: "x64", target: "x86_64-unknown-linux-musl", machine: 62 },
  { arch: "arm64", target: "aarch64-unknown-linux-musl", machine: 183 },
];

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function readOutput(dir, name) {
  const path = join(dir, name);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Missing regular Uplink file: ${path}`);
  }
  return readFileSync(path);
}

// Use the version reported by the Rust CLI for upgrades, independently of the desktop release.
function uplinkVersion() {
  const packages = readFileSync(join(project, "Cargo.lock"), "utf8").split(/^\[\[package\]\]/mu);
  const local = packages.filter((entry) => /^name = "elo-uplink"$/mu.test(entry) && !/^source = /mu.test(entry));
  const version = local.length === 1 && /^version = "(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)"$/mu.exec(local[0])?.[1];
  if (!version) throw new Error("Expected one local elo-uplink version in Cargo.lock");
  return version;
}

function tarEntriesSync(bytes) {
  if (typeof tar.entriesSync === "function") {
    const entries = [];
    for (const entry of tar.entriesSync(bytes, { strict: true })) {
      entries.push({
        path: entry.path, type: entry.type, mode: entry.mode, mtime: entry.mtime,
        bytes: Buffer.from(entry.bytes()),
      });
    }
    return entries;
  }
  const entries = [];
  let failure;
  const parser = new tar.Parser({
    strict: true,
    onReadEntry(entry) {
      const chunks = [];
      entry.on("data", (chunk) => chunks.push(chunk));
      entry.on("end", () => entries.push({
        path: entry.path, type: entry.type, mode: entry.mode, mtime: entry.mtime,
        bytes: Buffer.concat(chunks),
      }));
    },
  });
  parser.on("error", (err) => { failure ??= err; });
  parser.end(bytes);
  if (failure) throw failure;
  return entries;
}

function binaryHash(archive, file, machine) {
  // Never extract an archive into the workspace. Hash the exact executable that will be installed.
  const bytes = gunzipSync(archive, { maxOutputLength: 32 * 1024 * 1024 });
  let digest;
  for (const entry of tarEntriesSync(bytes)) {
    if (digest || entry.path !== "elo-uplink" || entry.type !== "File" || entry.mode !== 0o755 ||
        entry.mtime?.getTime() !== 0) {
      throw new Error(`Expected only executable elo-uplink with fixed mtime in ${file}`);
    }
    const binary = entry.bytes;
    // ELF64, little endian, e_machine. Detect two valid archives accidentally swapped.
    if (binary.length < 64 || binary.readUInt32BE(0) !== 0x7f454c46 ||
        binary[4] !== 2 || binary[5] !== 1 || binary.readUInt16LE(18) !== machine) {
      throw new Error(`Wrong ELF architecture in ${file}`);
    }
    digest = sha256(binary);
  }
  if (!digest) throw new Error(`Missing elo-uplink in ${file}`);
  return digest;
}

export function createManifest(dir) {
  const artifacts = targets.map(({ arch, target, machine }) => {
    const file = `elo-uplink-linux-${arch}.tar.gz`;
    const bytes = readOutput(dir, file);
    return {
      platform: "linux", arch, target, file,
      binarySha256: binaryHash(bytes, file, machine),
      archiveSha256: sha256(bytes),
    };
  });
  return { version: uplinkVersion(), appVersion: JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version, protocolVersion: 2, artifacts };
}

export function checksums(manifest, manifestBytes) {
  return [
    ...manifest.artifacts.map(({ file, archiveSha256 }) => `${archiveSha256}  ${file}\n`),
    `${sha256(manifestBytes)}  ${manifestName}\n`,
  ].join("");
}

export function writeManifest(dir) {
  const manifest = createManifest(dir);
  const json = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(dir, manifestName), json);
  writeFileSync(join(dir, "SHA256SUMS"), checksums(manifest, json));
  return manifest;
}

export function computeMuslSourceHash(projectDir, name) {
  const paths = [
    "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "scripts/uplink/Dockerfile",
    "scripts/uplink/build-in-container.sh", "scripts/uplink/build-uplink.mjs",
  ];
  if (name === "core") paths.push("scripts/uplink/build-core.mjs");
  // Include embedded SQL, scripts and other include_bytes! inputs as well as Rust sources.
  for (const entry of readdirSync(join(projectDir, "crates"), { recursive: true, withFileTypes: true })) {
    if (!entry.isDirectory()) paths.push(relative(projectDir, join(entry.parentPath, entry.name)));
  }
  const { version } = JSON.parse(readFileSync(join(projectDir, "package.json"), "utf8"));
  const inputs = paths.sort().map((path) => [path, sha256(readFileSync(join(projectDir, path)))]);
  return sha256(JSON.stringify([name, version, inputs]));
}

export function computeUplinkSourceHash(projectDir) {
  return computeMuslSourceHash(projectDir, "uplink");
}

export function cargoMounts(name, env = process.env, arches = ["x64", "arm64"]) {
  const root = resolve(env.ELO_DOCKER_CARGO_CACHE_DIR || join(homedir(), ".cache", "elo-docker-cargo"));
  return [
    ["cargo-home", "cargo"],
    ...arches.map((arch) => [`target-${name}-${arch}`, `target-${arch}`]),
  ].flatMap(([host, container]) => {
    const path = join(root, host);
    mkdirSync(path, { recursive: true });
    return ["-v", `${path}:/tmp/${container}`];
  });
}

function verifiedArchives(dir, stamp, hash, { manifestName, readOutput, createManifest, checksums }) {
  try {
    if (readFileSync(stamp, "utf8").trim() !== hash) return;
    const json = readOutput(dir, manifestName);
    // A shared cache can describe another worktree's release of the same version.
    if (readFileSync(stamp + ".manifest", "utf8") !== sha256(hash + sha256(json))) return;
    const manifest = createManifest(dir);
    const names = [manifestName, "SHA256SUMS", ...manifest.artifacts.map(({ file }) => file)];
    if (!isDeepStrictEqual(JSON.parse(json), manifest)
      || !readOutput(dir, "SHA256SUMS").equals(Buffer.from(checksums(manifest, json)))
      || !isDeepStrictEqual(readdirSync(dir).sort(), names.sort())) return;
    return manifest;
  } catch {
    // Missing, malformed or corrupt outputs must go through the normal staged build.
    return;
  }
}

export function publishArchives(config) {
  const { name, dir, build, force, cacheable, sourceHash, manifestName, writeManifest } = config;
  const cache = process.env.ELO_BUILD_CACHE_DIR || join(homedir(), ".cache", "elo-build-cache");
  const stamp = join(cache, `${name}-input-hash.txt`);
  const hash = cacheable && sourceHash();
  if (hash && !force) {
    const verified = verifiedArchives(dir, stamp, hash, config);
    if (verified) {
      console.log(`[elo-${name}] up-to-date, reusing verified archives in ${dir}`);
      return verified;
    }
  }

  mkdirSync(dirname(dir), { recursive: true });
  const stage = mkdtempSync(join(dirname(dir), `.${name}-`));
  try {
    build(stage);
    const manifest = writeManifest(stage);
    if (hash && hash !== sourceHash()) throw new Error(`elo-${name} inputs changed during the build`);
    const digest = hash && sha256(readFileSync(join(stage, manifestName)));
    mkdirSync(dir, { recursive: true });
    // Only publish complete builds. Commit the manifest last.
    for (const file of [...manifest.artifacts.map(({ file }) => file), "SHA256SUMS", manifestName]) {
      renameSync(join(stage, file), join(dir, file));
    }
    if (hash) {
      mkdirSync(cache, { recursive: true });
      // Bind the pair even if simultaneous publishers interleave their stamp writes.
      writeFileSync(stamp + ".manifest", sha256(hash + digest));
      writeFileSync(stamp, hash + "\n");
    }
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function buildArchives(stage) {
  const toolchain = readFileSync(join(project, "rust-toolchain.toml"), "utf8");
  const version = /^channel = "(\d+\.\d+\.\d+)"$/mu.exec(toolchain)?.[1];
  if (!version) throw new Error("Expected a pinned Rust toolchain");
  const image = execFileSync("docker", [
    "build", "--quiet", "--build-arg", `RUST_VERSION=${version}`, join(project, "scripts/uplink"),
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  execFileSync("docker", [
    "run", "--rm", "--user", `${process.getuid()}:${process.getgid()}`,
    ...cargoMounts("uplink"),
    ...["Cargo.toml", "Cargo.lock", "crates"].flatMap((path) => ["-v", `${join(project, path)}:/src/${path}:ro`]),
    "-v", `${stage}:/out`, image,
  ], { stdio: "inherit" });
}

export function buildUplink(dir = outputDir, build = buildArchives, { force = false } = {}) {
  return publishArchives({
    name: "uplink", dir, build, force, cacheable: build === buildArchives,
    sourceHash: () => computeUplinkSourceHash(project), manifestName, createManifest, checksums, writeManifest, readOutput,
  });
}

if (import.meta.main) {
  const manifest = buildUplink(outputDir, buildArchives, { force: process.argv.includes("--force") });
  console.log(`Built elo-uplink ${manifest.version} in ${outputDir}`);
}
