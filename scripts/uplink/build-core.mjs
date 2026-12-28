import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { cargoMounts, computeMuslSourceHash, publishArchives } from "./build-uplink.mjs";

export function computeCoreSourceHash(projectDir) {
  return computeMuslSourceHash(projectDir, "core");
}

const require = createRequire(import.meta.url);
const tar = createRequire(require.resolve("app-builder-lib"))("tar");
const project = fileURLToPath(new URL("../../", import.meta.url));
export const outputDir = join(project, "out", "core");
export const manifestName = "core-manifest.json";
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
    throw new Error(`Missing regular Core file: ${path}`);
  }
  return readFileSync(path);
}

// Use the version reported by the Rust CLI for upgrades, independently of the desktop release.
function coreVersion() {
  const packages = readFileSync(join(project, "Cargo.lock"), "utf8").split(/^\[\[package\]\]/mu);
  const local = packages.filter((entry) => /^name = "elo-core"$/mu.test(entry) && !/^source = /mu.test(entry));
  const version = local.length === 1 && /^version = "(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)"$/mu.exec(local[0])?.[1];
  if (!version) throw new Error("Expected one local elo-core version in Cargo.lock");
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
  const bytes = gunzipSync(archive, { maxOutputLength: 128 * 1024 * 1024 });
  let digest;
  for (const entry of tarEntriesSync(bytes)) {
    if (digest || entry.path !== "elo-core" || entry.type !== "File" || entry.mode !== 0o755 ||
        entry.mtime?.getTime() !== 0) {
      throw new Error(`Expected only executable elo-core with fixed mtime in ${file}`);
    }
    const binary = entry.bytes;
    // ELF64, little endian, e_machine. Detect two valid archives accidentally swapped.
    if (binary.length < 64 || binary.readUInt32BE(0) !== 0x7f454c46 ||
        binary[4] !== 2 || binary[5] !== 1 || binary.readUInt16LE(18) !== machine) {
      throw new Error(`Wrong ELF architecture in ${file}`);
    }
    digest = sha256(binary);
  }
  if (!digest) throw new Error(`Missing elo-core in ${file}`);
  return digest;
}

export function createManifest(dir) {
  const artifacts = targets.map(({ arch, target, machine }) => {
    const file = `elo-core-linux-${arch}.tar.gz`;
    const bytes = readOutput(dir, file);
    return {
      platform: "linux", arch, target, file,
      binarySha256: binaryHash(bytes, file, machine),
      archiveSha256: sha256(bytes),
    };
  });
  return { version: coreVersion(), appVersion: JSON.parse(readFileSync(join(project, "package.json"), "utf8")).version, protocolVersion: 1, artifacts };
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

// Unlike elo-uplink, elo-core compiles bundled SQLite. Supply the target
// musl headers to clang for both architectures, never the host glibc headers.
const crossHeaders = `
RUN set -eu; case "$(dpkg --print-architecture)" in \
      amd64) other=arm64 ;; arm64) other=amd64 ;; *) exit 1 ;; esac; \
    dpkg --add-architecture "$other"; apt-get update; \
    cd /tmp; apt-get download "musl-dev:$other"; \
    dpkg-deb -x musl-dev_*.deb /tmp/cross; \
    cp -a /tmp/cross/usr/include/*-linux-musl /usr/include/; \
    rm -rf /tmp/cross musl-dev_*.deb /var/lib/apt/lists/*
`;

export const buildCommand = `
set -eu
export SOURCE_DATE_EPOCH=0 LC_ALL=C
export CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CARGO_TARGET_AARCH64_UNKNOWN_LINUX_MUSL_LINKER=rust-lld
export CC_x86_64_unknown_linux_musl=clang AR_x86_64_unknown_linux_musl=llvm-ar
export CC_aarch64_unknown_linux_musl=clang AR_aarch64_unknown_linux_musl=llvm-ar
export CFLAGS_x86_64_unknown_linux_musl="--target=x86_64-linux-musl -nostdlibinc -isystem /usr/include/x86_64-linux-musl"
export CFLAGS_aarch64_unknown_linux_musl="--target=aarch64-linux-musl -nostdlibinc -isystem /usr/include/aarch64-linux-musl"
build_one() (
  target=$1
  arch=$2
  export CARGO_TARGET_DIR="/tmp/target-$arch"
  cargo build --locked --release --package elo-core --bin elo-core --target "$target"
  dir="$CARGO_TARGET_DIR/$target/release"
  readelf -l -d "$dir/elo-core" > "$dir/elf-info"
  if grep -Eq 'INTERP|NEEDED' "$dir/elf-info"; then
    echo "Expected a static elo-core for $target" >&2
    exit 1
  fi
  tar --format=ustar --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
    --mode=0755 -cf "$dir/elo-core.tar" -C "$dir" elo-core
  gzip -n -9 -c "$dir/elo-core.tar" > "/out/elo-core-linux-$arch.tar.gz"
)
build_one "$1" "$2" &
pid1=$!
build_one "$3" "$4" &
pid2=$!
status=0
wait "$pid1" || status=$?
wait "$pid2" || status=$?
exit "$status"
`;

function buildArchives(stage) {
  const toolchain = readFileSync(join(project, "rust-toolchain.toml"), "utf8");
  const version = /^channel = "(\d+\.\d+\.\d+)"$/mu.exec(toolchain)?.[1];
  if (!version) throw new Error("Expected a pinned Rust toolchain");
  const context = join(project, "scripts/uplink");
  const image = execFileSync("docker", [
    "build", "--quiet", "--build-arg", `RUST_VERSION=${version}`, "-f", "-", context,
  ], {
    input: readFileSync(join(context, "Dockerfile"), "utf8") + crossHeaders,
    encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  }).trim();
  execFileSync("docker", [
    "run", "--rm", "--user", `${process.getuid()}:${process.getgid()}`,
    ...cargoMounts("core"),
    ...["Cargo.toml", "Cargo.lock", "crates"].flatMap((path) => ["-v", `${join(project, path)}:/src/${path}:ro`]),
    "-v", `${stage}:/out`, "--entrypoint", "sh", image, "-c", buildCommand, "build-core",
    ...targets.flatMap(({ target, arch }) => [target, arch]),
  ], { stdio: "inherit" });
}

export function buildCore(dir = outputDir, build = buildArchives, { force = false } = {}) {
  return publishArchives({
    name: "core", dir, build, force, cacheable: build === buildArchives,
    sourceHash: () => computeCoreSourceHash(project), manifestName, createManifest, checksums, writeManifest, readOutput,
  });
}

if (import.meta.main) {
  const manifest = buildCore(outputDir, buildArchives, { force: process.argv.includes("--force") });
  console.log(`Built elo-core ${manifest.version} in ${outputDir}`);
}
