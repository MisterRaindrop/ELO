const { execFileSync, spawnSync } = require("node:child_process");
const { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } = require("node:fs");
const { release, tmpdir } = require("node:os");
const { basename, join, resolve, sep } = require("node:path");
const { createRequire } = require("node:module");

const MACHO_MAGICS = new Set([
  0xfeedface, 0xcefaedfe,
  0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca,
]);

function isMachOBinary(filePath) {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size < 4) return false;
    const buffer = readFileSync(filePath, { flag: "r" }).subarray(0, 4);
    if (buffer.length < 4) return false;
    return MACHO_MAGICS.has(buffer.readUInt32BE(0));
  } catch {
    return false;
  }
}

function collectFrameworks(rootDir, results = []) {
  if (!existsSync(rootDir)) return results;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    collectFrameworks(fullPath, results);
    if (entry.name.endsWith(".framework")) results.push(fullPath);
  }
  return results;
}

function collectNestedMachO(rootDir, results = []) {
  if (!existsSync(rootDir)) return results;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const fullPath = join(rootDir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      collectNestedMachO(fullPath, results);
    } else if (entry.isFile() && isMachOBinary(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function inspectSignature(targetPath, inspect = spawnSync) {
  const result = inspect("/usr/bin/codesign", ["-dvv", targetPath], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

const capturePlist = join(__dirname, "..", "build", "entitlements.mac.window-capture.plist");
const captureDir = (app) => resolve(app, "Contents", "Resources", "mac-window-capture");

function expectedTeam() {
  const team = process.env.APPLE_TEAM_ID || "6FK5SVWK4L";
  if (!/^[A-Z0-9]{10}$/u.test(team)) throw new Error("Invalid APPLE_TEAM_ID");
  return team;
}

function matchesTeam(details) {
  return /^Authority=Developer ID Application:/mu.test(details)
    && /^TeamIdentifier=(.+)$/mu.exec(details)?.[1] === expectedTeam();
}

function captureTargets(dir) {
  const helper = join(dir, "elo-window-capture");
  const binaries = collectNestedMachO(dir);
  if (!binaries.includes(helper)) throw new Error(`Missing Mach-O capture helper: ${helper}`);
  return [...binaries.filter((path) => path !== helper), ...collectFrameworks(dir), helper];
}

function verifyCapture(dir, adHoc = false) {
  for (const target of captureTargets(dir)) {
    const run = (...args) => execFileSync("/usr/bin/codesign", [...args, target], {
      encoding: "utf8", stdio: "pipe",
    }).trim();
    run("--verify", "--strict", "--all-architectures", ...(adHoc ? [] : [
      "-R", `=anchor apple generic and certificate leaf[subject.OU] = "${expectedTeam()}" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists`,
    ]));
    const details = inspectSignature(target);
    if (adHoc ? !/^Signature=adhoc$/mu.test(details) : !hasHardenedDeveloperIdSignature(target, details)) {
      throw new Error(`Unexpected capture signature: ${target}`);
    }
    // Check every slice. codesign displays an empty plist as "[Dict]" and
    // no entitlements as empty output. Reject ALL keys, including future ones.
    if (target.endsWith(".framework")) continue; // Its executable is checked separately.
    const archs = execFileSync("/usr/bin/lipo", ["-archs", target], { encoding: "utf8" }).trim();
    for (const arch of archs.split(/\s+/u)) {
      const entitlements = run("-d", "--arch", arch, "--entitlements", "-");
      if (entitlements && entitlements !== "[Dict]") {
        throw new Error(`Unexpected capture entitlements: ${target} (${arch})`);
      }
    }
  }
}

function signCapture(dir, identity, keychain) {
  // Local identity=null builds skip electron-builder's afterSign. Prepare
  // ad-hoc without runtime so unsigned-team dylibs can load without an
  // entitlement exception. Release builds always replace these signatures.
  const adHoc = identity === "-";
  for (const target of captureTargets(dir)) {
    execFileSync("/usr/bin/codesign", [
      "--force", ...(adHoc ? ["--timestamp=none"] : ["--options", "runtime", "--timestamp"]),
      ...(keychain ? ["--keychain", keychain] : []),
      "--entitlements", capturePlist, "--sign", identity, target,
    ], { stdio: "pipe" });
  }
  verifyCapture(dir, adHoc);
}

const keychainAddonPath = (app) => join(app, "Contents", "Resources", "mac-icloud-keychain", "elo-icloud-keychain.node");

function signKeychainAddon(binary, identity, keychain, run = execFileSync) {
  // macOS 15+ otherwise drops the ordinary inherit entitlements on libraries.
  const libraryFlags = Number(release().split(".")[0]) >= 24 ? ["--force-library-entitlements"] : [];
  run("/usr/bin/codesign", [
    "--force", "--options", "runtime", identity === "-" ? "--timestamp=none" : "--timestamp",
    ...libraryFlags, ...(keychain ? ["--keychain", keychain] : []),
    "--entitlements", join(__dirname, "..", "build", "entitlements.mac.inherit.plist"),
    "--sign", identity, binary,
  ], { stdio: "pipe" });
  run("/usr/bin/codesign", ["--verify", "--strict", binary], { stdio: "pipe" });
}

const appIdKey = "com.apple.application-identifier";
const teamKey = "com.apple.developer.team-identifier";
const groupsKey = "keychain-access-groups";

function mergeProfileEntitlements(base, claims, team) {
  if (!team || claims?.[teamKey] !== team) throw new Error("Mac provisioning profile TeamID does not match the signing identity");
  const appId = claims[appIdKey];
  if (typeof appId !== "string" || !/^[A-Z0-9]{10}\.com\.misterraindrop\.moshihub$/u.test(appId)) {
    throw new Error("Unexpected Mac provisioning profile application identifier");
  }
  const groups = claims[groupsKey];
  if (!Array.isArray(groups) || !groups.length) throw new Error("Missing provisioning profile keychain access groups");
  // A profile is an allowlist. A wildcard authorizes a concrete group, but is
  // not itself a valid group in an app signature (Apple TN3125).
  const concrete = groups.map((group) => {
    if (typeof group === "string" && group.endsWith(".*") && appId.startsWith(group.slice(0, -1))) return appId;
    if (typeof group !== "string" || !/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/u.test(group)) {
      throw new Error("Invalid provisioning profile keychain access group");
    }
    return group;
  });
  return { ...base, [appIdKey]: appId, [teamKey]: team, [groupsKey]: [...new Set(concrete)] };
}

function signMainBundle({ appPath, projectDir, authority, team, reSigned, profile }, run = execFileSync) {
  const base = join(projectDir, "build", "entitlements.mac.plist");
  const sign = (entitlements) => run("/usr/bin/codesign", [
    "--force", "--options", "runtime", "--timestamp", "--entitlements", entitlements, "--sign", authority, appPath,
  ], { stdio: "inherit" });
  if (!profile) {
    if (reSigned) sign(base);
    return reSigned;
  }

  const temp = mkdtempSync(join(tmpdir(), "elo-sign-"));
  try {
    // Verify and embed exactly the same bytes even if the configured file changes.
    const staged = join(temp, "profile");
    copyFileSync(profile, staged);
    const decoded = run("/usr/bin/security", ["cms", "-D", "-i", staged], { stdio: "pipe" });
    const plist = (args, input) => run("/usr/bin/plutil", [...args, "-o", "-", "-"], { input, stdio: "pipe" });
    // Dates and certificate data elsewhere in the profile cannot be converted to JSON.
    const claims = plist(["-extract", "Entitlements", "xml1"], decoded);
    const json = (bytes) => JSON.parse(plist(["-convert", "json"], bytes).toString());
    const merged = mergeProfileEntitlements(json(readFileSync(base)), json(claims), team);
    const entitlements = join(temp, "main.plist");
    writeFileSync(entitlements, plist(["-convert", "xml1"], JSON.stringify(merged)), { mode: 0o600 });
    copyFileSync(staged, join(appPath, "Contents", "embedded.provisionprofile"));
    sign(entitlements);
    return true;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const rustSigningConfigurations = new WeakMap();

const RUST_BINARY_NAMES = ["moshi-daemon", "elo-core", "elo", "elo-uplink"];

function rustDaemonPath(appPath) {
  return join(appPath, "Contents", "Resources", "bin", "moshi-daemon");
}

function rustBinaryPaths(appPath) {
  return RUST_BINARY_NAMES.map((name) => join(appPath, "Contents", "Resources", "bin", name));
}

function verifyRustDaemonSignature(binary, run = execFileSync, inspect = spawnSync) {
  run("/usr/bin/codesign", ["--verify", "--strict", binary], { stdio: "pipe" });
  const details = inspectSignature(binary, inspect);
  if (!/^CodeDirectory.*flags=0x[\da-f]+\([^)]*\bruntime\b/imu.test(details)) {
    throw new Error(`Rust daemon signature is missing Hardened Runtime: ${binary}`);
  }
  const entitlements = run("/usr/bin/codesign", ["-d", "--entitlements", "-", binary], {
    encoding: "utf8", stdio: "pipe",
  });
  if (entitlements.trim()) throw new Error(`Expected an entitlement-free Rust daemon signature: ${binary}`);
  return details;
}

function signRustDaemon(binary, identity, keychain, run = execFileSync, inspect = spawnSync) {
  run("/usr/bin/codesign", [
    "--force", "--options", "runtime", identity === "-" ? "--timestamp=none" : "--timestamp",
    ...(keychain ? ["--keychain", keychain] : []), "--sign", identity, binary,
  ], { stdio: "pipe" });
  return verifyRustDaemonSignature(binary, run, inspect);
}

function configureRustDaemonSigning(macOptions) {
  if (rustSigningConfigurations.has(macOptions)) return;
  const customSign = macOptions.sign;
  const fromBuilder = createRequire(require.resolve("app-builder-lib"));
  const signApp = fromBuilder("./codeSign/macCodeSign.js").sign;
  rustSigningConfigurations.set(macOptions, macOptions.notarize !== false);
  // afterSign runs after electron-builder's normal notarization step. Defer that step until
  // every nested signature and the final outer seal have been verified there.
  macOptions.notarize = false;
  macOptions.sign = async (options, packager) => {
    const binaries = rustBinaryPaths(options.app).filter((candidate) => existsSync(candidate));
    let signingOptions = options;
    const dir = captureDir(options.app);
    const capture = existsSync(dir);
    const addon = keychainAddonPath(options.app);
    const hasAddon = existsSync(addon);
    if (capture || binaries.length > 0 || hasAddon) {
      if (!options.identity) throw new Error("Missing signing identity for packaged binaries");
      for (const binary of binaries) {
        signRustDaemon(binary, options.identity, options.keychain);
      }
      if (capture) signCapture(dir, options.identity, options.keychain);
      const signedSet = new Set(binaries);
      if (hasAddon) {
        signKeychainAddon(addon, options.identity, options.keychain);
        signedSet.add(addon);
      }
      const ignore = options.ignore;
      signingOptions = { ...options, ignore: (file) => signedSet.has(file)
        || (capture && (resolve(file) === dir || resolve(file).startsWith(dir + sep)))
        || ignore?.(file) === true };
    }
    if (!customSign) return signApp(signingOptions);
    const { resolveFunction } = fromBuilder("./util/resolve.js");
    const sign = await resolveFunction(packager.appInfo.type, customSign, "sign", await packager.info.getWorkspaceRoot());
    return sign(signingOptions, packager);
  };
}

function resolveSigningAuthority(appPath) {
  const details = inspectSignature(appPath);
  if (!matchesTeam(details)) return undefined;
  const match = /^Authority=(Developer ID Application:.+)$/mu.exec(details);
  return match?.[1]?.trim();
}

function hasTimestampedDeveloperId(details) {
  return /^Authority=Developer ID Application: .+$/mu.test(details) && /^Timestamp=.*\d/mu.test(details);
}

function hasHardenedDeveloperIdSignature(targetPath, details = inspectSignature(targetPath)) {
  return matchesTeam(details) && hasTimestampedDeveloperId(details) && /flags=.*\(runtime\)/u.test(details);
}

/**
 * Verifies Developer ID signatures on the app bundle and all bundled Mach-O
 * resources (uv, livekit-server, mobile-pairing-qr, node-pty, serve-sim)
 * before notarization, and verifies app-update.yml is bundled.
 */
module.exports = async function afterSignMacApp(context) {
  if (context.electronPlatformName !== "darwin") return;
  const { shouldAdHocSign } = require("./after-pack.cjs");

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = join(context.appOutDir, appName);
  const resourcesPath = join(appPath, "Contents", "Resources");

  const addon = keychainAddonPath(appPath);
  if (!isMachOBinary(addon)) throw new Error("Missing Apple Keychain addon");
  if (shouldAdHocSign(context)) {
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", addon], { stdio: "pipe" });
    return verifyCapture(captureDir(appPath), true);
  }

  const updateConfigPath = join(resourcesPath, "app-update.yml");
  if (!existsSync(updateConfigPath)) {
    throw new Error(`Missing auto-update config in signed bundle: ${updateConfigPath}`);
  }

  const daemonAppPath = join(appPath, "Contents", "Frameworks", "Moshi Hub Daemon.app");
  if (!existsSync(daemonAppPath)) {
    throw new Error(`Missing daemon host app bundle in signed app: ${daemonAppPath}`);
  }

  const daemonInfoPlist = join(daemonAppPath, "Contents", "Info.plist");
  const daemonBundleId = execFileSync(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleIdentifier", daemonInfoPlist],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
  if (daemonBundleId !== "com.misterraindrop.moshihub.daemon") {
    throw new Error(
      `Unexpected CFBundleIdentifier for ${daemonAppPath}: expected "com.misterraindrop.moshihub.daemon", got "${daemonBundleId}".`,
    );
  }

  const authority = resolveSigningAuthority(appPath);
  if (!authority || !hasHardenedDeveloperIdSignature(appPath)) {
    throw new Error(`Expected Developer ID Application signature for TeamID ${expectedTeam()} on ${appPath}.`);
  }

  let reSigned = false;
  if (resolveSigningAuthority(addon) !== authority || !hasHardenedDeveloperIdSignature(addon)) {
    signKeychainAddon(addon, authority);
    reSigned = true;
  }
  for (const rustBinary of rustBinaryPaths(appPath)) {
    if (!existsSync(rustBinary)) {
      if (basename(rustBinary) === "elo-uplink") throw new Error(`Missing signed elo-uplink: ${rustBinary}`);
      continue;
    }
    try {
      if (resolveSigningAuthority(rustBinary) !== authority || !hasHardenedDeveloperIdSignature(rustBinary)) {
        throw new Error(`Rust binary Developer ID signature does not match the app: ${rustBinary}`);
      }
      verifyRustDaemonSignature(rustBinary);
    } catch {
      signRustDaemon(rustBinary, authority);
      reSigned = true;
    }
  }

  const entitlements = join(context.packager.projectDir, "build", "entitlements.mac.inherit.plist");
  const extraBinaryDirs = [
    join(resourcesPath, "qwen-runtime"),
    join(resourcesPath, "local-voice"),
    join(resourcesPath, "simulator-preview"),
    join(resourcesPath, "app.asar.unpacked"),
  ];
  const nestedBinaries = [
    join(resourcesPath, "mobile-pairing-qr"),
    ...extraBinaryDirs.flatMap((dir) => collectNestedMachO(dir)),
  ].filter((candidate) => existsSync(candidate) && isMachOBinary(candidate));

  for (const binaryPath of nestedBinaries) {
    if (hasHardenedDeveloperIdSignature(binaryPath)) continue;
    console.log(`[afterSign] Signing nested Mach-O with hardened runtime: ${binaryPath}`);
    execFileSync(
      "/usr/bin/codesign",
      [
        "--force",
        "--options", "runtime",
        "--timestamp",
        "--entitlements", entitlements,
        "--sign", authority,
        binaryPath,
      ],
      { stdio: "inherit" },
    );
    reSigned = true;
  }

  const frameworks = extraBinaryDirs.flatMap((dir) => collectFrameworks(dir));
  for (const frameworkPath of frameworks) {
    if (hasHardenedDeveloperIdSignature(frameworkPath)) continue;
    console.log(`[afterSign] Signing nested framework with hardened runtime: ${frameworkPath}`);
    execFileSync(
      "/usr/bin/codesign",
      [
        "--force",
        "--options", "runtime",
        "--timestamp",
        "--sign", authority,
        frameworkPath,
      ],
      { stdio: "inherit" },
    );
    reSigned = true;
  }

  if (!hasHardenedDeveloperIdSignature(daemonAppPath)) {
    console.log(`[afterSign] Signing daemon host app with hardened runtime: ${daemonAppPath}`);
    execFileSync(
      "/usr/bin/codesign",
      [
        "--force",
        "--options", "runtime",
        "--timestamp",
        "--entitlements", entitlements,
        "--sign", authority,
        daemonAppPath,
      ],
      { stdio: "inherit" },
    );
    reSigned = true;
  }

  execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--verbose=2", daemonAppPath], {
    stdio: "inherit",
  });
  // resolveSigningAuthority has verified the signed bundle's TeamIdentifier.
  reSigned = signMainBundle({
    appPath, projectDir: context.packager.projectDir, authority, team: expectedTeam(), reSigned,
    profile: process.env.MAC_PROVISIONING_PROFILE,
  });

  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
    stdio: "inherit",
  });

  verifyCapture(captureDir(appPath));

  // electron-builder notarizes before afterSign. The release workflows defer
  // notarization until here so the ticket covers the final nested signatures.
  const deferNotarization = process.env.MOSHI_NOTARIZE_AFTER_SIGN === "1";
  const macOptions = context.packager.platformSpecificBuildOptions;
  const rustNotarization = rustSigningConfigurations.get(macOptions);
  if (deferNotarization || (rustNotarization ?? (reSigned && macOptions.notarize !== false))) {
    const fromBuilder = createRequire(require.resolve("app-builder-lib"));
    const { MacTargetHelper } = fromBuilder("./mac/MacTargetHelper.js");
    const options = MacTargetHelper.getNotarizeOptions(appPath);
    if (!options) {
      if (deferNotarization) throw new Error("Missing macOS notarization credentials.");
      return;
    }
    const { notarize } = fromBuilder("@electron/notarize");
    await notarize(options);
  }
};

module.exports.isMachOBinary = isMachOBinary;
module.exports.collectNestedMachO = collectNestedMachO;
module.exports.rustDaemonPath = rustDaemonPath;
module.exports.rustBinaryPaths = rustBinaryPaths;
module.exports.signRustDaemon = signRustDaemon;
module.exports.verifyRustDaemonSignature = verifyRustDaemonSignature;
module.exports.hasTimestampedDeveloperId = hasTimestampedDeveloperId;
module.exports.configureRustDaemonSigning = configureRustDaemonSigning;

module.exports.mergeProfileEntitlements = mergeProfileEntitlements;
module.exports.signMainBundle = signMainBundle;
module.exports.signKeychainAddon = signKeychainAddon;
module.exports.verifyCapture = verifyCapture;
module.exports.matchesTeam = matchesTeam;

if (require.main === module) {
  const [mode, dir] = process.argv.slice(2);
  if (mode === "--prepare-adhoc") signCapture(resolve(dir), "-");
  else if (mode === "--verify-adhoc") verifyCapture(resolve(dir), true);
  else throw new Error("Expected --prepare-adhoc or --verify-adhoc and a capture directory");
}
