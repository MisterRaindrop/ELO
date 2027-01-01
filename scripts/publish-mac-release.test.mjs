import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const assets = [
  "ELO-1.2.3-arm64.dmg",
  "ELO-1.2.3-arm64.zip",
  "ELO-1.2.3-arm64.dmg.blockmap",
  "ELO-1.2.3-arm64.zip.blockmap",
  "latest-mac.yml",
];
const allAssets = [...assets, "SHA256SUMS.txt"];
const versionNotes = "docs/releases/v1.2.3.md";

// All stubs read their behavior and log paths from the child environment.
const tools = mkdtempSync(join(tmpdir(), "moshi-publish-tools-"));
beforeAll(() => {
  for (const command of ["codesign", "xcrun", "spctl"]) {
    writeFileSync(join(tools, command), `#!/bin/sh
printf '%s\\n' '${command}' >> "$STUB_VERIFY_LOG"
if [ "$STUB_VERIFY_FAILURE" = '${command}' ]; then exit 1; fi
`, { mode: 0o755 });
  }
  // macOS ships a native SHA-256 tool on newer systems. Avoid a Perl
  // interpreter per release and keep hashing the files passed by the script.
  if (process.platform === "darwin" && existsSync("/sbin/sha256sum")) {
    writeFileSync(join(tools, "shasum"), `#!/bin/sh
[ "$1" = -a ] && [ "$2" = 256 ] || exit 2
shift 2
exec /sbin/sha256sum "$@"
`, { mode: 0o755 });
  }
  writeFileSync(join(tools, "security"), "#!/bin/sh\necho 'Developer ID Application: fixture'\n", { mode: 0o755 });
  writeFileSync(join(tools, "caffeinate"), '#!/bin/sh\nshift\nexec "$@"\n', { mode: 0o755 });
  writeFileSync(join(tools, "npx"), `#!/bin/sh
printf '%s\\0' "$@" > "$STUB_NPX_LOG"
`, { mode: 0o755 });
  writeFileSync(join(tools, "npm"), `#!/bin/sh
case "$2" in
  build:rust-binaries) mkdir "$ELO_DARWIN_PREBUILT_DIR" ;;
  build:remote-daemon) test -d "$ELO_DARWIN_PREBUILT_DIR" ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(tools, "git"), "#!/bin/sh\nprintf '%s\\n' fixture-commit\n", { mode: 0o755 });
  writeFileSync(join(tools, "gh"), `#!/bin/bash
case "$*" in
  "api --paginate "*) printf '%s' "$STUB_RELEASES" ;;
  "api "*/git/matching-refs/*) printf '%s' "$STUB_TAG" ;;
  "release view "*) printf '%s' "$STUB_UPLOADED" ;;
  "release upload "*)
    printf '%s\\n' "$*" >> "$STUB_LOG"
    if [[ "$STUB_BARRIER" == 1 ]]; then
      # No upload can finish until all six have started.
      touch "$STUB_LOG.start.\${4##*/}"
      for i in {1..200}; do
        started=("$STUB_LOG".start.*)
        [[ "\${#started[@]}" == 6 ]] && break
        sleep 0.02
      done
      [[ "\${#started[@]}" == 6 ]] || exit 2
    fi
    [[ "$4" != "$STUB_FAIL_ASSET" ]]
    ;;
  "release create "*|"release edit "*)
    printf '%s\\n' "$*" >> "$STUB_LOG"
    while [[ "$#" -gt 0 && "$1" != --notes-file ]]; do shift; done
    [[ "$#" -eq 2 && -s "$2" ]]
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
});
afterAll(() => rmSync(tools, { recursive: true, force: true }));

function createFixture({ onTestFinished }) {
  const root = mkdtempSync(join(tmpdir(), "moshi-publish-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts/remote-daemon", "scripts/uplink", "node_modules/electron/dist", "docs/releases", "release/mac-arm64/ELO.app"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const script of ["publish-mac-release.sh", "check-commit-msg.mjs", "release-mac.sh", "oneclick-release-mac.sh"]) {
    copyFileSync(new URL(script, import.meta.url), join(root, "scripts", script));
  }
  for (const script of ["prepare-local-voice-runtime.cjs", "remote-daemon/check-remote-daemon.mjs", "uplink/check-uplink.mjs"]) {
    writeFileSync(join(root, "scripts", script), "");
  }
  writeFileSync(join(root, "scripts/uplink/build-uplink.mjs"), `
    import { statSync } from "node:fs";
    if (!statSync(process.env.ELO_DARWIN_PREBUILT_DIR).isDirectory()) process.exit(1);
  `);
  writeFileSync(join(root, "package.json"), JSON.stringify({ version: "1.2.3", build: { publish: { owner: "example", repo: "moshi" } } }));
  writeFileSync(join(root, versionNotes), "# Version 1.2.3\n\n- Fix the updater.\n");
  for (const asset of assets) writeFileSync(join(root, "release", asset), `fixture: ${asset}\n`);
  writeFileSync(join(root, "scripts/audit-package.cjs"), `
require("node:fs").appendFileSync(process.env.STUB_VERIFY_LOG, "audit-package\\n");
if (process.env.STUB_VERIFY_FAILURE === "audit-package") process.exitCode = 1;
`);
  writeFileSync(join(root, "scripts/install-macos.sh"), `
[[ ! -e "$STUB_LOG" ]] || exit 1
echo install >> "$STUB_VERIFY_LOG"
exit "$STUB_INSTALL_STATUS"
`);
  return { root, publish: (env, args) => publish(root, env, args) };
}

async function publish(root, env = {}, args = [], script = "scripts/publish-mac-release.sh") {
  const log = join(root, "calls");
  const verifyLog = join(root, "verify");
  const result = await new Promise((resolve, reject) => {
    execFile(process.platform === "darwin" ? "/bin/bash" : "bash", [script, ...args], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${tools}:${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin:${process.env.PATH}`,
        LC_ALL: "C",
        RELEASE_TAG: "v1.2.3",
        RELEASE_TYPE: "release",
        MOSHI_RELEASE_OWNER: "",
        MOSHI_RELEASE_REPO: "",
        STUB_TAG: "commit\tfixture-commit",
        STUB_RELEASES: "",
        STUB_UPLOADED: allAssets.join("\n"),
        STUB_BARRIER: "0",
        STUB_FAIL_ASSET: "",
        STUB_INSTALL_STATUS: "0",
        ELO_INSTALL_AFTER_VERIFY: "0",
        STUB_LOG: log,
        STUB_NPX_LOG: join(root, "npx-args"),
        STUB_VERIFY_LOG: verifyLog,
        STUB_VERIFY_FAILURE: "",
        ...env,
      },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ status: error?.code ?? 0, stdout, stderr });
    });
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const verification = existsSync(verifyLog) ? readFileSync(verifyLog, "utf8").trim().split("\n") : [];
  return { ...result, calls, verification };
}

// Each case launches bash and several Node processes. Parallel macOS runs can
// spend more than five seconds starting them before the assertions execute.
describe.concurrent("macOS release publishing", process.platform === "darwin" ? { timeout: 30_000 } : {}, () => {
  const uploads = allAssets.map((name) => `release upload v1.2.3 release/${name} --repo example/moshi --clobber`).sort();

  it.for(["release", "prerelease", "draft"])("creates an empty draft and uploads assets concurrently for %s", async (type, context) => {
    const { publish } = createFixture(context);
    const result = await publish({ RELEASE_TYPE: type, STUB_BARRIER: "1" });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const [create, ...rest] = result.calls;
    expect(create).toMatch(/^release create v1\.2\.3 --repo example\/moshi --draft=true /u);
    expect(create).not.toContain("release/ELO-");
    expect(create).toContain(`--prerelease=${type === "prerelease"}`);
    expect(create).toContain(`--notes-file ${versionNotes}`);
    if (type !== "draft") {
      const edit = rest.pop();
      expect(edit).toMatch(/^release edit v1\.2\.3 /u);
      expect(edit).toContain(`--draft=false --prerelease=${type === "prerelease"}`);
      expect(edit).toContain(`--notes-file ${versionNotes}`);
    }
    expect(rest.sort()).toEqual(uploads);
    expect(result.verification).toEqual(["codesign", "xcrun", "spctl", "audit-package"]);
  });

  it.for(["local", "never", "draft", "prerelease", "always"])("oneclick --install verifies once before installing in %s mode", async (mode, context) => {
    const { root } = createFixture(context);
    const direct = mode === "never";
    const script = direct ? "scripts/release-mac.sh" : "scripts/oneclick-release-mac.sh";
    const args = direct ? [mode, "--install"] : ["--skip-bump", "--keep-proxy", "--mode", mode, "--install"];
    const result = await publish(root, {
      HOME: root, GH_TOKEN: "fixture", APPLE_API_KEY: "fixture", APPLE_API_KEY_ID: "fixture", APPLE_API_ISSUER: "fixture",
    }, args, script);
    expect(result.status, result.stderr).toBe(0);
    const gates = mode === "local" ? ["codesign", "audit-package"] : ["codesign", "xcrun", "spctl", "audit-package"];
    expect(result.verification).toEqual([...gates, "install"]);
    if (mode === "local" || mode === "never") expect(result.calls).toEqual([]);
    else {
      expect(result.calls[0]).toContain("--draft=true");
      expect(result.calls.filter((call) => call.startsWith("release upload ")).sort()).toEqual(uploads);
      if (mode !== "draft") expect(result.calls.at(-1)).toContain(`--draft=false --prerelease=${mode === "prerelease"}`);
    }
  });

  it("runs release-mac never without passing an empty argument when builder overrides are absent", async (context) => {
    const { root } = createFixture(context);
    rmSync(join(root, "node_modules/electron/dist"), { recursive: true });
    const result = await publish(root, {
      HOME: root, APPLE_API_KEY: "fixture", APPLE_API_KEY_ID: "fixture", APPLE_API_ISSUER: "fixture",
      MOSHI_RELEASE_OWNER: undefined,
      MOSHI_RELEASE_REPO: undefined,
    }, ["never"], "scripts/release-mac.sh");
    expect(result.stderr).toBe("");
    expect(result.status, result.stderr).toBe(0);
    const args = readFileSync(join(root, "npx-args"), "utf8").split("\0").slice(0, -1);
    expect(args).toEqual([
      "--no-install", "electron-builder", "--mac", "dmg", "zip", "--arm64", "--publish", "never",
      "-c.forceCodeSigning=true", "-c.mac.notarize=false", "-c.publish.releaseType=draft",
    ]);
  });

  it("uploads to an existing draft before making it visible", async (context) => {
    const { publish } = createFixture(context);
    const result = await publish({ STUB_RELEASES: "true\tfalse", STUB_BARRIER: "1" });
    expect(result.status).toBe(0);
    expect(result.calls.slice(0, -1).sort()).toEqual(uploads);
    expect(result.calls.at(-1)).toContain("--draft=false");
    expect(result.calls.at(-1)).toContain(`--notes-file ${versionNotes}`);
  });

  it.for(["", "true\tfalse"])("keeps a draft unpublished if just one upload fails (%s)", async (releases, context) => {
    const { publish } = createFixture(context);
    const result = await publish({ STUB_RELEASES: releases, STUB_FAIL_ASSET: `release/${assets[1]}` });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(assets[1]);
    if (!releases) expect(result.calls.shift()).toContain("--draft=true");
    expect(result.calls.sort()).toEqual(uploads);
  });

  it("installs after all gates and before attempting publication", async (context) => {
    const { publish } = createFixture(context);
    const result = await publish({ ELO_INSTALL_AFTER_VERIFY: "1" });
    expect(result.status).toBe(0);
    expect(result.verification).toEqual(["codesign", "xcrun", "spctl", "audit-package", "install"]);
    expect(result.calls.at(-1)).toContain("--draft=false");
  });

  it("stops publication if the requested installation fails", async (context) => {
    const { publish } = createFixture(context);
    const result = await publish({ ELO_INSTALL_AFTER_VERIFY: "1", STUB_INSTALL_STATUS: "1" });
    expect(result.status).toBe(1);
    expect(result.verification.at(-1)).toBe("install");
    expect(result.calls).toEqual([]);
  });

  it("does not re-upload or edit a completed release", async (context) => {
    const { publish } = createFixture(context);
    const result = await publish({ STUB_RELEASES: "false\tfalse" });
    expect(result.status).toBe(0);
    expect(result.calls).toEqual([]);
  });

  it.for([
    [{ STUB_RELEASES: "true\tfalse\ntrue\tfalse" }, "Multiple releases"],
    [{ STUB_TAG: "commit\tother-commit" }, "points to other-commit"],
  ])("rejects an ambiguous or mismatched release", async ([env, error], context) => {
    const { publish } = createFixture(context);
    const result = await publish(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.calls).toEqual([]);
  });

  it("stops before publishing if an updater artifact is missing", async (context) => {
    const { root, publish } = createFixture(context);
    rmSync(join(root, "release", assets[2]));
    const result = await publish();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(assets[2]);
    expect(result.calls).toEqual([]);
  });

  it("writes a SHA-256 digest for each asset using its downloaded filename", async (context) => {
    const { root, publish } = createFixture(context);
    expect((await publish()).status).toBe(0);
    const expected = assets.map((asset) => {
      const contents = readFileSync(join(root, "release", asset));
      return `${createHash("sha256").update(contents).digest("hex")}  ${asset}\n`;
    });
    expect(readFileSync(join(root, "release/SHA256SUMS.txt"), "utf8")).toBe(expected.join(""));
  });

  it.for([
    [null, "Missing release notes file"],
    ["  \n\t", "Release notes file is empty"],
    ["# Notes\n- \u4e2d\n", "Release notes must be written in English"],
  ])("rejects missing, blank, or non-English release notes before touching GitHub", async ([content, error], context) => {
    const { root, publish } = createFixture(context);
    const path = join(root, versionNotes);
    if (content === null) rmSync(path);
    else writeFileSync(path, content);
    const result = await publish();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.calls).toEqual([]);
    expect(result.verification).toEqual([]);
  });

  it("accepts an explicit notes path containing spaces", async (context) => {
    const { root, publish } = createFixture(context);
    rmSync(join(root, versionNotes));
    writeFileSync(join(root, "docs/custom notes.md"), "## Custom release notes\n");
    const result = await publish({}, ["docs/custom notes.md"]);
    expect(result.status).toBe(0);
    expect(result.calls[0]).toContain(`--notes-file ${realpathSync(join(root, "docs/custom notes.md"))}`);
  });

  it("checks notes before artifacts are built", async (context) => {
    const { root, publish } = createFixture(context);
    rmSync(join(root, "release"), { recursive: true });
    const result = await publish({ RELEASE_TYPE: "" }, ["--check-notes"]);
    expect(result.status).toBe(0);
    expect(result.verification).toEqual([]);
    expect(result.calls).toEqual([]);
  });

  it.for(["codesign", "xcrun", "spctl", "audit-package"])("blocks upload when %s fails", async (command, context) => {
    const { root, publish } = createFixture(context);
    const result = await publish({ STUB_VERIFY_FAILURE: command, ELO_INSTALL_AFTER_VERIFY: "1" });
    expect(result.status).toBe(1);
    expect(result.verification.at(-1)).toBe(command);
    expect(result.calls).toEqual([]);
    expect(existsSync(join(root, "release/SHA256SUMS.txt"))).toBe(false);
  });

  it("verifies locally built artifacts without notes or GitHub access", async (context) => {
    const { root, publish } = createFixture(context);
    rmSync(join(root, versionNotes));
    const result = await publish({ RELEASE_TYPE: "" }, ["--verify-artifacts"]);
    expect(result.status).toBe(0);
    expect(result.verification).toEqual(["codesign", "xcrun", "spctl", "audit-package"]);
    expect(result.calls).toEqual([]);
  });

  it("requires the checksum asset when checking an already-published release", async (context) => {
    const { publish } = createFixture(context);
    const result = await publish({ STUB_RELEASES: "false\tfalse", STUB_UPLOADED: assets.join("\n") });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing SHA256SUMS.txt");
    expect(result.calls).toEqual([]);
  });
});
