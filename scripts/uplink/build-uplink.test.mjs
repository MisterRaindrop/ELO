import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import afterPack from "../after-pack.cjs";
import afterSign from "../after-sign.cjs";
import { buildLocalRustBinaries } from "../build-local-rust-binaries.mjs";
import {
  buildUplink, checksums, computeUplinkSourceHash, createManifest, manifestName, parseUplinkArgs,
} from "./build-uplink.mjs";
import { buildCore, computeCoreSourceHash } from "./build-core.mjs";
import { checkUplink } from "./check-uplink.mjs";

// Vitest also discovers *.test.mjs in the full repository suite.
const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const require = createRequire(import.meta.url);
const { Header } = createRequire(require.resolve("app-builder-lib"))("tar");

function isolated(fn) {
  return () => {
    const root = mkdtempSync(join(tmpdir(), "elo-uplink-test-"));
    try {
      fn(root);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Synthetic ELF headers and ustar members keep these tests independent of Cargo and Docker.
function elf(machine) {
  const binary = Buffer.alloc(64);
  binary.writeUInt32BE(0x7f454c46);
  binary[4] = 2;
  binary[5] = 1;
  binary.writeUInt16LE(machine, 18);
  return binary;
}

function machO(arch, type = 2) {
  const binary = Buffer.alloc(32);
  binary.writeUInt32LE(0xfeedfacf);
  binary.writeUInt32LE(arch === "arm64" ? 0x0100000c : 0x01000007, 4);
  binary.writeUInt32LE(type, 12);
  return binary;
}

function archive(binary, overrides = {}) {
  const header = new Header({
    path: "elo-uplink", size: binary.length, type: "File", mode: 0o755, mtime: new Date(0), ...overrides,
  });
  header.encode();
  return gzipSync(Buffer.concat([header.block, binary, Buffer.alloc(512 - binary.length + 1024)]));
}

function fixture(dir) {
  writeFileSync(join(dir, "elo-uplink-linux-x64.tar.gz"), archive(elf(62)));
  writeFileSync(join(dir, "elo-uplink-linux-arm64.tar.gz"), archive(elf(183)));
}

function darwinFixture(stage, { darwinOnly, darwinArches }) {
  if (!darwinOnly) fixture(stage);
  for (const arch of darwinArches) {
    writeFileSync(join(stage, `elo-uplink-darwin-${arch}.tar.gz`), archive(machO(arch)));
  }
}

function replaceManifest(dir, manifest) {
  const json = JSON.stringify(manifest, null, 2) + "\n";
  writeFileSync(join(dir, manifestName), json);
  writeFileSync(join(dir, "SHA256SUMS"), checksums(manifest, json));
}

test("parses optional native Uplink builds and preserves Linux-only defaults", () => {
  const host = process.arch === "x64" ? "x64" : "arm64";
  assert.deepEqual(parseUplinkArgs([]), { force: false, darwinOnly: false, darwinArches: [] });
  assert.deepEqual(parseUplinkArgs(["--darwin", "--force"]), { force: true, darwinOnly: false, darwinArches: [host] });
  assert.deepEqual(parseUplinkArgs(["--darwin-only"]), { force: false, darwinOnly: true, darwinArches: [host] });
  assert.deepEqual(parseUplinkArgs(["--darwin", "arm64,x64,arm64", "--darwin-only"]), {
    force: false, darwinOnly: true, darwinArches: ["arm64", "x64"],
  });
  assert.deepEqual(parseUplinkArgs(["--darwin-only", "--darwin=x64"]).darwinArches, ["x64"]);
  for (const args of [["--darwin", "bad"], ["--darwin="], ["--darwin=arm64,bad"], ["--unknown"]]) {
    assert.throws(() => parseUplinkArgs(args), /Unsupported Darwin architecture|Unknown build-uplink/u);
  }
});

test("includes both native Uplink executables in checksums and packaged file verification", isolated((dir) => {
  const manifest = buildUplink(dir, darwinFixture, parseUplinkArgs(["--darwin=x64,arm64"]));
  assert.deepEqual(manifest.artifacts.slice(2), [["arm64", "aarch64-apple-darwin"], ["x64", "x86_64-apple-darwin"]]
    .map(([arch, target]) => ({
      platform: "darwin", arch, target, file: `elo-uplink-darwin-${arch}.tar.gz`,
      binarySha256: sha256(machO(arch)), archiveSha256: sha256(archive(machO(arch))),
    })));
  assert.deepEqual(createManifest(dir, { includeOptionalDarwin: false }).artifacts, manifest.artifacts.slice(0, 2));
  assert.deepEqual(createManifest(dir, { darwinOnly: true }).artifacts, manifest.artifacts.slice(2));
  assert.deepEqual(checkUplink(dir, (name) => readFileSync(join(dir, name))), manifest);
  assert.throws(() => checkUplink(dir, (name) => name.includes("darwin-x64") ? Buffer.alloc(0) : readFileSync(join(dir, name))),
    /Packaged Uplink file differs.*darwin-x64/u);
  rmSync(join(dir, manifest.artifacts.at(-1).file));
  assert.throws(() => checkUplink(dir), /manifest metadata or SHA-256 mismatch/u);
}));

test("validates optional Darwin files even when the manifest lists only Linux", isolated((dir) => {
  const original = buildUplink(dir, fixture);
  const file = join(dir, "elo-uplink-darwin-arm64.tar.gz");
  for (const target of ["elo-uplink-linux-arm64.tar.gz", "missing.tar.gz"]) {
    symlinkSync(join(dir, target), file);
    assert.throws(() => checkUplink(dir), /Missing regular Uplink file/u);
    rmSync(file);
  }
  mkdirSync(file);
  assert.throws(() => checkUplink(dir), /Missing regular Uplink file/u);
  rmSync(file, { recursive: true });
  const binary = machO("arm64");
  for (const bad of [
    Buffer.from("corrupt"), archive(machO("x64")), archive(elf(183)), archive(binary.subarray(0, 31)),
    archive(machO("arm64", 6)), archive(binary, { mode: 0o644 }), archive(binary, { mtime: new Date(1000) }),
    archive(binary, { path: "another" }), archive(Buffer.concat([binary, Buffer.from("/home/fixture/source")])),
  ]) {
    writeFileSync(file, bad);
    assert.throws(() => createManifest(dir), /header|Mach-O|only executable|developer home path/u);
    assert.throws(() => checkUplink(dir));
  }
  rmSync(file);
  assert.deepEqual(checkUplink(dir), original);
}));

test("Linux-only rebuilds drop previous Darwin archives even with the same version or --force", isolated((dir) => {
  for (const [force, changes] of [
    [false, {}], [false, { appVersion: "old" }], [false, { sourceHash: "0".repeat(64) }], [true, {}],
  ]) {
    const mixed = buildUplink(dir, darwinFixture, parseUplinkArgs(["--darwin=arm64,x64"]));
    replaceManifest(dir, { ...mixed, ...changes });
    const linux = buildUplink(dir, fixture, { force });
    assert.deepEqual(linux.artifacts, mixed.artifacts.slice(0, 2));
    assert.deepEqual(checkUplink(dir), linux);
  }
}));

test("native-only staging carries a valid Linux pair and also permits a fresh Darwin output", isolated((root) => {
  const options = parseUplinkArgs(["--darwin-only", "--darwin=arm64"]);
  const dir = join(root, "mixed");
  const linux = buildUplink(dir, fixture);
  const both = buildUplink(dir, darwinFixture, { ...options, darwinArches: ["arm64", "x64"] });
  assert.equal(both.artifacts.length, 4);
  const mixed = buildUplink(dir, darwinFixture, options);
  assert.equal(mixed.artifacts.length, 3);
  assert.deepEqual(mixed.artifacts.slice(0, 2), linux.artifacts);
  assert.deepEqual(checkUplink(dir), mixed);
  assert.throws(() => buildUplink(dir, () => {}, options), /Missing requested/u);
  const altered = elf(62);
  altered[63] = 1;
  writeFileSync(join(dir, linux.artifacts[0].file), archive(altered));
  assert.throws(() => buildUplink(dir, darwinFixture, options), /SHA-256 mismatch/u);
  rmSync(join(dir, linux.artifacts[0].file));
  assert.throws(() => buildUplink(dir, darwinFixture, options), /Missing regular Uplink file/u);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, manifestName))), mixed);
  const fresh = join(root, "native");
  const darwin = buildUplink(fresh, darwinFixture, options);
  assert.deepEqual(darwin.artifacts, mixed.artifacts.slice(2));
  assert.deepEqual(createManifest(fresh, { darwinOnly: true }), darwin);
  assert.throws(() => createManifest(fresh), /Missing regular Uplink file/u);
  fixture(fresh);
  assert.throws(() => buildUplink(fresh, darwinFixture, options), /Cannot preserve/u);
}));

test("native-only builds require current Linux inputs and recorded checksums even with --force", isolated((dir) => {
  const linux = buildUplink(dir, fixture);
  const publish = () => buildUplink(dir, darwinFixture, parseUplinkArgs(["--darwin-only", "--force"]));
  for (const changes of [
    { version: "old" }, { appVersion: "old" }, { protocolVersion: 1 }, { sourceHash: "0".repeat(64) },
    { sourceHash: undefined }, { artifacts: linux.artifacts.slice(0, 1) },
  ]) {
    replaceManifest(dir, { ...linux, ...changes });
    const before = readFileSync(join(dir, manifestName));
    assert.throws(publish, /Cannot preserve/u);
    assert.deepEqual(readFileSync(join(dir, manifestName)), before);
  }
  replaceManifest(dir, linux);
  writeFileSync(join(dir, "SHA256SUMS"), "corrupt");
  assert.throws(publish, /SHA-256 mismatch/u);
  rmSync(join(dir, manifestName));
  assert.throws(publish, /Missing regular Uplink file.*uplink-manifest/u);
}));

test("builds a reproducible protocol 2 manifest and checks both SHA-256 layers", isolated((root) => {
  const dir = join(root, "out", "uplink");
  const manifest = buildUplink(dir, fixture);
  assert.match(manifest.version, /^\d+\.\d+\.\d+/u);
  assert.equal(manifest.appVersion, require("../../package.json").version);
  assert.equal(manifest.protocolVersion, 2);
  assert.deepEqual(manifest.artifacts.map(({ arch, target }) => [arch, target]), [
    ["x64", "x86_64-unknown-linux-musl"], ["arm64", "aarch64-unknown-linux-musl"],
  ]);
  for (const item of manifest.artifacts) {
    assert.equal(item.platform, "linux");
    assert.equal(item.binarySha256, sha256(elf(item.arch === "x64" ? 62 : 183)));
    assert.equal(item.archiveSha256, sha256(readFileSync(join(dir, item.file))));
  }
  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
  assert.ok(sums.includes(`${sha256(readFileSync(join(dir, manifestName)))}  ${manifestName}\n`));
  assert.deepEqual(buildUplink(dir, fixture), manifest);
  assert.equal(readFileSync(join(dir, "SHA256SUMS"), "utf8"), sums);
  assert.deepEqual(checkUplink(dir, (name) => readFileSync(join(dir, name))), manifest);
  assert.throws(() => checkUplink(dir, () => Buffer.from("wrong ASAR")), /Packaged Uplink/);
}));

test("rejects missing or duplicated targets, untrusted filenames, wrong versions and digests", isolated((dir) => {
  const original = buildUplink(dir, fixture);
  for (const change of [
    (m) => { m.protocolVersion = 1; },
    (m) => { m.version = "invalid"; },
    (m) => { m.artifacts.pop(); },
    (m) => { m.artifacts[1] = m.artifacts[0]; },
    (m) => { m.artifacts[0].file = "../outside"; },
    (m) => { m.artifacts[1].binarySha256 = "0".repeat(64); },
    (m) => { m.artifacts[0].archiveSha256 = "f".repeat(64); },
  ]) {
    const manifest = structuredClone(original);
    change(manifest);
    replaceManifest(dir, manifest);
    assert.throws(() => checkUplink(dir), /manifest metadata or SHA-256 mismatch/);
  }
}));

test("rejects missing files, corrupt archives and a repacked binary even with updated outer checksums", isolated((dir) => {
  const manifest = buildUplink(dir, fixture);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const bytes = readFileSync(path);
    rmSync(path);
    assert.throws(() => checkUplink(dir), /Missing regular Uplink file/);
    writeFileSync(path, "corrupt");
    assert.throws(() => checkUplink(dir));
    writeFileSync(path, bytes);
  }
  const binary = elf(62);
  binary[63] = 1;
  const changed = archive(binary);
  const item = manifest.artifacts[0];
  writeFileSync(join(dir, item.file), changed);
  item.archiveSha256 = sha256(changed);
  replaceManifest(dir, manifest);
  assert.throws(() => checkUplink(dir), /SHA-256 mismatch/);
}));

test("rejects invalid archives before replacing the previous build", isolated((root) => {
  const dir = join(root, "uplink");
  const original = buildUplink(dir, fixture);
  for (const bad of [
    archive(elf(183)), archive(elf(62), { path: "other" }),
    archive(elf(62), { mode: 0o644 }), archive(elf(62), { mtime: new Date(1000) }),
  ]) {
    assert.throws(() => buildUplink(dir, (stage) => {
      fixture(stage);
      writeFileSync(join(stage, "elo-uplink-linux-x64.tar.gz"), bad);
    }), /Wrong ELF architecture|Expected only executable/);
  }
  assert.throws(() => buildUplink(dir, () => {}), /Missing regular Uplink file/);
  assert.deepEqual(checkUplink(dir), original);
  assert.deepEqual(readdirSync(root), ["uplink"]);
}));

test("requires elo-uplink in signed bundles and signs it without Electron entitlements", isolated((project) => {
  const app = join(project, "ELO.app");
  assert.throws(() => afterPack.prepareMacosRustBinaries(app, project, "arm64", false), /Missing required.*elo-uplink/);
  const binary = join(app, "Contents", "Resources", "bin", "elo-uplink");
  assert.ok(afterSign.rustBinaryPaths(app).includes(binary));
  const calls = [];
  afterSign.signRustDaemon(binary, "Developer ID Application: fixture", undefined, (_, args) => {
    calls.push(args);
    return "";
  }, () => ({ stderr: "CodeDirectory flags=0x10000(runtime)" }));
  assert.deepEqual(calls[0], ["--force", "--options", "runtime", "--timestamp", "--sign", "Developer ID Application: fixture", binary]);
  assert.deepEqual(calls[1], ["--verify", "--strict", binary]);
  assert.deepEqual(calls[2], ["-d", "--entitlements", "-", binary]);
  assert.throws(() => afterPack.assertNoForbiddenPackagedFiles({
    asarHeaderPaths: ["out/.uplink-stale/elo-uplink-linux-x64.tar.gz"], unpackedRoot: project,
  }), /Forbidden packaged path/);
}));

if (process.platform !== "win32") {
  test("a local opt-out ignores stale staging but cannot bypass a signed package", isolated((project) => {
    const bin = join(project, "build", "runtime", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "elo-uplink"), "stale");
    const app = join(project, "ELO.app");
    const { ELO_SKIP_UPLINK_BUILD, MOSHI_SIGNED } = process.env;
    try {
      process.env.ELO_SKIP_UPLINK_BUILD = "1";
      process.env.MOSHI_SIGNED = "0";
      assert.deepEqual(afterPack.prepareMacosRustBinaries(app, project, "arm64", true), []);
      rmSync(join(bin, "elo-uplink"));
      process.env.MOSHI_SIGNED = "1";
      assert.throws(() => afterPack.prepareMacosRustBinaries(app, project, "arm64", false), /Missing required.*elo-uplink/);
    } finally {
      for (const [key, value] of Object.entries({ ELO_SKIP_UPLINK_BUILD, MOSHI_SIGNED })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }));

  test("stages, verifies architecture and probes the exact bundled helper", isolated((project) => {
    const bin = join(project, "build", "runtime", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "elo-uplink"), "helper");
    const app = join(project, "ELO.app");
    const bundled = join(app, "Contents", "Resources", "bin", "elo-uplink");
    const run = (file, args) => {
      if (file === "/usr/bin/lipo") {
        assert.deepEqual(args, [bundled, "-verify_arch", "arm64"]);
        return "";
      }
      assert.equal(readFileSync(file, "utf8"), "helper");
      assert.deepEqual(args, ["--version"]);
      return "elo-uplink 1.2.3\n";
    };
    assert.deepEqual(afterPack.prepareMacosRustBinaries(app, project, "arm64", false, run), [bundled]);
    assert.throws(() => afterPack.prepareMacosRustBinaries(app, project, "arm64", false, () => "elo 1.2.3"), /elo-uplink --version/);
  }));

  test("only local development may skip the Cargo target and staged binary", isolated((root) => {
    const cargo = join(root, "cargo");
    writeFileSync(cargo, `#!/bin/sh
set -eu
out="$CARGO_TARGET_DIR/x86_64-unknown-linux-gnu/release"
mkdir -p "$out"
while [ "$#" -gt 0 ]; do
  if [ "$1" = --bin ]; then shift; echo "$1" > "$out/$1"; fi
  shift
done
`);
    chmodSync(cargo, 0o755);
    for (const [skip, signed, included] of [["0", "0", true], ["1", "0", false], ["1", "1", true]]) {
      const targetDir = join(root, `target-${skip}-${signed}`);
      const outDir = join(root, `stage-${skip}-${signed}`);
      const env = { ...process.env, CARGO_TARGET_DIR: targetDir, MOSHI_SIGNED: signed, ELO_SKIP_UPLINK_BUILD: skip };
      const files = buildLocalRustBinaries({ platform: "linux", arch: "x64", cargo, env, outDir });
      assert.equal(files.includes(join(outDir, "elo-uplink")), included);
      assert.equal(readdirSync(join(targetDir, "x86_64-unknown-linux-gnu/release")).includes("elo-uplink"), included);
    }
  }));
}

// Run the actual CLI in a tiny workspace. Only Docker is replaced, so a hit
// must skip both image creation and container startup.
for (const [name, build, hash] of [
  ["uplink", buildUplink, computeUplinkSourceHash], ["core", buildCore, computeCoreSourceHash],
]) {
  test(`${name} validates the complete release before skipping Docker and honors --force`, isolated((root) => {
    const context = join(root, "scripts/uplink");
    const dir = join(root, "out", name);
    const cache = join(root, "cache");
    const cargo = join(root, "cargo");
    const stamp = join(cache, `${name}-input-hash.txt`);
    const log = join(root, "calls");
    const inputs = join(root, "crates/shared/src");
    mkdirSync(inputs, { recursive: true });
    mkdirSync(context, { recursive: true });
    symlinkSync(fileURLToPath(new URL("../../node_modules", import.meta.url)), join(root, "node_modules"), "dir");
    for (const file of ["Cargo.toml", "Cargo.lock", "package.json", "rust-toolchain.toml", "scripts/uplink/Dockerfile",
      "scripts/uplink/build-in-container.sh", "scripts/uplink/build-core.mjs", "scripts/uplink/build-uplink.mjs"]) {
      copyFileSync(new URL(`../../${file}`, import.meta.url), join(root, file));
    }
    const seed = join(root, "seed");
    mkdirSync(seed);
    const generate = (stage) => {
      for (const [arch, machine] of [["x64", 62], ["arm64", 183]]) {
        writeFileSync(join(stage, `elo-${name}-linux-${arch}.tar.gz`), archive(elf(machine), { path: `elo-${name}` }));
      }
    };
    build(seed, generate);
    writeFileSync(join(root, "docker"), `#!/bin/sh
set -eu
echo "$1" >> "$TEST_ROOT/calls"
if [ "$1" = build ]; then
  cat >/dev/null
  echo test-image
  exit 0
fi
for arg do
  case "$arg" in
    *:/out) cp "$TEST_ROOT"/seed/*.tar.gz "\${arg%:/out}/" ;;
    *:/tmp/*) echo "$arg" >> "$TEST_ROOT/mounts" ;;
  esac
done
`, { mode: 0o755 });
    const run = (...args) => execFileSync(process.execPath, [join(context, `build-${name}.mjs`), ...args], {
      encoding: "utf8", cwd: root,
      env: { ...process.env, TEST_ROOT: root, PATH: `${root}:${process.env.PATH}`,
        ELO_BUILD_CACHE_DIR: cache, ELO_DOCKER_CARGO_CACHE_DIR: cargo },
    });
    const calls = () => readFileSync(log, "utf8").trim().split("\n").length;
    run();
    assert.equal(readFileSync(stamp, "utf8").trim(), hash(root));
    assert.deepEqual(readFileSync(join(root, "mounts"), "utf8").trim().split("\n"), [
      `${cargo}/cargo-home:/tmp/cargo`, `${cargo}/target-${name}-x64:/tmp/target-x64`,
      `${cargo}/target-${name}-arm64:/tmp/target-arm64`,
    ]);
    assert.match(run(), /verified archives/u);
    assert.equal(calls(), 2);
    run("--force");
    assert.equal(calls(), 4);
    let injected = false;
    build(dir, (stage) => {
      injected = true;
      generate(stage);
    });
    assert.ok(injected);
    for (const file of [stamp, join(dir, "SHA256SUMS"), join(dir, `${name}-manifest.json`),
      join(dir, `elo-${name}-linux-arm64.tar.gz`), join(inputs, "lib.rs"), join(inputs, "schema.sql")]) {
      const before = calls();
      writeFileSync(file, "changed");
      run();
      assert.equal(calls(), before + 2, file);
    }
    assert.equal(readdirSync(dir).length, 4);
    writeFileSync(join(dir, "unexpected"), "extra");
    const before = calls();
    run();
    assert.equal(calls(), before + 2);
    assert.equal(readdirSync(dir).length, 4);
    assert.match(run(), /verified archives/u);
  }));
}
