const { execFileSync, spawnSync } = require("node:child_process");
const { existsSync, readdirSync, readFileSync, statSync } = require("node:fs");
const { basename, join } = require("node:path");
const { createRequire } = require("node:module");

const MACHO_MAGICS = new Set([
  0xfeedface, 0xcefaedfe,
  0xfeedfacf, 0xcffaedfe,
  0xcafebabe, 0xbebafeca,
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
    if (entry.name.endsWith(".framework")) {
      results.push(fullPath);
    } else {
      collectFrameworks(fullPath, results);
    }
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
    if (binaries.length > 0) {
      if (!options.identity) throw new Error("Missing signing identity for the packaged Rust binaries");
      for (const binary of binaries) {
        signRustDaemon(binary, options.identity, options.keychain);
      }
      const signedSet = new Set(binaries);
      const ignore = options.ignore;
      signingOptions = { ...options, ignore: (file) => signedSet.has(file) || ignore?.(file) === true };
    }
    if (!customSign) return signApp(signingOptions);
    const { resolveFunction } = fromBuilder("./util/resolve.js");
    const sign = await resolveFunction(packager.appInfo.type, customSign, "sign", await packager.info.getWorkspaceRoot());
    return sign(signingOptions, packager);
  };
}

function resolveSigningAuthority(appPath) {
  const details = inspectSignature(appPath);
  const match = /^Authority=(Developer ID Application:.+)$/mu.exec(details);
  return match?.[1]?.trim();
}

function hasTimestampedDeveloperId(details) {
  return /^Authority=Developer ID Application: .+$/mu.test(details) && /^Timestamp=.*\d/mu.test(details);
}

function hasHardenedDeveloperIdSignature(targetPath) {
  const details = inspectSignature(targetPath);
  return hasTimestampedDeveloperId(details) && /flags=.*\(runtime\)/u.test(details);
}

/**
 * Verifies Developer ID signatures on the app bundle and all bundled Mach-O
 * resources (uv, livekit-server, mobile-pairing-qr, node-pty, serve-sim)
 * before notarization, and verifies app-update.yml is bundled.
 */
module.exports = async function afterSignMacApp(context) {
  if (context.electronPlatformName !== "darwin") return;
  const { shouldAdHocSign } = require("./after-pack.cjs");
  if (shouldAdHocSign(context)) return;

  const appName = `${context.packager.appInfo.productFilename}.app`;
  const appPath = join(context.appOutDir, appName);
  const resourcesPath = join(appPath, "Contents", "Resources");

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
  if (!authority) {
    throw new Error(`Expected Developer ID Application signature on ${appPath}, but none was found.`);
  }

  let reSigned = false;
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
    join(resourcesPath, "mac-window-capture"),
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
  if (reSigned) {
    const mainEntitlements = join(context.packager.projectDir, "build", "entitlements.mac.plist");
    execFileSync(
      "/usr/bin/codesign",
      [
        "--force",
        "--options", "runtime",
        "--timestamp",
        "--entitlements", mainEntitlements,
        "--sign", authority,
        appPath,
      ],
      { stdio: "inherit" },
    );
  }

  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", "--verbose=2", appPath], {
    stdio: "inherit",
  });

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
