import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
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
export const linuxTargets = [
  { platform: "linux", arch: "x64", target: "x86_64-unknown-linux-musl", machine: 62 },
  { platform: "linux", arch: "arm64", target: "aarch64-unknown-linux-musl", machine: 183 },
];
const darwinArches = ["arm64", "x64"];
const hostArch = process.arch === "x64" ? "x64" : "arm64";

// Keep Linux-only Docker build contexts independent of the native builder.
function darwinTools() {
  return require("../remote-daemon/build-remote-daemon.mjs");
}

function hasArchive(dir, name, platform, arch) {
  // lstat also detects dangling links. readOutput rejects all non-regular entries.
  return !!lstatSync(join(dir, `${name}-${platform}-${arch}.tar.gz`), { throwIfNoEntry: false });
}

export function darwinTargets(dir, name) {
  const arches = darwinArches.filter((arch) => dir === undefined || hasArchive(dir, name, "darwin", arch));
  if (!arches.length) return [];
  return darwinTools().DARWIN_RUST_TARGETS.filter(({ arch }) => arches.includes(arch));
}

export function parseUplinkArgs(argv) {
  const options = { force: false, darwinOnly: false, darwinArches: [] };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--force") options.force = true;
    else if (arg === "--darwin-only") options.darwinOnly = true;
    else if (arg === "--darwin" || arg.startsWith("--darwin=")) {
      const next = argv[i + 1];
      const value = arg !== "--darwin" ? arg.slice("--darwin=".length)
        : next === undefined || next.startsWith("-") ? hostArch : argv[++i];
      options.darwinArches = [...new Set(value.split(","))];
      for (const arch of options.darwinArches) {
        if (!darwinArches.includes(arch)) throw new Error(`Unsupported Darwin architecture: ${arch} (arm64 or x64)`);
      }
    } else throw new Error(`Unknown build-uplink argument: ${arg}`);
  }
  if (options.darwinOnly && !options.darwinArches.length) options.darwinArches = [hostArch];
  return options;
}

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

function binaryHash(archive, file, spec, executable, verifyDarwin) {
  // Never extract an archive into the workspace. Hash the exact executable that will be installed.
  const maxOutputLength = (executable === "elo-core" ? 128 : 32) * 1024 * 1024;
  const bytes = gunzipSync(archive, { maxOutputLength });
  let digest;
  for (const entry of tarEntriesSync(bytes)) {
    if (digest || entry.path !== executable || entry.type !== "File" || entry.mode !== 0o755 ||
        entry.mtime?.getTime() !== 0) {
      throw new Error(`Expected only executable ${executable} with fixed mtime in ${file}`);
    }
    const binary = entry.bytes;
    if (spec.platform === "darwin") {
      const { assertMachO64, assertRustElfPaths } = darwinTools();
      assertMachO64(binary, spec.arch, file);
      assertRustElfPaths(binary, homedir());
      verifyDarwin?.(binary, spec.arch);
    } else if (binary.length < 64 || binary.readUInt32BE(0) !== 0x7f454c46 ||
        binary[4] !== 2 || binary[5] !== 1 || binary.readUInt16LE(18) !== spec.machine) {
      throw new Error(`Wrong ELF architecture in ${file}`);
    }
    digest = sha256(binary);
  }
  if (!digest) throw new Error(`Missing ${executable} in ${file}`);
  return digest;
}

export function describeArtifact(dir, executable, spec, read, verifyDarwin) {
  const { platform, arch, target } = spec;
  const file = `${executable}-${platform}-${arch}.tar.gz`;
  const bytes = read(dir, file);
  return {
    platform, arch, target, file,
    binarySha256: binaryHash(bytes, file, spec, executable, verifyDarwin),
    archiveSha256: sha256(bytes),
  };
}

export function createManifest(dir, { includeOptionalDarwin = true, darwinOnly = false, verifyDarwin } = {}) {
  const targets = darwinOnly ? [] : [...linuxTargets];
  if (includeOptionalDarwin) targets.push(...darwinTargets(dir, "elo-uplink"));
  if (!targets.length) throw new Error("Missing Darwin elo-uplink archives");
  const artifacts = targets.map((spec) => describeArtifact(dir, "elo-uplink", spec, readOutput, verifyDarwin));
  const { version: appVersion } = JSON.parse(readFileSync(join(project, "package.json"), "utf8"));
  // Keep provenance with the archives, even for mixed builds that bypass the Docker cache.
  return { version: uplinkVersion(), appVersion, protocolVersion: 2, sourceHash: computeUplinkSourceHash(project), artifacts };
}

export function checksums(manifest, manifestBytes) {
  return [
    ...manifest.artifacts.map(({ file, archiveSha256 }) => `${archiveSha256}  ${file}\n`),
    `${sha256(manifestBytes)}  ${manifestName}\n`,
  ].join("");
}

export function writeManifest(dir, options) {
  const manifest = createManifest(dir, options);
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

// The release manifest includes the desktop version and the entire workspace.
// Only the Cargo closure of elo-uplink contributes executable bytes.
export function computeUplinkBinaryHash(projectDir) {
  const { daemonCargoInputs } = require("../remote-daemon/cargo-inputs.mjs");
  const read = (path) => readFileSync(join(projectDir, path), "utf8");
  const { directories } = daemonCargoInputs(read, "elo-uplink");
  const paths = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml"];
  for (const dir of ["scripts/uplink", ...directories]) {
    for (const entry of readdirSync(join(projectDir, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isDirectory()) paths.push(relative(projectDir, join(entry.parentPath, entry.name)));
    }
  }
  return sha256(JSON.stringify(paths.sort().map((path) => [path, sha256(readFileSync(join(projectDir, path)))])));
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

function verifiedArchives(dir, stamp, hash, cacheKey, { manifestName, readOutput, createManifest, checksums }) {
  try {
    if (readFileSync(stamp, "utf8").trim() !== hash) return;
    const json = readOutput(dir, manifestName);
    // A shared cache can describe another worktree's release of the same version.
    if (readFileSync(stamp + ".manifest", "utf8") !== sha256(cacheKey + sha256(json))) return;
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

function cacheRoot() {
  return process.env.ELO_BUILD_CACHE_DIR || join(homedir(), ".cache", "elo-build-cache");
}

export function publishArchives(config) {
  const { name, dir, build, force, cacheable, sourceHash, manifestName, writeManifest } = config;
  const cache = cacheRoot();
  const stamp = join(cache, `${name}-input-hash.txt`);
  const hash = sourceHash();
  const cacheKey = config.cacheKey ? sha256(JSON.stringify([hash, config.cacheKey])) : hash;
  if (cacheable && !force) {
    const verified = verifiedArchives(dir, stamp, hash, cacheKey, config);
    if (verified) {
      console.log(`[elo-${name}] up-to-date, reusing verified archives in ${dir}`);
      return verified;
    }
  }

  mkdirSync(dirname(dir), { recursive: true });
  const stage = mkdtempSync(join(dirname(dir), `.${name}-`));
  try {
    const carried = new Set();
    build(stage, (file) => {
      writeFileSync(join(stage, file), config.readOutput(dir, file));
      carried.add(file);
    });
    const manifest = writeManifest(stage);
    if (carried.size) {
      const json = config.readOutput(dir, manifestName);
      const previous = JSON.parse(json);
      const retained = (items) => items.filter(({ file }) => carried.has(file));
      if (previous.version !== manifest.version || previous.appVersion !== manifest.appVersion ||
          previous.protocolVersion !== manifest.protocolVersion || previous.sourceHash !== manifest.sourceHash ||
          !isDeepStrictEqual(retained(previous.artifacts), retained(manifest.artifacts)) ||
          !config.readOutput(dir, "SHA256SUMS").equals(Buffer.from(config.checksums(previous, json)))) {
        throw new Error(`Cannot preserve elo-${name} archives: previous version, sourceHash or SHA-256 mismatch. Rebuild both platforms.`);
      }
    }
    if (hash !== manifest.sourceHash) throw new Error(`elo-${name} inputs changed during the build`);
    config.saveCache?.();
    const digest = cacheable && sha256(readFileSync(join(stage, manifestName)));
    mkdirSync(dir, { recursive: true });
    // Commit the manifest last, then retire files left over from a wider target set.
    const published = new Set([...manifest.artifacts.map(({ file }) => file), "SHA256SUMS", manifestName]);
    for (const file of published) {
      renameSync(join(stage, file), join(dir, file));
    }
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !published.has(entry.name)) rmSync(join(dir, entry.name));
    }
    if (cacheable) {
      mkdirSync(cache, { recursive: true });
      // Bind the pair even if simultaneous publishers interleave their stamp writes.
      writeFileSync(stamp + ".manifest", sha256(cacheKey + digest));
      writeFileSync(stamp, hash + "\n");
    }
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

function buildLinuxArchives(stage) {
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

export function buildDarwinArchives(stage, name, arches, native) {
  const { buildSignedDarwinBinary, packDeterministicTarGz } = darwinTools();
  for (const arch of arches) {
    const targetDir = resolve(project, process.env.CARGO_TARGET_DIR ||
      join(homedir(), ".cargo", `${name}-target`, `darwin-${arch}`));
    const bytes = buildSignedDarwinBinary({ name, arch, targetDir, stage, epoch: 0, native: native?.get(arch) });
    writeFileSync(join(stage, `${name}-darwin-${arch}.tar.gz`), packDeterministicTarGz(name, bytes, 0));
  }
}

// Core supports adding Linux targets to a previous native build.
export function stageOptionalDarwin(dir, stage, name, carry) {
  for (const arch of darwinArches) {
    if (hasArchive(stage, name, "darwin", arch)) continue;
    const file = `${name}-darwin-${arch}.tar.gz`;
    if (hasArchive(dir, name, "darwin", arch)) carry(file);
  }
}

function buildArchives(stage, { darwinOnly, darwinArches, native }) {
  if (!darwinOnly) buildLinuxArchives(stage);
  if (darwinArches.length) buildDarwinArchives(stage, "elo-uplink", darwinArches, native);
}

export function buildUplink(dir = outputDir, build = buildArchives, options = {}) {
  const { force = false, darwinOnly = false } = options;
  const requested = options.darwinArches?.length ? options.darwinArches : darwinOnly ? [hostArch] : [];
  const keepLinux = darwinOnly && linuxTargets.some(({ arch }) => hasArchive(dir, "elo-uplink", "linux", arch));
  const manifestOptions = { includeOptionalDarwin: requested.length > 0, darwinOnly: darwinOnly && !keepLinux };
  const cacheable = build === buildArchives;
  // Minimal Linux-only build contexts may not include the workspace dependency reader.
  const inputHash = cacheable && existsSync(join(project, "scripts/remote-daemon/cargo-inputs.mjs"))
    ? computeUplinkBinaryHash(project) : undefined;
  const native = new Map();
  if (cacheable) {
    for (const arch of requested) native.set(arch, darwinTools().darwinBuildInputs("elo-uplink", arch, inputHash));
  }
  const nativeHash = native.size && sha256(readFileSync(join(project, "scripts/remote-daemon/build-remote-daemon.mjs")));
  const darwinKey = (arch) => [arch, nativeHash, native.get(arch).fingerprint, native.get(arch).prebuilt?.sha256,
    process.env.CARGO_ENCODED_RUSTFLAGS ?? process.env.RUSTFLAGS];
  const verifyDarwin = (bytes, arch) => darwinTools().verifyDarwinBinary(bytes, native.get(arch).fingerprint);
  const pendingWrites = [];
  function cached(stage, platform, arches, key) {
    const { artifactCache } = require("../build-artifact-cache.mjs");
    const cache = artifactCache(cacheRoot(), ["elo-uplink", inputHash, platform, key]);
    const files = arches.map((arch) => `elo-uplink-${platform}-${arch}.tar.gz`);
    if (!force && cache.restore(stage, files, () => {
      const specs = platform === "linux" ? linuxTargets : darwinTargets().filter(({ arch }) => arches.includes(arch));
      for (const spec of specs) describeArtifact(stage, "elo-uplink", spec, readOutput, verifyDarwin);
      return true;
    })) {
      console.log(`[elo-uplink] reusing verified ${platform} ${arches.join(",")} archives`);
      return;
    }
    if (platform === "linux") buildLinuxArchives(stage);
    else buildDarwinArchives(stage, "elo-uplink", arches, native);
    pendingWrites.push(() => cache.save(stage, files));
  }
  return publishArchives({
    name: "uplink", dir, force, cacheable,
    cacheKey: cacheable && [inputHash, manifestOptions, requested.map(darwinKey)],
    build(stage, carry) {
      // Require a complete pair whenever a previous Linux build is present.
      if (keepLinux) {
        for (const { arch } of linuxTargets) carry(`elo-uplink-linux-${arch}.tar.gz`);
      }
      if (inputHash) {
        if (!darwinOnly) cached(stage, "linux", linuxTargets.map(({ arch }) => arch), "musl-pair");
        for (const arch of requested) cached(stage, "darwin", [arch], darwinKey(arch));
      } else {
        build(stage, { darwinOnly, darwinArches: requested, native });
      }
      for (const arch of requested) {
        if (!hasArchive(stage, "elo-uplink", "darwin", arch)) {
          throw new Error(`Missing requested archive: elo-uplink-darwin-${arch}.tar.gz`);
        }
      }
    },
    saveCache() {
      if (inputHash && inputHash !== computeUplinkBinaryHash(project)) throw new Error("Uplink build inputs changed");
      for (const save of pendingWrites) save();
    },
    sourceHash: () => computeUplinkSourceHash(project), manifestName, checksums, readOutput,
    createManifest(targetDir) {
      const manifest = createManifest(targetDir, { ...manifestOptions, verifyDarwin });
      const arches = manifest.artifacts.filter(({ platform }) => platform === "darwin").map(({ arch }) => arch);
      if (!isDeepStrictEqual(new Set(arches), new Set(requested))) throw new Error("Cached Darwin target mismatch");
      return manifest;
    },
    writeManifest: (stage) => writeManifest(stage, manifestOptions),
  });
}

if (import.meta.main) {
  const manifest = buildUplink(outputDir, buildArchives, parseUplinkArgs(process.argv.slice(2)));
  console.log(`Built elo-uplink ${manifest.version} in ${outputDir}`);
}
