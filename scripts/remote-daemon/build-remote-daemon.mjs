#!/usr/bin/env node
// Builds what Moshi uploads to a remote host to run its daemon there:
//
//   out/remote-daemon/
//     moshi-daemon-<version>-linux-<arch>.tar.gz  daemon-entry.js, moshi-pane.js and node-pty with
//                                                 a pty.node built for that architecture
//     node-v<node>-linux-<arch>.tar.gz            the pinned official Node (bin/node and LICENSE)
//     moshi-daemon-rust-<version>-linux-<arch>.tar.gz  static musl moshi-daemon
//     moshi-daemon-rust-<version>-darwin-<arch>.tar.gz  signed macOS moshi-daemon
//     manifest.json                               per-engine install identities and checksums
//     SHA256SUMS
//
// As Orca does (its orcad prebuilds), nothing is compiled or downloaded on the remote host: it
// gets its own pinned Node, so a host without Node (or with an old one) works the same, and
// node-pty is built here in Docker. The toolchain image is AlmaLinux 8, glibc 2.28: the floor of
// the official Node 24 Linux builds, so the pty.node it makes loads wherever that Node runs (Orca
// builds in manylinux_2_28 for the same reason). Hosts with an older glibc (CentOS 7) are not
// supported by this build.
//
// Every input is hash-checked: Node and its headers against node-runtime-pin.json, node-pty and
// node-addon-api against package-lock.json. Packing is deterministic for identical executable
// bytes. Developer ID signing adds a secure timestamp before the Darwin archive is hashed.
//
// Usage: node scripts/remote-daemon/build-remote-daemon.mjs [--arch x64,arm64] [--release]
//          [--engine node|rust|all] [--version <v>] [--out <dir>] [--force]
//          [--darwin [arm64,x64]] [--darwin-only [--merge]]
//   --release   version = package.json version (what a packaged Moshi runs locally)
//   default     version = <package.json version>-dev.<build time in ms>, as a development build's
//               local daemon is versioned (electron-daemon.ts daemonVersionFor)
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, copyFileSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";
import afterSign from "../after-sign.cjs";
import { artifactCache } from "../build-artifact-cache.mjs";
import {
  checkDaemonBundles, computeDaemonSourceHash, createBuildManifest, daemonBuildInputs,
  DARWIN_REMOTE_TARGETS, normalizeRemoteDaemonManifest, REMOTE_TARGETS,
} from "./daemon-build-inputs.mjs";
export { computeDaemonSourceHash, createBuildManifest, checkRemoteDaemonRelease } from "./daemon-build-inputs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const download = promisify(execFile);

/** Toolchain base per architecture: almalinux:8, pinned by manifest digest. */
export const TOOLCHAIN_BASES = {
  x64: { platform: "linux/amd64", base: "almalinux@sha256:974135fa35c47f8406ae9f81e8479fe0c372bdd64244a48770848466ceb694ce" },
  arm64: { platform: "linux/arm64", base: "almalinux@sha256:34a85f19e05e28243249d45dd3842621741a43b110865ca80575c9b4e083cc29" },
};

const VERSION_TEXT = /^[0-9A-Za-z.+_-]+$/u;
const hostArch = process.arch === "x64" ? "x64" : "arm64";

export function parseArgs(argv) {
  const options = {
    arches: ["x64", "arm64"], darwinArches: [], darwinOnly: false, merge: false,
    release: false, force: false, engine: undefined, version: undefined, out: join(root, "out", "remote-daemon"),
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const next = argv[i + 1];
      if (next === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return next;
    };
    if (arg === "--arch") options.arches = value().split(",").filter(Boolean);
    else if (arg === "--darwin") {
      const next = argv[i + 1];
      options.darwinArches = next === undefined || next.startsWith("-") ? [hostArch] : value().split(",");
    } else if (arg === "--darwin-only") options.darwinOnly = true;
    else if (arg === "--merge") options.merge = true;
    else if (arg === "--engine") options.engine = value();
    else if (arg === "--release") options.release = true;
    else if (arg === "--force") options.force = true;
    else if (arg === "--version") options.version = value();
    else if (arg === "--out") options.out = resolve(value());
    else throw new Error(`Unknown argument ${arg}`);
  }
  if (options.engine !== undefined && !["node", "rust", "all"].includes(options.engine)) {
    throw new Error("--engine expects node, rust, or all");
  }
  if (options.darwinOnly) {
    if (options.engine === "node") throw new Error("--darwin-only cannot be used with --engine node");
    options.engine = "rust";
    if (!options.darwinArches.length) options.darwinArches = [hostArch];
  }
  options.engine ??= options.release ? "all" : "node";
  for (const arch of [...options.arches, ...options.darwinArches]) {
    if (!Object.hasOwn(TOOLCHAIN_BASES, arch)) throw new Error(`Unsupported arch ${arch} (x64, arm64)`);
  }
  if (options.arches.length === 0) throw new Error("--arch needs at least one architecture");
  options.arches = [...new Set(options.arches)];
  options.darwinArches = [...new Set(options.darwinArches)];
  return options;
}

/**
 * The output directory is replaced, so it must be one this script owns: missing, empty, or
 * holding an earlier build (manifest.json), and neither the checkout, the cache nor above them.
 */
function assertSafeOutDir(out, cacheDir) {
  const inside = (child, parent) => {
    const path = relative(parent, child);
    return path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path);
  };
  if (inside(root, out) || inside(cacheDir, out) || inside(out, cacheDir)) {
    throw new Error(`Refusing --out ${out}: it contains the checkout or the download cache`);
  }
  const stat = lstatSync(out, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isDirectory()) throw new Error(`Refusing --out ${out}: it is not a regular directory`);
  let entries;
  try {
    entries = readdirSync(out);
  } catch (error) {
    // An unlocked check can overlap another process's directory swap.
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (entries.length > 0 && !entries.includes("manifest.json")) {
    throw new Error(`Refusing --out ${out}: it is not empty and holds no earlier build (manifest.json)`);
  }
}

function log(message) {
  process.stdout.write(`[remote-daemon] ${message}\n`);
}

async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function sriSha512File(path) {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return `sha512-${hash.digest("base64")}`;
}

/** Downloads into the cache unless a copy with the right hash is there. */
async function cachedDownload(cacheDir, file, url, check) {
  const path = join(cacheDir, file);
  if (existsSync(path) && (await check(path))) return path;
  log(`download ${url}`);
  const temporary = mkdtempSync(join(cacheDir, ".download-"));
  try {
    const partial = join(temporary, file);
    await download("curl", ["-sSfL", "--retry", "3", "--max-time", "600", "-o", partial, url]);
    if (!(await check(partial))) throw new Error(`${file} does not match its pinned hash`);
    renameSync(partial, path);
    return path;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

function lockEntry(name) {
  const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
  const entry = lock.packages[`node_modules/${name}`];
  if (!entry?.resolved || !entry?.integrity) throw new Error(`package-lock.json has no ${name}`);
  return entry;
}

function protocolVersion() {
  const source = readFileSync(join(root, "src", "daemon", "protocol", "daemon-protocol.ts"), "utf8");
  const match = /export const PROTOCOL_VERSION = (\d+)/u.exec(source);
  if (!match) throw new Error("PROTOCOL_VERSION not found in daemon-protocol.ts");
  return Number(match[1]);
}

// Only inspect shared-file history since the last whole-file change. A path-only
// log of Cargo.lock or Cargo.toml would still advance the clock for every new crate.
export function sourceDateEpoch(checkout, { paths, sharedPaths, projectShared }, env = process.env) {
  if (env.SOURCE_DATE_EPOCH) {
    if (!/^\d+$/u.test(env.SOURCE_DATE_EPOCH) || !Number.isSafeInteger(Number(env.SOURCE_DATE_EPOCH))) {
      throw new Error("SOURCE_DATE_EPOCH must be a non-negative integer");
    }
    return env.SOURCE_DATE_EPOCH;
  }
  if (!existsSync(join(checkout, ".git"))) return "0";
  const git = (...args) => execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: checkout, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
  });
  // A shallow boundary looks like a commit touching every file.
  let head;
  try {
    if (git("rev-parse", "--is-shallow-repository").trim() === "true") return "0";
    head = git("rev-parse", "--verify", "HEAD").trim();
  } catch {
    return "0";
  }
  const log = (...args) => git("log", "--first-parent", "--no-show-signature", "--format=%H %ct", ...args).trim();
  const [base, epoch = "0"] = log("-1", head, "--", ...paths).split(" ");
  const changes = log(base ? `${base}..${head}` : head, "--", ...sharedPaths);
  if (!changes) return epoch;
  const projection = (commit) => projectShared((file) => git("show", `${commit}:${file}`));
  // The projections on all skipped commits equal HEAD's. Read each parent once.
  const current = projection(head);
  for (const line of changes.split("\n")) {
    const [commit, timestamp] = line.split(" ");
    try {
      if (current !== projection(`${commit}^`)) return timestamp;
    } catch {
      // First appearance, or the parent predates the supported workspace format.
      return timestamp;
    }
  }
  return epoch;
}

function docker(args) {
  return new Promise((resolve, reject) => {
    const child = spawn("docker", args, { stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`docker ${args[0]} failed (${signal ?? `status ${code}`})`));
    });
  });
}

/** Fail before bundling, downloads or deleting the previous artifacts. Injectable for offline tests. */
export function assertDockerAvailable(run = spawnSync) {
  const result = run("docker", ["info"], { encoding: "utf8", stdio: "pipe", timeout: 15_000 });
  if (result.error || result.status !== 0) {
    throw new Error("Docker is unavailable. Install Docker and start its engine, then run npm run build:remote-daemon -- --release (or retry npm run package:mac).");
  }
}

export function buildVersion(options, packageVersion, modifiedAt) {
  if (options.release && options.version !== undefined && options.version !== packageVersion) {
    throw new Error(`A release must use package.json version ${packageVersion}; omit --version.`);
  }
  const version = options.version ?? (options.release ? packageVersion : `${packageVersion}-dev.${Math.floor(modifiedAt)}`);
  if (!VERSION_TEXT.test(version) || version.startsWith(".")) throw new Error(`Version ${version} has characters other than [0-9A-Za-z.+_-]`);
  return version;
}

const dockerfile = join(here, "Dockerfile");
const nativePackages = ["node-pty", "node-addon-api"];

// CI and local Docker use the same image identity, independent of app version and source.
export function toolchainImageTag(arch) {
  const key = createHash("sha256").update(readFileSync(dockerfile)).update(JSON.stringify(TOOLCHAIN_BASES[arch])).digest("hex");
  return `moshi-remote-daemon-toolchain:${arch}-${key}`;
}

export function downloadCacheKey() {
  const hash = createHash("sha256").update(readFileSync(join(here, "node-runtime-pin.json")));
  for (const name of nativePackages) hash.update(JSON.stringify(lockEntry(name)));
  return hash.digest("hex");
}

async function toolchainImage(arch) {
  const { platform, base } = TOOLCHAIN_BASES[arch];
  const tag = toolchainImageTag(arch);
  const image = spawnSync("docker", ["image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", tag], { encoding: "utf8" });
  if (image.stdout?.trim() !== platform) {
    log(`build toolchain image ${tag}`);
    await docker(["build", "--platform", platform, "--build-arg", `BASE=${base}`, "-t", tag, "-f", dockerfile, here]);
  }
  return tag;
}

function verifyCachedDarwinDaemons(out, manifest, run, inspect, fingerprint) {
  // electron-builder ships every tarball, including other architectures left by a wider build.
  const archives = new Set();
  for (const target of DARWIN_REMOTE_TARGETS) {
    const files = manifest.targets[target]?.rust;
    if (!files) continue;
    archives.add(files.daemon.file);
    const bytes = archivedExecutable(join(out, files.daemon.file), "moshi-daemon", files.executableSha256);
    assertMachO64(bytes, target.slice("darwin-".length), files.daemon.file);
    assertRustElfPaths(bytes, homedir());
    verifyDarwinBinary(bytes, fingerprint, run, inspect);
  }
  const darwinArchive = /^moshi-daemon-rust-.+-darwin-(arm64|x64)\.tar\.gz$/u;
  return readdirSync(out).every((file) => !darwinArchive.test(file) || archives.has(file));
}

export function canReuseReleaseBundles(checkout, options, { env = process.env, run, inspect, findIdentity } = {}) {
  if (options.force || !options.release) return false;
  if (!options.darwinOnly && (options.engine !== "all" || options.arches.length !== 2)) return false;
  const arches = options.darwinArches?.length ? options.darwinArches : options.darwinOnly ? [hostArch] : [];
  try {
    const required = options.darwinOnly ? [] : [...REMOTE_TARGETS];
    for (const arch of arches) required.push(`darwin-${arch}`);
    const manifest = checkDaemonBundles(checkout, options.out, required);
    // Legacy releases only contain Node. An explicit version must still pass buildVersion.
    if (manifest.schema !== 2 || buildVersion(options, manifest.version) !== manifest.version) return false;
    if (env.SOURCE_DATE_EPOCH && Object.values(manifest.targets).some((engines) =>
      Object.values(engines).some((files) => files.sourceDateEpoch !== Number(env.SOURCE_DATE_EPOCH)))) return false;
    if (env.MOSHI_SIGNED === "1" && DARWIN_REMOTE_TARGETS.some((target) => manifest.targets[target])) {
      return verifyCachedDarwinDaemons(options.out, manifest, run, inspect, darwinSigningFingerprint(env, findIdentity));
    }
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (!process.env.ELO_DARWIN_PREBUILT_DIR && canReuseReleaseBundles(root, options)) {
    log(`up-to-date, reusing verified release bundles in ${options.out}`);
    return;
  }
  if (options.darwinArches.length && process.platform !== "darwin") throw new Error("Darwin builds require macOS");
  const sums = await buildAndPublish(options);
  log(`done: ${options.out}`);
  for (const line of sums) log(line);
}

function publishBundles(publishDir, resolvedOut, cacheDir, rename) {
  const parent = dirname(resolvedOut);
  const lockPath = join(parent, `.remote-daemon-publish-${basename(resolvedOut)}.lock`);
  let lock;
  try {
    lock = openSync(lockPath, "wx", 0o600);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new Error(`Another publisher holds the lock for --out ${resolvedOut}: ${lockPath}`, { cause: error });
  }

  try {
    assertSafeOutDir(resolvedOut, cacheDir);
    const backupRoot = existsSync(resolvedOut) ? mkdtempSync(join(parent, ".remote-daemon-publish-backup-")) : undefined;
    const backupDir = backupRoot && join(backupRoot, "previous");
    let preserveBackup = false;
    try {
      if (backupDir) rename(resolvedOut, backupDir);
      try {
        rename(publishDir, resolvedOut);
      } catch (error) {
        if (backupDir) {
          try {
            rename(backupDir, resolvedOut);
          } catch (restoreError) {
            preserveBackup = true;
            throw new AggregateError([error, restoreError], `Publish failed and the previous output could not be restored. It is preserved in ${backupDir}`);
          }
        }
        throw error;
      }
    } finally {
      if (backupRoot && !preserveBackup) rmSync(backupRoot, { recursive: true, force: true });
    }
  } finally {
    try {
      closeSync(lock);
    } finally {
      unlinkSync(lockPath);
    }
  }
}

/** Keep build inputs and intermediates in the cache, and swap only on the output filesystem. */
export async function buildAndPublish(options, cacheDir = process.env.ELO_REMOTE_DAEMON_CACHE_DIR ||
  join(homedir(), ".cache", "elo-remote-daemon"), build = buildBundles, rename = renameSync) {
  const out = resolve(options.out);
  cacheDir = resolve(cacheDir);
  assertSafeOutDir(out, cacheDir);
  mkdirSync(cacheDir, { recursive: true });
  cacheDir = realpathSync(cacheDir);
  mkdirSync(dirname(out), { recursive: true });
  const parent = realpathSync(dirname(out));
  const resolvedOut = join(parent, basename(out));
  assertSafeOutDir(resolvedOut, cacheDir);

  const workDir = mkdtempSync(join(cacheDir, ".work-"));
  try {
    const artifacts = join(workDir, "artifacts");
    mkdirSync(artifacts);
    const previous = options.darwinOnly && options.merge
      ? await stageLinuxBundles(resolvedOut, artifacts, options.release) : undefined;
    const sums = await build({ ...options, out: artifacts, previous }, cacheDir, workDir);
    const publishDir = mkdtempSync(join(parent, ".remote-daemon-publish-"));
    try {
      for (const file of readdirSync(artifacts)) copyFileSync(join(artifacts, file), join(publishDir, file));
      // The native build can outlive a source edit, including a Node-only change.
      if (previous && options.release) assertCurrentLinuxSources(previous.targets);
      publishBundles(publishDir, resolvedOut, cacheDir, rename);
    } finally {
      rmSync(publishDir, { recursive: true, force: true });
    }
    return sums;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function prepareNode(cacheDir, workDir, pin) {
  log("bundle the daemon (vite.daemon.config.ts)");
  const daemonDir = join(workDir, "daemon");
  const { build } = await import("vite");
  await build({ configFile: join(root, "vite.daemon.config.ts"), root, logLevel: "warn", build: { outDir: daemonDir, emptyOutDir: true } });
  for (const file of ["daemon-entry.js", "moshi-pane.js", "package.json"]) {
    if (!existsSync(join(daemonDir, file))) throw new Error(`daemon bundle is missing ${file}`);
  }
  const nodeBase = `https://nodejs.org/dist/v${pin.version}`;
  const byHash = (sha256) => async (path) => (await sha256File(path)) === sha256;
  const headers = await cachedDownload(cacheDir, pin.headers.file, `${nodeBase}/${pin.headers.file}`, byHash(pin.headers.sha256));
  const packages = {};
  for (const name of nativePackages) {
    const entry = lockEntry(name);
    packages[name] = await cachedDownload(cacheDir, `${name}-${entry.version}.tgz`, entry.resolved, async (path) => (await sriSha512File(path)) === entry.integrity);
  }

  return { daemonDir, nodeBase, byHash, headers, packages, executableSha256: await sha256File(join(daemonDir, "daemon-entry.js")) };
}

async function describeArchive(directory, file) {
  const path = join(directory, file);
  return { file, sha256: await sha256File(path), size: statSync(path).size };
}

function assertCurrentLinuxSources(targets) {
  const hashes = new Map();
  for (const [target, engines] of Object.entries(targets)) {
    for (const [engine, files] of Object.entries(engines)) {
      if (!hashes.has(engine)) hashes.set(engine, computeDaemonSourceHash(root, engine));
      if (files.sourceHash !== hashes.get(engine)) {
        throw new Error(`Cannot merge stale ${target} ${engine} sourceHash. ` +
          "Run npm run build:remote-daemon -- --release --darwin to rebuild Linux and Darwin.");
      }
    }
  }
}

async function stageLinuxBundles(out, stage, release) {
  const path = join(out, "manifest.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error("Cannot merge a non-regular manifest.json");
  const previous = normalizeRemoteDaemonManifest(JSON.parse(readFileSync(path, "utf8")));
  const targets = Object.fromEntries(Object.entries(previous.targets).filter(([name]) => REMOTE_TARGETS.includes(name)));
  if (!Object.keys(targets).length) return;
  if (release) assertCurrentLinuxSources(targets);
  for (const engines of Object.values(targets)) {
    for (const files of Object.values(engines)) {
      for (const archive of [files.daemon, files.runtime].filter(Boolean)) {
        const source = join(out, archive.file);
        const stat = lstatSync(source, { throwIfNoEntry: false });
        if (!stat?.isFile() || stat.size !== archive.size) throw new Error(`Cannot merge missing or invalid ${archive.file}`);
        const copy = join(stage, archive.file);
        copyFileSync(source, copy);
        if (await sha256File(copy) !== archive.sha256) throw new Error(`Cannot merge ${archive.file}: sha256 mismatch`);
      }
    }
  }
  return { ...previous, targets };
}

async function buildNode({ options, arch, cacheDir, workDir, version, epoch, image, pin, node, sourceHash }) {
  const { daemonDir, nodeBase, byHash, headers, packages, executableSha256 } = node;
  const runtime = pin.linux[arch];
  const nodeArchive = await cachedDownload(cacheDir, runtime.file, `${nodeBase}/${runtime.file}`, byHash(runtime.sha256));
  const inDir = join(workDir, `in-${arch}`);
  const outDir = join(workDir, `out-${arch}`);
  rmSync(inDir, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(inDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  copyFileSync(nodeArchive, join(inDir, "node.tar.gz"));
  copyFileSync(headers, join(inDir, "headers.tar.gz"));
  copyFileSync(packages["node-pty"], join(inDir, "node-pty.tgz"));
  copyFileSync(packages["node-addon-api"], join(inDir, "node-addon-api.tgz"));
  execFileSync("cp", ["-R", daemonDir, join(inDir, "daemon")]);
  copyFileSync(join(here, "build-in-container.sh"), join(inDir, "build-in-container.sh"));

  const daemonFile = daemonFilename("node", "linux", arch, version);
  const nodeFile = `node-v${pin.version}-linux-${arch}.tar.gz`;
  log(`build linux-${arch} in ${image}`);
  const started = Date.now();
  await docker([
    "run", "--rm", "--name", `moshi-remote-daemon-build-${arch}-${process.pid}`,
    "--platform", TOOLCHAIN_BASES[arch].platform,
    "-v", `${inDir}:/in:ro`, "-v", `${outDir}:/out`,
    "-e", `ARCH=${arch}`, "-e", `NODE_VERSION=${pin.version}`, "-e", `NAPI_VERSION=${pin.napi}`,
    "-e", `GLIBC_FLOOR=${pin.glibcFloor}`, "-e", `GLIBCXX_FLOOR=${pin.glibcxxFloor}`, "-e", `DAEMON_FILE=${daemonFile}`, "-e", `NODE_FILE=${nodeFile}`,
    "-e", `SOURCE_DATE_EPOCH=${epoch}`,
    image, "sh", "/in/build-in-container.sh",
  ]);
  log(`linux-${arch} built in ${Math.round((Date.now() - started) / 1000)} s`);

  const report = JSON.parse(readFileSync(join(outDir, "build-report.json"), "utf8"));
  renameSync(join(outDir, daemonFile), join(options.out, daemonFile));
  renameSync(join(outDir, nodeFile), join(options.out, nodeFile));
  return {
    sourceHash,
    executableSha256,
    daemon: await describeArchive(options.out, daemonFile),
    runtime: {
      ...await describeArchive(options.out, nodeFile),
      dirName: report.nodeDirName,
      executableSha256: report.nodeExecutableSha256,
      officialArchive: runtime.file,
      officialSha256: runtime.sha256,
    },
    ptyGlibcMax: report.ptyGlibcMax,
    ptyGlibcxxMax: report.ptyGlibcxxMax,
    buildGlibc: report.buildGlibc,
  };
}

const PACK_RUST = String.raw`
readelf -h /in/moshi-daemon | grep -F "$ELF_MACHINE"
readelf -l /in/moshi-daemon > /tmp/program-headers
readelf -d /in/moshi-daemon > /tmp/dynamic
readelf -S /in/moshi-daemon > /tmp/sections
! grep -q INTERP /tmp/program-headers || exit 1
! grep -q '(NEEDED)' /tmp/dynamic || exit 1
! grep -q '\.symtab' /tmp/sections || exit 1
/in/moshi-daemon version
cd /in
tar --sort=name --owner=0 --group=0 --numeric-owner --mode=755 --mtime="@$SOURCE_DATE_EPOCH" \
  --format=gnu -cf /out/moshi-daemon.tar moshi-daemon
gzip -n -9 /out/moshi-daemon.tar
`;

function absolutePaths(path) {
  const absolute = resolve(root, path);
  return existsSync(absolute) ? [...new Set([absolute, realpathSync(absolute)])] : [absolute];
}

export function rustPathFlags({ env, home, checkout, targetDir }) {
  const mappings = new Map();
  for (const [path, prefix] of [
    [home, "/build-home"], [env.CARGO_HOME || join(home, ".cargo"), "/cargo"],
    [checkout, "/src"], [targetDir, "/target"],
  ]) {
    if (path) for (const absolute of absolutePaths(path)) mappings.set(absolute, prefix);
  }
  // rustc uses the last matching mapping. Put specific prefixes after their parents.
  const remaps = [...mappings].sort(([a], [b]) => a.length - b.length)
    .map(([path, prefix]) => `--remap-path-prefix=${path}=${prefix}`);
  const inherited = env.CARGO_ENCODED_RUSTFLAGS !== undefined
    ? env.CARGO_ENCODED_RUSTFLAGS.split("\x1f") : (env.RUSTFLAGS ?? "").split(" ");
  // This is Cargo's whitespace-safe representation of RUSTFLAGS.
  return [...inherited.filter(Boolean), ...remaps].join("\x1f");
}

export function assertRustElfPaths(binary, home) {
  if (/\/Users\/|\/home\/[a-z0-9_.-]+(?=\/|[^!-~]|$)/iu.test(binary.toString("latin1"))
    || absolutePaths(home).some((path) => path !== "/" && binary.includes(path))) {
    throw new Error("Rust binary failed developer home path audit. Check the Cargo path remapping before packaging.");
  }
}

export function rustTargetDir(arch, env = process.env) {
  return env.CARGO_TARGET_DIR ? resolve(root, env.CARGO_TARGET_DIR)
    : join(env.HOME || homedir(), ".cargo", "elo-remote-daemon-target", arch);
}

export const DARWIN_RUST_TARGETS = [
  { platform: "darwin", arch: "arm64", target: "aarch64-apple-darwin", cputype: 0x0100000c },
  { platform: "darwin", arch: "x64", target: "x86_64-apple-darwin", cputype: 0x01000007 },
];

export function assertMachO64(binary, arch, file) {
  const spec = DARWIN_RUST_TARGETS.find((target) => target.arch === arch);
  if (!spec || binary.length < 32 || binary.readUInt32LE(0) !== 0xfeedfacf ||
      binary.readUInt32LE(4) !== spec.cputype || binary.readUInt32LE(12) !== 2) {
    throw new Error(`Expected a Mach-O 64-bit ${arch} executable in ${file}`);
  }
}

export function packDeterministicTarGz(entryName, binaryBytes, epochSeconds) {
  const require = createRequire(import.meta.url);
  const { Header } = createRequire(require.resolve("app-builder-lib"))("tar");
  const header = new Header({
    path: entryName, size: binaryBytes.length, type: "File", mode: 0o755,
    uid: 0, gid: 0, uname: "", gname: "", mtime: new Date(Number(epochSeconds) * 1000),
  });
  // Buffer.alloc supplies both the member padding and the two ustar end blocks.
  const tarBuf = Buffer.alloc(512 + Math.ceil(binaryBytes.length / 512) * 512 + 1024);
  if (header.encode(tarBuf)) throw new Error(`Cannot represent ${entryName} in a ustar header`);
  binaryBytes.copy(tarBuf, 512);
  const gz = gzipSync(tarBuf, { level: 9 });
  gz.fill(0, 4, 8);
  gz[9] = 3; // Unix, independent of the host zlib.
  return gz;
}

function listSigningIdentities() {
  return execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], {
    encoding: "utf8", stdio: "pipe",
  });
}

export function resolveDarwinSigningIdentity(env = process.env, findIdentity = listSigningIdentities) {
  if (env.MOSHI_SIGNED !== "1") return "-";
  const configured = env.CSC_NAME?.trim();
  if (configured === "-") throw new Error("MOSHI_SIGNED=1 requires a Developer ID Application identity. Remove CSC_NAME=-.");
  if (configured) return configured;
  let identities;
  try {
    identities = findIdentity();
  } catch (cause) {
    throw new Error("Cannot query the Keychain for a Developer ID Application signing identity", { cause });
  }
  const identity = /"(Developer ID Application: [^"\r\n]+)"/u.exec(identities)?.[1];
  if (!identity) throw new Error("MOSHI_SIGNED=1 requires a Developer ID Application signing identity in the Keychain or CSC_NAME");
  return identity;
}

export function signDarwinBinary(staged, identity, run = execFileSync, inspect = spawnSync) {
  if (identity === "-") {
    run("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", staged], { stdio: "pipe" });
    return;
  }
  const details = afterSign.signRustDaemon(staged, identity, undefined, run, inspect);
  if (!afterSign.hasTimestampedDeveloperId(details)) {
    throw new Error(`Expected a timestamped Developer ID Application signature on ${staged}`);
  }
}

// Renewals can keep the same display name. Pin the exact Keychain certificate
// for signing and compare its fingerprint again on cache hits.
export function darwinSigningFingerprint(env = process.env, findIdentity = listSigningIdentities) {
  if (env.MOSHI_SIGNED !== "1") return "-";
  const listed = findIdentity();
  const name = resolveDarwinSigningIdentity(env, () => listed);
  const found = [...listed.matchAll(/([0-9a-f]{40})\s+"(Developer ID Application: [^"\r\n]+)"/giu)]
    .filter(([, hash, label]) => hash.toUpperCase() === name.toUpperCase() || label.includes(name));
  const exact = found.filter(([, , label]) => label === name);
  const matches = exact.length ? exact : found;
  if (matches.length !== 1) throw new Error("Expected one Developer ID Application certificate. Set CSC_NAME to its fingerprint.");
  return matches[0][1].toUpperCase();
}

export function verifyDarwinBinary(bytes, fingerprint, run = execFileSync, inspect = spawnSync) {
  const dir = mkdtempSync(join(tmpdir(), "elo-signature-"));
  try {
    const binary = join(dir, "binary");
    writeFileSync(binary, bytes, { mode: 0o700 });
    if (fingerprint === "-") {
      run("/usr/bin/codesign", ["--verify", "--strict", binary], { stdio: "pipe" });
      return;
    }
    const details = afterSign.verifyRustDaemonSignature(binary, run, inspect);
    if (!afterSign.hasTimestampedDeveloperId(details)) throw new Error("Missing timestamped Developer ID signature");
    const prefix = join(dir, "certificate");
    run("/usr/bin/codesign", ["--display", `--extract-certificates=${prefix}`, binary], { stdio: "pipe" });
    const leaf = createHash("sha1").update(readFileSync(`${prefix}0`)).digest("hex").toUpperCase();
    if (leaf !== fingerprint) throw new Error("Cached Developer ID certificate does not match the selected identity");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function darwinBuildInputs(name, arch, sourceHash) {
  if (process.platform !== "darwin") throw new Error("Darwin builds require macOS");
  const fingerprint = darwinSigningFingerprint();
  const dir = process.env.ELO_DARWIN_PREBUILT_DIR;
  if (!dir) return { fingerprint };
  const path = join(dir, name);
  if (!lstatSync(path).isFile()) throw new Error(`Invalid Darwin input for ${name}`);
  const bytes = readFileSync(path);
  assertMachO64(bytes, arch, name);
  assertRustElfPaths(bytes, homedir());
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const expected = JSON.parse(readFileSync(`${path}.json`, "utf8"));
  if (!sourceHash || expected.sourceHash !== sourceHash || expected.sha256 !== sha256) {
    throw new Error(`Changed Darwin input for ${name}`);
  }
  return { fingerprint, prebuilt: { bytes, sha256 } };
}

// All native packages sign a private copy. Signing modifies the executable, so
// validation, hashing and packaging must use the bytes after codesign.
export function buildSignedDarwinBinary({ name, arch, targetDir, stage, epoch, native = darwinBuildInputs(name, arch) }) {
  if (process.platform !== "darwin") throw new Error(`Building ${name} for Darwin requires macOS`);
  const spec = DARWIN_RUST_TARGETS.find((target) => target.arch === arch);
  if (!spec) throw new Error(`Unsupported Darwin architecture: ${arch}`);
  const home = process.env.HOME || homedir();
  if (!native.prebuilt) {
    const cargo = process.env.CARGO ?? (existsSync(join(home, ".cargo/bin/cargo")) ? join(home, ".cargo/bin/cargo") : "cargo");
    mkdirSync(targetDir, { recursive: true });
    execFileSync(cargo, ["build", "--locked", "--release", "--package", name,
      ...(name === "moshi-daemon" ? [] : ["--bin", name]), "--target", spec.target], {
      cwd: root, stdio: "inherit",
      env: {
        ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_PROFILE_RELEASE_STRIP: "symbols",
        CARGO_ENCODED_RUSTFLAGS: rustPathFlags({ env: process.env, home, checkout: root, targetDir }),
        SOURCE_DATE_EPOCH: String(epoch),
      },
    });
  }
  const temporary = mkdtempSync(join(stage, ".sign-"));
  try {
    const staged = join(temporary, name);
    if (native.prebuilt) writeFileSync(staged, native.prebuilt.bytes, { mode: 0o755 });
    else copyFileSync(join(targetDir, spec.target, "release", name), staged);
    signDarwinBinary(staged, native.fingerprint);
    const bytes = readFileSync(staged);
    assertMachO64(bytes, arch, name);
    assertRustElfPaths(bytes, home);
    if (name === "moshi-daemon" && arch === process.arch) execFileSync(staged, ["version"], { stdio: "inherit" });
    return bytes;
  } finally {
    rmSync(temporary, { recursive: true, force: true });
  }
}

async function buildDarwinRust({ options, arch, version, epoch, sourceHash, native }) {
  const file = daemonFilename("rust", "darwin", arch, version);
  const bytes = buildSignedDarwinBinary({
    name: "moshi-daemon", arch, stage: options.out, targetDir: rustTargetDir(`darwin-${arch}`), epoch, native,
  });
  writeFileSync(join(options.out, file), packDeterministicTarGz("moshi-daemon", bytes, epoch));
  const daemon = await describeArchive(options.out, file);
  log(`darwin-${arch} Rust signed Mach-O ${bytes.length} bytes, ${file} ${daemon.size} bytes`);
  return {
    daemon, sourceHash, executableSize: bytes.length, executableSha256: createHash("sha256").update(bytes).digest("hex"),
    sourceDateEpoch: Number(epoch),
  };
}

async function buildRust({ options, arch, workDir, version, epoch, image, sourceHash }) {
  const triple = arch === "x64" ? "x86_64-unknown-linux-musl" : "aarch64-unknown-linux-musl";
  const targetDir = rustTargetDir(arch);
  mkdirSync(targetDir, { recursive: true });
  const home = process.env.HOME || homedir();
  const targetEnv = triple.toUpperCase().replaceAll("-", "_");
  const cargo = process.env.CARGO ?? (process.env.HOME && existsSync(join(process.env.HOME, ".cargo/bin/cargo"))
    ? join(process.env.HOME, ".cargo/bin/cargo") : "cargo");
  log(`cross-compile ${triple} using Cargo and rust-lld`);
  try {
    await new Promise((resolve, reject) => {
      const child = spawn(cargo, ["build", "--locked", "--release", "--package", "moshi-daemon", "--target", triple], {
        cwd: root,
        env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_PROFILE_RELEASE_STRIP: "symbols",
          CARGO_ENCODED_RUSTFLAGS: rustPathFlags({ env: process.env, home, checkout: root, targetDir }),
          [`CARGO_TARGET_${targetEnv}_LINKER`]: "rust-lld", SOURCE_DATE_EPOCH: epoch },
        stdio: "inherit",
      });
      child.once("error", reject);
      child.once("close", (code, signal) => code === 0 ? resolve() : reject(new Error(signal ?? `status ${code}`)));
    });
  } catch (error) {
    throw new Error(`Rust ${triple} build failed (${error.message}). Install the repo's Rust toolchain and ${triple} target with rustup; use --engine node for a Node-only build.`);
  }
  const binaryDir = join(targetDir, triple, "release");
  const packed = join(workDir, `rust-pack-${arch}`);
  mkdirSync(packed);
  // Docker validates and packs the host-built ELF. Mount it under a stable container path.
  await docker(["run", "--rm", "--platform", TOOLCHAIN_BASES[arch].platform, "--network", "none",
    "-v", `${binaryDir}:/in:ro`, "-v", `${packed}:/out`,
    "-e", `ELF_MACHINE=${arch === "x64" ? "Advanced Micro Devices X86-64" : "AArch64"}`,
    "-e", `SOURCE_DATE_EPOCH=${epoch}`, image, "sh", "-ec", PACK_RUST]);
  const file = daemonFilename("rust", "linux", arch, version);
  const archive = join(packed, "moshi-daemon.tar.gz");
  const packagedElf = execFileSync("tar", ["-xOzf", archive, "moshi-daemon"], { maxBuffer: 64 * 1024 * 1024 });
  assertRustElfPaths(packagedElf, home);
  renameSync(archive, join(options.out, file));
  const daemon = await describeArchive(options.out, file);
  const executableSize = packagedElf.length;
  log(`linux-${arch} Rust stripped ELF ${executableSize} bytes, ${file} ${daemon.size} bytes`);
  return { daemon, sourceHash, executableSize, executableSha256: createHash("sha256").update(packagedElf).digest("hex") };
}

function daemonFilename(engine, platform, arch, version) {
  return `moshi-daemon${engine === "rust" ? "-rust" : ""}-${version}-${platform}-${arch}.tar.gz`;
}

function archivedExecutable(path, member, expected) {
  const bytes = execFileSync("tar", ["-xOzf", path, member], { maxBuffer: 64 * 1024 * 1024, stdio: "pipe" });
  if (!bytes.length || createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error(`Unexpected ${member} executable hash`);
  }
  return bytes;
}

// Keep versioned names and install IDs out of the cache. The clock belongs to
// the tar headers, so an explicit SOURCE_DATE_EPOCH cannot reuse a different one.
export function remoteArtifactCache({ cacheDir, engine, platform, arch, sourceHash, protocol, epoch, pin, native }) {
  const runtime = engine === "node" ? pin.linux[arch] : undefined;
  const cache = artifactCache(cacheDir, [
    "remote-daemon", engine, platform, arch, sourceHash, protocol, String(epoch),
    runtime ? pin : null, native?.fingerprint, native?.prebuilt?.sha256,
    engine === "rust" ? process.env.CARGO_ENCODED_RUSTFLAGS ?? process.env.RUSTFLAGS : null,
  ]);
  return {
    save(out, files) {
      const names = [files.daemon.file];
      if (runtime) names.push(files.runtime.file);
      cache.save(out, names, files);
    },
    restore(out, version) {
      const file = daemonFilename(engine, platform, arch, version);
      const names = [file];
      if (runtime) names.push(runtime.file);
      return cache.restore(out, names, (files, [daemon, node]) => {
        if (files.sourceHash !== sourceHash || files.daemon.sha256 !== daemon.sha256
          || files.sourceDateEpoch !== Number(epoch)) throw new Error("Mismatched daemon inputs");
        const result = { ...files, daemon: { file, ...daemon } };
        const bytes = archivedExecutable(join(out, file), runtime ? "./daemon-entry.js" : "moshi-daemon", files.executableSha256);
        if (runtime) {
          const entry = files.runtime;
          if (entry.sha256 !== node.sha256 || entry.officialArchive !== runtime.file
            || entry.officialSha256 !== runtime.sha256 || entry.dirName !== `node-v${pin.version}-linux-${arch}`
            || !/^[a-f0-9]{64}$/u.test(entry.executableSha256)) throw new Error("Mismatched Node runtime pin");
          result.runtime = { ...entry, ...node, file: runtime.file };
        } else {
          assertRustElfPaths(bytes, homedir());
          if (bytes.length !== files.executableSize) throw new Error("Mismatched Rust executable size");
          if (platform === "darwin") {
            assertMachO64(bytes, arch, file);
            verifyDarwinBinary(bytes, native.fingerprint);
          } else if (bytes.length < 64 || bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1
            || bytes.readUInt16LE(18) !== (arch === "x64" ? 62 : 183)) {
            throw new Error("Mismatched Rust ELF architecture");
          }
        }
        return result;
      });
    },
  };
}

export async function buildBundles(options, cacheDir, workDir, buildDarwin = buildDarwinRust) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const { previous, darwinArches = [] } = options;
  const protocol = protocolVersion();
  if (previous && (previous.protocolVersion !== protocol || (options.version && previous.version !== options.version)
    || (options.release && previous.buildMode !== "release"))) {
    throw new Error("Cannot merge Linux bundles with a different protocol, version or release mode");
  }
  const engines = options.engine === "all" ? ["node", "rust"] : [options.engine];
  const inputEngines = new Set(engines);
  if (darwinArches.length) inputEngines.add("rust");
  const inputs = Object.fromEntries([...inputEngines].map((engine) => {
    const files = daemonBuildInputs(root, engine);
    return [engine, { sourceHash: files.sourceHash, epoch: sourceDateEpoch(root, files) }];
  }));
  const pin = engines.includes("node") ? JSON.parse(readFileSync(join(here, "node-runtime-pin.json"), "utf8")) : undefined;
  // A merge extends the earlier build, including its development version and Node pin.
  const release = options.release || previous?.buildMode === "release";
  let dockerReady = false;
  function ensureDocker() {
    if (!dockerReady) assertDockerAvailable();
    dockerReady = true;
  }
  let nodeBuild;
  function nodeInputs() {
    ensureDocker();
    return nodeBuild ??= prepareNode(cacheDir, workDir, pin);
  }
  const developmentNode = pin && !release && await nodeInputs();
  const version = buildVersion({ ...options, release, version: previous?.version ?? options.version }, pkg.version,
    developmentNode ? statSync(join(developmentNode.daemonDir, "daemon-entry.js")).mtimeMs : Date.now());
  log(`version ${version}`);

  const pendingWrites = [];
  async function cachedBuild(platform, arch, engine, build) {
    const native = platform === "darwin" && buildDarwin === buildDarwinRust
      ? darwinBuildInputs("moshi-daemon", arch, inputs.rust.sourceHash) : undefined;
    const input = { options, platform, engine, arch, cacheDir, workDir, version, protocol, pin, native, ...inputs[engine] };
    const cache = release && (platform === "linux" || native) ? remoteArtifactCache(input) : undefined;
    if (cache && !options.force) {
      const files = cache.restore(options.out, version);
      if (files) {
        log(`reusing verified ${platform}-${arch} ${engine} archives`);
        return files;
      }
    }
    const files = { ...await build(input), sourceDateEpoch: Number(input.epoch) };
    if (cache) pendingWrites.push(() => cache.save(options.out, files));
    return files;
  }

  // Let every container finish before shared staging is removed on failure.
  const linuxArches = options.darwinOnly ? [] : options.arches;
  const results = await Promise.allSettled(linuxArches.map(async (arch) => {
    let image;
    const files = {};
    for (const engine of engines) {
      files[engine] = await cachedBuild("linux", arch, engine, async (input) => {
        ensureDocker();
        image ??= await toolchainImage(arch);
        return engine === "node"
          ? buildNode({ ...input, image, node: await nodeInputs() })
          : buildRust({ ...input, image });
      });
    }
    return [`linux-${arch}`, files];
  }));
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length > 0) {
    throw new Error(failures.map((result) => result.reason.message).join("\n"));
  }
  const targets = { ...previous?.targets, ...Object.fromEntries(results.map((result) => result.value)) };
  for (const arch of darwinArches) {
    targets[`darwin-${arch}`] = { rust: await cachedBuild("darwin", arch, "rust", buildDarwin) };
  }
  for (const engine of inputEngines) {
    if (inputs[engine].sourceHash !== computeDaemonSourceHash(root, engine)) {
      throw new Error(`${engine} daemon build inputs changed during the build. Run npm run build:remote-daemon -- --release again.`);
    }
  }
  if (release && version !== JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version) {
    throw new Error("Release version changed during the daemon build");
  }
  // Preserve the schema-2 summary field. The exact packing time lives on each engine.
  const epoch = Math.max(previous?.sourceDateEpoch ?? 0, ...Object.values(inputs).map((input) => Number(input.epoch)));
  const previousPin = previous?.nodeVersion && { version: previous.nodeVersion, glibcFloor: previous.glibcFloor };
  const manifest = createBuildManifest({ version, release, pin: pin ?? previousPin, epoch, targets,
    protocolVersion: protocol, nodePtyVersion: pin ? lockEntry("node-pty").version : previous?.nodePtyVersion,
  });
  for (const save of pendingWrites) save();
  writeFileSync(join(options.out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const sums = [];
  for (const target of Object.values(manifest.targets)) {
    for (const files of Object.values(target)) {
      for (const file of [files.daemon, files.runtime].filter(Boolean)) sums.push(`${file.sha256}  ${file.file}`);
    }
  }
  sums.push(`${await sha256File(join(options.out, "manifest.json"))}  manifest.json`);
  writeFileSync(join(options.out, "SHA256SUMS"), `${sums.join("\n")}\n`);
  return sums;
}

// Importing the build helpers for offline tests must not start a build.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[remote-daemon] ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
