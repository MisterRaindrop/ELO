import assert from "node:assert/strict";
import { macosCrates, selectMacosRustCrates } from "./select-macos-rust-crates.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const pr = (...files) => ({ GITHUB_EVENT_NAME: "pull_request", CHANGED_FILES: JSON.stringify(files) });
const metadata = () => ({
  workspace_root: "/repo",
  packages: [...macosCrates, "middle", "util", "linux"].map((name) => ({
    name,
    manifest_path: `/repo/crates/${name === "util" ? "utilities" : name}/Cargo.toml`,
    dependencies: ({
      middle: [{ name: "util", rename: "other" }],
      "elo-cli": [{ name: "middle", target: "cfg(unix)" }],
      "elo-mobile": [{ name: "elo-cli", kind: "dev" }],
    })[name] ?? [],
  })),
});

test("selects transitive reverse dependencies and unions the changed macOS crates", () => {
  const env = pr("crates/utilities/src/lib.rs", "crates/elo-uplink/Cargo.toml", "src/app.ts");
  assert.deepEqual(selectMacosRustCrates(env, metadata), ["elo-uplink", "elo-cli", "elo-mobile"]);
  assert.deepEqual(selectMacosRustCrates(pr("crates/elo-mobile/tests/x.rs"), metadata), ["elo-mobile"]);
});

test("an unaffected macOS list requires only cargo check", () => {
  assert.deepEqual(selectMacosRustCrates(pr("crates/linux/src/lib.rs"), metadata), []);
});

test("runs the full macOS list on global changes, pushes and uncertain inputs", () => {
  const env = pr("crates/linux/src/main.rs");
  for (const input of [
    ...["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "scripts/ci/x", ".github/workflows/ci.yml", "crates/removed/x"].map((file) => pr(file)),
    { ...env, GITHUB_EVENT_NAME: "push" }, { ...env, RELEASE_TESTS_ONLY: "true" }, { ...env, CHANGED_FILES: "{" }, pr(),
  ]) assert.deepEqual(selectMacosRustCrates(input, metadata), macosCrates);
  for (const get of [() => ({}), () => ({ packages: [] }), () => { throw new Error("cargo failed"); }]) {
    assert.deepEqual(selectMacosRustCrates(env, get), macosCrates);
  }
});
