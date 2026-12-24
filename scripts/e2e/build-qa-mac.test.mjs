import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { appId, buildPlan, buildQA, productName, verifyIsolation } from "./build-qa-mac.mjs";
import { checkHandover, descendants, isolation, resultRow } from "./qa-package-smoke.mjs";

const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url)));
const plist = { CFBundleIdentifier: appId, CFBundleExecutable: productName, CFBundleName: productName };
const metadata = { eloAppId: appId, productName };

test("QA dry run retains packaging inputs but disables release services", async () => {
  const plan = await buildQA({ dryRun: true, arch: "arm64" });
  assert.equal(plan.env.ELO_APP_ID, pkg.build.appId + ".qa");
  assert.equal(plan.config.appId, plan.env.ELO_APP_ID);
  assert.equal(plan.config.productName, "ELO QA");
  assert.deepEqual(plan.config.extraMetadata, metadata);
  assert.equal(plan.config.publish, null);
  assert.equal(plan.publish, "never");
  assert.equal(plan.config.afterSign, null);
  assert.equal(plan.config.mac.notarize, false);
  assert.equal(plan.config.mac.identity, null);
  assert.equal(plan.config.asar, true);
  assert.deepEqual(plan.config.asarUnpack, pkg.build.asarUnpack);
  assert.ok(plan.app.endsWith("/qa/mac-arm64/ELO QA.app"));
  assert.equal(pkg.build.publish.provider, "github");
});

test("CLI accepts a certificate with spaces without invoking a build", () => {
  const file = join(import.meta.dirname, "build-qa-mac.mjs");
  const plan = JSON.parse(execFileSync(process.execPath, [file, "--dry-run", "--sign-identity", "Local QA"]));
  assert.equal(plan.config.mac.identity, "Local QA");
  assert.throws(() => buildPlan({ signIdentity: " " }));
  assert.throws(() => buildPlan({ signIdentity: "-" }));
});

test("plist, asar identity and updater state must agree", () => {
  assert.match(verifyIsolation(plist, metadata).profile, /^elo-fork-[a-f0-9]{12}$/u);
  for (const key of Object.keys(plist)) {
    assert.throws(() => verifyIsolation({ ...plist, [key]: "official" }, metadata), /identity/u);
  }
  assert.throws(() => verifyIsolation(plist, {}), /metadata/u);
  assert.throws(() => verifyIsolation(plist, { ...metadata, build: pkg.build }), /metadata/u);
  assert.throws(() => verifyIsolation(plist, { ...metadata, build: { publish: pkg.build.publish } }), /updater/u);
  assert.throws(() => verifyIsolation(plist, metadata, true), /updater/u);
});

test("launch environment uses only fixture paths and selected variables", () => {
  const env = isolation("/tmp/fixture");
  assert.equal(env.ELO_APP_ID, appId);
  assert.equal(env.HOME, "/tmp/fixture/home");
  assert.equal(env.TMPDIR, "/tmp/fixture/tmp");
  assert.equal(env.MOSHI_TEST_PROFILE_DIR, "/tmp/fixture");
  assert.equal(env.SSH_AUTH_SOCK, undefined);
  assert.equal(env.ELO_UPDATE_REPO, undefined);
});

const quit = { mode: "quit", code: 0, signal: null, helpers: [], daemon: 20, resumedDaemon: 20, session: "45", resumedSession: "45" };
const kill = { ...quit, mode: "kill", code: null, signal: "SIGKILL" };

test("quit and forced crash both preserve daemon and PTY, excluding their descendants", () => {
  const rows = [{ pid: 45, parent: 20 }, { pid: 20, parent: 1 }, { pid: 11, parent: 1 }, { pid: 12, parent: 11 }];
  assert.deepEqual(descendants(rows, 1, new Set([20])).map(row => row.pid), [11, 12]);
  assert.ok(checkHandover(quit));
  assert.ok(checkHandover(kill));
});

test("a fresh shell, replaced daemon, orphan or incorrect exit fails", () => {
  for (const change of [{ resumedDaemon: 2 }, { resumedSession: "46" }, { helpers: [11] }, { code: 1 }, { signal: "SIGKILL" }]) {
    assert.throws(() => checkHandover({ ...quit, ...change }));
  }
  assert.throws(() => checkHandover({ ...kill, signal: "SIGTERM" }));
});

test("run-index counts distinguish a preflight block from an executed failure", () => {
  const input = { runId: "qa", commit: "a".repeat(40), artifactId: "qa-test" };
  const error = new Error("lost shell");
  const blocked = resultRow({ ...input, error, executed: false });
  assert.equal(blocked.status, "incomplete");
  assert.equal(blocked.executedCount, 0);
  assert.equal(blocked.hitRate, "0/0");
  const failed = resultRow({ ...input, error });
  assert.equal(failed.status, "failed");
  assert.equal(failed.failedAssertion, error.message);
  assert.equal(failed.hitRate, "1/1");
  assert.equal(resultRow(input).status, "passed");
});
