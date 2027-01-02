import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "../..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
export const appId = "com.misterraindrop.moshihub.qa";
export const productName = "ELO QA";
export const profile = "elo-fork-" + createHash("sha256").update("appId:" + appId).digest("hex").slice(0, 12);

export function buildPlan({ signIdentity = null, arch = process.arch, skipRemoteDaemon = false } = {}) {
  if (!["arm64", "x64"].includes(arch)) throw new Error("Unsupported Mac architecture");
  if (signIdentity !== null && (!signIdentity.trim() || signIdentity.trim() === "-")) {
    throw new Error("Supply a certificate identity");
  }
  const output = join(root, "release", "qa");
  const extraResources = skipRemoteDaemon
    ? (pkg.build.extraResources ?? []).filter(entry => entry.from !== "out/remote-daemon")
    : pkg.build.extraResources;
  const config = {
    ...pkg.build, appId, productName, publish: null, afterSign: null,
    extraResources,
    generateUpdatesFilesForAllChannels: false,
    directories: { ...pkg.build.directories, output },
    extraMetadata: { eloAppId: appId, productName },
    electronDist: "node_modules/electron/dist",
    forceCodeSigning: Boolean(signIdentity),
    mac: { ...pkg.build.mac, identity: signIdentity, notarize: false, target: ["dir"] },
  };
  const commands = [
    ["npm", "run", "prepackage:mac"], ["node_modules/.bin/install-electron"],
    ["npm", "run", "build"],
    ...(skipRemoteDaemon ? [] : [["npm", "run", "build:remote-daemon", "--", "--release"]]),
    ["npm", "run", "build:rust-binaries"], ["node", "scripts/prepare-local-voice-runtime.cjs"],
    ...(skipRemoteDaemon ? [] : [["node", "scripts/remote-daemon/check-remote-daemon.mjs"]]),
  ];
  return {
    env: { ELO_APP_ID: appId },
    commands,
    arch, config, publish: "never",
    app: join(output, arch === "arm64" ? "mac-arm64" : "mac", productName + ".app"),
  };
}

export function verifyIsolation(plist, metadata, hasUpdater = false) {
  if (plist.CFBundleIdentifier !== appId || plist.CFBundleExecutable !== productName ||
      plist.CFBundleName !== productName) throw new Error("Unexpected QA bundle identity");
  if (metadata.eloAppId !== appId || metadata.productName !== productName ||
      metadata.build?.appId && metadata.build.appId !== appId) throw new Error("Invalid QA isolation metadata");
  if (hasUpdater || metadata.build?.publish != null || metadata.publish != null) throw new Error("QA updater enabled");
  return { appId, productName, profile };
}

export function verifyPackage(app) {
  const resources = join(app, "Contents/Resources");
  const plist = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", join(app, "Contents/Info.plist")]));
  const fromBuilder = createRequire(createRequire(import.meta.url).resolve("app-builder-lib"));
  const { extractFile } = fromBuilder("@electron/asar");
  const archive = join(resources, "app.asar");
  const metadata = JSON.parse(extractFile(archive, "package.json"));
  if (!metadata.main || !extractFile(archive, metadata.main.replace(/^\.\//u, "")).length) throw new Error("Missing asar entry");
  const pty = join(archive + ".unpacked", "node_modules/node-pty");
  if (!["build/Release", "prebuilds/darwin-" + process.arch].some(dir =>
    ["pty.node", "spawn-helper"].every(file => existsSync(join(pty, dir, file))))) throw new Error("Missing unpacked node-pty");
  return verifyIsolation(plist, metadata, existsSync(join(resources, "app-update.yml")));
}

export async function buildQA(options = {}) {
  const plan = buildPlan(options);
  if (options.dryRun) return plan;
  if (process.platform !== "darwin") throw new Error("macOS required");
  // Without an identity this is an ad-hoc build, also in a shell set up to sign releases.
  if (!options.signIdentity) for (const name of ["MOSHI_SIGNED", "CSC_LINK", "CSC_NAME"]) delete process.env[name];
  const env = { ...process.env, ...plan.env };
  for (const [command, ...args] of plan.commands) execFileSync(command, args, { cwd: root, env, stdio: "inherit" });
  const { build, Platform, Arch } = await import("electron-builder");
  const previous = process.env.ELO_APP_ID;
  // As a file it replaces package.json's "build". An object would be merged into it, which copies
  // every extra resource twice and fails on the symlinks of a framework.
  const config = join(plan.config.directories.output, "electron-builder.json");
  mkdirSync(plan.config.directories.output, { recursive: true });
  writeFileSync(config, JSON.stringify(plan.config));
  try {
    process.env.ELO_APP_ID = appId;
    await build({
      projectDir: root, config, publish: plan.publish,
      targets: Platform.MAC.createTarget("dir", Arch[plan.arch]),
    });
  } finally {
    if (previous === undefined) delete process.env.ELO_APP_ID;
    else process.env.ELO_APP_ID = previous;
  }
  if (options.signIdentity) {
    execFileSync("codesign", ["--verify", "--deep", "--strict", plan.app]);
    execFileSync("codesign", ["--verify", "-R=certificate leaf exists", plan.app]);
  }
  return { app: plan.app, ...verifyPackage(plan.app) };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    "dry-run": { type: "boolean" },
    "sign-identity": { type: "string" },
    "skip-remote-daemon": { type: "boolean" },
  } });
  console.log(JSON.stringify(await buildQA({
    dryRun: values["dry-run"],
    signIdentity: values["sign-identity"],
    skipRemoteDaemon: values["skip-remote-daemon"],
  }), null, 2));
}
