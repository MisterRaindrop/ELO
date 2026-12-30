import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { beforeEach, describe, it, lock, sourceFixture, temporaryDirectory } from "./test-fixtures.mjs";
import * as builder from "./build-remote-daemon.mjs";
import { computeInstallId, daemonBuildInputs, normalizeRemoteDaemonManifest } from "./daemon-build-inputs.mjs";

function machO(cpu, type = 2) {
  const bytes = Buffer.alloc(32);
  bytes.writeUInt32LE(0xfeedfacf);
  bytes.writeUInt32LE(cpu, 4);
  bytes.writeUInt32LE(type, 12);
  return bytes;
}

const developerId = "Developer ID Application: Example (ABCD123456)";
const signedDetails = [
  "CodeDirectory v=20500 size=123 flags=0x10000(runtime)",
  `Authority=${developerId}`,
  "Timestamp=Dec 30, 2026 at 12:00:00 PM",
].join("\n");

describe("macOS remote daemon", () => {
  it("uses ad-hoc signing only for unsigned builds and prefers an explicit release identity", () => {
    const unexpectedLookup = () => assert.fail("unexpected Keychain lookup");
    assert.equal(builder.resolveDarwinSigningIdentity({}, unexpectedLookup), "-");
    assert.equal(builder.resolveDarwinSigningIdentity({ MOSHI_SIGNED: "0", CSC_NAME: developerId }, unexpectedLookup), "-");
    assert.equal(builder.resolveDarwinSigningIdentity({ MOSHI_SIGNED: "1", CSC_NAME: "  explicit  " }, unexpectedLookup), "explicit");
    assert.throws(() => builder.resolveDarwinSigningIdentity({ MOSHI_SIGNED: "1", CSC_NAME: "-" }, unexpectedLookup), /Developer ID Application/u);
  });

  it("selects the first Developer ID Application identity and fails closed if it is unavailable", () => {
    const env = { MOSHI_SIGNED: "1", CSC_NAME: "  " };
    const listed = [
      '  1) AAAA "Apple Development: Example"',
      '  2) BBBB "Developer ID Installer: Example"',
      '  3) CCCC "' + developerId + '"',
      '  4) DDDD "Developer ID Application: Other (123456ABCD)"',
      "     4 valid identities found",
    ];
    assert.equal(builder.resolveDarwinSigningIdentity(env, () => listed.join("\n")), developerId);
    assert.throws(() => builder.resolveDarwinSigningIdentity(env, () => listed.slice(0, 2).join("\n")), /Developer ID Application/u);
    assert.throws(() => builder.resolveDarwinSigningIdentity(env, () => { throw new Error("unavailable"); }), /Keychain/u);
  });

  it("timestamps and strictly verifies Developer ID signatures before packaging", () => {
    const calls = [];
    const run = (program, args) => {
      assert.equal(program, "/usr/bin/codesign");
      calls.push(args);
      return "";
    };
    const staged = "staged/moshi-daemon";
    builder.signDarwinBinary(staged, "-", run);
    assert.deepEqual(calls, [["--force", "--sign", "-", "--timestamp=none", staged]]);
    calls.length = 0;
    builder.signDarwinBinary(staged, developerId, run, () => ({ stderr: signedDetails }));
    assert.deepEqual(calls[0], ["--force", "--options", "runtime", "--timestamp", "--sign", developerId, staged]);
    assert.deepEqual(calls[1], ["--verify", "--strict", staged]);
    assert.throws(() => builder.signDarwinBinary(staged, developerId, run, () => ({
      stderr: signedDetails.replace("Timestamp=", "Signed Time="),
    })), /timestamped Developer ID/u);
  });

  it("keeps the Linux defaults, selects host or explicit Darwin arches and forces Rust for native-only builds", () => {
    const host = process.arch === "x64" ? "x64" : "arm64";
    assert.partialDeepStrictEqual(builder.parseArgs([]), {
      arches: ["x64", "arm64"], engine: "node", darwinArches: [], darwinOnly: false, merge: false,
    });
    assert.equal(builder.parseArgs(["--darwin"]).engine, "node");
    assert.partialDeepStrictEqual(builder.parseArgs(["--darwin", "--release"]), { darwinArches: [host], engine: "all" });
    assert.partialDeepStrictEqual(builder.parseArgs(["--darwin-only", "--merge"]), {
      darwinOnly: true, darwinArches: [host], engine: "rust", merge: true,
    });
    assert.partialDeepStrictEqual(builder.parseArgs(["--release", "--darwin-only", "--darwin", "arm64,x64,arm64"]), {
      engine: "rust", darwinArches: ["arm64", "x64"],
    });
    assert.deepEqual(builder.parseArgs(["--darwin", "x64", "--darwin-only"]).darwinArches, ["x64"]);
    assert.throws(() => builder.parseArgs(["--darwin", "arm64,bad"]), /Unsupported arch/u);
    assert.throws(() => builder.parseArgs(["--engine", "node", "--darwin-only"]), /--engine node/u);
    assert.throws(() => builder.parseArgs(["--darwin-only", "--engine", "node"]), /--engine node/u);
  });

  for (const [arch, cpu, wrong] of [["arm64", 0x0100000c, 0x01000007], ["x64", 0x01000007, 0x0100000c]]) {
    it(`accepts only thin ${arch} Mach-O executables`, () => {
      const check = (bytes) => builder.assertMachO64(bytes, arch, "moshi-daemon");
      assert.doesNotThrow(() => check(machO(cpu)));
      const elf = Buffer.alloc(64);
      elf.writeUInt32BE(0x7f454c46);
      for (const bad of [elf, machO(wrong), machO(cpu, 6), machO(cpu).subarray(0, 31)]) {
        assert.throws(() => check(bad), /Mach-O.*moshi-daemon/u);
      }
      const leaking = Buffer.concat([machO(cpu), Buffer.from("/private/custom-home/crates")]);
      assert.throws(() => builder.assertRustElfPaths(leaking, "/private/custom-home"), /developer home path audit/u);
    });
  }

  it("packs exactly one deterministic ustar executable with zero gzip time and the requested archive clock", () => {
    for (const size of [32, 512, 513]) {
      const binary = Buffer.alloc(size, 0x61);
      const pack = (epoch) => builder.packDeterministicTarGz("moshi-daemon", binary, epoch);
      const gz = pack("1700000000");
      assert.deepEqual(gz, pack(1700000000));
      assert.notDeepEqual(gz, pack(0));
      assert.equal(gz.readUInt32LE(4), 0);
      assert.equal(gz[9], 3);
      const tar = gunzipSync(gz);
      assert.equal(tar.length, 512 + Math.ceil(size / 512) * 512 + 1024);
      assert.equal(tar.toString("ascii", 0, 12), "moshi-daemon");
      assert.equal(tar.toString("ascii", 257, 265), "ustar\x0000");
      const octal = (start, length) => parseInt(tar.toString("ascii", start, start + length), 8);
      assert.deepEqual([octal(100, 8), octal(108, 8), octal(116, 8)], [0o755, 0, 0]);
      assert.equal(octal(124, 12), size);
      assert.equal(octal(136, 12), 1700000000);
      assert.equal(tar[156], 0x30);
      assert.ok(tar.subarray(265, 329).every((byte) => byte === 0));
      assert.deepEqual(tar.subarray(512, 512 + size), binary);
      assert.ok(tar.subarray(512 + size).every((byte) => byte === 0));
    }
  });

  // Use tiny executables in place of the Rust workspace, but exercise the real
  // macOS linker, signing tool, native version probe and all three packagers.
  if (process.platform === "darwin") it("packages signed, path-audited executables without Docker", () => {
    const dir = temporaryDirectory();
    const cargo = join(dir, "cargo");
    writeFileSync(cargo, `#!/bin/sh
set -eu
test "$1 $2 $3 $4" = "build --locked --release --package"
test "$CARGO_PROFILE_RELEASE_STRIP" = symbols
test "$SOURCE_DATE_EPOCH" = 0
for mapping in "$HOME=/build-home" "$PWD=/src" "$CARGO_TARGET_DIR=/target"; do
  case "$CARGO_ENCODED_RUSTFLAGS" in *"--remap-path-prefix=$mapping"*) ;; *) exit 41 ;; esac
done
name=$5
shift 5
if [ "$name" != moshi-daemon ]; then
  test "$1 $2" = "--bin $name"
  shift 2
fi
test "$1" = --target
case "$2" in aarch64-apple-darwin) arch=arm64 ;; x86_64-apple-darwin) arch=x86_64 ;; *) exit 42 ;; esac
out="$CARGO_TARGET_DIR/$2/release"
mkdir -p "$out"
if [ ! -f "$out/fixture" ]; then
  echo 'int main(int argc, char **argv) { return argc != 2 || __builtin_strcmp(argv[1], "version"); }' |
    /usr/bin/cc -arch "$arch" -x c - -o "$out/fixture"
fi
cp "$out/fixture" "$out/$name"
`, { mode: 0o755 });
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { join } from "node:path";
      import { buildAndPublish, parseArgs } from "./scripts/remote-daemon/build-remote-daemon.mjs";
      import { buildUplink, parseUplinkArgs } from "./scripts/uplink/build-uplink.mjs";
      import { buildCore, parseCoreArgs } from "./scripts/uplink/build-core.mjs";
      const dir = process.argv[1];
      const args = ["--darwin-only", "--darwin", "arm64,x64"];
      await buildAndPublish(parseArgs([...args, "--out", join(dir, "daemon")]), join(dir, "cache"));
      buildUplink(join(dir, "uplink"), undefined, parseUplinkArgs(args));
      buildCore(join(dir, "core"), undefined, parseCoreArgs(["--platform", "darwin"]));
    `, dir], {
      cwd: join(import.meta.dirname, "../.."), stdio: "pipe",
      env: { ...process.env, MOSHI_SIGNED: "0", CARGO: cargo, CARGO_TARGET_DIR: join(dir, "target"), SOURCE_DATE_EPOCH: "0",
        TMPDIR: dir, ELO_BUILD_CACHE_DIR: join(dir, "uplink-cache"), CLANG_MODULE_CACHE_PATH: join(dir, "modules") },
    });
    for (const [subdir, name] of [["daemon", "moshi-daemon"], ["uplink", "elo-uplink"], ["core", "elo-core"]]) {
      for (const arch of ["arm64", "x64"]) {
        const out = join(dir, subdir);
        const file = readdirSync(out).find((file) => file.endsWith(`-darwin-${arch}.tar.gz`));
        const binary = execFileSync("tar", ["-xOzf", join(out, file), name]);
        builder.assertMachO64(binary, arch, name);
        const staged = join(dir, `${name}-${arch}`);
        writeFileSync(staged, binary, { mode: 0o755 });
        execFileSync("/usr/bin/codesign", ["--verify", "--strict", staged]);
      }
    }
  });
});

describe("release packaging", () => {
  it("persists distinct Cargo targets and remaps them after the parent Cargo home", () => {
    const home = temporaryDirectory();
    for (const arch of ["x64", "arm64"]) {
      const targetDir = builder.rustTargetDir(arch, { HOME: home });
      assert.equal(targetDir, join(home, ".cargo", "elo-remote-daemon-target", arch));
      mkdirSync(targetDir, { recursive: true });
      const flags = builder.rustPathFlags({ env: {}, home, checkout: join(home, "repo"), targetDir }).split("\x1f");
      assert.ok(flags.includes(`--remap-path-prefix=${targetDir}=/target`));
      assert.ok(flags.indexOf(`--remap-path-prefix=${targetDir}=/target`) > flags.indexOf(`--remap-path-prefix=${home}/.cargo=/cargo`));
    }
    assert.equal(builder.rustTargetDir("x64", { CARGO_TARGET_DIR: home }), home);
  });

  it("preserves Rust flags and remaps nested and space-containing paths", () => {
    const args = builder.rustPathFlags({
      env: { RUSTFLAGS: "-C debuginfo=1" }, home: "/home/dev",
      checkout: "/home/dev/source tree", targetDir: "/home/dev/source tree/build",
    }).split("\x1f");
    assert.deepEqual(args, ["-C", "debuginfo=1", "--remap-path-prefix=/home/dev=/build-home",
      "--remap-path-prefix=/home/dev/.cargo=/cargo", "--remap-path-prefix=/home/dev/source tree=/src",
      "--remap-path-prefix=/home/dev/source tree/build=/target"]);
  });

  for (const path of ["/Users/dev/work", "/home/dev/.cargo/registry", "/private/custom-home/registry"]) {
    it(`rejects Rust ELF content containing a developer path (${path})`, () => {
      assert.throws(() => builder.assertRustElfPaths(Buffer.from(`\x7fELF\0${path}\0`), "/private/custom-home"), /developer home path/u);
      assert.doesNotThrow(() => builder.assertRustElfPaths(Buffer.from("\x7fELF\0/cargo/registry\0/src/crates\0"), "/private/custom-home"));
    });
  }
  it("builds both remote targets as a release before invoking electron-builder", () => {
    const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
    const steps = scripts["package:mac"].split(" && ");
    const build = steps.indexOf("npm run build:remote-daemon -- --release");
    assert.ok(build >= 0);
    assert.ok(build < steps.findIndex((step) => step.startsWith("electron-builder ")));
  });

  for (const result of [
    { status: null, error: new Error("ENOENT") },
    { status: 1, stderr: "Cannot connect to the Docker daemon" },
  ]) it(`explains how to fix unavailable Docker before building: ${result.status}`, () => {
    let calls;
    const run = (...args) => { calls = args; return result; };
    assert.throws(() => builder.assertDockerAvailable(run), /Docker.*npm run build:remote-daemon -- --release/u);
    assert.partialDeepStrictEqual(calls, ["docker", ["info"], { timeout: 15_000 }]);
  });

  it("accepts a running Docker engine", () => {
    assert.doesNotThrow(() => builder.assertDockerAvailable(() => ({ status: 0 })));
  });

  it("uses only the package version for a release", () => {
    assert.equal(builder.buildVersion({ release: true }, "0.9.0", 123), "0.9.0");
    assert.throws(() => builder.buildVersion({ release: true, version: "0.8.7-dev" }, "0.9.0", 123), /release/u);
    assert.equal(builder.buildVersion({ release: false }, "0.9.0", 123.9), "0.9.0-dev.123");
  });
});

describe("remote daemon publication", () => {
  let root;
  let cache;
  let out;
  const artifacts = ["SHA256SUMS", "daemon.tar.gz", "manifest.json"];

  beforeEach(() => {
    root = temporaryDirectory();
    cache = join(root, "cache");
    out = join(root, "release", "remote-daemon");
  });

  function writeArtifacts(dir, content) {
    for (const file of artifacts) writeFileSync(join(dir, file), content);
    return [content];
  }

  function expectPublished(content) {
    assert.deepEqual(readdirSync(out).sort(), artifacts);
    for (const file of artifacts) assert.equal(readFileSync(join(out, file), "utf8"), content);
    assert.deepEqual(readdirSync(cache), []);
    assert.deepEqual(readdirSync(dirname(out)), [basename(out)]);
  }

  function linuxEngines(arch) {
    const checkout = join(import.meta.dirname, "../..");
    const bundle = (name) => {
      const file = `${name}-${arch}.tar.gz`;
      writeFileSync(join(out, file), file);
      return { file, size: file.length, sha256: createHash("sha256").update(file).digest("hex") };
    };
    return {
      node: { ...node, sourceHash: builder.computeDaemonSourceHash(checkout, "node"),
        daemon: bundle("node-daemon"), runtime: { ...node.runtime, ...bundle("runtime") } },
      rust: { ...rust, sourceHash: builder.computeDaemonSourceHash(checkout, "rust"), daemon: bundle("rust-daemon") },
    };
  }

  it("creates the cache before starting a first build", async () => {
    assert.equal(existsSync(cache), false);
    const build = ({ out: artifactsDir }, cacheDir, workDir) => {
      assert.equal(cacheDir, cache);
      assert.equal(dirname(workDir), cache);
      assert.match(basename(workDir), /^\.work-/);
      return writeArtifacts(artifactsDir, "first build");
    };
    assert.deepEqual(await builder.buildAndPublish({ out }, cache, build), ["first build"]);
    expectPublished("first build");
  });

  it("publishes native-only without Docker, then verifies and merges just the previous Linux archives", async () => {
    const options = builder.parseArgs(["--out", out, "--release", "--darwin-only", "--darwin", "arm64", "--merge"]);
    const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
    const native = ({ options, arch, epoch, version, sourceHash }) => {
      const bytes = machO(0x0100000c);
      const file = `moshi-daemon-rust-${version}-darwin-${arch}.tar.gz`;
      const gz = builder.packDeterministicTarGz("moshi-daemon", bytes, epoch);
      writeFileSync(join(options.out, file), gz);
      return { daemon: { file, size: gz.length, sha256: hash(gz) }, sourceHash,
        executableSha256: hash(bytes), executableSize: bytes.length, sourceDateEpoch: Number(epoch) };
    };
    const publish = () => builder.buildAndPublish(options, cache,
      (opts, dir, work) => builder.buildBundles(opts, dir, work, native));
    const readManifest = () => normalizeRemoteDaemonManifest(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")));
    await publish();
    const first = readManifest();
    assert.deepEqual(Object.keys(first.targets), ["darwin-arm64"]);
    assert.equal(builder.canReuseReleaseBundles(join(import.meta.dirname, "../.."), options, { env: {} }), true);
    const linux = builder.createBuildManifest({
      version: first.version, release: true, protocolVersion: first.protocolVersion, epoch: "1",
      pin: { version: "24.22.3", glibcFloor: "2.28" }, nodePtyVersion: "1.1.0",
      targets: { "linux-x64": linuxEngines("x64") },
    });
    writeFileSync(join(out, "manifest.json"), JSON.stringify(linux));
    writeFileSync(join(out, "stale.tar.gz"), "unused");
    const sums = await publish();
    const merged = readManifest();
    assert.deepEqual(merged.targets, { ...linux.targets, ...first.targets });
    assert.equal(merged.nodeVersion, linux.nodeVersion);
    assert.equal(merged.nodePtyVersion, linux.nodePtyVersion);
    assert.equal(existsSync(join(out, "stale.tar.gz")), false);
    assert.equal(readFileSync(join(out, "SHA256SUMS"), "utf8"), sums.join("\n") + "\n");
    assert.deepEqual(sums.toSorted(), readdirSync(out).filter((file) => file !== "SHA256SUMS")
      .map((file) => `${hash(readFileSync(join(out, file)))}  ${file}`).sort());
    const runtime = linux.targets["linux-x64"].node.runtime;
    writeFileSync(join(out, runtime.file), "x".repeat(runtime.size));
    await assert.rejects(publish(), /sha256 mismatch/u);
    assert.deepEqual(readManifest(), merged);
  });

  for (const engine of ["node", "rust"]) {
    it(`rejects a stale retained Linux ${engine} sourceHash before --release --darwin-only --merge`, async () => {
      const options = builder.parseArgs(["--out", out, "--release", "--darwin-only", "--merge"]);
      mkdirSync(out, { recursive: true });
      const targets = { "linux-x64": linuxEngines("x64"), "linux-arm64": linuxEngines("arm64") };
      // Recompute the install ID for the old sources so the manifest and archive checksums are valid.
      targets["linux-arm64"][engine].sourceHash = "0".repeat(64);
      const linux = builder.createBuildManifest({
        version: JSON.parse(readFileSync(new URL("../../package.json", import.meta.url))).version,
        release: true, protocolVersion: 1, epoch: "1", pin: { version: "24.22.3", glibcFloor: "2.28" }, targets,
      });
      const path = join(out, "manifest.json");
      writeFileSync(path, JSON.stringify(linux));
      await assert.rejects(builder.buildAndPublish(options, cache, () => assert.fail("started native build")),
        new RegExp(`stale linux-arm64 ${engine} sourceHash.*npm run build:remote-daemon -- --release`, "u"));
      assert.equal(readFileSync(path, "utf8"), JSON.stringify(linux));
      assert.deepEqual(readdirSync(cache), []);
    });
  }

  it("allows older development sources during a merge while checking archive size and SHA-256", async () => {
    const options = builder.parseArgs(["--out", out, "--darwin-only", "--merge"]);
    mkdirSync(out, { recursive: true });
    const { rust } = linuxEngines("arm64");
    rust.sourceHash = "0".repeat(64);
    const linux = builder.createBuildManifest({
      version: "1.0.0-dev.1", release: false, protocolVersion: 1, epoch: "1", targets: { "linux-arm64": { rust } },
    });
    writeFileSync(join(out, "manifest.json"), JSON.stringify(linux));
    const publish = () => builder.buildAndPublish(options, cache, ({ previous, out: stage }) => {
      assert.deepEqual(previous, linux);
      return writeArtifacts(stage, "development");
    });
    const path = join(out, rust.daemon.file);
    writeFileSync(path, "");
    await assert.rejects(publish(), /missing or invalid/u);
    writeFileSync(path, "x".repeat(rust.daemon.size));
    await assert.rejects(publish(), /sha256 mismatch/u);
    writeFileSync(path, rust.daemon.file);
    assert.deepEqual(await publish(), ["development"]);
  });

  it("only renames within the output filesystem for a custom --out", async () => {
    let work;
    const build = ({ out: artifactsDir }, _cacheDir, workDir) => {
      work = workDir;
      writeFileSync(join(workDir, "build-report.json"), "intermediate");
      return writeArtifacts(artifactsDir, "custom output");
    };
    let renames = 0;
    const rename = (from, to) => {
      renames++;
      // Treat the cache and output parent as different mounts.
      if (from.startsWith(`${cache}${sep}`) || to.startsWith(`${cache}${sep}`)) {
        throw Object.assign(new Error("Cross-device rename"), { code: "EXDEV" });
      }
      assert.equal(dirname(from), dirname(out));
      assert.match(basename(from), /^\.remote-daemon-publish-/);
      assert.deepEqual(readdirSync(from).sort(), artifacts);
      renameSync(from, to);
    };
    await builder.buildAndPublish({ out }, cache, build, rename);
    assert.equal(renames, 1);
    assert.equal(dirname(work), cache);
    expectPublished("custom output");
  });

  it("restores the complete previous output if publishing the replacement throws", async () => {
    mkdirSync(out, { recursive: true });
    writeArtifacts(out, "previous output");
    let renames = 0;
    const rename = (from, to) => {
      renames++;
      if (to === out && dirname(from) === dirname(out)) {
        assert.equal(existsSync(out), false);
        throw new Error("injected publish error");
      }
      renameSync(from, to);
    };
    const build = ({ out: artifactsDir }) => writeArtifacts(artifactsDir, "new output");
    await assert.rejects(builder.buildAndPublish({ out }, cache, build, rename), /injected publish error/u);
    assert.equal(renames, 3);
    expectPublished("previous output");
  });

  it("keeps a concurrent process from replacing or deleting the locked output", async () => {
    mkdirSync(out, { recursive: true });
    writeArtifacts(out, "previous output");
    const build = ({ out: artifactsDir }) => writeArtifacts(artifactsDir, "first publisher");
    let renames = 0;
    const rename = (from, to) => {
      renames++;
      renameSync(from, to);
      if (from !== out) return;

      // Race a second process in the window between backup and publication.
      const contender = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { writeFileSync } from "node:fs";
        import { join } from "node:path";
        import { buildAndPublish } from ${JSON.stringify(new URL("./build-remote-daemon.mjs", import.meta.url).href)};
        const [out, cache] = process.argv.slice(1);
        try {
          await buildAndPublish({ out }, cache, ({ out }) => writeFileSync(join(out, "manifest.json"), "contender"));
        } catch (error) {
          console.error(error.message);
          process.exitCode = 1;
        }
      `, `${out}${sep}..${sep}${basename(out)}`, cache], { encoding: "utf8", timeout: 5_000 });
      assert.equal(contender.error, undefined);
      assert.equal(contender.status, 1);
      assert.match(contender.stderr, /Another publisher holds the lock/);
      assert.deepEqual(readdirSync(to).sort(), artifacts);
      assert.equal(existsSync(out), false);
    };
    await builder.buildAndPublish({ out }, cache, build, rename);
    assert.equal(renames, 2);
    expectPublished("first publisher");

    await builder.buildAndPublish({ out }, cache, ({ out }) => writeArtifacts(out, "retry"));
    expectPublished("retry");
  });
});

const archive = (file, byte) => ({ file, size: 1, sha256: byte.repeat(64) });
const node = {
  sourceHash: "a".repeat(64), daemon: archive("daemon.tar.gz", "b"), executableSha256: "c".repeat(64),
  runtime: { ...archive("node.tar.gz", "d"), dirName: "node", executableSha256: "e".repeat(64) },
};
const rust = { sourceHash: node.sourceHash, daemon: archive("rust.tar.gz", "b"), executableSha256: node.executableSha256 };

describe("remote manifest identities", () => {
  it("checks the archived daemon signature even when the release manifest and hashes match", () => {
    const { root, put } = sourceFixture();
    const out = join(root, "out", "remote-daemon");
    const options = builder.parseArgs(["--release", "--out", out, "--darwin-only", "--darwin", "arm64"]);
    const bytes = machO(0x0100000c);
    const file = "moshi-daemon-rust-0.9.0-darwin-arm64.tar.gz";
    const gz = builder.packDeterministicTarGz("moshi-daemon", bytes, 0);
    const files = {
      sourceHash: builder.computeDaemonSourceHash(root, "rust"),
      daemon: { file, size: gz.length, sha256: createHash("sha256").update(gz).digest("hex") },
      executableSha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const manifest = builder.createBuildManifest({
      version: "0.9.0", release: true, protocolVersion: 1, epoch: "0", targets: { "darwin-arm64": { rust: files } },
    });
    put("out/remote-daemon/" + file, gz);
    put("out/remote-daemon/manifest.json", JSON.stringify(manifest));
    const env = { MOSHI_SIGNED: "1" };
    let staged;
    const fingerprint = createHash("sha1").update("certificate").digest("hex");
    const findIdentity = () => `1) ${fingerprint} "${developerId}"`;
    const run = (_, args) => {
      if (args[0] === "--display") writeFileSync(`${args[1].split("=")[1]}0`, "certificate");
      if (args[0] === "--verify") {
        assert.equal(args[1], "--strict");
        staged = args[2];
        assert.deepEqual(readFileSync(staged), bytes);
      }
      return "";
    };
    const reuse = (stderr) => builder.canReuseReleaseBundles(root, options, { env, run, findIdentity, inspect: () => ({ stderr }) });
    assert.equal(builder.canReuseReleaseBundles(root, options, { env: {} }), true);
    assert.equal(reuse(signedDetails), true);
    assert.ok(staged);
    assert.equal(existsSync(staged), false);
    for (const details of [
      "CodeDirectory flags=0x2(adhoc)\nSignature=adhoc",
      signedDetails.replace("Developer ID Application", "Apple Development"),
      signedDetails.replace("0x10000(runtime)", "0x0(none)"),
      signedDetails.replace("Timestamp=", "Signed Time="),
    ]) {
      assert.equal(reuse(details), false);
      assert.equal(existsSync(staged), false);
    }
    assert.equal(builder.canReuseReleaseBundles(root, options, {
      env, findIdentity, run: () => { throw new Error("invalid signature"); }, inspect: () => ({ stderr: signedDetails }),
    }), false);
    put("out/remote-daemon/moshi-daemon-rust-0.9.0-darwin-x64.tar.gz", gz);
    assert.equal(reuse(signedDetails), false);
  });

  it("reuses only complete verified releases and honors --force", () => {
    const { root, put } = sourceFixture();
    const out = join(root, "out", "remote-daemon");
    const options = builder.parseArgs(["--release", "--out", out]);
    assert.equal(options.force, false);
    assert.equal(builder.canReuseReleaseBundles(root, options), false);
    const bundle = (file) => {
      put(`out/remote-daemon/${file}`, "payload");
      return { file, size: 7, sha256: createHash("sha256").update("payload").digest("hex") };
    };
    const engines = (arch) => ({
      node: { ...node, sourceHash: builder.computeDaemonSourceHash(root, "node"), daemon: bundle(`node-${arch}.tar.gz`),
        runtime: { ...node.runtime, ...bundle(`runtime-${arch}.tar.gz`) } },
      rust: { ...rust, sourceHash: builder.computeDaemonSourceHash(root, "rust"), daemon: bundle(`rust-${arch}.tar.gz`) },
    });
    const manifest = builder.createBuildManifest({ version: "0.9.0", release: true, protocolVersion: 1, epoch: "1",
      pin: { version: "24.22.3", glibcFloor: "2.28" },
      targets: { "linux-x64": engines("x64"), "linux-arm64": engines("arm64") } });
    put("out/remote-daemon/manifest.json", JSON.stringify(manifest));
    assert.equal(builder.canReuseReleaseBundles(root, options), true);
    const both = builder.parseArgs(["--release", "--out", out, "--darwin", "arm64,x64"]);
    assert.equal(builder.canReuseReleaseBundles(root, both), false);
    const native = (arch) => builder.parseArgs(["--release", "--out", out, "--darwin-only", "--darwin", arch]);
    assert.equal(builder.canReuseReleaseBundles(root, native("arm64")), false);
    for (const arch of ["arm64", "x64"]) {
      const name = `darwin-${arch}`;
      const files = { ...manifest.targets["linux-x64"].rust, daemon: bundle(`${name}.tar.gz`) };
      files.installId = computeInstallId(manifest.version, name, "rust", manifest.protocolVersion, files);
      manifest.targets[name] = { rust: files };
      put("out/remote-daemon/manifest.json", JSON.stringify(manifest));
      assert.equal(builder.canReuseReleaseBundles(root, native(arch), { env: {} }), true);
      assert.equal(builder.canReuseReleaseBundles(root, both, { env: {} }), arch === "x64");
    }
    for (const args of [["--force"], ["--engine", "node"], ["--arch", "arm64"], ["--version", "0.8.0"]]) {
      assert.equal(builder.canReuseReleaseBundles(root, builder.parseArgs(["--release", "--out", out, ...args])), false);
    }
    assert.equal(builder.canReuseReleaseBundles(root, { ...options, release: false }), false);
    put("out/remote-daemon/runtime-arm64.tar.gz", "changed");
    assert.equal(builder.canReuseReleaseBundles(root, options), false);
    bundle("runtime-arm64.tar.gz");
    put("crates/moshi-daemon/src/main.rs", "// stale");
    assert.equal(builder.canReuseReleaseBundles(root, options), false);
  });

  it("uses both engines for a default release and allows individual development or release builds", () => {
    assert.partialDeepStrictEqual(builder.parseArgs(["--release"]), { arches: ["x64", "arm64"], engine: "all" });
    assert.equal(builder.parseArgs([]).engine, "node");
    assert.partialDeepStrictEqual(builder.parseArgs(["--release", "--engine", "rust", "--arch", "arm64"]), { arches: ["arm64"], engine: "rust" });
    assert.throws(() => builder.parseArgs(["--engine", "other"]), /--engine/u);
  });

  it("matches the v2 golden vectors and rejects a changed immutable identity", () => {
    const manifest = builder.createBuildManifest({ version: "0.9.0", release: true, protocolVersion: 1, epoch: "1",
      pin: { version: "24.22.3", glibcFloor: "2.28" }, targets: { "linux-x64": { node, rust } } });
    assert.equal(manifest.targets["linux-x64"].node.installId, "node-809f68a4ef262a30555acddc02b0a31d340cadf1899d9e3c45015098d063d67c");
    assert.equal(manifest.targets["linux-x64"].rust.installId, "rust-7b87efe428a90f15f41ce2e11a2c9b80a0608a774559695e6ef278f8e242e923");
    manifest.targets["linux-x64"].rust.daemon = archive("rust.tar.gz", "f");
    assert.throws(() => normalizeRemoteDaemonManifest(manifest), /installId/u);
  });

  it("changes the ID for each member of the identity tuple and ignores archive filenames", () => {
    const make = (version = "0.9.0", target = "linux-x64", engine = "node", protocol = 1, files = node) =>
      computeInstallId(version, target, engine, protocol, files);
    const base = make();
    assert.equal(new Set([base, make("0.9.1"), make(undefined, "linux-arm64"), make(undefined, undefined, "rust"),
      make(undefined, undefined, undefined, 2), ...[
        { ...node, sourceHash: "f".repeat(64) }, { ...node, daemon: archive("daemon.tar.gz", "f") },
        { ...node, executableSha256: "f".repeat(64) }, { ...node, runtime: { ...node.runtime, sha256: "f".repeat(64) } },
      ].map((files) => make(undefined, undefined, undefined, undefined, files))]).size, 9);
    assert.equal(make(undefined, undefined, undefined, undefined, { ...node, daemon: { ...node.daemon, file: "renamed.tar.gz" } }), base);
  });

  it("normalizes schema 1 with the previous byte-for-byte build identity", () => {
    const manifest = { schema: 1, version: "0.9.0", protocolVersion: 1, glibcFloor: "2.28", nodeVersion: "24.22.3",
      targets: { "linux-x64": { daemon: archive("daemon.tar.gz", "a"), node: { ...node.runtime, sha256: "b".repeat(64) } } } };
    assert.partialDeepStrictEqual(normalizeRemoteDaemonManifest(manifest).targets["linux-x64"].node, { engine: "node", installId: "0.9.0" });
    assert.equal(normalizeRemoteDaemonManifest({ ...manifest, sourceHash: "d".repeat(64) }).targets["linux-x64"].node.installId, "0.9.0-build.c92339760f3a269350db5716bcac176e1f4d4cb49a4bcad414ec70b78a38e019");
  });
});

function gitFixture() {
  const fixture = sourceFixture();
  const git = (args, input) => execFileSync("git", args, {
    cwd: fixture.root, encoding: "utf8", input,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_DIR: join(fixture.root, ".git"), GIT_WORK_TREE: fixture.root },
  });
  git(["init", "-q", "--template=", "--initial-branch=fixture"]);
  // Import synthetic snapshots into the disposable fixture without invoking hooks.
  let parent = "";
  const commit = (time) => {
    git(["add", "-f", "--", "."]);
    const tree = git(["write-tree"]).trim();
    git(["fast-import", "--quiet"], [
      "commit refs/heads/fixture", `committer Builder <builder@example.org> ${time} +0000`,
      `data ${String(time).length}`, String(time), `${parent}M 040000 ${tree} ""`, "", "",
    ].join("\n"));
    parent = "from refs/heads/fixture^0\n";
  };
  commit(1700000000);
  return { ...fixture, commit };
}

// Real tar/gzip bytes with a constant payload. Set the entry mtime on disk so the
// same test exercises both macOS bsdtar and Linux tar without Docker.
function packedIdentity(root, engine) {
  const inputs = daemonBuildInputs(root, engine);
  const epoch = builder.sourceDateEpoch(root, inputs, {});
  const dir = temporaryDirectory();
  const file = engine === "node" ? "daemon-entry.js" : "moshi-daemon";
  writeFileSync(join(dir, file), "unchanged payload");
  utimesSync(join(dir, file), Number(epoch), Number(epoch));
  const tar = execFileSync("tar", ["--format=ustar", "-cf", "-", file], { cwd: dir });
  const sha256 = createHash("sha256").update(gzipSync(tar, { level: 9 })).digest("hex");
  const files = { ...(engine === "node" ? node : rust), sourceHash: inputs.sourceHash, daemon: { sha256 } };
  return { epoch, sourceHash: inputs.sourceHash, sha256, installId: computeInstallId("0.9.0", "linux-x64", engine, 1, files) };
}

describe("per-engine archive clocks", () => {
  it("honors explicit epochs and uses a fixed epoch without Git", () => {
    const { root } = sourceFixture();
    const files = daemonBuildInputs(root, "rust");
    assert.equal(builder.sourceDateEpoch(root, files, {}), "0");
    assert.equal(builder.sourceDateEpoch(root, files, { SOURCE_DATE_EPOCH: "123" }), "123");
    assert.throws(() => builder.sourceDateEpoch(root, files, { SOURCE_DATE_EPOCH: "yesterday" }), /SOURCE_DATE_EPOCH/u);
  });

  it("keeps both compressed tar hashes and IDs across unrelated commits, including workspace and lock edits", () => {
    const { root, put, addUplink, commit } = gitFixture();
    const build = () => ({ node: packedIdentity(root, "node"), rust: packedIdentity(root, "rust") });
    const before = build();
    assert.equal(before.rust.epoch, "1700000000");
    assert.equal(before.node.epoch, "1700000000");
    addUplink();
    commit(1700000100);
    assert.deepEqual(build(), before);
    put("crates/elo-uplink/src/main.rs", "fn main() { println!(\"uplink\"); }");
    put("src/shared/uplink/contracts.ts", "export type Route = 'uplink';");
    commit(1700000200);
    assert.deepEqual(build(), before);
    put("README.md", "unrelated documentation");
    put("src/daemon/example.test.ts", "a test");
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    put("package.json", JSON.stringify({ ...pkg, scripts: { uplink: "echo uplink" } }));
    commit(1700000300);
    assert.deepEqual(build(), before);
    assert.equal(builder.sourceDateEpoch(root, daemonBuildInputs(root, "node"), { SOURCE_DATE_EPOCH: "0" }), "0");
  });

  it("keeps the Node tar clock on a version-only commit but advances it on a lock change", () => {
    const { root, put, commit } = gitFixture();
    const lock = JSON.parse(readFileSync(join(root, "package-lock.json")));
    const pkg = JSON.parse(readFileSync(join(root, "package.json")));
    const bump = (version) => {
      put("package.json", JSON.stringify({ ...pkg, version }));
      put("package-lock.json", JSON.stringify({ ...lock, version, packages: { ...lock.packages, "": { version } } }));
    };
    bump("0.9.0");
    commit(1700000100);
    const first = packedIdentity(root, "node");
    bump("0.9.1");
    commit(1700000200);
    assert.deepEqual(packedIdentity(root, "node"), first);
    lock.packages["node_modules/node-pty"].integrity = "updated";
    bump("0.9.2");
    commit(1700000300);
    const changed = packedIdentity(root, "node");
    assert.equal(changed.epoch, "1700000300");
    assert.notEqual(changed.sourceHash, first.sourceHash);
  });

  it("advances only the affected engine for dependency, daemon, profile and Node changes", () => {
    const { root, put, commit } = gitFixture();
    const before = { rust: packedIdentity(root, "rust"), node: packedIdentity(root, "node") };
    let previous = before.rust;
    for (const [time, path, value] of [
      [1700000100, "Cargo.lock", lock.replace("1.0.0", "1.1.0")],
      [1700000200, "crates/moshi-daemon/src/main.rs", "fn main() {}"],
      [1700000300, "Cargo.toml", readFileSync(join(root, "Cargo.toml"), "utf8").replace("thin", "fat")],
    ]) {
      put(path, value);
      commit(time);
      const next = packedIdentity(root, "rust");
      assert.equal(next.epoch, String(time));
      for (const key of ["sourceHash", "sha256", "installId"]) assert.notEqual(next[key], previous[key]);
      assert.deepEqual(packedIdentity(root, "node"), before.node);
      previous = next;
    }
    put("src/daemon/daemon-entry.ts", "new entry");
    commit(1700000400);
    const next = packedIdentity(root, "node");
    assert.equal(next.epoch, "1700000400");
    for (const key of ["sourceHash", "sha256", "installId"]) assert.notEqual(next[key], before.node[key]);
    assert.deepEqual(packedIdentity(root, "rust"), previous);
  });
});

describe("cross-worktree daemon release cache", () => {
  const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const elf = Buffer.alloc(64);
  elf.writeUInt32BE(0x7f454c46);
  elf[4] = 2;
  elf[5] = 1;
  elf.writeUInt16LE(62, 18);

  function archive(out, file, member, bytes) {
    const gz = builder.packDeterministicTarGz(member, bytes, 0);
    writeFileSync(join(out, file), gz);
    return { file, size: gz.length, sha256: sha256(gz) };
  }

  function seed(input, out, bytes) {
    const { engine, sourceHash, pin } = input;
    const member = engine === "rust" ? "moshi-daemon" : "./daemon-entry.js";
    const files = {
      executableSize: bytes.length, executableSha256: sha256(bytes), sourceHash, sourceDateEpoch: 0,
      daemon: archive(out, `${engine}-previous.tar.gz`, member, bytes),
    };
    if (engine === "node") {
      const dirName = `node-v${pin.version}-linux-x64`;
      const runtime = Buffer.from("runtime");
      files.runtime = {
        ...archive(out, pin.linux.x64.file, `./${dirName}/bin/node`, runtime),
        dirName, executableSha256: sha256(runtime), officialArchive: pin.linux.x64.file,
        officialSha256: pin.linux.x64.sha256,
      };
    }
    builder.remoteArtifactCache(input).save(out, files);
    return files;
  }

  it("publishes both engines for a new version with no Docker, Vite, downloads or Cargo", () => {
    const { root, put } = sourceFixture();
    const cacheDir = temporaryDirectory();
    for (const file of ["build-artifact-cache.mjs", "after-sign.cjs", "remote-daemon/build-remote-daemon.mjs",
      "remote-daemon/cargo-inputs.mjs", "remote-daemon/daemon-build-inputs.mjs", "remote-daemon/node-runtime-pin.json"]) {
      put(`scripts/${file}`, readFileSync(new URL(`../${file}`, import.meta.url)));
    }
    put("src/daemon/protocol/daemon-protocol.ts", "export const PROTOCOL_VERSION = 1;");
    put("package-lock.json", JSON.stringify({ version: "0.9.0", packages: { "": { version: "0.9.0" },
      "node_modules/node-pty": { version: "1.1.0", resolved: "fixture", integrity: "pinned" } } }));
    const pin = JSON.parse(readFileSync(join(root, "scripts/remote-daemon/node-runtime-pin.json")));
    const input = (engine) => ({ cacheDir, platform: "linux", arch: "x64", epoch: "0", protocol: 1, engine, pin,
      sourceHash: builder.computeDaemonSourceHash(root, engine) });
    const node = seed(input("node"), root, Buffer.from("daemon"));
    const rust = seed(input("rust"), root, elf);
    for (const file of ["package.json", "package-lock.json"]) {
      put(file, readFileSync(join(root, file), "utf8").replaceAll("0.9.0", "0.9.1"));
    }
    put("src/renderer/page.ts", "unrelated");
    put("docker", "#!/bin/sh\nexit 1\n");
    chmodSync(join(root, "docker"), 0o755);
    const run = (...args) => execFileSync(process.execPath, [
      "scripts/remote-daemon/build-remote-daemon.mjs", "--release", "--arch", "x64", ...args,
    ], { cwd: root, stdio: "pipe", env: { ...process.env, SOURCE_DATE_EPOCH: "0",
      ELO_REMOTE_DAEMON_CACHE_DIR: cacheDir, PATH: `${root}:${process.env.PATH}` } });
    run();
    const out = join(root, "out/remote-daemon");
    const manifest = normalizeRemoteDaemonManifest(JSON.parse(readFileSync(join(out, "manifest.json"))));
    assert.equal(manifest.version, "0.9.1");
    const target = manifest.targets["linux-x64"];
    for (const [engine, previous] of Object.entries({ node, rust })) {
      assert.equal(target[engine].daemon.sha256, previous.daemon.sha256);
      assert.match(target[engine].daemon.file, /-0\.9\.1-linux-x64\.tar\.gz$/u);
      assert.notEqual(target[engine].installId, computeInstallId("0.9.0", "linux-x64", engine, 1, previous));
    }
    const sums = readFileSync(join(out, "SHA256SUMS"), "utf8").trim().split("\n").sort();
    assert.deepEqual(sums, readdirSync(out).filter((name) => name !== "SHA256SUMS")
      .map((name) => `${sha256(readFileSync(join(out, name)))}  ${name}`).sort());
    assert.throws(() => run("--force"), /Docker is unavailable/u);
    put("src/daemon/daemon-entry.ts", "updated");
    assert.throws(() => run(), /Docker is unavailable/u);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "manifest.json"))), manifest);
  });

  it("separates inputs and rechecks archive bytes, architecture and developer paths on hits", () => {
    const cacheDir = temporaryDirectory();
    const out = temporaryDirectory();
    const input = { cacheDir, engine: "rust", sourceHash: sha256("sources"), protocol: 1, platform: "linux", arch: "x64", epoch: "0" };
    const restore = (changes = {}) => builder.remoteArtifactCache({ ...input, ...changes }).restore(temporaryDirectory(), "2.0.0");
    seed(input, out, elf);
    assert.equal(restore().executableSha256, sha256(elf));
    for (const change of [{ protocol: 2 }, { sourceHash: sha256("changed") }, { epoch: "1" },
      { arch: "arm64" }, { platform: "darwin" }, { native: { fingerprint: "rotated" } }]) assert.equal(restore(change), undefined);
    const entries = join(cacheDir, "artifacts-v1");
    const file = join(entries, readdirSync(entries)[0], "0.tar.gz");
    writeFileSync(file, Buffer.alloc(readFileSync(file).length));
    assert.equal(restore(), undefined);
    seed(input, out, Buffer.concat([elf, Buffer.from("/Users/dev/home")]));
    assert.equal(restore(), undefined);
    seed(input, out, machO(0x0100000c));
    assert.equal(restore(), undefined);
  });

  it("rejects a renewed certificate with the same display name and a different fingerprint", () => {
    const cert = "old";
    const old = createHash("sha1").update(cert).digest("hex").toUpperCase();
    const current = "A".repeat(40);
    const fingerprint = builder.darwinSigningFingerprint({ MOSHI_SIGNED: "1" }, () => `1) ${current} "${developerId}"`);
    assert.equal(fingerprint, current);
    const run = (_, args) => {
      if (args[0] === "--display") writeFileSync(`${args[1].split("=")[1]}0`, cert);
      return "";
    };
    const verify = (expected) => builder.verifyDarwinBinary(elf, expected, run, () => ({ stderr: signedDetails }));
    assert.doesNotThrow(() => verify(old));
    assert.throws(() => verify(fingerprint), /certificate/u);
  });
});
