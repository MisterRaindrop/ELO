import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { describe, it, lock, sourceFixture, workspace } from "./test-fixtures.mjs";
import * as builder from "./build-remote-daemon.mjs";
import { daemonLockClosure } from "./cargo-inputs.mjs";
import {
  ALL_REMOTE_TARGETS, computeInstallId, DARWIN_REMOTE_TARGETS, normalizeRemoteDaemonManifest, REMOTE_TARGETS,
} from "./daemon-build-inputs.mjs";

function fixture() {
  const { root, put, addUplink } = sourceFixture();
  const out = join(root, "out/remote-daemon");
  const manifest = (darwin = []) => {
    const targets = {};
    for (const arch of ["x64", "arm64"]) {
      const files = {};
      for (const kind of ["daemon", "node", "rust"]) {
        const file = `${kind}-${arch}.tar.gz`;
        const content = Buffer.from(`${kind}-${arch}`);
        put(`out/remote-daemon/${file}`, content);
        files[kind] = { file, size: content.length, sha256: createHash("sha256").update(content).digest("hex") };
      }
      targets[`linux-${arch}`] = {
        node: { daemon: files.daemon, runtime: { ...files.node, dirName: `node-${arch}`, executableSha256: "a".repeat(64) },
          sourceHash: builder.computeDaemonSourceHash(root), executableSha256: "b".repeat(64) },
        rust: { daemon: files.rust, sourceHash: builder.computeDaemonSourceHash(root, "rust"), executableSha256: "c".repeat(64) },
      };
    }
    for (const name of darwin) {
      const file = `rust-${name}.tar.gz`;
      const content = Buffer.from(name);
      put(`out/remote-daemon/${file}`, content);
      targets[name] = { rust: {
        daemon: { file, size: content.length, sha256: createHash("sha256").update(content).digest("hex") },
        sourceHash: builder.computeDaemonSourceHash(root, "rust"), executableSha256: "d".repeat(64),
      } };
    }
    return builder.createBuildManifest({ version: "0.9.0", release: true, protocolVersion: 1, pin: { version: "24.22.3", glibcFloor: "2.28" }, nodePtyVersion: "1.1.0", epoch: "1", targets });
  };
  const save = (value) => put("out/remote-daemon/manifest.json", JSON.stringify(value));
  return { root, out, put, addUplink, manifest, save };
}

describe("remote daemon release provenance", () => {
  it("stamps a release and accepts it without Docker or a build", () => {
    const f = fixture();
    const manifest = f.manifest();
    assert.partialDeepStrictEqual(manifest, { schema: 2, buildMode: "release", version: "0.9.0" });
    f.save(manifest);
    assert.doesNotThrow(() => builder.checkRemoteDaemonRelease(f.root, f.out));
    assert.deepEqual(f.manifest(), manifest);
  });

  it("allows Rust-only Darwin targets in schema 2 without relaxing Linux release requirements", () => {
    const f = fixture();
    assert.deepEqual(REMOTE_TARGETS, ["linux-x64", "linux-arm64"]);
    assert.deepEqual(DARWIN_REMOTE_TARGETS, ["darwin-arm64", "darwin-x64"]);
    const m = f.manifest(DARWIN_REMOTE_TARGETS);
    assert.deepEqual(Object.keys(m.targets), ALL_REMOTE_TARGETS);
    f.save(m);
    assert.deepEqual(builder.checkRemoteDaemonRelease(f.root, f.out), m);
    const darwin = { ...m, targets: Object.fromEntries(DARWIN_REMOTE_TARGETS.map((key) => [key, m.targets[key]])) };
    delete darwin.nodeVersion;
    delete darwin.glibcFloor;
    assert.deepEqual(normalizeRemoteDaemonManifest(darwin), darwin);
    f.save(darwin);
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /missing linux-x64/u);
    darwin.targets["darwin-arm64"].node = m.targets["linux-arm64"].node;
    assert.throws(() => normalizeRemoteDaemonManifest(darwin), /invalid darwin-arm64 node/u);
  });

  for (const name of ["darwin-arm64", "darwin-x64"]) {
    it(`checks ${name} source provenance, archive name, size and checksum when present`, () => {
      const f = fixture();
      const m = f.manifest([name]);
      const files = m.targets[name].rust;
      const file = files.daemon.file;
      const check = () => builder.checkRemoteDaemonRelease(f.root, f.out);
      f.save(m);
      assert.deepEqual(check(), m);
      for (const content of ["too short", "x".repeat(files.daemon.size)]) {
        f.put(`out/remote-daemon/${file}`, content);
        assert.throws(check, /size\/sha256/u);
      }
      rmSync(join(f.out, file));
      assert.throws(check, /is missing/u);
      files.sourceHash = "0".repeat(64);
      files.installId = computeInstallId(m.version, name, "rust", m.protocolVersion, files);
      f.save(m);
      assert.throws(check, /rust sourceHash/u);
      files.daemon.file = "../invalid.tar.gz";
      f.save(m);
      assert.throws(check, /invalid .* daemon archive/u);
    });
  }

  for (const file of [
    "src/daemon/daemon-entry.ts", "src/daemon/moshi-pane-entry.ts", "src/shared/unicode-widths.ts",
    "src/main/daemon/windows-daemon-host.ts", "vite.daemon.config.ts", "scripts/remote-daemon/build-in-container.sh",
    "scripts/remote-daemon/Dockerfile", "scripts/remote-daemon/build-remote-daemon.mjs",
    "scripts/remote-daemon/daemon-build-inputs.mjs", "scripts/remote-daemon/node-runtime-pin.json",
    "package-lock.json", "node_modules/@xterm/headless-daemon/lib-headless/xterm-headless.js",
    "node_modules/@xterm/addon-serialize-daemon/lib/addon-serialize.js",
  ]) it(`rejects a build after its input changes: ${file}`, () => {
    const f = fixture(); f.save(f.manifest());
    f.put(file, `${readFileSync(join(f.root, file), "utf8")} changed`);
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /sources.*npm run build:remote-daemon -- --release/u);
  });

  it("includes new and removed daemon inputs, but ignores test files", () => {
    const f = fixture(); const before = builder.computeDaemonSourceHash(f.root);
    f.put("src/daemon/new.ts", "new input");
    assert.notEqual(builder.computeDaemonSourceHash(f.root), before);
    rmSync(join(f.root, "src/daemon/new.ts"));
    f.put("src/daemon/new.test.ts", "test only");
    assert.equal(builder.computeDaemonSourceHash(f.root), before);
    rmSync(join(f.root, "src/daemon/moshi-pane-entry.ts"));
    assert.notEqual(builder.computeDaemonSourceHash(f.root), before);
  });

  for (const [name, mutate] of [
    ["development mode", (m) => { m.buildMode = "development"; }],
    ["dev version", (m) => { m.version = "0.9.0-dev.123"; }],
    ["old version", (m) => { m.version = "0.8.7"; }],
    ["missing stamp", (m) => { delete m.targets["linux-x64"].rust.sourceHash; }],
    ["missing Rust target", (m) => { delete m.targets["linux-x64"].rust; }],
    ["missing x64", (m) => { delete m.targets["linux-x64"]; }],
    ["missing arm64", (m) => { delete m.targets["linux-arm64"]; }],
    ["invalid schema", (m) => { m.schema = 99; }],
  ]) it(`refuses ${name} with a repair command`, () => {
    const f = fixture(); const manifest = f.manifest(); mutate(manifest); f.save(manifest);
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /npm run build:remote-daemon -- --release/u);
  });

  it("refuses missing or invalid manifests and missing or damaged archives", () => {
    const f = fixture();
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /manifest.json.*npm run build:remote-daemon -- --release/u);
    f.put("out/remote-daemon/manifest.json", "{");
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /manifest.json/u);
    const m = f.manifest(); f.save(m);
    f.put(`out/remote-daemon/${m.targets["linux-x64"].node.daemon.file}`, "same length");
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /daemon-x64.tar.gz/u);
    f.save(f.manifest());
    rmSync(join(f.out, m.targets["linux-arm64"].node.runtime.file));
    assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /node-arm64.tar.gz/u);
  });

  for (const file of ["Cargo.toml", "Cargo.lock", "scripts/remote-daemon/cargo-inputs.mjs", "rust-toolchain.toml", "crates/moshi-daemon/src/main.rs",
    "crates/moshi-daemon/build.rs", ".cargo/config.toml", "crates/moshi-daemon/native/pin.json"]) {
    it(`rejects a Rust build after a Rust or native input changes: ${file}`, () => {
      const f = fixture();
      f.save(f.manifest());
      const changes = { "Cargo.toml": workspace.replace("thin", "fat"), "Cargo.lock": lock.replace("1.0.0", "1.0.1") };
      f.put(file, changes[file] ?? "changed");
      assert.throws(() => builder.checkRemoteDaemonRelease(f.root, f.out), /rust sourceHash/u);
    });
  }

  it("continues to check legacy Node-only release manifests", () => {
    const f = fixture();
    const current = f.manifest();
    f.save({ ...current, schema: 1, sourceHash: builder.computeDaemonSourceHash(f.root),
      targets: Object.fromEntries(Object.entries(current.targets).map(([target, { node }]) => [target,
        { daemon: node.daemon, node: node.runtime }])) });
    assert.equal(builder.checkRemoteDaemonRelease(f.root, f.out).schema, 1);
  });

  it("checks provenance immediately before electron-builder", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const steps = scripts["package:mac"].split(" && ");
    const packaging = steps.findIndex((s) => s.startsWith("electron-builder "));
    assert.equal(steps[packaging - 1], "node scripts/remote-daemon/check-remote-daemon.mjs");
  });
});

describe("Cargo workspace isolation", () => {
  it("reads the repository lock and follows real transitive dependencies, without other binaries", () => {
    const text = readFileSync(new URL("../../Cargo.lock", import.meta.url), "utf8");
    const names = daemonLockClosure(text).map(({ id }) => id[0]);
    assert.ok(names.includes("moshi-daemon"));
    assert.ok(names.includes("alacritty_terminal"));
    assert.ok(names.includes("vte"));
    for (const name of ["elo-core", "elo-uplink", "elo-relay-transport"]) assert.ok(!names.includes(name));
    assert.match(builder.computeDaemonSourceHash(join(import.meta.dirname, "../.."), "rust"), /^[a-f0-9]{64}$/u);
  });

  it("invalidates the Rust identity on a transitive vte upgrade in the repository lock", () => {
    const f = fixture();
    const text = readFileSync(new URL("../../Cargo.lock", import.meta.url), "utf8");
    const version = daemonLockClosure(text).find(({ id }) => id[0] === "vte").id[1];
    const updated = text.replace(`name = "vte"\nversion = "${version}"`, 'name = "vte"\nversion = "99.0.0"')
      .replaceAll(`"vte ${version}"`, '"vte 99.0.0"');
    f.put("Cargo.lock", text);
    const before = f.manifest().targets["linux-x64"];
    f.put("Cargo.lock", updated);
    const after = f.manifest().targets["linux-x64"];
    assert.notEqual(after.rust.sourceHash, before.rust.sourceHash);
    assert.notEqual(after.rust.installId, before.rust.installId);
    assert.deepEqual(after.node, before.node);
  });

  it("accepts v3 and v4 and rejects unsupported, missing and ambiguous dependencies", () => {
    assert.deepEqual(daemonLockClosure(lock.replace("version = 4", "version = 3")), daemonLockClosure(lock));
    assert.throws(() => daemonLockClosure(lock.replace("version = 4", "version = 5")), /unsupported Cargo.lock version 5/iu);
    assert.throws(() => daemonLockClosure(lock.replace('"serde",', '"missing",')), /missing.*missing/iu);
    assert.throws(() => daemonLockClosure(lock + '\n[[package]]\nname = "serde"\nversion = "2.0.0"\n'), /ambiguous.*serde/iu);
  });

  it("canonicalizes package and edge order and distinguishes local and registry packages of the same version", () => {
    const local = '\n[[package]]\nname = "serde"\nversion = "1.0.0"\n';
    const registry = "serde 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)";
    const both = lock.replace('"serde",', `"serde 1.0.0", "${registry}",`) + local;
    const reordered = lock.replace("[[package]]", local + "[[package]]")
      .replace('"serde",', `"${registry}", "serde 1.0.0",`);
    const closure = daemonLockClosure(both);
    assert.equal(closure.length, 3);
    assert.deepEqual(daemonLockClosure(reordered), closure);
  });

  it("normalizes edges by name, version and source, including a pinned Git revision", () => {
    const { root, put } = sourceFixture();
    const hash = (text) => {
      put("Cargo.lock", text);
      return builder.computeDaemonSourceHash(root, "rust");
    };
    const extra = `
[[package]]
name = "serde"
version = "1.0.0"
source = "git+https://example.org/serde?branch=main#abcd"
dependencies = ["serde 2.0.0"]

[[package]]
name = "serde"
version = "2.0.0"
source = "registry+https://example.org/index"
`;
    const registry = lock.replace('"serde",', '"serde 1.0.0 (registry+https://github.com/rust-lang/crates.io-index)",') + extra;
    const git = registry.replace("(registry+https://github.com/rust-lang/crates.io-index)", "(git+https://example.org/serde?branch=main)");
    assert.equal(hash(registry), hash(lock));
    assert.equal(hash(registry), hash(registry.replaceAll("2.0.0", "2.1.0").replace("#abcd", "#abcd2")));
    assert.notEqual(hash(git), hash(registry));
    assert.notEqual(hash(git), hash(git.replace("#abcd", "#abcd2")));
    assert.notEqual(hash(git), hash(git.replaceAll("2.0.0", "2.1.0")));
    assert.equal(hash(git), hash(git.replace("a".repeat(64), "b".repeat(64))));
    assert.notEqual(hash(registry), hash(registry.replace("a".repeat(64), "b".repeat(64))));
    assert.throws(() => hash(registry.replace(/ \(registry\+[^)]+\)/u, "")), /ambiguous.*serde/iu);
  });

  it("includes reachable local crates, inherited workspace settings and release overrides", () => {
    const { root, put } = sourceFixture();
    const hash = () => builder.computeDaemonSourceHash(root, "rust");
    const config = workspace.replace('"]', '", "crates/support"]') + `
[workspace.package]
edition = "2024"
[workspace.dependencies]
serde = { version = "1", features = ["derive"] }
alias = { package = "helper", path = "crates/support" }
[profile.release.package.helper]
opt-level = 2
`;
    put("Cargo.toml", config);
    put("Cargo.lock", lock.replace('"serde",', '"helper",') + `
[[package]]
name = "helper"
version = "1.0.0"
dependencies = ["serde"]
`);
    put("crates/moshi-daemon/Cargo.toml", '[package]\nname = "moshi-daemon"\nversion = "0.1.0"\n[dependencies]\nalias.workspace = true\n');
    put("crates/support/Cargo.toml", '[package]\nname = "helper"\nversion = "1.0.0"\nedition.workspace = true\n[dependencies]\nserde.workspace = true\n');
    put("crates/support/src/lib.rs", "pub fn helper() {}");
    const initial = hash();
    put("crates/support/src/lib.rs", "pub fn changed() {}");
    assert.notEqual(hash(), initial);
    put("crates/support/src/lib.rs", "pub fn helper() {}");
    for (const change of [config.replace("2024", "2021"), config.replace("derive", "std"), config.replace("= 2", "= 3")]) {
      put("Cargo.toml", change);
      assert.notEqual(hash(), initial);
    }
    put("Cargo.toml", config + '\n[profile.release.package.elo-uplink]\nopt-level = 3\n');
    assert.equal(hash(), initial);
  });

  it("preserves both engine identities and release checks when adding or editing Uplink", () => {
    const f = fixture();
    for (const file of ["check-remote-daemon.mjs", "daemon-build-inputs.mjs", "cargo-inputs.mjs"]) {
      f.put(`scripts/remote-daemon/${file}`, readFileSync(new URL(file, import.meta.url)));
    }
    const before = f.manifest();
    f.save(before);
    f.addUplink();
    assert.deepEqual(f.manifest(), before);
    f.put("crates/elo-uplink/src/main.rs", "fn main() { println!(\"changed\"); }");
    f.put("crates/elo-relay-transport/src/lib.rs", "pub fn changed() {}");
    f.put("README.md", "unrelated");
    assert.deepEqual(f.manifest(), before);
    assert.deepEqual(builder.checkRemoteDaemonRelease(f.root, f.out), before);
    const report = execFileSync(process.execPath, ["scripts/remote-daemon/check-remote-daemon.mjs"], { cwd: f.root, encoding: "utf8" });
    assert.match(report, /Node and Rust release bundles match/u);
  });

  for (const [file, content] of [
    ["crates/moshi-daemon/src/main.rs", "fn main() {}"],
    ["Cargo.lock", lock.replace("1.0.0", "1.1.0")],
  ]) it(`changes the Rust hash and install ID even with identical archive bytes after editing ${file}`, () => {
    const f = fixture();
    const before = f.manifest().targets;
    f.put(file, content);
    const after = f.manifest().targets;
    for (const target of Object.keys(before)) {
      assert.notEqual(after[target].rust.sourceHash, before[target].rust.sourceHash);
      assert.notEqual(after[target].rust.installId, before[target].rust.installId);
      assert.deepEqual(after[target].node, before[target].node);
    }
  });
});
