import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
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
  return { version: uplinkVersion(), appVersion: require("../../package.json").version, protocolVersion: 2, artifacts };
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

function buildArchives(stage) {
  const toolchain = readFileSync(join(project, "rust-toolchain.toml"), "utf8");
  const version = /^channel = "(\d+\.\d+\.\d+)"$/mu.exec(toolchain)?.[1];
  if (!version) throw new Error("Expected a pinned Rust toolchain");
  const image = execFileSync("docker", [
    "build", "--quiet", "--build-arg", `RUST_VERSION=${version}`, join(project, "scripts/uplink"),
  ], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
  execFileSync("docker", [
    "run", "--rm", "--user", `${process.getuid()}:${process.getgid()}`,
    ...["Cargo.toml", "Cargo.lock", "crates"].flatMap((path) => ["-v", `${join(project, path)}:/src/${path}:ro`]),
    "-v", `${stage}:/out`, image,
  ], { stdio: "inherit" });
}

export function buildUplink(dir = outputDir, build = buildArchives) {
  mkdirSync(dirname(dir), { recursive: true });
  const stage = mkdtempSync(join(dirname(dir), ".uplink-"));
  try {
    build(stage);
    const manifest = writeManifest(stage);
    mkdirSync(dir, { recursive: true });
    // Only publish complete builds. Commit the manifest last.
    for (const name of [...manifest.artifacts.map(({ file }) => file), "SHA256SUMS", manifestName]) {
      renameSync(join(stage, name), join(dir, name));
    }
    return manifest;
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const manifest = buildUplink();
  console.log(`Built elo-uplink ${manifest.version} in ${outputDir}`);
}
