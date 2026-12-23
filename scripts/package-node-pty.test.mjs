import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, it } from "vitest";

import afterPack from "./after-pack.cjs";

const require = createRequire(import.meta.url);
const { build } = require("../package.json");
const {
  getFileMatchers, getMainFileMatchers, getNodeModuleFileMatcher,
} = require("app-builder-lib/out/fileMatcher");
const { NodeModuleCopyHelper } = require("app-builder-lib/out/util/NodeModuleCopyHelper");
const cleanupPaths = [];

afterEach(() => {
  for (const root of cleanupPaths.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "moshi-node-pty-test-"));
  cleanupPaths.push(root);
  return root;
}

function put(root, path, content = "fixture") {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

it("collects and unpacks the Release runtime while excluding node-pty build intermediates", async () => {
  const root = fixtureRoot();
  const modulePath = join(root, "node_modules", "node-pty");
  const output = join(root, "release");
  const destination = join(output, "app");
  const macroExpander = (value) => value;
  const runtimeFiles = ["build/Release/pty.node", "build/Release/spawn-helper", "package.json"];
  const intermediates = [
    "build/config.gypi",
    "build/Makefile",
    "build/Release/.deps/pty.d",
    "build/Release/obj.target/pty.o",
    "build/Release/node-addon-api/nothing.a",
    "build/Release/spawn-helper.dSYM/Contents/Info.plist",
    "build/Debug/pty.node",
  ];
  for (const file of [...runtimeFiles, ...intermediates]) put(modulePath, file);

  const packager = {
    appInfo: {},
    buildResourcesDir: "build",
    config: build,
    debugLogger: { isEnabled: false },
    getWorkspaceRoot: async () => root,
    projectDir: root,
  };
  const regularFile = { isDirectory: () => false };
  const matcher = getNodeModuleFileMatcher(root, destination, macroExpander, build.mac, packager);
  const matchesNodeModules = matcher.createFilter();
  for (const file of intermediates) {
    assert.equal(matchesNodeModules(join(modulePath, file), regularFile), false, file);
  }
  const copier = new NodeModuleCopyHelper(matcher, packager);
  const files = await copier.collectNodeModules({ dir: modulePath, name: "node-pty" }, [], "node_modules/node-pty");
  assert.deepEqual(files.map((file) => relative(modulePath, file).split("\\").join("/")).sort(), runtimeFiles.sort());

  const [unpackMatcher] = getFileMatchers(build, "asarUnpack", destination, {
    macroExpander,
    customBuildOptions: build.mac,
    globalOutDir: output,
    defaultSrc: root,
  });
  const shouldUnpack = unpackMatcher.createFilter();
  for (const file of files) assert.equal(shouldUnpack(file, copier.metadata.get(file)), true, file);

  const [mainMatcher] = getMainFileMatchers(root, destination, macroExpander, build.mac,
    { info: packager }, output, false);
  const matchesMainFiles = mainMatcher.createFilter();
  assert.equal(matchesMainFiles(join(root, "out", "main", "index.js"), regularFile), true);
  assert.equal(matchesMainFiles(join(root, "src", "main", "index.ts"), regularFile), false);
});

function unpackedFixture() {
  const root = fixtureRoot();
  const modulePath = join(root, "app.asar.unpacked", "node_modules", "node-pty");
  const verify = () => afterPack.verifyPackagedNodePty(modulePath, process.execPath, process.execPath, root);
  return { modulePath, verify };
}

it("rejects a package with only a prebuilt addon", () => {
  const { modulePath, verify } = unpackedFixture();
  put(modulePath, "prebuilds/darwin-arm64/pty.node");
  assert.throws(verify, /Required packaged node-pty Release file is missing: .*pty\.node/u);
});

it("rejects a package missing the Release spawn-helper", () => {
  const { modulePath, verify } = unpackedFixture();
  put(modulePath, "build/Release/pty.node");
  assert.throws(verify, /Required packaged node-pty Release file is missing: .*spawn-helper/u);
});

it.each(["build/config.gypi", "build/Release/obj.target/pty.o"])("rejects packaged build intermediate %s", (file) => {
  const { modulePath, verify } = unpackedFixture();
  put(modulePath, "build/Release/pty.node");
  put(modulePath, "build/Release/spawn-helper");
  put(modulePath, file);
  assert.throws(verify, /Unexpected packaged node-pty build intermediate/u);
});

const macTest = process.platform === "darwin" ? it : it.skip;

function nativeFixture({ release, cleanPrebuild = false }) {
  const { modulePath, verify } = unpackedFixture();
  const installed = dirname(require.resolve("node-pty/package.json"));
  const prebuild = `prebuilds/darwin-${process.arch}`;
  for (const path of ["package.json", "lib", prebuild]) {
    cpSync(join(installed, path), join(modulePath, path), { recursive: true });
  }
  for (const file of ["pty.node", "spawn-helper"]) {
    const relativePath = `build/Release/${file}`;
    const patched = join(installed, relativePath);
    if (cleanPrebuild) cpSync(patched, join(modulePath, prebuild, file));
    if (release) {
      mkdirSync(dirname(join(modulePath, relativePath)), { recursive: true });
      cpSync(patched, join(modulePath, relativePath));
    } else {
      put(modulePath, relativePath, "invalid Mach-O");
    }
  }
  return verify;
}

macTest("rejects a native load failure that falls back to the leaking prebuild", () => {
  const verify = nativeFixture({ release: false });
  assert.throws(verify, /node-pty leaked 5 PTY master handles in five spawns/u);
}, 45_000);

macTest("rejects a fallback even when the prebuild passes the leak check", () => {
  const verify = nativeFixture({ release: false, cleanPrebuild: true });
  assert.throws(verify, /did not load the packaged Release addon/u);
}, 45_000);

macTest("accepts the patched Release addon with zero leaks", () => {
  nativeFixture({ release: true })();
}, 85_000);
