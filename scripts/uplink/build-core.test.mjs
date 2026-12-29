import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import {
  buildCommand, buildCore, computeCoreSourceHash, createManifest, manifestName, parseCoreArgs,
} from "./build-core.mjs";

const { test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const require = createRequire(import.meta.url);
const { Header } = createRequire(require.resolve("app-builder-lib"))("tar");

function isolated(fn) {
  return () => {
    const root = mkdtempSync(join(tmpdir(), "elo-core-build-"));
    try {
      fn(root, join(root, "core"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function elf(machine) {
  const bytes = Buffer.alloc(64);
  bytes.writeUInt32BE(0x7f454c46);
  bytes[4] = 2;
  bytes[5] = 1;
  bytes.writeUInt16LE(machine, 18);
  return bytes;
}

function archive(machine, overrides = {}) {
  const binary = elf(machine);
  const header = new Header({
    path: "elo-core", size: binary.length, type: "File", mode: 0o755, mtime: new Date(0), ...overrides,
  });
  header.encode();
  return gzipSync(Buffer.concat([header.block, binary, Buffer.alloc(512 - binary.length + 1024)]));
}

function fixture(dir) {
  writeFileSync(join(dir, "elo-core-linux-x64.tar.gz"), archive(62));
  writeFileSync(join(dir, "elo-core-linux-arm64.tar.gz"), archive(183));
}

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

test("publishes both musl targets, the core manifest and reproducible SHA-256 checksums", isolated((_, dir) => {
  const manifest = buildCore(dir, fixture);
  assert.equal(manifestName, "core-manifest.json");
  const bytes = readFileSync(join(dir, manifestName));
  assert.deepEqual(JSON.parse(bytes), manifest);
  const lock = readFileSync(new URL("../../Cargo.lock", import.meta.url), "utf8");
  assert.equal(manifest.version, /^name = "elo-core"\nversion = "([^"]+)"/mu.exec(lock)[1]);
  assert.equal(manifest.appVersion, require("../../package.json").version);
  assert.equal(manifest.protocolVersion, 1);
  const targets = [["x64", "x86_64-unknown-linux-musl", 62], ["arm64", "aarch64-unknown-linux-musl", 183]];
  assert.deepEqual(manifest.artifacts, targets.map(([arch, target, machine]) => ({
    arch, target, platform: "linux", file: `elo-core-linux-${arch}.tar.gz`,
    binarySha256: sha256(elf(machine)), archiveSha256: sha256(archive(machine)),
  })));
  const sums = manifest.artifacts.map(({ file }) => `${sha256(readFileSync(join(dir, file)))}  ${file}\n`).join("")
    + `${sha256(bytes)}  core-manifest.json\n`;
  assert.equal(readFileSync(join(dir, "SHA256SUMS"), "utf8"), sums);
  assert.deepEqual(buildCore(dir, fixture), manifest);
  assert.equal(readFileSync(join(dir, "SHA256SUMS"), "utf8"), sums);
}));

test("rejects corrupt, swapped and incorrectly packaged binaries before replacing a build", isolated((root, dir) => {
  const original = buildCore(dir, fixture);
  for (const bad of [
    Buffer.from("corrupt"), archive(183), archive(62, { path: "other" }),
    archive(62, { mode: 0o644 }), archive(62, { mtime: new Date(1000) }),
  ]) {
    assert.throws(() => buildCore(dir, (stage) => {
      fixture(stage);
      writeFileSync(join(stage, "elo-core-linux-x64.tar.gz"), bad);
    }));
  }
  assert.throws(() => buildCore(dir, () => {}), /Missing regular Core file/);
  assert.throws(() => buildCore(dir, (stage) => {
    const name = "elo-core-linux-x64.tar.gz";
    symlinkSync(join(dir, name), join(stage, name));
  }), /Missing regular Core file/);
  assert.deepEqual(createManifest(dir), original);
  assert.deepEqual(readdirSync(root), ["core"]);
}));

test("core invalidates the cache on workspace, packaging, toolchain and version changes", isolated((root) => {
  mkdirSync(join(root, "scripts/uplink"), { recursive: true });
  mkdirSync(join(root, "crates/shared"), { recursive: true });
  const inputs = ["Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "scripts/uplink/build-core.mjs",
    "scripts/uplink/build-uplink.mjs", "scripts/uplink/Dockerfile", "scripts/uplink/build-in-container.sh",
    "crates/shared/Cargo.toml", "crates/shared/lib.rs", "crates/shared/schema.sql"];
  for (const file of inputs) writeFileSync(join(root, file), "original");
  const pkg = join(root, "package.json");
  writeFileSync(pkg, '{"version":"1.0.0"}');
  const original = computeCoreSourceHash(root);
  writeFileSync(pkg, '{"version":"1.0.0","scripts":{}}');
  assert.equal(computeCoreSourceHash(root), original);
  for (const file of [...inputs, "package.json"]) {
    writeFileSync(join(root, file), file === "package.json" ? '{"version":"1.0.1"}' : "changed");
    assert.notEqual(computeCoreSourceHash(root), original, file);
    if (file !== "package.json") writeFileSync(join(root, file), "original");
  }
}));

for (const [name, command] of [
  ["core", buildCommand], ["uplink", readFileSync(new URL("./build-in-container.sh", import.meta.url), "utf8")],
]) {
  test(`${name} pre-fetches crates, caps parallel jobs, and propagates either failure`, isolated((root) => {
    const script = `
uname() { echo x86_64; }
cargo() {
  if [ "$1" = fetch ]; then
    touch "$PWD/fetched"
    return 0
  fi
  test -f "$PWD/fetched" || exit 41
  test -n "\${CARGO_BUILD_JOBS:-}" || exit 44
  case "$CARGO_TARGET_DIR" in
    "$PWD/target-x64") other=arm64 ;;
    "$PWD/target-arm64") other=x64 ;;
    *) exit 42 ;;
  esac
  touch "$CARGO_TARGET_DIR/started"
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if [ -f "$PWD/target-$other/started" ]; then break; fi
    sleep 0.05
  done
  test -f "$PWD/target-$other/started" || exit 43
  if [ "$CARGO_TARGET_DIR" = "$PWD/target-$FAIL" ]; then exit 7; fi
  exit 0
}
${command.replaceAll("/tmp/target-", "$PWD/target-")}`;
    for (const fail of ["none", "x64", "arm64"]) {
      const cwd = join(root, fail);
      for (const arch of ["x64", "arm64"]) mkdirSync(join(cwd, `target-${arch}`), { recursive: true });
      const result = spawnSync("sh", ["-c", script, name, "x86_64-unknown-linux-musl", "x64", "aarch64-unknown-linux-musl", "arm64"],
        { cwd, encoding: "utf8", timeout: 5000, env: { ...process.env, FAIL: fail } });
      assert.equal(result.status, fail === "none" ? 0 : 7, result.stderr);
    }
  }));
}

test("core supports single-arch --arch selection and single-target buildCommand execution", isolated((root, dir) => {
  assert.deepEqual(parseCoreArgs(["--arch", "arm64", "--force"]), { force: true, arch: "arm64" });
  assert.deepEqual(parseCoreArgs(["--arch=x64"]), { force: false, arch: "x64" });
  assert.throws(() => parseCoreArgs(["--arch"]), /Expected architecture/);
  assert.throws(() => parseCoreArgs(["--bogus"]), /Unknown build-core argument/);
  assert.throws(() => buildCore(dir, () => {}, { arch: "riscv64" }), /Unsupported Core architecture/);

  const manifest = buildCore(dir, (stage, arch) => {
    assert.equal(arch, "x64");
    writeFileSync(join(stage, "elo-core-linux-x64.tar.gz"), archive(62));
  }, { arch: "x64" });
  assert.deepEqual(manifest.artifacts.map((item) => item.arch), ["x64"]);
  assert.deepEqual(createManifest(dir, "x64"), manifest);

  const singleCwd = join(root, "single");
  mkdirSync(join(singleCwd, "target-arm64"), { recursive: true });
  const script = `
cargo() {
  test "$CARGO_TARGET_DIR" = "$PWD/target-arm64" || exit 42
  test -z "\${CARGO_BUILD_JOBS:-}" || exit 45
  exit 0
}
${buildCommand.replaceAll("/tmp/target-", "$PWD/target-")}`;
  const result = spawnSync("sh", ["-c", script, "core", "aarch64-unknown-linux-musl", "arm64"],
    { cwd: singleCwd, encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
}));
