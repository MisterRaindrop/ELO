const { execFileSync } = require("node:child_process");
const { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } = require("node:fs");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { basename, dirname, join, resolve } = require("node:path");
const { Arch } = require("electron-builder");
const { assertClean, auditApp } = require("./audit-package.cjs");
const { configureRustDaemonSigning, rustDaemonPath, signRustDaemon, verifyRustDaemonSignature } = require("./after-sign.cjs");

const fromBuilder = createRequire(require.resolve("app-builder-lib"));
const { extractAll, extractFile, getRawHeader, listPackage } = fromBuilder("@electron/asar");
const { flipFuses, FuseVersion, FuseV1Options } = fromBuilder("@electron/fuses");

const DAEMON_APP_NAME = "Moshi Hub Daemon.app";
const DAEMON_DISPLAY_NAME = "Moshi Hub Daemon";
// Electron's macOS startup (OverrideFrameworkBundlePath) only walks up from
// Contents/Frameworks/<app>/Contents/MacOS/<bin> to Electron Framework.framework
// when the executable name ends with " Helper".
const DAEMON_EXECUTABLE_NAME = "Moshi Hub Daemon Helper";
const DAEMON_BUNDLE_ID = "com.misterraindrop.moshihub.daemon";

// Exact package names keep production dependencies shared with the renderer eligible for packaging.
const rendererOnlyPackages = [
  "@xterm/addon-fit",
  "@xterm/addon-image",
  "@xterm/addon-ligatures",
  "@xterm/addon-search",
  "@xterm/addon-web-links",
  "@xterm/addon-webgl",
  "livekit-client",
  "mermaid",
  "monaco-editor",
  "react",
  "react-dom",
  "react-markdown",
  "remark-gfm",
];
const rendererOnlyPath = new RegExp(`(?:^|/)node_modules/(?:${rendererOnlyPackages.map(escapeRegExp).join("|")})(?:/|$)`, "i");

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function setPlistValue(plistPath, key, type, value) {
  try {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, plistPath], {
      stdio: "pipe",
    });
  } catch {
    execFileSync("/usr/libexec/PlistBuddy", ["-c", `Add :${key} ${type} ${value}`, plistPath], {
      stdio: "pipe",
    });
  }
}

function createDaemonHostApp(appPath, productName = basename(appPath, ".app")) {
  const frameworksDir = join(appPath, "Contents", "Frameworks");
  const sourceHelperApp = join(frameworksDir, `${productName} Helper.app`);
  if (!existsSync(sourceHelperApp)) {
    throw new Error(`Expected Electron helper app is missing: ${sourceHelperApp}`);
  }

  const daemonAppPath = join(frameworksDir, DAEMON_APP_NAME);
  rmSync(daemonAppPath, { recursive: true, force: true });
  cpSync(sourceHelperApp, daemonAppPath, { recursive: true, verbatimSymlinks: true });

  // Remove any inherited signature so @electron/osx-sign or ad-hoc signing signs cleanly.
  rmSync(join(daemonAppPath, "Contents", "_CodeSignature"), { recursive: true, force: true });

  const macOsDir = join(daemonAppPath, "Contents", "MacOS");
  const sourceExecutable = join(macOsDir, `${productName} Helper`);
  const daemonExecutable = join(macOsDir, DAEMON_EXECUTABLE_NAME);
  if (!existsSync(sourceExecutable)) {
    throw new Error(`Expected Electron helper executable is missing: ${sourceExecutable}`);
  }
  renameSync(sourceExecutable, daemonExecutable);
  chmodSync(daemonExecutable, 0o755);

  const infoPlistPath = join(daemonAppPath, "Contents", "Info.plist");
  if (!existsSync(infoPlistPath)) {
    throw new Error(`Expected daemon host Info.plist is missing: ${infoPlistPath}`);
  }
  setPlistValue(infoPlistPath, "CFBundleExecutable", "string", DAEMON_EXECUTABLE_NAME);
  setPlistValue(infoPlistPath, "CFBundleDisplayName", "string", DAEMON_DISPLAY_NAME);
  setPlistValue(infoPlistPath, "CFBundleName", "string", DAEMON_DISPLAY_NAME);
  setPlistValue(infoPlistPath, "CFBundleIdentifier", "string", DAEMON_BUNDLE_ID);
  setPlistValue(infoPlistPath, "LSUIElement", "bool", "true");

  // Re-sign ad-hoc after mutating Info.plist so arm64 macOS can execute the
  // daemon host during verifyPackagedRuntime; signed builds overwrite this
  // signature via @electron/osx-sign.
  execFileSync(
    "/usr/bin/codesign",
    ["--force", "--sign", "-", "--timestamp=none", daemonAppPath],
    { stdio: "pipe" },
  );

  return daemonAppPath;
}

function verifyPackagedNodePty(nodePtyPath, appExecutable, daemonExecutable, cwd) {
  const buildDir = join(nodePtyPath, "build");
  const releaseDir = join(buildDir, "Release");
  for (const name of ["pty.node", "spawn-helper"]) {
    const file = join(releaseDir, name);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Required packaged node-pty Release file is missing: ${file}`);
    }
  }
  for (const file of [join(buildDir, "config.gypi"), join(releaseDir, "obj.target")]) {
    if (lstatSync(file, { throwIfNoEntry: false })) {
      throw new Error(`Unexpected packaged node-pty build intermediate: ${file}`);
    }
  }
  const leakCheck = join(__dirname, "check-node-pty-leaks.cjs");
  for (const executable of [appExecutable, daemonExecutable]) {
    try {
      execFileSync(executable, [leakCheck, nodePtyPath], {
        cwd,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        timeout: 40_000,
        stdio: "pipe",
      });
    } catch (error) {
      const detail = error.stderr?.toString().trim() || error.message;
      throw new Error(`Packaged node-pty check failed for ${executable}: ${detail}`, { cause: error });
    }
  }
}

function assertNoForbiddenPackagedFiles({ asarHeaderPaths, unpackedRoot }) {
  // The staging prefix includes publish directories, rollback backups and locks.
  const forbidden = /(?:^|\/)(?:node_modules\/@anthropic-ai\/(?:claude-agent-sdk-[^/]*|sdk)|out\/\.(?:remote-daemon|uplink)-[^/]*)(?:\/|$)/i;
  function check(path, source) {
    const normalized = path.replaceAll("\\", "/");
    if (forbidden.test(normalized) || rendererOnlyPath.test(normalized)) {
      throw new Error(`Forbidden packaged path in ${source}: ${normalized}`);
    }
  }

  for (const path of asarHeaderPaths) check(path, "app.asar header");
  function visit(dir, prefix = "") {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = prefix + entry.name;
      check(path, "app.asar.unpacked");
      if (entry.isDirectory()) visit(join(dir, entry.name), `${path}/`);
    }
  }
  if (lstatSync(unpackedRoot, { throwIfNoEntry: false })) visit(unpackedRoot);
}

function verifyPackagedAsar(asarPath, unpackedRoot) {
  const notices = getRawHeader(asarPath).header.files["THIRD_PARTY_NOTICES.md"];
  if (typeof notices?.offset !== "string" || notices.unpacked) {
    throw new Error("Required packaged file THIRD_PARTY_NOTICES.md is missing from the app.asar header");
  }
  assertNoForbiddenPackagedFiles({ asarHeaderPaths: listPackage(asarPath), unpackedRoot });
}

function dependencyProbeEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !["NODE_PATH", "NODE_OPTIONS", "ELECTRON_NO_ASAR"].includes(key.toUpperCase())));
}

function verifyPackagedDependencies({ appExecutable, asarPath }, run = execFileSync) {
  const archive = realpathSync(asarPath);
  const cwd = mkdtempSync(join(tmpdir(), "moshi-packaged-dependencies-"));
  const probe = `
    import { createRequire } from "node:module";
    import { join, sep } from "node:path";
    import { pathToFileURL } from "node:url";
    const asarPath = process.argv[1];
    const packagedRequire = createRequire(join(asarPath, "package.json"));
    function resolveInsideArchive(specifier) {
      const resolved = packagedRequire.resolve(specifier);
      if (!resolved.startsWith(asarPath + sep)) {
        throw new Error(specifier + " resolved outside app.asar: " + resolved);
      }
      return resolved;
    }
    const sdkPath = resolveInsideArchive("@anthropic-ai/claude-agent-sdk");
    const { query } = await import(pathToFileURL(sdkPath).href);
    if (typeof query !== "function") throw new Error("Claude SDK does not export a query function");
    // Resolve the entry points without loading native modules on the build host.
    for (const specifier of [
      "@modelcontextprotocol/sdk/server/mcp.js",
      "@modelcontextprotocol/sdk/server/streamableHttp.js",
      "@xterm/addon-serialize-daemon",
      "@xterm/headless-daemon",
      "builder-util-runtime",
      "electron-updater",
      "livekit-server-sdk",
      "node-pty",
      "ws",
      "zod",
    ]) resolveInsideArchive(specifier);
    console.log("MOSHI_PACKAGED_DEPENDENCIES_OK");
  `;
  try {
    const output = run(appExecutable, ["--input-type=module", "-e", probe, archive], {
      cwd, env: { ...dependencyProbeEnv(), ELECTRON_RUN_AS_NODE: "1" },
      timeout: 15_000, killSignal: "SIGKILL", encoding: "utf8", stdio: "pipe", windowsHide: true,
    });
    if (!output.split(/\r?\n/).includes("MOSHI_PACKAGED_DEPENDENCIES_OK")) {
      throw new Error("Dependency probe exited before completing validation");
    }
  } catch (error) {
    const detail = error.code === "ETIMEDOUT" ? "timed out after 15 seconds" : error.stderr?.toString().trim() || error.message;
    throw new Error(`Packaged dependency validation failed: ${detail}`, { cause: error });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function verifyPackagedRuntime(appPath, projectDir) {
  const modulesPath = join(projectDir, "node_modules");
  if (lstatSync(modulesPath).isSymbolicLink()) {
    throw new Error("Refusing to package symlinked node_modules; run npm ci in this checkout first.");
  }

  const resources = join(appPath, "Contents", "Resources");
  const asarPath = join(resources, "app.asar");
  const unpackedRoot = join(resources, "app.asar.unpacked");
  verifyPackagedAsar(asarPath, unpackedRoot);
  const executableName = execFileSync("/usr/bin/plutil", [
    "-extract", "CFBundleExecutable", "raw", "-o", "-", join(appPath, "Contents", "Info.plist"),
  ], { encoding: "utf8" }).trim();
  const appExecutable = join(appPath, "Contents", "MacOS", executableName);
  verifyPackagedDependencies({ appExecutable, asarPath });

  const extracted = mkdtempSync(join(tmpdir(), "moshi-packaged-runtime-"));
  try {
    extractAll(asarPath, extracted);
    // Load the same SDK used at startup from the packaged dependency tree.
    // This catches missing transitive packages that a typecheck cannot detect.
    execFileSync(process.execPath, ["-e", 'require("livekit-server-sdk")'], {
      cwd: extracted,
      env: dependencyProbeEnv(),
      timeout: 30_000,
      stdio: "pipe",
    });
    // Load the addon in Electron before sealing the app. Probing is read-only
    // and a missing entitlement is expected at this stage.
    const keychainAddon = join(resources, "mac-icloud-keychain", "elo-icloud-keychain.node");
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", keychainAddon], { stdio: "pipe" });
    execFileSync(appExecutable, [
      "-e", `const addon = require(process.argv[1]);
        if (!["probe", "saveItem", "listItems", "deleteItem"].every(k => typeof addon[k] === "function") ||
            typeof addon.probe().available !== "boolean") process.exit(1);`,
      keychainAddon,
    ], { env: { ...dependencyProbeEnv(), ELECTRON_RUN_AS_NODE: "1" }, timeout: 15_000, stdio: "pipe" });
    const simulatorAddon = join(resources, "simulator-preview", "dist", "native", "serve-sim-native.node");
    // Validate the packaged native module with the Electron runtime that will
    // spawn the helper. This does not launch the app or touch a simulator.
    execFileSync(appExecutable, [
      "-e", 'const m=require(process.argv[1]);if(typeof m.SimCapture!=="function"||typeof m.SimHID!=="function")process.exit(1)',
      simulatorAddon,
    ], { env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, timeout: 30_000, stdio: "pipe" });
    // Use the actual unpacked module path, exactly as the detached daemon does.
    // Extracting the module elsewhere would miss doubled .asar.unpacked paths.
    for (const relPath of [
      join("out", "daemon", "daemon-entry.js"),
      join("out", "daemon", "moshi-pane.js"),
      join("out", "daemon", "package.json"),
    ]) {
      const fullPath = join(unpackedRoot, relPath);
      if (!existsSync(fullPath)) {
        throw new Error(`Required unpacked daemon file is missing: ${fullPath}`);
      }
    }
    const nodePtyPath = join(unpackedRoot, "node_modules", "node-pty");
    const daemonExecutable = join(
      appPath,
      "Contents",
      "Frameworks",
      DAEMON_APP_NAME,
      "Contents",
      "MacOS",
      DAEMON_EXECUTABLE_NAME,
    );
    if (!existsSync(daemonExecutable)) {
      throw new Error(`Daemon host executable is missing: ${daemonExecutable}`);
    }
    verifyPackagedNodePty(nodePtyPath, appExecutable, daemonExecutable, extracted);
  } catch (error) {
    const detail = error.stderr?.toString().trim() || error.message;
    throw new Error(`Packaged runtime validation failed: ${detail}`, { cause: error });
  } finally {
    rmSync(extracted, { recursive: true, force: true });
  }
}

function stripMacosNodePtyDebugPaths(appPath, run = execFileSync) {
  const modulePath = join(
    appPath,
    "Contents",
    "Resources",
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
  );
  const targets = [];
  for (const directory of ["Release", "Debug"]) {
    for (const file of ["pty.node", "spawn-helper"]) {
      const candidate = join(modulePath, "build", directory, file);
      if (lstatSync(candidate, { throwIfNoEntry: false })?.isFile()) targets.push(candidate);
    }
  }
  if (targets.length === 0) return;
  // @electron/rebuild can rebuild node-pty after prepackage:mac, reintroducing N_OSO paths.
  run("/usr/bin/strip", ["-S", ...targets], { stdio: "pipe" });
  for (const target of targets) {
    run("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", target], { stdio: "pipe" });
  }
}

function makeNodePtySpawnHelpersExecutable(appPath) {
  const prebuildsPath = join(
    appPath,
    "Contents",
    "Resources",
    "app.asar.unpacked",
    "node_modules",
    "node-pty",
    "prebuilds",
  );
  if (!existsSync(prebuildsPath)) {
    throw new Error(`node-pty prebuilds are missing from the packaged app: ${prebuildsPath}`);
  }

  let helperCount = 0;
  const modulePath = join(prebuildsPath, "..");
  for (const directory of ["Release", "Debug"]) {
    const helperPath = join(modulePath, "build", directory, "spawn-helper");
    if (existsSync(helperPath)) { chmodSync(helperPath, 0o755); helperCount += 1; }
  }
  for (const entry of readdirSync(prebuildsPath, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith("darwin-")) continue;
    const helperPath = join(prebuildsPath, entry.name, "spawn-helper");
    if (!existsSync(helperPath)) continue;
    chmodSync(helperPath, 0o755);
    helperCount += 1;
  }
  if (helperCount === 0) {
    throw new Error(`node-pty spawn-helper is missing from the packaged app: ${prebuildsPath}`);
  }
}

function shouldAdHocSign(context) {
  if (process.env.MOSHI_SIGNED === "1") return false;
  if (process.env.CSC_LINK || process.env.CSC_NAME) return false;
  const macOptions = context.packager.platformSpecificBuildOptions;
  return macOptions?.identity === null;
}

function prepareMacosRustDaemon(appPath, projectDir, arch, adHoc, run = execFileSync) {
  const staged = join(projectDir, "build", "runtime", "bin", "moshi-daemon");
  const bundled = rustDaemonPath(appPath);
  const stagedFile = lstatSync(staged, { throwIfNoEntry: false });
  const bundledFile = lstatSync(bundled, { throwIfNoEntry: false });
  if (!stagedFile && !bundledFile) return null;
  if ((stagedFile && !stagedFile.isFile()) || (bundledFile && !bundledFile.isFile())) {
    throw new Error("Expected a regular macOS moshi-daemon binary");
  }
  if (stagedFile) {
    mkdirSync(dirname(bundled), { recursive: true });
    copyFileSync(staged, bundled);
    chmodSync(bundled, 0o755);
  }
  if ((lstatSync(bundled).mode & 0o7777) !== 0o755) {
    throw new Error(`Expected executable mode 0755 for ${bundled}`);
  }

  const arches = arch === "x64" ? ["x86_64"] : arch === "arm64" ? ["arm64"]
    : arch === "universal" ? ["arm64", "x86_64"] : null;
  if (!arches) throw new Error(`Unsupported macOS Rust daemon architecture: ${arch}`);
  try {
    run("/usr/bin/lipo", [bundled, "-verify_arch", ...arches], { stdio: "pipe" });
  } catch (error) {
    throw new Error(`Expected a Mach-O moshi-daemon for ${arches.join(" and ")}: ${bundled}`, { cause: error });
  }
  if (adHoc) signRustDaemon(bundled, "-", undefined, run);
  // macOS can delay executing code inside an app whose outer signature is still being built.
  // Execute the exact bundled bytes from a standalone path during afterPack.
  const probeDir = mkdtempSync(join(tmpdir(), "moshi-rust-daemon-probe-"));
  try {
    const probe = join(probeDir, "moshi-daemon");
    copyFileSync(bundled, probe);
    const version = run(probe, ["version"], {
      encoding: "utf8", stdio: "pipe", timeout: 10_000, killSignal: "SIGKILL",
    }).trim();
    if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(version)) {
      throw new Error(`moshi-daemon version did not return a version number: ${bundled}`);
    }
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  return bundled;
}

function prepareMacosRustCompanionBinary(appPath, projectDir, arch, adHoc, spec, run = execFileSync) {
  const staged = join(projectDir, "build", "runtime", "bin", spec.name);
  const bundled = join(appPath, "Contents", "Resources", "bin", spec.name);
  const stagedFile = lstatSync(staged, { throwIfNoEntry: false });
  const bundledFile = lstatSync(bundled, { throwIfNoEntry: false });
  if (!stagedFile && !bundledFile) {
    if (spec.required) throw new Error(`Missing required macOS companion: ${spec.name}. Run npm run build:rust-binaries.`);
    return null;
  }
  if ((stagedFile && !stagedFile.isFile()) || (bundledFile && !bundledFile.isFile())) {
    throw new Error(`Expected a regular macOS ${spec.name} binary`);
  }
  if (stagedFile) {
    mkdirSync(dirname(bundled), { recursive: true });
    copyFileSync(staged, bundled);
    chmodSync(bundled, 0o755);
  }
  if ((lstatSync(bundled).mode & 0o7777) !== 0o755) {
    throw new Error(`Expected executable mode 0755 for ${bundled}`);
  }
  const arches = arch === "x64" ? ["x86_64"] : arch === "arm64" ? ["arm64"]
    : arch === "universal" ? ["arm64", "x86_64"] : null;
  if (!arches) throw new Error(`Unsupported macOS Rust binary architecture: ${arch}`);
  run("/usr/bin/lipo", [bundled, "-verify_arch", ...arches], { stdio: "pipe" });
  if (adHoc) signRustDaemon(bundled, "-", undefined, run);
  const probeDir = mkdtempSync(join(tmpdir(), `elo-${spec.name}-probe-`));
  try {
    const probe = join(probeDir, spec.name);
    copyFileSync(bundled, probe);
    const out = run(probe, spec.probeArgs, {
      encoding: "utf8", stdio: "pipe", timeout: 10_000, killSignal: "SIGKILL",
    }).trim();
    spec.assertProbeOutput(out, bundled);
  } finally {
    rmSync(probeDir, { recursive: true, force: true });
  }
  return bundled;
}

function prepareMacosRustBinaries(appPath, projectDir, arch, adHoc, run = execFileSync) {
  const binaries = [];
  const daemon = prepareMacosRustDaemon(appPath, projectDir, arch, adHoc, run);
  if (daemon) binaries.push(daemon);
  const companions = [
    {
      name: "elo-core",
      probeArgs: ["--print-capabilities"],
      assertProbeOutput(output, file) {
        const parsed = JSON.parse(output);
        if (!Array.isArray(parsed?.domains) || parsed.domains.length < 14) {
          throw new Error(`elo-core --print-capabilities returned incomplete domain list: ${file}`);
        }
      },
    },
    {
      name: "elo",
      probeArgs: ["--version"],
      assertProbeOutput(output, file) {
        if (!/\d+\.\d+\.\d+/u.test(output)) {
          throw new Error(`elo --version did not return a version number: ${file}`);
        }
      },
    },
    {
      name: "elo-uplink",
      required: true,
      probeArgs: ["--version"],
      assertProbeOutput(output, file) {
        if (!/^elo-uplink \d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/u.test(output)) {
          throw new Error(`Unexpected elo-uplink --version output: ${file}`);
        }
      },
    },
  ];
  for (const spec of companions) {
    // An opt-out must not pick up a stale helper from an earlier full build.
    if (spec.name === "elo-uplink" && adHoc && process.env.MOSHI_SIGNED !== "1" &&
        process.env.ELO_SKIP_UPLINK_BUILD === "1") continue;
    const bundled = prepareMacosRustCompanionBinary(appPath, projectDir, arch, adHoc, spec, run);
    if (bundled) binaries.push(bundled);
  }
  return binaries;
}

function verifyWindowsDaemonPe(file, arch) {
  const machine = { x64: 0x8664, arm64: 0xaa64 }[arch];
  if (!machine) throw new Error(`Unsupported Windows Rust daemon architecture: ${arch}`);
  if (!lstatSync(file).isFile()) throw new Error(`Expected a regular Windows Rust daemon binary: ${file}`);
  const bytes = readFileSync(file);
  const invalid = () => new Error(`Invalid PE executable: ${file}`);
  if (bytes.length < 64 || bytes.readUInt16LE(0) !== 0x5a4d) throw invalid();
  const pe = bytes.readUInt32LE(0x3c);
  if (pe < 64 || pe > bytes.length - 24 || bytes.readUInt32LE(pe) !== 0x4550) throw invalid();
  const sections = bytes.readUInt16LE(pe + 6);
  const optionalSize = bytes.readUInt16LE(pe + 20);
  const characteristics = bytes.readUInt16LE(pe + 22);
  const optional = pe + 24;
  if (!sections || optionalSize < 112 || optional + optionalSize + sections * 40 > bytes.length ||
      bytes.readUInt16LE(optional) !== 0x20b || !(characteristics & 2) || (characteristics & 0x2000)) throw invalid();
  if (bytes.readUInt16LE(optional + 68) !== 3) {
    throw new Error(`Expected Windows CUI subsystem for moshi-daemon: ${file}`);
  }
  if (bytes.readUInt16LE(pe + 4) !== machine) {
    throw new Error(`Expected a Windows Rust daemon for ${arch}: ${file}`);
  }
}

const LINUX_ELF_MACHINE = { x64: 0x3e, arm64: 0xb7 };

function verifyLinuxRustBinary(file, arch) {
  const machine = LINUX_ELF_MACHINE[arch];
  if (!machine) throw new Error(`Unsupported Linux Rust binary architecture: ${arch}`);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new Error(`Expected a regular Linux Rust binary: ${file}`);
  if ((stat.mode & 0o111) === 0) throw new Error(`Linux Rust binary is not executable: ${file}`);
  const bytes = readFileSync(file);
  const invalid = () => new Error(`Expected a Linux ELF64 executable for ${arch}: ${file}`);
  const type = bytes.length >= 18 ? bytes.readUInt16LE(16) : 0;
  if (bytes.length < 20 || bytes[0] !== 0x7f || bytes[1] !== 0x45 || bytes[2] !== 0x4c || bytes[3] !== 0x46 ||
      bytes[4] !== 2 || bytes[5] !== 1 || bytes[6] !== 1 || (type !== 2 && type !== 3) ||
      bytes.readUInt16LE(18) !== machine) throw invalid();
  return file;
}

function linuxRustStagePath(projectDir, name, arch) {
  const archSpecific = join(projectDir, "build", "runtime", "bin", `linux-${arch}`, name);
  if (lstatSync(archSpecific, { throwIfNoEntry: false })) return archSpecific;
  return join(projectDir, "build", "runtime", "bin", name);
}

function prepareLinuxRustBinaries(appPath, projectDir, arch) {
  const names = ["moshi-daemon", "elo-core", "elo", "elo-uplink"];
  const binaries = [];
  for (const name of names) {
    const staged = linuxRustStagePath(projectDir, name, arch);
    const bundled = join(appPath, "resources", "bin", name);
    const stagedFile = lstatSync(staged, { throwIfNoEntry: false });
    const bundledFile = lstatSync(bundled, { throwIfNoEntry: false });
    if (!stagedFile && !bundledFile) continue;
    if (stagedFile) {
      verifyLinuxRustBinary(staged, arch);
      mkdirSync(dirname(bundled), { recursive: true });
      copyFileSync(staged, bundled);
      chmodSync(bundled, 0o755);
    }
    verifyLinuxRustBinary(bundled, arch);
    binaries.push(bundled);
  }
  return binaries;
}

function prepareWindowsRustDaemon(appPath, projectDir, arch, run = execFileSync, platform = process.platform,
  stagedPath = process.env.MOSHI_WINDOWS_RUST_DAEMON_PATH) {
  const staged = stagedPath ? resolve(projectDir, stagedPath)
    : join(projectDir, "build", "runtime", "bin", `win-${arch}`, "moshi-daemon.exe");
  const bundled = join(appPath, "resources", "bin", "moshi-daemon.exe");
  if (!lstatSync(staged, { throwIfNoEntry: false })) {
    throw new Error(`Missing staged Windows Rust daemon: ${staged}. Run node scripts/build-windows-rust-daemon.mjs --arch ${arch}`);
  }
  verifyWindowsDaemonPe(staged, arch);
  mkdirSync(dirname(bundled), { recursive: true });
  copyFileSync(staged, bundled);
  if (platform === "win32") {
    const version = run(bundled, ["version"], {
      encoding: "utf8", stdio: "pipe", timeout: 10_000, windowsHide: true,
    }).trim();
    const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
    if (!semver.test(version)) {
      throw new Error(`moshi-daemon version did not return a semantic version: ${bundled}`);
    }
  }
  return bundled;
}

async function signWindowsRustDaemon(bundled, packager, certificate = process.env.WIN_CSC_LINK) {
  if (!certificate) return;
  // afterPack stages this executable outside the paths signed by electron-builder's signApp.
  if (!await packager.signIf(bundled)) {
    throw new Error(`Windows code signing did not sign the packaged moshi-daemon: ${bundled}`);
  }
}

function packagedElectronPath({ appOutDir, electronPlatformName, packager }) {
  if (electronPlatformName === "linux") return join(appOutDir, packager.executableName);
  const suffix = electronPlatformName === "win32" ? ".exe" : ".app";
  return join(appOutDir, `${packager.appInfo.productFilename}${suffix}`);
}

function applyElectronFuses(appPath, platform, flipFusesImpl = flipFuses) {
  // On macOS @electron/fuses takes the .app and patches its shared Electron Framework.
  // electron-builder embeds the ASAR header hash in Info.plist on macOS and a PE
  // resource on Windows before afterPack, including for builds without a signing identity.
  // Electron supports embedded ASAR integrity on those two platforms.
  return flipFusesImpl(appPath, {
    version: FuseVersion.V1,
    resetAdHocDarwinSignature: platform === "darwin",
    // Detached helpers and packaging probes still use ELECTRON_RUN_AS_NODE.
    [FuseV1Options.RunAsNode]: true,
    [FuseV1Options.EnableCookieEncryption]: true,
    [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
    [FuseV1Options.EnableNodeCliInspectArguments]: false,
    [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: platform === "darwin" || platform === "win32",
    [FuseV1Options.OnlyLoadAppFromAsar]: true,
  });
}

function verifyUnpackedApp(context) {
  const platform = context.electronPlatformName;
  const resources = join(context.appOutDir, "resources");
  const asarPath = join(resources, "app.asar");
  const unpacked = join(resources, "app.asar.unpacked");
  const nodePty = join(unpacked, "node_modules", "node-pty");
  const requiredFiles = [
    asarPath,
    join(resources, "skills", "moshi-cli", "SKILL.md"),
    join(resources, "qwen-voice", "live_control.py"),
    join(resources, "qwen-voice", "requirements.txt"),
    join(unpacked, "out", "main", "moshi-cli.js"),
    join(unpacked, "out", "daemon", "daemon-entry.js"),
    join(unpacked, "out", "daemon", "moshi-pane.js"),
    join(unpacked, "out", "daemon", "package.json"),
    join(nodePty, "package.json"),
  ];
  for (const file of requiredFiles) {
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`Required ${platform} package file is missing: ${file}`);
    }
  }

  verifyPackagedAsar(asarPath, unpacked);
  const appExecutable = packagedElectronPath(context);
  verifyPackagedDependencies({ appExecutable, asarPath });

  const arch = Arch[context.arch];
  if (platform === "linux") {
    for (const name of ["moshi-daemon", "elo-core", "elo", "elo-uplink"]) {
      const binary = join(resources, "bin", name);
      if (lstatSync(binary, { throwIfNoEntry: false })) verifyLinuxRustBinary(binary, arch);
    }
  }
  const nativeFiles = platform === "win32"
    ? ["conpty.node", "conpty_console_list.node", join("conpty", "conpty.dll"), join("conpty", "OpenConsole.exe")]
    : ["pty.node"];
  // node-pty loads the native addon from a local rebuild or a target prebuild.
  const nativeDirs = [
    join(nodePty, "build", "Release"),
    join(nodePty, "build", "Debug"),
    join(nodePty, "prebuilds", `${platform}-${arch}`),
  ];
  if (!nativeDirs.some((dir) => nativeFiles.every((file) =>
    lstatSync(join(dir, file), { throwIfNoEntry: false })?.isFile()))) {
    throw new Error(`Missing unpacked node-pty binaries for ${platform}-${arch}: ${nativeFiles.join(", ")}`);
  }
  return appExecutable;
}

module.exports = async function afterPack(context) {
  const { appOutDir, electronPlatformName } = context;
  if (electronPlatformName === "linux" || electronPlatformName === "win32") {
    if (electronPlatformName === "linux" && context.packager?.projectDir) {
      prepareLinuxRustBinaries(appOutDir, context.packager.projectDir, Arch[context.arch]);
    }
    assertClean(await auditApp(appOutDir));
    const appExecutable = verifyUnpackedApp(context);
    await applyElectronFuses(appExecutable, electronPlatformName);
    if (electronPlatformName === "win32") {
      const bundled = prepareWindowsRustDaemon(appOutDir, context.packager.projectDir, Arch[context.arch]);
      await signWindowsRustDaemon(bundled, context.packager);
    }
    return;
  }
  if (electronPlatformName !== "darwin") {
    throw new Error(`Unsupported packaging platform: ${electronPlatformName}`);
  }

  const appPath = packagedElectronPath(context);
  const adHoc = shouldAdHocSign(context);
  const rustBinaries = prepareMacosRustBinaries(appPath, context.packager.projectDir, Arch[context.arch], adHoc);
  if (!adHoc) {
    // The existing out/**/* rule includes the Linux archives in app.asar.
    // Verify the shipped bytes as well as the build directory before signing.
    const { checkUplink } = await import("./uplink/check-uplink.mjs");
    const asar = join(appPath, "Contents", "Resources", "app.asar");
    checkUplink(join(context.packager.projectDir, "out", "uplink"), (name) => extractFile(asar, `out/uplink/${name}`));
  }
  stripMacosNodePtyDebugPaths(appPath);
  assertClean(await auditApp(appPath));

  // npm installations can lose the executable bit on node-pty's helper.
  // Restore it before signing so packaged terminals can spawn processes.
  makeNodePtySpawnHelpersExecutable(appPath);
  const daemonAppPath = createDaemonHostApp(appPath, context.packager.appInfo.productFilename);
  verifyPackagedRuntime(appPath, context.packager.projectDir);

  // Flip the fuses before the final ad-hoc signature below or electron-builder's Developer ID signing.
  await applyElectronFuses(appPath, electronPlatformName);

  if (!adHoc) {
    configureRustDaemonSigning(context.packager.platformSpecificBuildOptions);
    return;
  }

  // Unsigned local dev packages use an ad-hoc signature so the arm64 bundle
  // and its nested daemon host app stay internally consistent and launchable.
  execFileSync(
    "/usr/bin/codesign",
    ["--force", "--deep", "--sign", "-", "--timestamp=none", daemonAppPath],
    { stdio: "inherit" },
  );
  execFileSync(
    "/usr/bin/codesign",
    ["--force", "--deep", "--sign", "-", "--timestamp=none", appPath],
    { stdio: "inherit" },
  );
  for (const rustBinary of rustBinaries) verifyRustDaemonSignature(rustBinary);
};

module.exports.applyElectronFuses = applyElectronFuses;
module.exports.packagedElectronPath = packagedElectronPath;
module.exports.createDaemonHostApp = createDaemonHostApp;
module.exports.makeNodePtySpawnHelpersExecutable = makeNodePtySpawnHelpersExecutable;
module.exports.verifyPackagedNodePty = verifyPackagedNodePty;
module.exports.verifyPackagedRuntime = verifyPackagedRuntime;
module.exports.escapeRegExp = escapeRegExp;
module.exports.assertNoForbiddenPackagedFiles = assertNoForbiddenPackagedFiles;
module.exports.verifyPackagedDependencies = verifyPackagedDependencies;
module.exports.shouldAdHocSign = shouldAdHocSign;
module.exports.prepareMacosRustDaemon = prepareMacosRustDaemon;
module.exports.prepareMacosRustBinaries = prepareMacosRustBinaries;
module.exports.prepareWindowsRustDaemon = prepareWindowsRustDaemon;
module.exports.verifyLinuxRustBinary = verifyLinuxRustBinary;
module.exports.prepareLinuxRustBinaries = prepareLinuxRustBinaries;
module.exports.verifyUnpackedApp = verifyUnpackedApp;
module.exports.signWindowsRustDaemon = signWindowsRustDaemon;
