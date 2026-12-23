import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { buildCore, createManifest, manifestName } from "./build-core.mjs";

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
