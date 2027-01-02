import assert from "node:assert/strict";
import { detectChangedScopes } from "./detect-changed-scopes.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const pr = { GITHUB_EVENT_NAME: "pull_request", PR_BASE: "base", PR_HEAD: "head" };
const release = ["package.json", "package-lock.json", "CHANGELOG.md", "docs/releases/v1.2.3.md"];

function detect(files, change = () => {}) {
  return detectChangedScopes(pr, (command, ...args) => {
    if (command === "diff") {
      assert.deepEqual(args, ["--name-only", "--no-renames", "-z", "base...head", "--"]);
      return `${files.join("\0")}\0`;
    }
    const [ref, path] = args[0].split(":");
    const version = ref === "base" ? "1.2.2" : "1.2.3";
    const pkg = { version, dependencies: { a: "1" } };
    const lock = { version, packages: { "": { version }, a: { version: "1" } } };
    if (ref === "HEAD") change(pkg, lock);
    return JSON.stringify(path === "package.json" ? pkg : lock);
  });
}

test("skips JS for a synchronized version bump with optional release notes", () => {
  assert.equal(detect(release).js, false);
  assert.equal(detect(release).mac, false);
  assert.equal(detect(release.slice(0, 2)).js, false);
  assert.equal(detect(release.slice(1)).js, true);
  assert.equal(detect([...release, "crates/elo-cli/src/main.rs"]).js, true);
  assert.equal(detect([...release, "docs/other.md"]).js, true);
});

test("rejects changes outside the three version fields and inconsistent versions", () => {
  for (const change of [
    (pkg) => { pkg.dependencies.a = "2"; },
    (pkg) => { pkg.devDependencies = {}; },
    (pkg) => { pkg.scripts = { test: "true" }; },
    (pkg) => { pkg.build = {}; },
    (_, lock) => { lock.packages.a.version = "2"; },
    (_, lock) => { lock.packages[""].dependencies = {}; },
    (_, lock) => { lock.packages[""].version = "1.2.2"; },
    (_, lock) => { delete lock.packages; },
    (pkg, lock) => { pkg.version = lock.version = lock.packages[""].version = "1.2.2"; },
  ]) assert.equal(detect(release, change).js, true);
  assert.equal(detectChangedScopes(pr, (cmd) => cmd === "diff" ? release.join("\0") + "\0" : "{").js, true);
});

test("keeps path filters, both sides of moves and embedded newlines", () => {
  const files = ["crates/x/src/lib.rs", "services/moshi-relay/a\nb", "services/qwen-voice/test.py"];
  assert.deepEqual(detect(files), { rust: true, go: true, python: true, js: false, mac: false, changed_files: files });
  assert.equal(detect(["services/livekit-voice/main.py"]).python, true);
  assert.equal(detect(["src/old.ts", "docs/moved"]).js, true);
  assert.equal(detect(["scripts/mac-window-capture/Sources/EloWindowCapture/VideoConsumers.swift"]).mac, true);
  assert.equal(detect([".github/workflows/release.yml"]).mac, true);
  assert.equal(detect(["src/main/index.ts"]).mac, false);
  for (const key of ["rust", "go", "python", "js", "mac"]) assert.equal(detect([".github/workflows/ci.yml"])[key], true);
});

test("push, release tests, missing refs and unreadable diffs run all checks", () => {
  for (const env of [pr, { ...pr, PR_HEAD: "" }, { ...pr, GITHUB_EVENT_NAME: "push" }, { ...pr, RELEASE_TESTS_ONLY: "true" }]) {
    const scopes = detectChangedScopes(env, () => {
      if (env === pr) throw new Error("no diff");
      return "docs/a\0";
    });
    assert.deepEqual(scopes, { rust: true, go: true, python: true, js: true, mac: true, changed_files: [] });
  }
});
