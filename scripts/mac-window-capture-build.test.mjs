import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import signing from "./after-sign.cjs";

// Run under the repository's Vitest suite and the standalone Node packaging check.
const { afterEach, it } = process.env.VITEST ? await import("vitest") : await import("node:test");
const roots = [];
const originalTeam = process.env.APPLE_TEAM_ID;
afterEach(() => {
  if (originalTeam === undefined) delete process.env.APPLE_TEAM_ID;
  else process.env.APPLE_TEAM_ID = originalTeam;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("requires the configured Developer ID team", () => {
  process.env.APPLE_TEAM_ID = "ABCDEFGHIJ";
  const authority = "Authority=Developer ID Application: Example\n";
  assert.equal(signing.matchesTeam(authority + "TeamIdentifier=ABCDEFGHIJ"), true);
  assert.equal(signing.matchesTeam(authority + "TeamIdentifier=0123456789"), false);
  assert.equal(signing.matchesTeam(authority), false);
  assert.equal(signing.matchesTeam("Signature=adhoc"), false);
});

const mac = process.platform === "darwin" ? it : it.skip;
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "capture build "));
  roots.push(root);
  return root;
}

mac("pre-signs before outer signing and rejects inherited entitlements after packaging", async () => {
  const app = join(fixture(), "Example.app");
  const dir = join(app, "Contents/Resources/mac-window-capture");
  const binary = join(dir, "elo-window-capture");
  mkdirSync(dir, { recursive: true });
  copyFileSync("/bin/echo", binary);
  let outerCalls = 0;
  const config = { sign: async ({ ignore }) => {
    outerCalls++;
    signing.verifyCapture(dir, true);
    assert.equal(ignore(binary), true);
    assert.equal(ignore(join(dir, "Frameworks/WebRTC.framework/WebRTC")), true);
    assert.equal(ignore(dir + "-other"), false);
    assert.equal(ignore("prior"), true);
  } };
  signing.configureRustDaemonSigning(config);
  await config.sign({ app, identity: "-", ignore: (file) => file === "prior" }, {
    appInfo: { type: "commonjs" }, info: { getWorkspaceRoot: () => process.cwd() },
  });
  assert.equal(outerCalls, 1);
  assert.throws(() => signing.verifyCapture(dir), /does not satisfy|failed to satisfy|requirement failed/i);
  execFileSync("codesign", ["-fs", "-", "--entitlements", "build/entitlements.mac.inherit.plist", binary]);
  assert.throws(() => signing.verifyCapture(dir, true), /Unexpected capture entitlements/);
});

mac("locks SwiftPM inputs, relocates and loads a signed nested framework, detects cache tampering", { timeout: 30_000 }, () => {
  const root = fixture();
  const pkg = join(root, "scripts/mac-window-capture");
  const release = join(pkg, ".build/release");
  const framework = join(pkg, "WebRTC.framework");
  const lib = join(framework, "WebRTC");
  const output = join(root, "build/mac-window-capture");
  for (const dir of [release, join(framework, "Resources"), join(root, "build")]) mkdirSync(dir, { recursive: true });
  for (const file of ["scripts/after-sign.cjs", "scripts/prepare-mac-window-capture.sh", "build/entitlements.mac.window-capture.plist"]) {
    copyFileSync(file, join(root, file));
  }
  writeFileSync(join(pkg, "Package.swift"), "// fixture");
  writeFileSync(join(pkg, "Package.resolved"), "{}");
  writeFileSync(join(framework, "Resources/Info.plist"), `<plist version="1.0"><dict>
    <key>CFBundleIdentifier</key><string>test.WebRTC</string>
    <key>CFBundleExecutable</key><string>WebRTC</string>
    <key>CFBundlePackageType</key><string>FMWK</string></dict></plist>`);
  execFileSync("clang", ["-dynamiclib", "-x", "c", "-", "-o", lib], { input: "int rtc(void){return 42;}" });
  execFileSync("clang", ["-Wl,-headerpad_max_install_names", "-x", "c", "-", "-x", "none", lib,
    "-o", join(release, "elo-window-capture")], { input: "int rtc(void); int main(void){return rtc()!=42;}" });
  writeFileSync(join(root, "swift"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const lock = () => writeFileSync(join(pkg, "WebRTC.sha256"), ["WebRTC.framework/WebRTC", "Package.resolved"]
    .map((name) => createHash("sha256").update(readFileSync(join(pkg, name))).digest("hex") + "  " + name).join("\n"));
  lock();
  const prepare = (mode) => execFileSync("bash", ["scripts/prepare-mac-window-capture.sh", mode], {
    cwd: root, env: { ...process.env, PATH: root + ":" + process.env.PATH }, stdio: "pipe",
  });
  prepare("--ensure");
  prepare("--verify");
  const helper = join(output, "elo-window-capture");
  assert.match(execFileSync("otool", ["-L", helper], { encoding: "utf8" }), /@rpath\/WebRTC.framework\/WebRTC/u);
  execFileSync(helper);
  writeFileSync(join(pkg, "Package.swift"), "// changed");
  assert.throws(() => prepare("--verify"), /stale/);
  prepare("--ensure");
  writeFileSync(join(pkg, "Package.resolved"), "[]");
  assert.throws(() => prepare("--ensure"), /lock mismatch/);
  lock();
  assert.throws(() => prepare("--verify"), /stale/);
  prepare("--ensure");
  writeFileSync(join(output, "Frameworks/WebRTC.framework/WebRTC"), "tampered");
  assert.throws(() => prepare("--verify"), /stale/);
  writeFileSync(lib, "tampered");
  assert.throws(() => prepare("--ensure"), /lock mismatch/);
});
