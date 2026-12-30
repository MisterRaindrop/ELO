import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, it } from "vitest";
import signing from "./after-sign.cjs";

const team = "ABCD123456";
const appId = team + ".com.misterraindrop.moshihub";
const appKey = "com.apple.application-identifier";
const teamKey = "com.apple.developer.team-identifier";
const groupKey = "keychain-access-groups";
const claims = { [appKey]: appId, [teamKey]: team, [groupKey]: [appId] };
const base = { "com.apple.security.cs.allow-jit": true };
const roots = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "elo keychain "));
  roots.push(dir);
  return dir;
}
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe("Mac Keychain signing policy", () => {
  it("never grants profile entitlements through the checked-in signing plists", () => {
    for (const file of ["entitlements.mac.plist", "entitlements.mac.inherit.plist", "entitlements.mac.window-capture.plist"]) {
      const source = readFileSync(join("build", file), "utf8");
      for (const key of Object.keys(claims)) assert.ok(!source.includes(key));
    }
    const pkg = JSON.parse(readFileSync("package.json", "utf8"));
    assert.ok(pkg.scripts["prepackage:mac"].includes("prepare-mac-icloud-keychain.sh --ensure"));
    assert.deepEqual(pkg.build.mac.extraResources.find((resource) => resource.to === "mac-icloud-keychain"), {
      from: "build/mac-icloud-keychain", to: "mac-icloud-keychain", filter: ["elo-icloud-keychain.node"],
    });
  });

  it("merges just the three allowed keys and specializes profile wildcards", () => {
    for (const groups of [[appId], [team + ".*"], [team + ".*", appId]]) {
      assert.deepEqual(signing.mergeProfileEntitlements(base, {
        ...claims, [groupKey]: groups, "get-task-allow": true, "com.apple.security.cs.allow-jit": false,
      }, team), { ...base, ...claims });
    }
    assert.deepEqual(Object.keys(base), ["com.apple.security.cs.allow-jit"]);
    for (const invalid of [null, {}, { ...claims, [teamKey]: "WRONG12345" },
      { ...claims, [appKey]: appId + ".helper" }, { ...claims, [appKey]: team + ".*" },
      ...[[], undefined, ["*"], ["OTHER12345.*"], [null], [""], "not an array"].map((groups) => ({ ...claims, [groupKey]: groups })),
    ]) assert.throws(() => signing.mergeProfileEntitlements(base, invalid, team));
  });

  it("retains the normal re-sign decision and original main entitlements without a profile", () => {
    const options = { appPath: "ELO.app", projectDir: "root", authority: "Developer ID Application: Fixture", team };
    const calls = [];
    const run = (...args) => calls.push(args);
    assert.equal(signing.signMainBundle({ ...options, reSigned: false }, run), false);
    assert.equal(calls.length, 0);
    assert.equal(signing.signMainBundle({ ...options, reSigned: true }, run), true);
    assert.equal(calls.length, 1);
    const [exe, args] = calls[0];
    assert.equal(exe, "/usr/bin/codesign");
    assert.equal(args[args.indexOf("--entitlements") + 1], join("root", "build", "entitlements.mac.plist"));
    assert.equal(args.at(-1), options.appPath);
  });

  it("uses runtime and the inherit plist for the addon without leaking the main app's profile", () => {
    const calls = [];
    signing.signKeychainAddon("addon.node", "Developer ID Application: Fixture", "fixture.keychain",
      (exe, args) => calls.push([exe, args]));
    const [exe, args] = calls[0];
    assert.equal(exe, "/usr/bin/codesign");
    assert.ok(args.includes("runtime") && args.includes("--timestamp") && args.includes("fixture.keychain"));
    assert.ok(args[args.indexOf("--entitlements") + 1].endsWith("entitlements.mac.inherit.plist"));
    assert.equal(args.at(-1), "addon.node");
    assert.ok(calls[1][1].includes("--verify"));
  });
});

describe.skipIf(process.platform !== "darwin")("Mac Keychain packaging", () => {
  it("discovers the default release profile only when the variable is unset", () => {
    const root = fixture();
    mkdirSync(join(root, "scripts"));
    copyFileSync("scripts/release-mac.sh", join(root, "scripts/release-mac.sh"));
    const profile = join(root, ".moshi/signing/elo-mac.provisionprofile");
    const override = join(root, "another profile.provisionprofile");
    mkdirSync(dirname(profile), { recursive: true });
    const marker = join(root, "profile-path");
    // Stop before any build, signing, or publishing. Inspect the environment
    // seen by the release script's first identity check in a temporary HOME.
    writeFileSync(join(root, "security"), '#!/bin/sh\nprintf "%s" "$MAC_PROVISIONING_PROFILE" > "$HOME/profile-path"\nexit 1\n',
      { mode: 0o755 });
    const check = (env) => {
      const result = spawnSync("/bin/bash", ["scripts/release-mac.sh", "local"], {
        cwd: root, encoding: "utf8", env: { HOME: root, PATH: root + ":/usr/bin:/bin", ...env },
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /No 'Developer ID Application'/u);
      return readFileSync(marker, "utf8");
    };
    assert.equal(check({}), "");
    writeFileSync(profile, "default");
    writeFileSync(override, "override");
    assert.equal(check({}), profile);
    assert.equal(check({ MAC_PROVISIONING_PROFILE: override }), override);
    assert.equal(check({ MAC_PROVISIONING_PROFILE: "" }), "");
  });

  it.each(["success", "invalid-team", "sign-failure"])("parses CMS plist, embeds before the final seal, and cleans up on %s", (mode) => {
    const root = fixture();
    const appPath = join(root, "ELO.app");
    mkdirSync(join(appPath, "Contents"), { recursive: true });
    const embedded = join(appPath, "Contents", "embedded.provisionprofile");
    const profile = join(root, "fixture.provisionprofile");
    writeFileSync(profile, "fixture CMS");
    let temp, signCalls = 0;
    const run = (exe, args, options) => {
      if (exe === "/usr/bin/security") {
        assert.deepEqual(args.slice(0, 3), ["cms", "-D", "-i"]);
        assert.equal(readFileSync(args[3], "utf8"), "fixture CMS");
        temp = dirname(args[3]);
        const xml = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], {
          input: JSON.stringify({ Entitlements: { ...claims, "get-task-allow": true } }), encoding: "utf8",
        });
        // Real profiles contain binary certificates and dates that JSON cannot represent.
        return xml.replace("<dict>", "<dict><key>ExpirationDate</key><date>2030-01-01T00:00:00Z</date>");
      }
      if (exe === "/usr/bin/plutil") return execFileSync(exe, args, options);
      assert.equal(exe, "/usr/bin/codesign");
      assert.equal(args.at(-1), appPath);
      assert.equal(readFileSync(embedded, "utf8"), "fixture CMS");
      const plist = args[args.indexOf("--entitlements") + 1];
      assert.equal(dirname(plist), temp);
      const readPlist = (file) => JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", file]));
      assert.deepEqual(readPlist(plist), { ...readPlist("build/entitlements.mac.plist"), ...claims });
      signCalls++;
      if (mode === "sign-failure") throw new Error("sign failed");
    };
    const sign = () => signing.signMainBundle({
      appPath, projectDir: process.cwd(), authority: "Developer ID Application: Fixture",
      team: mode === "invalid-team" ? "OTHER12345" : team, reSigned: false, profile,
    }, run);
    if (mode === "success") assert.equal(sign(), true);
    else assert.throws(sign, mode === "invalid-team" ? /TeamID/u : /sign failed/u);
    assert.equal(signCalls, mode === "invalid-team" ? 0 : 1);
    assert.equal(existsSync(embedded), mode !== "invalid-team");
    assert.ok(temp && !existsSync(temp));
  });

  it("checks host entitlements before querying Keychain and handles OSStatus and UTF-8 upserts", () => {
    const root = fixture();
    const binary = join(root, "test.node");
    execFileSync("clang", [
      "-bundle", "-undefined", "dynamic_lookup", "-fobjc-arc", "-framework", "Foundation", "-framework", "Security",
      "-I", process.env.NODE_INCLUDE_DIR || join(dirname(process.execPath), "../include/node"),
      "scripts/mac-icloud-keychain/security-fixture.test.m", "-o", binary,
    ]);
    const invalidClaims = [
      {},
      ...[undefined, "", 123].map((id) => ({ ...claims, [appKey]: id })),
      ...[undefined, appId, [], [null, 123, ""]].map((groups) => ({ ...claims, [groupKey]: groups })),
    ];
    const mixedGroups = { ...claims, [groupKey]: [null, "", appId] };
    execFileSync(process.execPath, ["-e", `
      const assert = require("node:assert/strict");
      const addon = require(process.argv[1]);
      const { invalidClaims, claims, mixedGroups } = JSON.parse(process.argv[2]);
      const denied = { available: false, status: -34018, reason: "missing-entitlement" };
      delete process.env.ELO_TEST_KEYCHAIN;
      delete process.env.ELO_TEST_ENTITLEMENTS;
      assert.deepEqual(addon.probe(), denied, "missing SecTask");
      for (const invalid of invalidClaims) {
        process.env.ELO_TEST_ENTITLEMENTS = JSON.stringify(invalid);
        assert.deepEqual(addon.probe(), denied, JSON.stringify(invalid));
      }

      process.env.ELO_TEST_KEYCHAIN = "available";
      process.env.ELO_TEST_ENTITLEMENTS = "{}";
      assert.deepEqual(addon.probe(), denied, "empty Keychain without entitlements");
      process.env.ELO_TEST_ENTITLEMENTS = JSON.stringify(claims);
      assert.deepEqual(addon.probe(), { available: true }, "empty Keychain with entitlements");
      process.env.ELO_TEST_KEYCHAIN = "unavailable";
      assert.deepEqual(addon.probe(), { available: false, status: -25291, reason: "keychain-error" });
      process.env.ELO_TEST_KEYCHAIN = "denied";
      assert.deepEqual(addon.probe(), denied);

      process.env.ELO_TEST_KEYCHAIN = "available";
      process.env.ELO_TEST_ENTITLEMENTS = JSON.stringify(mixedGroups);
      assert.deepEqual(addon.listItems(), []);
      addon.saveItem("team", "备份", "first");
      assert.deepEqual(addon.probe(), { available: true });
      assert.deepEqual(addon.listItems(), [{ account: "team", label: "备份", valueUtf8: "first" }]);
      addon.saveItem("team", "updated", "第二份");
      assert.deepEqual(addon.listItems(), [{ account: "team", label: "updated", valueUtf8: "第二份" }]);
      assert.equal(addon.deleteItem("team"), true);
      assert.equal(addon.deleteItem("team"), false);
      assert.deepEqual(addon.listItems(), []);
    `, binary, JSON.stringify({ invalidClaims, claims, mixedGroups })], { cwd: root, stdio: "pipe" });
  });

  it("rejects unentitled Node in the real addon, verifies its signature and rejects stale source or output", () => {
    const root = fixture();
    const script = "scripts/prepare-mac-icloud-keychain.sh";
    const source = "scripts/mac-icloud-keychain/elo_icloud_keychain.m";
    mkdirSync(join(root, dirname(source)), { recursive: true });
    for (const file of [script, source]) copyFileSync(file, join(root, file));
    const build = (mode) => execFileSync("bash", [script, mode], { cwd: root, stdio: "pipe" });
    const binary = join(root, "build/mac-icloud-keychain/elo-icloud-keychain.node");
    assert.throws(() => build("--verify"), /missing or stale/u);
    build("--ensure");
    build("--verify");
    const result = JSON.parse(execFileSync(process.execPath, ["-e", `
      const addon = require(process.argv[1]);
      for (const api of ["probe", "saveItem", "listItems", "deleteItem"]) {
        if (typeof addon[api] !== "function") process.exit(1);
      }
      require("node:assert/strict").throws(() => addon.saveItem("", "label", "private"), /^Error: Apple Keychain error/);
      require("node:assert/strict").throws(() => addon.deleteItem(""), /^Error: Apple Keychain error/);
      console.log(JSON.stringify(addon.probe()));
    `, binary]));
    assert.deepEqual(result, { available: false, status: -34018, reason: "missing-entitlement" });
    writeFileSync(join(root, source), "\n// change\n", { flag: "a" });
    assert.throws(() => build("--verify"), /stale/u);
    build("--ensure");
    signing.signKeychainAddon(binary, "-");
    const details = execFileSync("codesign", ["-d", "--entitlements", "-", binary], { stdio: "pipe", encoding: "utf8" });
    assert.ok(details.includes("com.apple.security.cs.allow-jit"));
    assert.ok(!details.includes(groupKey));
    writeFileSync(binary, "modified");
    assert.throws(() => build("--verify"), /stale/u);
  });
});
