import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { vi } from "vitest";

import audit from "./audit-package.cjs";
import afterPack from "./after-pack.cjs";
import afterSign from "./after-sign.cjs";
import { assertNoDeveloperPaths } from "./build-windows-rust-daemon.mjs";

// Run the same parameterized package gates with Vitest and the standalone Node build tests.
const { afterEach, describe, it: test } = process.env.VITEST ? await import("vitest") : await import("node:test");
const it = process.env.VITEST ? test : Object.assign((...args) => test(...args), {
  skipIf: (skip) => skip ? test.skip : test,
  each: (rows) => (name, run) => rows.forEach((row, index) => {
    const args = Array.isArray(row) ? row : [row];
    test(`${name.replace(/%[si]/u, () => String(args[0]))} [${index}]`, () => run(...args));
  }),
});

const require = createRequire(import.meta.url);
const fromBuilder = createRequire(require.resolve("app-builder-lib"));
const asar = fromBuilder("@electron/asar");
const { FuseVersion, FuseV1Options } = fromBuilder("@electron/fuses");
const tar = fromBuilder("tar");
const script = fileURLToPath(new URL("./audit-package.cjs", import.meta.url));
const mainSource = "export const app = 'Moshi';";
const cleanupPaths = [];

afterEach(async () => {
  await Promise.all(cleanupPaths.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function put(root, path, content) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content);
  return file;
}

it("uses the macOS LZFSE disk image format for the signed updater", () => {
  const { build } = require("../package.json");
  assert.equal(build.mac.minimumSystemVersion, "13.0");
  assert.equal(build.dmg.format, "ULFO");
  assert.ok(build.mac.target.some(({ target }) => target === "dmg"));
});

describe("packaged Electron fuses", () => {
  it.each([
    ["darwin", "ELO.app", true, true],
    ["linux", "moshi-hub", false, false],
    ["win32", "ELO.exe", true, false],
  ])("resolves the %s package and sets its fuse map", async (platform, file, integrity, resetSignature) => {
    const context = {
      appOutDir: join(tmpdir(), "elo-package"),
      electronPlatformName: platform,
      packager: { appInfo: { productFilename: "ELO" }, executableName: "moshi-hub" },
    };
    const flip = vi.fn().mockResolvedValue(1);
    const appPath = afterPack.packagedElectronPath(context);

    assert.equal(await afterPack.applyElectronFuses(appPath, platform, flip), 1);
    assert.deepEqual(flip.mock.calls, [[join(context.appOutDir, file), {
      version: FuseVersion.V1,
      resetAdHocDarwinSignature: resetSignature,
      [FuseV1Options.RunAsNode]: true,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: integrity,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }]]);
  });
});

describe("packaged macOS Rust daemon", () => {
  async function paths() {
    const project = await mkdtemp(join(tmpdir(), "moshi-rust-package-"));
    cleanupPaths.push(project);
    const app = join(project, "Moshi Hub.app");
    return { project, app, bundled: afterSign.rustDaemonPath(app) };
  }

  it.each([["arm64", "arm64"], ["x64", "x86_64"]])("stages 0755 and validates %s and the executable version", async (arch, cpu) => {
    const { project, app, bundled } = await paths();
    assert.equal(afterPack.prepareMacosRustDaemon(app, project, arch, false), null);
    await put(project, "build/runtime/bin/moshi-daemon", "fixture bytes");
    const run = vi.fn(() => "0.1.0\n");
    assert.equal(afterPack.prepareMacosRustDaemon(app, project, arch, false, run), bundled);
    assert.equal((await stat(bundled)).mode & 0o7777, 0o755);
    assert.equal(await readFile(bundled, "utf8"), "fixture bytes");
    assert.deepEqual(run.mock.calls[0].slice(0, 2), ["/usr/bin/lipo", [bundled, "-verify_arch", cpu]]);
    assert.match(run.mock.calls[1][0], /moshi-rust-daemon-probe-.*moshi-daemon$/u);
    assert.deepEqual(run.mock.calls[1][1], ["version"]);
    assert.equal(existsSync(run.mock.calls[1][0]), false);
    assert.throws(() => afterPack.prepareMacosRustDaemon(app, project, arch, false, () => "version"), /version number/);
  });

  it.skipIf(process.platform !== "darwin")("rejects a prebundled non-Mach-O or an incorrect mode", async () => {
    const { project, app, bundled } = await paths();
    await put(dirname(bundled), "moshi-daemon", "not executable");
    assert.throws(() => afterPack.prepareMacosRustDaemon(app, project, process.arch, false), /0755/);
    await chmod(bundled, 0o755);
    assert.throws(() => afterPack.prepareMacosRustDaemon(app, project, process.arch, false), /Expected a Mach-O/);

    const sysArchs = execFileSync("/usr/bin/lipo", ["-archs", "/bin/echo"], { encoding: "utf8" }).trim().split(/\s+/u);
    const arch = sysArchs[0];
    if (sysArchs.length === 1) await copyFile("/bin/echo", bundled);
    else execFileSync("/usr/bin/lipo", ["/bin/echo", "-thin", arch, "-output", bundled]);
    await chmod(bundled, 0o755);
    const other = arch === "x86_64" ? "arm64" : "x64";
    assert.throws(() => afterPack.prepareMacosRustDaemon(app, project, other, false), /Expected a Mach-O/);
  });

  it("signs the native binary alone with hardened runtime, no entitlements, and strict verification", async () => {
    const { bundled } = await paths();
    const run = vi.fn(() => "");
    const inspect = () => ({ stderr: "CodeDirectory flags=0x10000(runtime)" });
    const identity = "Developer ID Application: fixture";
    afterSign.signRustDaemon(bundled, identity, "fixture.keychain", run, inspect);
    assert.deepEqual(run.mock.calls.map(([, args]) => args), [
      ["--force", "--options", "runtime", "--timestamp", "--keychain", "fixture.keychain", "--sign", identity, bundled],
      ["--verify", "--strict", bundled],
      ["-d", "--entitlements", "-", bundled],
    ]);
    assert.throws(() => afterSign.verifyRustDaemonSignature(bundled, () => "com.apple.security.cs.allow-jit", inspect), /entitlement-free/);
  });

  it.skipIf(process.platform !== "darwin")("signs before calling the outer signer and excludes Rust from inherited entitlements", async () => {
    const { app, bundled } = await paths();
    await mkdir(dirname(bundled), { recursive: true });
    await copyFile("/bin/echo", bundled);
    const signOuter = vi.fn(async (options) => {
      afterSign.verifyRustDaemonSignature(bundled);
      assert.equal(options.ignore(bundled), true);
      assert.equal(options.ignore("ignored"), true);
      assert.equal(options.ignore(app), false);
    });
    const config = { sign: signOuter, notarize: true };
    afterSign.configureRustDaemonSigning(config);
    assert.equal(config.notarize, false);
    await config.sign({ app, identity: "-", ignore: (path) => path === "ignored" }, {
      appInfo: { type: "commonjs" }, info: { getWorkspaceRoot: () => process.cwd() },
    });
    assert.equal(signOuter.mock.calls.length, 1);
  });
});

async function fixture({ asarFiles = {}, resources = {}, remote = {}, mac = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "moshi-package-audit-test-"));
  cleanupPaths.push(root);
  const app = join(root, mac ? "Moshi Hub.app" : "linux-unpacked");
  const resourcesPath = mac ? join(app, "Contents", "Resources") : join(app, "resources");
  const input = join(root, "asar-input");
  for (const [file, content] of Object.entries({
    "out/main.js": mainSource,
    "out/main.js.map": "{}",
    "native/helper.node": "compiled",
    ...asarFiles,
  })) await put(input, file, content);
  for (const [file, content] of Object.entries(resources)) await put(resourcesPath, file, content);
  const tarInput = join(root, "tar-input");
  for (const [file, content] of Object.entries({ "daemon-entry.js": "daemon", ...remote })) {
    await put(tarInput, file, content);
  }
  await mkdir(join(resourcesPath, "remote-daemon"), { recursive: true });
  await tar.create({
    cwd: tarInput,
    file: join(resourcesPath, "remote-daemon", "moshi-daemon-1.0.0-linux-arm64.tar.gz"),
    gzip: true,
    portable: true,
  }, ["."]);
  const archive = await asar.createPackageWithOptions(input, join(resourcesPath, "app.asar"), { unpackDir: "native" });
  await finished(archive);
  return { app, resourcesPath };
}

function unpackedAppFixture(asarFiles) {
  const unpacked = "app.asar.unpacked";
  return fixture({
    mac: false,
    asarFiles,
    resources: {
      "skills/moshi-cli/SKILL.md": "skill",
      "qwen-voice/live_control.py": "pass",
      "qwen-voice/requirements.txt": "",
      [`${unpacked}/out/main/moshi-cli.js`]: mainSource,
      [`${unpacked}/out/daemon/daemon-entry.js`]: mainSource,
      [`${unpacked}/out/daemon/moshi-pane.js`]: mainSource,
      [`${unpacked}/out/daemon/package.json`]: "{}",
      [`${unpacked}/node_modules/node-pty/package.json`]: "{}",
    },
  });
}

describe("audit-package", () => {
it("audits packed, unpacked and remote files and reports source-map sizes", async () => {
  const { app, resourcesPath } = await fixture({
    resources: { "skills/skill.js.map": "{}" },
    remote: { "daemon-entry.js.map": "{}" },
  });
  // Signing can change the length of an unpacked native file.
  await writeFile(join(resourcesPath, "app.asar.unpacked/native/helper.node"), "signed binary");
  const result = await audit.auditApp(app);
  assert.deepEqual([...result.findings], []);
  assert.deepEqual(result.components.get("app.asar"), { files: 2, bytes: Buffer.byteLength(mainSource) + 2, maps: 1, mapBytes: 2 });
  assert.deepEqual(result.components.get("app.asar.unpacked"), { files: 1, bytes: 13, maps: 0, mapBytes: 0 });
  assert.equal(result.components.get("Resources/skills").maps, 1);
  assert.equal(result.components.get("remote-daemon tar").mapBytes, 2);
});

it("scans the Keychain addon and allows a regular provisioning profile only in Contents", async () => {
  const addon = "mac-icloud-keychain/elo-icloud-keychain.node";
  const { app, resourcesPath } = await fixture({ resources: { [addon]: "native binary" } });
  const profile = join(app, "Contents", "embedded.provisionprofile");
  await writeFile(profile, "fixture");
  const result = await audit.auditApp(app);
  assert.deepEqual([...result.findings], []);
  assert.equal(result.components.get("Resources/mac-icloud-keychain").files, 1);
  assert.equal(result.components.get("Contents").files, 1);
  await writeFile(join(resourcesPath, addon), "ghp_" + "x".repeat(36));
  await writeFile(join(resourcesPath, "mac-icloud-keychain", "extra.node"), "unexpected");
  await writeFile(join(resourcesPath, "other.provisionprofile"), "fixture");
  const findings = [...(await audit.auditApp(app)).findings].join("\n");
  assert.match(findings, /elo-icloud-keychain.node.*GitHub token/u);
  assert.match(findings, /extra.node.*unexpected Apple Keychain resource/u);
  assert.match(findings, /other.provisionprofile.*outside the app bundle signing location/u);
});

it("rejects banned paths and contents in each package component without exposing secrets", async () => {
  const token = "ghp_" + "x".repeat(36);
  const unpackedToken = "glpat-" + "y".repeat(20);
  const { app, resourcesPath } = await fixture({
    asarFiles: {
      "out/main.js": "const path = '/Users/example-dev/Documents'; const brew = '/home/linuxbrew/.linuxbrew/bin';",
      "out/worker.test.js.map": "{}",
      "out/encoded.js.map": `{"sourcesContent":["${token}"]}`,
      "node_modules/jose/dist/webapi/key/import.js": 'text.indexOf("-----BEGIN PRIVATE KEY-----")',
      "native/helper.node": unpackedToken,
    },
    resources: {
      "qwen-voice/test_runtime.py": "print('test')",
      "local-voice/.env.production": "credentials=some-example",
      "local-voice/environment.conf": "LIVEKIT_API_KEY=devkey\n",
    },
    remote: {
      "nested/test_archive.py": "pass",
      "nested/server.pem": "-----BEGIN OPENSSH PRIVATE KEY-----",
    },
  });
  const large = await put(resourcesPath, "qwen-voice/unexpected.bin", "");
  await truncate(large, 33 * 1024 * 1024);
  const child = spawnSync(process.execPath, [script, "--app", app], {
    encoding: "utf8",
    env: { ...process.env, ELO_AUDIT_HOST_HOME: "/Users/example-dev" },
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stdout, /\.map/);
  for (const expected of [
    /main\.js": developer home path/,
    /worker\.test\.js\.map": packaged test file/,
    /encoded\.js\.map": GitHub token/,
    /helper\.node": GitLab token/,
    /test_runtime\.py": packaged test file/,
    /\.env\.production": environment file/,
    /environment\.conf": fixed LiveKit key/,
    /test_archive\.py": packaged test file/,
    /server\.pem": private key/,
    /unexpected\.bin": unexpected file size/,
  ]) assert.match(child.stderr, expected);
  assert.ok(!child.stderr.includes(token));
  assert.ok(!child.stderr.includes(unpackedToken));
  assert.doesNotMatch(child.stderr, /jose/);
});

it.each(["ELO_AUDIT_EXTRA_RULES_FILE", "MOSHI_AUDIT_EXTRA_RULES_FILE"])("loads literal blocklist rules via %s", async (key) => {
  const codename = "internal-codename-fixture";
  const literal = "fixture+文.json";
  const { app } = await fixture({ resources: {
    "skills/hint.md": "a".repeat(65_535) + codename.toUpperCase(),
    [`skills/${literal}`]: "fixture file",
    "skills/literal.md": "a".repeat(65_526) + literal,
    "skills/near-match.md": "fixtureee文.json",
  } });
  const file = await put(dirname(app), "extra-rules.json", JSON.stringify([codename, literal]));
  const child = spawnSync(process.execPath, [script, "--app", app], {
    encoding: "utf8",
    env: { ...process.env, ELO_AUDIT_EXTRA_RULES_FILE: "", MOSHI_AUDIT_EXTRA_RULES_FILE: "", [key]: file },
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /hint\.md": extra blocklist match/);
  assert.match(child.stderr, /literal\.md": extra blocklist match/);
  assert.match(child.stderr, /skills\/\[extra blocklist match\]": extra blocklist match/);
  assert.doesNotMatch(child.stderr, /near-match|internal-codename-fixture|fixture\+文\.json/i);
});

it("fails closed when the extra rules file has the wrong shape", async () => {
  const { app } = await fixture();
  const file = await put(dirname(app), "extra-rules.json", '{"rule": "private-fixture"}');
  const child = spawnSync(process.execPath, [script, "--app", app], {
    encoding: "utf8", env: { ...process.env, ELO_AUDIT_EXTRA_RULES_FILE: file },
  });
  assert.equal(child.status, 1, child.stderr);
  assert.match(child.stderr, /extra rules must be an array/);
});

it("finds actual PEM material at a known upstream parser path", async () => {
  const path = "node_modules/jose/dist/webapi/key/import.js";
  const { app } = await fixture({
    asarFiles: { [path]: 'const pem = "-----BEGIN PRIVATE KEY-----\\nQUJD";' },
  });
  const result = await audit.auditApp(app);
  assert.deepEqual([...result.findings], [`"app.asar:${path}": private key`]);
});

it("fails if a listed unpacked file is absent", async () => {
  const { app, resourcesPath } = await fixture();
  await rm(join(resourcesPath, "app.asar.unpacked/native/helper.node"));
  const result = await audit.auditApp(app);
  assert.deepEqual([...result.findings], [
    '"app.asar:native/helper.node": ASAR unpacked entry is missing or not a regular file',
  ]);
});

it("repo audit excludes the scanner and its test fixtures", async () => {
  const result = await audit.auditRepo();
  assert.ok(result.components.get("repository").files > 0);
  for (const finding of result.findings) {
    assert.doesNotMatch(finding, /^"scripts\/audit-package\.(?:cjs|test\.mjs)"/);
  }
});

it("allows the legacy redaction fixture only at its exact path in the repository audit", async () => {
  const root = await mkdtemp(join(tmpdir(), "moshi-repo-audit-test-"));
  cleanupPaths.push(root);
  execFileSync("git", ["init", "--quiet", root]);
  const path = "crates/elo-knowledge/tests/fixtures/legacy-redaction.json";
  const contents = await readFile(new URL(`../${path}`, import.meta.url));
  const otherPath = `examples/${path}`;
  await put(root, path, contents);
  await put(root, otherPath, contents);

  const { findings } = await audit.auditRepo(root);
  assert.deepEqual([...findings].sort(), [
    `"${otherPath}": GitHub token`,
    `"${otherPath}": private key`,
  ]);

  const { app } = await fixture({ asarFiles: { [path]: contents } });
  const packaged = await audit.auditApp(app);
  assert.ok(packaged.findings.has(`"app.asar:${path}": GitHub token`));
  assert.ok(packaged.findings.has(`"app.asar:${path}": private key`));
});

it("after-pack applies the gate to a non-macOS app", async () => {
  const { app } = await fixture({ mac: false, resources: { ".env": "private=value" } });
  await assert.rejects(
    afterPack({ electronPlatformName: "linux", appOutDir: app }),
    /Resources\/\.env": environment file/,
  );
});
});

describe("WP-01 package gates", () => {
  const { assertNoForbiddenPackagedFiles } = afterPack;

  it.each([
    "/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64",
    "\\node_modules\\wrapper\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe",
    "/nested/out/.remote-daemon-legacy/daemon.tar.gz",
    "\\nested\\out\\.remote-daemon-publish-current\\manifest.json",
    "/out/.remote-daemon-publish-remote-daemon.lock",
  ])("rejects forbidden ASAR header path %s", async (path) => {
    const { resourcesPath } = await fixture();
    assert.throws(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: [path], unpackedRoot: join(resourcesPath, "app.asar.unpacked"),
    }), /Forbidden packaged path in app\.asar header/);
  });

  it.each([
    "plugins/nested/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl",
    "plugins/nested/out/.remote-daemon-old",
    "plugins/nested/out/.remote-daemon-publish-new",
  ])("rejects forbidden physical directory %s even without a header entry", async (path) => {
    const { resourcesPath } = await fixture();
    const unpackedRoot = join(resourcesPath, "app.asar.unpacked");
    await mkdir(join(unpackedRoot, path), { recursive: true });
    assert.throws(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: [], unpackedRoot,
    }), /Forbidden packaged path in app\.asar\.unpacked/);
  });

  it.each(["@anthropic-ai/claude-agent-sdk-darwin-arm64", "@anthropic-ai/sdk"])("rejects %s inside and outside ASAR", async (name) => {
    const path = `node_modules/wrapper/node_modules/${name}/package.json`;
    const { app, resourcesPath } = await fixture({ asarFiles: { [path]: "{}" } });
    const unpackedRoot = join(resourcesPath, "app.asar.unpacked");
    const asarHeaderPaths = asar.listPackage(join(resourcesPath, "app.asar"));
    assert.throws(() => assertNoForbiddenPackagedFiles({ asarHeaderPaths, unpackedRoot }),
      /Forbidden packaged path in app\.asar header/);
    await put(unpackedRoot, path, "{}");
    assert.throws(() => assertNoForbiddenPackagedFiles({ asarHeaderPaths: [], unpackedRoot }),
      /Forbidden packaged path in app\.asar\.unpacked/);
    const { findings } = await audit.auditApp(app);
    assert.ok(findings.has(`"app.asar:${path}": forbidden packaged Anthropic SDK`));
    assert.ok(findings.has(`"Resources/app.asar.unpacked/${path}": forbidden packaged Anthropic SDK`));
  });

  it("allows the JS @anthropic-ai/claude-agent-sdk wrapper while blocking platform binary subpackages", async () => {
    const path = "node_modules/@anthropic-ai/claude-agent-sdk/package.json";
    const { resourcesPath } = await fixture({ asarFiles: { [path]: "{}" } });
    assert.doesNotThrow(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: asar.listPackage(join(resourcesPath, "app.asar")),
      unpackedRoot: join(resourcesPath, "app.asar.unpacked"),
    }));
  });

  it("allows the published remote artifacts", async () => {
    const { resourcesPath } = await fixture({
      asarFiles: { "out/remote-daemon/manifest.json": "{}" },
    });
    assert.doesNotThrow(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: asar.listPackage(join(resourcesPath, "app.asar")),
      unpackedRoot: join(resourcesPath, "app.asar.unpacked"),
    }));
  });

  it.each(["linux", "win32"])("checks the ASAR header in the %s after-pack hook", async (platform) => {
    const { app } = await unpackedAppFixture({
      "THIRD_PARTY_NOTICES.md": "# Third-Party Notices",
      "out/nested/out/.remote-daemon-publish-test/manifest.json": "{}",
    });
    await assert.rejects(afterPack({ electronPlatformName: platform, appOutDir: app }), /Forbidden packaged path in app\.asar header/);
  });
});

describe("WP-02 renderer dependency gate", () => {
  const { assertNoForbiddenPackagedFiles, escapeRegExp } = afterPack;

  it("treats regex metacharacters in package names literally", () => {
    const name = "@scope/addon.fit";
    const pattern = new RegExp(`^${escapeRegExp(name)}$`);
    assert.match(name, pattern);
    assert.doesNotMatch("@scope/addon-fit", pattern);
  });

  it.each([
    "@xterm/addon-fit",
    "@xterm/addon-image",
    "@xterm/addon-ligatures",
    "@xterm/addon-search",
    "@xterm/addon-web-links",
    "@xterm/addon-webgl",
    "livekit-client",
    "mermaid",
    "monaco-editor",
    "react",
    "react-dom",
    "react-markdown",
    "remark-gfm",
  ])("rejects %s in the ASAR header and physical unpacked tree", async (name) => {
    const path = `node_modules/${name}/package.json`;
    const { resourcesPath } = await fixture({ asarFiles: { [path]: "{}" } });
    const unpackedRoot = join(resourcesPath, "app.asar.unpacked");
    assert.throws(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: asar.listPackage(join(resourcesPath, "app.asar")), unpackedRoot,
    }), /Forbidden packaged path in app\.asar header/);

    const windowsPath = `/NODE_MODULES/wrapper/${path.toUpperCase()}`.replaceAll("/", "\\");
    assert.throws(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: [windowsPath], unpackedRoot,
    }), /Forbidden packaged path in app\.asar header/);

    await put(unpackedRoot, `node_modules/wrapper/${path.toUpperCase()}`, "{}");
    assert.throws(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: [], unpackedRoot,
    }), /Forbidden packaged path in app\.asar\.unpacked/);
  });

  it("allows shared production modules and renderer chunks with matching names", async () => {
    const { resourcesPath } = await fixture({
      asarFiles: {
        "node_modules/livekit-server-sdk/node_modules/@livekit/protocol/package.json": "{}",
        "node_modules/@xterm/xterm/package.json": "{}",
        "out/renderer/assets/mermaid.core-abc.js": "",
      },
      resources: { "app.asar.unpacked/node_modules/react-is/package.json": "{}" },
    });
    assert.doesNotThrow(() => assertNoForbiddenPackagedFiles({
      asarHeaderPaths: asar.listPackage(join(resourcesPath, "app.asar")),
      unpackedRoot: join(resourcesPath, "app.asar.unpacked"),
    }));
  });

  it.each(["linux", "win32"])("requires the notices at the ASAR root on %s", async (platform) => {
    const name = "THIRD_PARTY_NOTICES.md";
    const { app, resourcesPath } = await unpackedAppFixture({ [`out/${name}`]: "# Third-Party Notices" });
    await put(resourcesPath, name, "# Third-Party Notices");
    await assert.rejects(afterPack({ electronPlatformName: platform, appOutDir: app }),
      /THIRD_PARTY_NOTICES\.md is missing from the app\.asar header/);
  });

  it("requires a packed notices file during macOS runtime verification", async () => {
    const { app } = await fixture({ asarFiles: { "THIRD_PARTY_NOTICES.md/README.md": "directory" } });
    await mkdir(join(app, "node_modules"));
    assert.throws(() => afterPack.verifyPackagedRuntime(app, app),
      /THIRD_PARTY_NOTICES\.md is missing from the app\.asar header/);
  });
});

describe("packaged dependency probe", () => {
  const { verifyPackagedDependencies } = afterPack;
  const resolveOnlyEntries = [
    "@modelcontextprotocol/sdk/server/mcp.js",
    "@modelcontextprotocol/sdk/server/streamableHttp.js",
    "@xterm/addon-serialize-daemon/index.js",
    "@xterm/headless-daemon/index.js",
    "builder-util-runtime/index.js",
    "electron-updater/index.js",
    "livekit-server-sdk/index.js",
    "node-pty/index.js",
    "ws/index.js",
    "zod/index.js",
  ];

  async function probeFixture() {
    const root = await mkdtemp(join(tmpdir(), "moshi-dependency-probe-test-"));
    cleanupPaths.push(root);
    // Stand in for Electron's ASAR filesystem so the child can run on bare Node in test CI.
    const asarPath = join(root, "app.asar");
    await put(asarPath, "package.json", "{}");
    await put(asarPath, "node_modules/@anthropic-ai/claude-agent-sdk/package.json", JSON.stringify({ main: "index.mjs", type: "module" }));
    await put(asarPath, "node_modules/@anthropic-ai/claude-agent-sdk/index.mjs", "export function query() {}");
    for (const entry of resolveOnlyEntries) {
      await put(asarPath, `node_modules/${entry}`, 'throw new Error("resolve-only dependency was executed");');
    }
    return { root, asarPath, appExecutable: process.execPath };
  }

  it("resolves production dependencies from an empty cwd with no inherited NODE_PATH", async () => {
    const fixture = await probeFixture();
    const previous = process.env.NODE_PATH;
    process.env.NODE_PATH = join(fixture.root, "node_modules");
    try {
      verifyPackagedDependencies(fixture, (file, args, options) => {
        assert.equal(options.env.NODE_PATH, undefined);
        assert.deepEqual(readdirSync(options.cwd), []);
        return execFileSync(file, args, options);
      });
    } finally {
      if (previous === undefined) delete process.env.NODE_PATH;
      else process.env.NODE_PATH = previous;
    }
  });

  it.each(resolveOnlyEntries)("fails when the packaged entry %s is missing", async (entry) => {
    const fixture = await probeFixture();
    await rm(join(fixture.asarPath, "node_modules", entry));
    assert.throws(() => verifyPackagedDependencies(fixture), /Cannot find module/);
  });

  it("rejects a LiveKit SDK resolved from outside the archive", async () => {
    const fixture = await probeFixture();
    const entry = "node_modules/livekit-server-sdk/index.js";
    await rm(join(fixture.asarPath, entry));
    await put(fixture.root, entry, "module.exports = {};");
    assert.throws(() => verifyPackagedDependencies(fixture), /livekit-server-sdk resolved outside app\.asar/);
  });

  it("fails the package and removes the empty cwd when the probe times out", async () => {
    const fixture = await probeFixture();
    let cwd;
    const run = (_file, _args, options) => {
      cwd = options.cwd;
      assert.equal(options.timeout, 15_000);
      assert.equal(options.killSignal, "SIGKILL");
      throw Object.assign(new Error("timed out"), { code: "ETIMEDOUT" });
    };
    assert.throws(() => verifyPackagedDependencies(fixture, run), /timed out after 15 seconds/);
    assert.equal(existsSync(cwd), false);
  });
});

describe("packaged Windows Rust daemon", () => {
  function pe(machine) {
    const bytes = Buffer.alloc(256);
    bytes.writeUInt16LE(0x5a4d);
    bytes.writeUInt32LE(64, 0x3c);
    bytes.writeUInt32LE(0x4550, 64);
    bytes.writeUInt16LE(machine, 68);
    bytes.writeUInt16LE(1, 70);
    bytes.writeUInt16LE(112, 84);
    bytes.writeUInt16LE(2, 86);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.writeUInt16LE(3, 88 + 68);
    return bytes;
  }

  async function setup(bytes, arch = "x64") {
    const project = await mkdtemp(join(tmpdir(), "moshi-windows-package-"));
    cleanupPaths.push(project);
    if (bytes) await put(project, `build/runtime/bin/win-${arch}/moshi-daemon.exe`, bytes);
    return { project, app: join(project, "win-unpacked") };
  }

  it.each([["x64", 0x8664], ["arm64", 0xaa64]])("stages a valid %s PE and probes its version on Windows", async (arch, machine) => {
    const data = pe(machine);
    const { project, app } = await setup(data, arch);
    const run = vi.fn(() => "0.1.0-rc.1+ci\r\n");
    const bundled = afterPack.prepareWindowsRustDaemon(app, project, arch, run, "win32");
    assert.equal(bundled, join(app, "resources", "bin", "moshi-daemon.exe"));
    assert.deepEqual(await readFile(bundled), data);
    assert.deepEqual(run.mock.calls[0].slice(0, 2), [bundled, ["version"]]);
    assert.throws(() => afterPack.prepareWindowsRustDaemon(app, project, arch, () => "0.01.0", "win32"), /semantic version/);
  });

  it("selects the target stage even when both Windows architectures have been built", async () => {
    const arm64 = pe(0xaa64);
    const x64 = pe(0x8664);
    const { project, app } = await setup(x64);
    await put(project, "build/runtime/bin/win-arm64/moshi-daemon.exe", arm64);
    for (const [arch, bytes] of [["arm64", arm64], ["x64", x64]]) {
      const bundled = afterPack.prepareWindowsRustDaemon(`${app}-${arch}`, project, arch, undefined, "darwin");
      assert.deepEqual(await readFile(bundled), bytes);
    }
  });

  it("requires architecture-specific staging and accepts an explicit legacy path", async () => {
    const { project, app } = await setup();
    const legacy = "build/runtime/bin/moshi-daemon.exe";
    const bytes = pe(0xaa64);
    await put(project, legacy, bytes);
    await put(app, "resources/bin/moshi-daemon.exe", bytes);
    assert.throws(() => afterPack.prepareWindowsRustDaemon(app, project, "arm64", undefined, "darwin"),
      /Run node scripts\/build-windows-rust-daemon\.mjs --arch arm64/);
    const bundled = afterPack.prepareWindowsRustDaemon(app, project, "arm64", undefined, "darwin", legacy);
    assert.deepEqual(await readFile(bundled), bytes);
  });

  it("rejects a valid PE for a different architecture", async () => {
    const { project, app } = await setup(pe(0xaa64));
    assert.throws(() => afterPack.prepareWindowsRustDaemon(app, project, "x64"), /for x64/);
  });

  it.each([0, 2, 9])("rejects PE subsystem %i", async (subsystem) => {
    const data = pe(0x8664);
    data.writeUInt16LE(subsystem, 88 + 68);
    const { project, app } = await setup(data);
    assert.throws(() => afterPack.prepareWindowsRustDaemon(app, project, "x64"), /Windows CUI subsystem/);
  });

  it("requires electron-builder to sign the staged daemon when WIN_CSC_LINK is set", async () => {
    const { project, app } = await setup(pe(0x8664));
    const bundled = afterPack.prepareWindowsRustDaemon(app, project, "x64", undefined, "darwin");
    const packager = { signIf: vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false) };
    await afterPack.signWindowsRustDaemon(bundled, packager, "");
    assert.equal(packager.signIf.mock.calls.length, 0);
    await afterPack.signWindowsRustDaemon(bundled, packager, "fixture-cert");
    assert.deepEqual(packager.signIf.mock.calls[0], [bundled]);
    await assert.rejects(afterPack.signWindowsRustDaemon(bundled, packager, "fixture-cert"), /did not sign/);
  });

  it.each([pe(0x8664).subarray(0, 75), Buffer.alloc(256, 0xff)])("rejects truncated and non-PE input", async (bytes) => {
    const { project, app } = await setup(bytes);
    assert.throws(() => afterPack.prepareWindowsRustDaemon(app, project, "x64"), /Invalid PE/);
  });
});

describe("packaged Linux Rust binaries", () => {
  function elf(machine, type = 2) {
    const bytes = Buffer.alloc(64);
    bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1], 0);
    bytes.writeUInt16LE(type, 16);
    bytes.writeUInt16LE(machine, 18);
    return bytes;
  }

  async function setup(bytes) {
    const project = await mkdtemp(join(tmpdir(), "moshi-linux-package-"));
    cleanupPaths.push(project);
    const staged = await put(project, "build/runtime/bin/moshi-daemon", bytes);
    await chmod(staged, 0o755);
    return { project, app: join(project, "linux-unpacked") };
  }

  it.each([["x64", 0x3e], ["arm64", 0xb7]])("stages a valid Linux ELF64 %s Rust binary", async (arch, machine) => {
    const data = elf(machine);
    const { project, app } = await setup(data);
    const binaries = afterPack.prepareLinuxRustBinaries(app, project, arch);
    const bundled = join(app, "resources", "bin", "moshi-daemon");
    assert.deepEqual(binaries, [bundled]);
    assert.deepEqual(await readFile(bundled), data);
    assert.equal((await stat(bundled)).mode & 0o7777, 0o755);
    assert.equal(afterPack.verifyLinuxRustBinary(bundled, arch), bundled);
  });

  it.each([["x64", 0xb7], ["arm64", 0x3e]])("rejects a Linux ELF for the wrong %s architecture", async (arch, machine) => {
    const { project, app } = await setup(elf(machine));
    assert.throws(() => afterPack.prepareLinuxRustBinaries(app, project, arch), /Linux ELF64 executable/);
    assert.equal(existsSync(join(app, "resources", "bin", "moshi-daemon")), false);
  });

  it("rejects a host-format binary instead of copying it into a Linux package", async () => {
    const { project, app } = await setup(Buffer.from("\xcf\xfa\xed\xfe host macOS binary", "latin1"));
    assert.throws(() => afterPack.prepareLinuxRustBinaries(app, project, "x64"), /Linux ELF64 executable/);
  });
});

describe("Windows Rust binary developer paths", () => {
  it.each([
    Buffer.from("/Users/dev/moshi/main.rs"),
    Buffer.from("/home/runner/moshi/main.rs"),
    Buffer.from("c:\\uSeRs\\dev\\main.rs"),
    Buffer.from("D:/Users/dev/main.rs", "utf16le"),
    Buffer.concat([Buffer.from([0xff]), Buffer.from("C:\\Users\\dev\\main.rs", "utf16le")]),
  ])("rejects a host path in staged executable bytes", (bytes) => {
    assert.throws(() => assertNoDeveloperPaths(bytes), /Developer home path/);
  });

  it("accepts remapped paths", () => {
    assert.doesNotThrow(() => assertNoDeveloperPaths(Buffer.from("/moshi-source/src/main.rs\0/build-home/.cargo")));
  });
});
