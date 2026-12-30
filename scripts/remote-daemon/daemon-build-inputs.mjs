// Shared manifest contract for the build, release gate and Electron main process.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { daemonCargoInputs } from "./cargo-inputs.mjs";

const FIX = "Run npm run build:remote-daemon -- --release, then retry npm run package:mac.";
const SHA256 = /^[a-f0-9]{64}$/u;
const SAFE_NAME = /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*$/u;
const ARCHIVE = /^[A-Za-z0-9_+-][A-Za-z0-9._+-]*\.tar\.gz$/u;
const VERSION = /^(?!\.)[0-9A-Za-z.+_-]+$/u;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const REMOTE_TARGETS = ["linux-x64", "linux-arm64"];
export const DARWIN_REMOTE_TARGETS = ["darwin-arm64", "darwin-x64"];
export const ALL_REMOTE_TARGETS = [...REMOTE_TARGETS, ...DARWIN_REMOTE_TARGETS];
export const REMOTE_ENGINES = ["node", "rust"];

function requireField(condition, field) {
  if (!condition) throw new Error(`invalid ${field}`);
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
const positiveInt = (value) => Number.isSafeInteger(value) && value > 0;

function archive(value, field, legacy) {
  requireField(record(value) && matches(value.file, legacy ? SAFE_NAME : ARCHIVE)
    && matches(value.sha256, SHA256) && positiveInt(value.size), `${field} archive`);
}

function nodeRuntime(runtime, field, legacy) {
  archive(runtime, field, legacy);
  requireField(matches(runtime.dirName, SAFE_NAME) && matches(runtime.executableSha256, SHA256), `${field} executable`);
}

export function computeInstallId(appVersion, target, engine, protocol, files) {
  const digest = sha256(JSON.stringify([2, appVersion, target, engine, protocol, files.sourceHash,
    files.daemon.sha256, files.executableSha256, files.runtime?.sha256 ?? null]));
  return `${engine}-${digest}`;
}

function legacyInstallId(manifest) {
  if (!manifest.sourceHash) return manifest.version;
  const archives = Object.keys(manifest.targets).sort().map((target) => [target,
    manifest.targets[target].daemon.sha256, manifest.targets[target].node.sha256]);
  return `${manifest.version}-build.${sha256(JSON.stringify([manifest.sourceHash, archives]))}`;
}

/** Validate the wire format and normalize legacy entries to engine-tagged targets. */
export function normalizeRemoteDaemonManifest(manifest) {
  requireField(record(manifest) && [1, 2].includes(manifest.schema), "manifest schema");
  const legacy = manifest.schema === 1;
  requireField(matches(manifest.version, VERSION), "version");
  requireField(positiveInt(manifest.protocolVersion), "protocolVersion");
  requireField(manifest.buildMode === "release" || manifest.buildMode === "development"
    || (legacy && manifest.buildMode === undefined), "buildMode");
  requireField(record(manifest.targets), "targets");
  const targets = Object.entries(manifest.targets);
  requireField(legacy || targets.length > 0, "targets");
  // Reject Darwin Node entries before checking the Linux runtime pin, even
  // in a manifest that otherwise contains only Rust engines.
  for (const [name, target] of targets) {
    if (DARWIN_REMOTE_TARGETS.includes(name) && record(target)) {
      requireField(!Object.hasOwn(target, "node"), `${name} node`);
    }
  }
  const hasNode = legacy || targets.some(([, target]) => record(target) && Object.hasOwn(target, "node"));
  if (hasNode) {
    requireField(matches(manifest.nodeVersion, /^\d+\.\d+\.\d+$/u), "nodeVersion");
    requireField(matches(manifest.glibcFloor, /^\d+\.\d+$/u), "glibcFloor");
  }
  if (legacy) {
    requireField(manifest.sourceHash === undefined || matches(manifest.sourceHash, SHA256), "sourceHash");
    for (const [name, files] of targets) {
      requireField(record(files), name);
      archive(files.daemon, `${name} daemon`, true);
      nodeRuntime(files.node, `${name} node`, true);
    }
    const installId = legacyInstallId(manifest);
    return { ...manifest, targets: Object.fromEntries(targets.map(([name, files]) => [name, {
      node: { engine: "node", installId, sourceHash: manifest.sourceHash, daemon: files.daemon, runtime: files.node },
    }])) };
  }
  requireField(targets.length > 0, "targets");
  const archives = new Set();
  for (const [name, engines] of targets) {
    requireField(ALL_REMOTE_TARGETS.includes(name) && record(engines) && Object.keys(engines).length > 0, name);
    for (const [engine, files] of Object.entries(engines)) {
      const field = `${name} ${engine}`;
      if (DARWIN_REMOTE_TARGETS.includes(name)) requireField(engine === "rust", field);
      requireField(REMOTE_ENGINES.includes(engine) && record(files) && files.engine === engine, field);
      archive(files.daemon, `${field} daemon`, false);
      requireField(matches(files.sourceHash, SHA256) && matches(files.executableSha256, SHA256), `${field} hashes`);
      if (engine === "node") nodeRuntime(files.runtime, `${field} runtime`, false);
      else requireField(files.runtime === undefined, `${field} runtime`);
      requireField(files.installId === computeInstallId(manifest.version, name, engine, manifest.protocolVersion, files), `${field} installId`);
      for (const entry of [files.daemon, files.runtime].filter(Boolean)) {
        requireField(!archives.has(entry.file), `${field} duplicate archive ${entry.file}`);
        archives.add(entry.file);
      }
    }
  }
  return manifest;
}

function nodePackageInputs(read) {
  // Vite emits a fixed module marker. Keep the app version in the manifest and
  // install ID while preserving the binary and archive clock across version bumps.
  const { dependencies, devDependencies, overrides } = JSON.parse(read("package.json"));
  const lock = JSON.parse(read("package-lock.json"));
  delete lock.version;
  if (lock.packages?.[""]) delete lock.packages[""].version;
  return { "package.json": { dependencies, devDependencies, overrides }, "package-lock.json": lock };
}

function rustWorkspaceInputs(read) {
  const { lock, config, directories } = daemonCargoInputs(read);
  return { "Cargo.lock": lock, "Cargo.toml": { config, directories } };
}

// Stable even if Cargo reorders workspace entries or expands abbreviated dependency IDs.
const canonical = (value) => JSON.stringify(value, (_, item) => record(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);

/** Share the exact same full files and partial-file projections with the Git clock. */
export function daemonBuildInputs(root, engine = "node") {
  const paths = [];
  const add = (file) => paths.push(file);
  const walk = (directory, include = () => true) => {
    for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
      const file = `${directory}/${entry.name}`;
      if (file === "src/shared/uplink") continue;
      if (entry.isDirectory()) walk(file, include);
      else if (include(entry.name)) add(file);
    }
  };
  const production = (name) => !/\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(name);
  const project = engine === "rust" ? rustWorkspaceInputs : nodePackageInputs;
  const partial = project((file) => readFileSync(join(root, file), "utf8"));
  for (const file of ["build-remote-daemon.mjs", "daemon-build-inputs.mjs", "Dockerfile"]) {
    add(`scripts/remote-daemon/${file}`);
  }
  if (engine === "rust") {
    add("scripts/remote-daemon/cargo-inputs.mjs");
    for (const directory of partial["Cargo.toml"].directories) walk(directory);
    add("rust-toolchain.toml");
    add("src/daemon/protocol/daemon-protocol.ts");
    for (const file of [".cargo/config", ".cargo/config.toml"]) if (existsSync(join(root, file))) add(file);
  } else {
    for (const directory of ["src/daemon", "src/shared",
      "node_modules/@xterm/headless-daemon", "node_modules/@xterm/addon-serialize-daemon"]) walk(directory, production);
    // daemon-control-client imports the pipe bridge into the moshi-pane bundle.
    for (const file of ["src/main/daemon/windows-daemon-host.ts", "vite.daemon.config.ts",
      "scripts/remote-daemon/build-in-container.sh", "scripts/remote-daemon/node-runtime-pin.json"]) add(file);
  }
  const inputs = paths.map((file) => [file, sha256(readFileSync(join(root, file)))]);
  for (const [file, value] of Object.entries(partial)) inputs.push([file, sha256(canonical(value))]);
  const sourceHash = sha256(JSON.stringify(inputs.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)));
  return { sourceHash, paths, sharedPaths: Object.keys(partial), projectShared: (read) => canonical(project(read)) };
}

/** Paths and bytes, independent of checkout path, Git history and mtimes. */
export function computeDaemonSourceHash(root, engine = "node") {
  return daemonBuildInputs(root, engine).sourceHash;
}

export function createBuildManifest({ version, release, protocolVersion, pin, nodePtyVersion, epoch, targets }) {
  const manifest = {
    schema: 2,
    version,
    buildMode: release ? "release" : "development",
    protocolVersion,
    ...(pin ? { glibcFloor: pin.glibcFloor, nodeVersion: pin.version, nodePtyVersion } : {}),
    sourceDateEpoch: Number(epoch),
    targets: Object.fromEntries(Object.entries(targets).map(([target, engines]) => [target,
      Object.fromEntries(Object.entries(engines).map(([engine, files]) => [engine, {
        ...files, engine, installId: computeInstallId(version, target, engine, protocolVersion, files),
      }]))])),
  };
  return normalizeRemoteDaemonManifest(manifest);
}

/** No build, network or Docker: verify the provenance and every archive about to be shipped. */
export function checkRemoteDaemonRelease(root, out) {
  return checkDaemonBundles(root, out, REMOTE_TARGETS);
}

// Native-only builds may be reused locally without satisfying the Linux release gate.
export function checkDaemonBundles(root, out = join(root, "out/remote-daemon"), requiredTargets = REMOTE_TARGETS) {
  const stale = (reason) => { throw new Error(`Remote daemon bundle is stale: ${reason}. ${FIX}`); };
  let manifest;
  try { manifest = normalizeRemoteDaemonManifest(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"))); }
  catch (error) { stale(`manifest.json is missing or invalid (${error.message})`); }
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  if (manifest.buildMode !== "release" || /-dev(?:[.+_-]|$)/u.test(manifest.version)) {
    stale(`manifest.json is not a release build (${manifest.version})`);
  }
  if (manifest.version !== version) stale(`manifest version ${manifest.version} does not match package.json ${version}`);
  const hashes = new Map();
  const targets = new Set(requiredTargets);
  if (manifest.schema === 2) {
    for (const target of ALL_REMOTE_TARGETS) if (manifest.targets[target]) targets.add(target);
  }
  for (const target of targets) {
    if (!manifest.targets[target]) stale(`manifest.json is missing ${target}`);
    const darwin = DARWIN_REMOTE_TARGETS.includes(target);
    const engines = darwin ? ["rust"] : manifest.schema === 1 ? ["node"] : REMOTE_ENGINES;
    for (const engine of engines) {
      const files = manifest.targets[target][engine];
      if (!files) stale(`manifest.json is missing ${target} ${engine}`);
      if (!hashes.has(engine)) {
        try { hashes.set(engine, computeDaemonSourceHash(root, engine)); }
        catch (error) { stale(`cannot read the current ${engine} daemon sources (${error.message})`); }
      }
      if (files.sourceHash !== hashes.get(engine)) stale(`${target} ${engine} sourceHash does not match the current daemon sources or build inputs`);
      for (const file of [files.daemon, files.runtime].filter(Boolean)) {
        if (!ARCHIVE.test(file.file)) stale(`invalid archive name for ${target} ${engine}`);
        const path = join(out, file.file);
        let valid = false;
        try {
          const stat = darwin ? lstatSync(path) : statSync(path);
          valid = stat.isFile() && stat.size === file.size && sha256(readFileSync(path)) === file.sha256;
        } catch { /* Report the exact archive below. */ }
        if (!valid) stale(`${file.file} is missing or does not match its size/sha256`);
      }
    }
  }
  return manifest;
}
