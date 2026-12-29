import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { gzipSync } from "node:zlib";
import { beforeEach, describe, it, lock, sourceFixture, temporaryDirectory } from "./test-fixtures.mjs";
import * as builder from "./build-remote-daemon.mjs";
import { computeInstallId, daemonBuildInputs, normalizeRemoteDaemonManifest } from "./daemon-build-inputs.mjs";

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
  const git = (args, env = {}) => execFileSync("git", args, {
    cwd: fixture.root, encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...env },
  });
  git(["init", "-q", "--template="]);
  const commit = (time) => {
    const date = `${time} +0000`;
    git(["add", "-f", "--", "."]);
    git(["-c", "user.name=Builder", "-c", "user.email=builder@example.org", "commit", "-qm", String(time)],
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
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
