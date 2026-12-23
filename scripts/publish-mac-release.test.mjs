import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const assets = [
  "ELO-1.2.3-arm64.dmg",
  "ELO-1.2.3-arm64.zip",
  "ELO-1.2.3-arm64.dmg.blockmap",
  "ELO-1.2.3-arm64.zip.blockmap",
  "latest-mac.yml",
];
const allAssets = [...assets, "SHA256SUMS.txt"];
const versionNotes = "docs/releases/v1.2.3.md";
let root;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "moshi-publish-test-"));
  for (const dir of ["bin", "scripts", "docs/releases", "release/mac-arm64/ELO.app"]) {
    mkdirSync(join(root, dir), { recursive: true });
  }
  for (const script of ["publish-mac-release.sh", "check-commit-msg.mjs"]) {
    copyFileSync(new URL(script, import.meta.url), join(root, "scripts", script));
  }
  writeFileSync(join(root, "package.json"), JSON.stringify({ build: { publish: { owner: "example", repo: "moshi" } } }));
  writeFileSync(join(root, versionNotes), "# Version 1.2.3\n\n- Fix the updater.\n");
  for (const asset of assets) writeFileSync(join(root, "release", asset), `fixture: ${asset}\n`);
  for (const command of ["codesign", "xcrun", "spctl"]) {
    writeFileSync(join(root, "bin", command), `#!/bin/sh
printf '%s\\n' '${command}' >> "$STUB_VERIFY_LOG"
if [ "$STUB_VERIFY_FAILURE" = '${command}' ]; then exit 1; fi
`, { mode: 0o755 });
  }
  writeFileSync(join(root, "scripts/audit-package.cjs"), `
require("node:fs").appendFileSync(process.env.STUB_VERIFY_LOG, "audit-package\\n");
if (process.env.STUB_VERIFY_FAILURE === "audit-package") process.exitCode = 1;
`);
  writeFileSync(join(root, "bin/git"), "#!/bin/sh\nprintf '%s\\n' fixture-commit\n", { mode: 0o755 });
  writeFileSync(join(root, "bin/gh"), `#!/bin/bash
case "$*" in
  "api --paginate "*) printf '%s' "$STUB_RELEASES" ;;
  "api "*/git/matching-refs/*) printf '%s' "$STUB_TAG" ;;
  "release view "*) printf '%s' "$STUB_UPLOADED" ;;
  "release upload "*) printf '%s\\n' "$*" >> "$STUB_LOG"; exit "$STUB_UPLOAD_STATUS" ;;
  "release create "*|"release edit "*)
    printf '%s\\n' "$*" >> "$STUB_LOG"
    while [[ "$#" -gt 0 && "$1" != --notes-file ]]; do shift; done
    [[ "$#" -eq 2 && -s "$2" ]]
    ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function publish(env = {}, args = []) {
  const log = join(root, "calls");
  const verifyLog = join(root, "verify");
  const result = spawnSync("bash", ["scripts/publish-mac-release.sh", ...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${join(root, "bin")}:${process.env.PATH}`,
      RELEASE_TAG: "v1.2.3",
      RELEASE_TYPE: "release",
      MOSHI_RELEASE_OWNER: "",
      MOSHI_RELEASE_REPO: "",
      STUB_TAG: "commit\tfixture-commit",
      STUB_RELEASES: "",
      STUB_UPLOADED: allAssets.join("\n"),
      STUB_UPLOAD_STATUS: "0",
      STUB_LOG: log,
      STUB_VERIFY_LOG: verifyLog,
      STUB_VERIFY_FAILURE: "",
      ...env,
    },
  });
  const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  const verification = existsSync(verifyLog) ? readFileSync(verifyLog, "utf8").trim().split("\n") : [];
  return { ...result, calls, verification };
}

// Each case launches bash and newly created tool stubs. Parallel macOS runs can
// spend more than five seconds starting them before the assertions execute.
describe("macOS release publishing", process.platform === "darwin" ? { timeout: 15_000 } : {}, () => {
  it.each([
    ["release", "--draft=false --prerelease=false"],
    ["prerelease", "--draft=false --prerelease=true"],
    ["draft", "--draft=true --prerelease=false"],
  ])("creates one %s with all updater assets", (type, flags) => {
    const result = publish({ RELEASE_TYPE: type });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toContain(`release create v1.2.3 ${allAssets.map((asset) => `release/${asset}`).join(" ")}`);
    expect(result.calls[0]).toContain(flags);
    expect(result.calls[0]).toContain(`--notes-file ${versionNotes}`);
    expect(result.verification).toEqual(["codesign", "xcrun", "spctl", "audit-package"]);
  });

  it("uploads to an existing draft before making it visible", () => {
    const result = publish({ STUB_RELEASES: "true\tfalse" });
    expect(result.status).toBe(0);
    expect(result.calls.map((call) => call.split(" ").slice(0, 2).join(" "))).toEqual(["release upload", "release edit"]);
    expect(result.calls[0]).toContain("release/SHA256SUMS.txt");
    expect(result.calls[1]).toContain("--draft=false");
    expect(result.calls[1]).toContain(`--notes-file ${versionNotes}`);
  });

  it("leaves the draft unpublished if an upload fails", () => {
    const result = publish({ STUB_RELEASES: "true\tfalse", STUB_UPLOAD_STATUS: "1" });
    expect(result.status).toBe(1);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0]).toMatch(/^release upload /u);
  });

  it.each([
    [{ STUB_RELEASES: "true\tfalse\ntrue\tfalse" }, "Multiple releases"],
    [{ STUB_TAG: "commit\tother-commit" }, "points to other-commit"],
  ])("rejects an ambiguous or mismatched release", (env, error) => {
    const result = publish(env);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.calls).toEqual([]);
  });

  it("stops before publishing if an updater artifact is missing", () => {
    rmSync(join(root, "release", assets[2]));
    const result = publish();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(assets[2]);
    expect(result.calls).toEqual([]);
  });

  it("writes a SHA-256 digest for each asset using its downloaded filename", () => {
    expect(publish().status).toBe(0);
    const expected = assets.map((asset) => {
      const contents = readFileSync(join(root, "release", asset));
      return `${createHash("sha256").update(contents).digest("hex")}  ${asset}\n`;
    });
    expect(readFileSync(join(root, "release/SHA256SUMS.txt"), "utf8")).toBe(expected.join(""));
  });

  it.each([
    [null, "Missing release notes file"],
    ["  \n\t", "Release notes file is empty"],
    ["# Notes\n- \u4e2d\n", "Release notes must be written in English"],
  ])("rejects missing, blank, or non-English release notes before touching GitHub", (content, error) => {
    const path = join(root, versionNotes);
    if (content === null) rmSync(path);
    else writeFileSync(path, content);
    const result = publish();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(error);
    expect(result.calls).toEqual([]);
    expect(result.verification).toEqual([]);
  });

  it("accepts an explicit notes path containing spaces", () => {
    rmSync(join(root, versionNotes));
    writeFileSync(join(root, "docs/custom notes.md"), "## Custom release notes\n");
    const result = publish({}, ["docs/custom notes.md"]);
    expect(result.status).toBe(0);
    expect(result.calls[0]).toContain(`--notes-file ${realpathSync(join(root, "docs/custom notes.md"))}`);
  });

  it("checks notes before artifacts are built", () => {
    rmSync(join(root, "release"), { recursive: true });
    const result = publish({ RELEASE_TYPE: "" }, ["--check-notes"]);
    expect(result.status).toBe(0);
    expect(result.verification).toEqual([]);
    expect(result.calls).toEqual([]);
  });

  it.each(["codesign", "xcrun", "spctl", "audit-package"])("blocks upload when %s fails", (command) => {
    const result = publish({ STUB_VERIFY_FAILURE: command });
    expect(result.status).toBe(1);
    expect(result.verification.at(-1)).toBe(command);
    expect(result.calls).toEqual([]);
    expect(existsSync(join(root, "release/SHA256SUMS.txt"))).toBe(false);
  });

  it("verifies locally built artifacts without notes or GitHub access", () => {
    rmSync(join(root, versionNotes));
    const result = publish({ RELEASE_TYPE: "" }, ["--verify-artifacts"]);
    expect(result.status).toBe(0);
    expect(result.verification).toEqual(["codesign", "xcrun", "spctl", "audit-package"]);
    expect(result.calls).toEqual([]);
  });

  it("requires the checksum asset when checking an already-published release", () => {
    const result = publish({ STUB_RELEASES: "false\tfalse", STUB_UPLOADED: assets.join("\n") });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("missing SHA256SUMS.txt");
    expect(result.calls).toEqual([]);
  });
});
