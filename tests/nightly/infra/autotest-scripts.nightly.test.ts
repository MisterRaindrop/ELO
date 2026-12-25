// @vitest-environment jsdom

import { spawnSync } from "node:child_process";
import {
  chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync,
  rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error The standalone Node ESM scripts do not ship TypeScript declarations.
import { archiveVersionFilter, compareBundleBaselines, formatBundleReportMarkdown, measureWorkspaceBundle } from "../../../scripts/autotest/measure-bundle.mjs";
// @ts-expect-error The standalone Node ESM scripts do not ship TypeScript declarations.
import { isVersionedNodePath, renderLaunchAgentPlist, resolveStableNode } from "../../../scripts/autotest/install-local-nightly.mjs";
// @ts-expect-error The standalone Node ESM scripts do not ship TypeScript declarations.
import { renderCoverageMarkdown, summarizeCoverage } from "../../../scripts/autotest/summarize-coverage.mjs";
// @ts-expect-error The standalone Node ESM scripts do not ship TypeScript declarations.
import { loadSeverityRules } from "../../../scripts/autotest/triage.mjs";
import {
  acquireLock, buildNightlyPlan, cleanStaleTemporaries, DEFAULT_STEP_TIMEOUT_S, DEFAULT_TOTAL_TIMEOUT_S, notificationArgs,
  redactLogText, renderNightlyMarkdown, reportWarnings, runCommand, snapshotSkips, summarizeVitestJson, verifyExecutionCounts, vitestReporterArgs,
// @ts-expect-error The standalone Node ESM scripts do not ship TypeScript declarations.
} from "../../../scripts/autotest/run-local-nightly.mjs";

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const scripts = join(repositoryRoot, "scripts/autotest");
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "moshi-autotest-fixture-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function file(path: string, contents: string | number) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, typeof contents === "number" ? Buffer.alloc(contents) : contents);
  return target;
}

function run(script: string, args: string[] = [], env = process.env) {
  return spawnSync(process.execPath, [script, ...args], { cwd: root, env, encoding: "utf8" });
}

describe("coverage summary", () => {
  const rules = loadSeverityRules(join(repositoryRoot, "tests/nightly/severity.yml"));

  function coverageEntry(covered: number, total: number) {
    return {
      statements: { covered, total },
      branches: { covered, total },
      functions: { covered, total },
      lines: { covered, total },
    };
  }

  it("reports overall counts and calculates weighted coverage for each source module", () => {
    const summary = {
      total: {
        ...coverageEntry(94, 200),
        statements: { covered: 99, total: 202 },
        branches: { covered: 64, total: 150 },
        functions: { covered: 51, total: 110 },
      },
      [join(root, "src/main/service.ts")]: {
        ...coverageEntry(50, 100),
        statements: { covered: 55, total: 102 },
        branches: { covered: 20, total: 50 },
        functions: { covered: 7, total: 10 },
      },
      "./src/main/small.ts": coverageEntry(10, 10),
      "src/renderer/src/App.tsx": coverageEntry(20, 40),
      "src/daemon/server.ts": coverageEntry(3, 5),
      "Z:\\checkout\\src\\shared\\helpers.ts": coverageEntry(5, 20),
      "src/preload/index.ts": coverageEntry(2, 10),
      "src/cli/index.ts": coverageEntry(4, 15),
    };
    const report = summarizeCoverage(summary, { root, rules });
    expect(report.total).toEqual({
      statements: { covered: 99, total: 202, pct: 49 },
      branches: { covered: 64, total: 150, pct: 42.66 },
      functions: { covered: 51, total: 110, pct: 46.36 },
      lines: { covered: 94, total: 200, pct: 47 },
    });
    expect(report.modules).toMatchObject({
      "src/main": {
        statements: { covered: 65, total: 112, pct: 58.03 },
        branches: { covered: 30, total: 60, pct: 50 },
        functions: { covered: 17, total: 20, pct: 85 },
        lines: { covered: 60, total: 110, pct: 54.54 },
      },
      "src/renderer/src": { lines: { covered: 20, total: 40, pct: 50 } },
      "src/daemon": { lines: { covered: 3, total: 5, pct: 60 } },
      "src/shared": { lines: { covered: 5, total: 20, pct: 25 } },
      "src/preload": { lines: { covered: 2, total: 10, pct: 20 } },
      "src/cli": { lines: { covered: 4, total: 15, pct: 26.66 } },
    });
    const markdown = renderCoverageMarkdown(report);
    expect(markdown).toContain("| Branches | 64 | 150 | 42.66% |");
    expect(markdown).toContain("| src/main | 65/112 (58.03%) | 30/60 (50.00%) | 17/20 (85.00%) | 60/110 (54.54%) |");
  });

  it("ranks up to 20 large files by line coverage and uncovered lines, with severity labels", () => {
    const report = summarizeCoverage({
      total: coverageEntry(2165, 5345),
      "src/main/small.ts": coverageEntry(0, 49),
      "src/main/executions/risk.ts": coverageEntry(0, 50),
      "src/main/schedules/nested/clock.ts": coverageEntry(0, 100),
      "src/shared/lower-rate.ts": coverageEntry(50, 999),
      "src/shared/higher-rate.ts": coverageEntry(100, 1997),
      "src/renderer/src/App.tsx": coverageEntry(5, 50),
      "src/main/server.ts": coverageEntry(10, 100),
      ...Object.fromEntries(Array.from({ length: 20 }, (_, index) => [
        `src/shared/covered-${index}.ts`, coverageEntry(100, 100),
      ])),
    }, { root, rules });
    expect(report.lowCoverage).toHaveLength(20);
    expect(report.lowCoverage.slice(0, 6)).toMatchObject([
      { file: "src/main/schedules/nested/clock.ts", severity: "P1", uncoveredLines: 100 },
      { file: "src/main/executions/risk.ts", severity: "P0", uncoveredLines: 50 },
      { file: "src/shared/lower-rate.ts", lines: { pct: 5 }, uncoveredLines: 949 },
      { file: "src/shared/higher-rate.ts", lines: { pct: 5 }, uncoveredLines: 1897 },
      { file: "src/main/server.ts", severity: null, uncoveredLines: 90 },
      { file: "src/renderer/src/App.tsx", severity: null, uncoveredLines: 45 },
    ]);
    expect(report.lowCoverage).not.toContainEqual(expect.objectContaining({ file: "src/main/small.ts" }));
    expect(renderCoverageMarkdown(report)).toContain("| src/main/executions/risk.ts | P0 | 0 | 50 | 0.00% | 50 |");
  });

  it("prints Markdown by default and writes JSON to the requested output file", () => {
    const summary = {
      total: coverageEntry(5, 50),
      "src/main/executions/risk.ts": coverageEntry(5, 50),
    };
    file("coverage/coverage-summary.json", JSON.stringify(summary));
    const customInput = file("input/coverage-summary.json", JSON.stringify(summary));
    const cli = join(scripts, "summarize-coverage.mjs");
    const markdown = run(cli);
    expect(markdown.status, markdown.stderr).toBe(0);
    const expected = summarizeCoverage(summary, { root, rules });
    expect(markdown.stdout).toBe(renderCoverageMarkdown(expected));

    const json = run(cli, ["--input", customInput, "--json", "--out", "results/report.json"]);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stdout).toBe("");
    expect(JSON.parse(readFileSync(join(root, "results/report.json"), "utf8"))).toEqual(expected);
  });
});

describe("bundle measurement", () => {
  const app = "release/mac-arm64/Moshi Hub.app";
  const resources = `${app}/Contents/Resources`;

  function createBundle() {
    file("package.json", JSON.stringify({
      name: "moshi-hub",
      version: "1.2.3",
      build: { extraResources: [
        { from: "out/remote-daemon", to: "remote-daemon" },
        { from: "build/simulator-preview", to: "simulator-preview" },
        { from: "build/runtime/uv", to: "qwen-runtime/uv" },
        { from: "build/runtime/livekit-server", to: "local-voice/livekit-server" },
        { from: "build/runtime/licenses", to: "local-voice/licenses" },
        "skills",
      ] },
    }));
    file("release/Moshi-Hub-1.2.3-arm64.dmg", 400);
    file("release/Moshi-Hub-1.2.3-arm64.zip", 500);
    file("out/main/index.js", 7);
    file("out/remote-daemon/manifest.json", 25);
    file("build/runtime/uv", 20);
    file(`${app}/Contents/Frameworks/Electron.framework/Versions/A/Electron`, 100);
    symlinkSync("Versions/A/Electron", join(root, app, "Contents/Frameworks/Electron.framework/Electron"));
    file(`${resources}/app.asar`, 200);
    file(`${resources}/app.asar.unpacked/node-pty.node`, 30);
    file(`${resources}/remote-daemon/manifest.json`, 10);
    file(`${resources}/simulator-preview/viewer`, 11);
    file(`${resources}/qwen-runtime/uv`, 20);
    file(`${resources}/local-voice/livekit-server`, 14);
    file(`${resources}/local-voice/licenses/notice.txt`, 3);
    file(`${resources}/skills/example/SKILL.md`, 4);
    file("node_modules/@scope/big/index.js", 80);
    file("node_modules/small/index.js", 5);
    file("node_modules/.bin/internal", 100);
    for (let index = 0; index < 15; index++) file(`node_modules/pkg-${index}/index.js`, 10 + index);
  }

  it("counts archives, app parts, resource groups and scoped packages without following symlinks", () => {
    createBundle();
    const report = measureWorkspaceBundle(root);
    expect(report.project.version).toBe("1.2.3");
    expect(report.workspace).toMatchObject({
      release: { present: true, bytes: 1292 },
      out: { present: true, bytes: 32 },
      remoteDaemon: { present: true, bytes: 25, mb: 0.000025 },
      runtime: { present: true, bytes: 20 },
      nodeModules: { present: true, bytes: 440 },
    });
    expect(report.archiveTotals).toMatchObject({ dmg: { bytes: 400 }, zip: { bytes: 500 } });
    expect(report.archives.dmg).toEqual([{ path: "release/Moshi-Hub-1.2.3-arm64.dmg", present: true, bytes: 400, mb: 0.0004 }]);
    expect(report.apps).toMatchObject([{
      path: app, present: true, bytes: 392,
      frameworks: { bytes: 100 },
      asar: { bytes: 200 },
      asarUnpacked: { bytes: 30 },
      resourceGroups: [{ path: `${resources}/qwen-runtime`, bytes: 20 }, { path: `${resources}/local-voice`, bytes: 17 }],
      extraResources: [
        { to: "remote-daemon", bytes: 10 }, { to: "simulator-preview", bytes: 11 },
        { to: "qwen-runtime/uv", bytes: 20 }, { to: "local-voice/livekit-server", bytes: 14 },
        { to: "local-voice/licenses", bytes: 3 }, { to: "skills", bytes: 4 },
      ],
    }]);
    expect(report.dependencies).toHaveLength(15);
    expect(report.dependencies.slice(0, 2)).toMatchObject([
      { name: "@scope/big", bytes: 80 }, { name: "pkg-14", bytes: 24 },
    ]);
    const markdown = formatBundleReportMarkdown(report);
    for (const heading of ["Workspace and release archives", "Moshi Hub.app", "Top 15 installed dependency packages"]) {
      expect(markdown).toContain(heading);
    }
    expect(markdown).toContain(`| ${resources}/app.asar | Yes | 200 | 0.000 |`);
  });

  it("reports unbuilt artifacts and missing dependencies", () => {
    const report = measureWorkspaceBundle(root);
    const missing = { present: false, bytes: 0, mb: 0 };
    expect(report.workspace).toMatchObject({
      release: missing, out: missing, remoteDaemon: missing, runtime: missing, nodeModules: missing,
    });
    expect(report.archiveTotals).toMatchObject({ dmg: missing, zip: missing });
    expect(report.apps).toMatchObject([{ ...missing, frameworks: missing, asar: missing, asarUnpacked: missing }]);
    expect(report.dependencies).toEqual([]);
    expect(formatBundleReportMarkdown(report)).toContain("| release | No | — | — |");
  });

  it("reports byte, MB and percent deltas and optionally fails the CLI on growth", () => {
    createBundle();
    const baseline = measureWorkspaceBundle(root);
    file(`${resources}/app.asar`, 2_000_200);
    const current = measureWorkspaceBundle(root);
    const comparison = compareBundleBaselines(current, baseline, { maxIncreaseMB: 1 });
    expect(comparison.warnings).toEqual(expect.arrayContaining([
      expect.objectContaining({
        path: `${resources}/app.asar`, deltaBytes: 2_000_000, deltaMB: 2, deltaPercent: 1_000_000, overLimit: true,
      }),
    ]));
    expect(compareBundleBaselines(current, baseline, { maxIncreaseMB: 2 }).warnings).toEqual([]);
    expect(formatBundleReportMarkdown(current, comparison)).toContain("Growth limit exceeded");

    const baselinePath = file("baseline.json", JSON.stringify({ bundleMetrics: baseline }));
    const cli = join(scripts, "measure-bundle.mjs");
    const args = ["--json", "--baseline", baselinePath, "--max-increase-mb", "1"];
    const warn = run(cli, args);
    expect(warn.status).toBe(0);
    expect(warn.stderr).toContain("Bundle growth warning");
    expect(JSON.parse(warn.stdout).comparison).toEqual(comparison);
    expect(run(cli, [...args, "--fail-on-increase"]).status).toBe(1);
    expect(run(cli, [...args, "--growth-exit-code", "7"]).status).toBe(7);
  });

  it("counts only the package version's archives and lists older ones apart", () => {
    file("package.json", JSON.stringify({ name: "moshi-hub", version: "1.2.3" }));
    file("release/Moshi-Hub-1.2.3-arm64.dmg", 400);
    file("release/Moshi-Hub-1.2.3-arm64.zip", 500);
    file("release/Moshi-Hub-1.2.2-arm64.dmg", 4_000);
    file("release/Moshi-Hub-1.2.30-arm64.zip", 5_000);
    file("release/Moshi-Hub-11.2.3-arm64.dmg", 6_000);
    file("release/Moshi-Hub-1.2.3-preview.1-arm64.dmg", 7_000);
    const report = measureWorkspaceBundle(root);
    expect(report.archiveVersion).toBe("1.2.3");
    expect(report.archiveTotals).toMatchObject({ dmg: { bytes: 400 }, zip: { bytes: 500 } });
    expect(report.otherVersionArchives.sort()).toEqual([
      "release/Moshi-Hub-1.2.2-arm64.dmg", "release/Moshi-Hub-1.2.3-preview.1-arm64.dmg", "release/Moshi-Hub-1.2.30-arm64.zip", "release/Moshi-Hub-11.2.3-arm64.dmg",
    ]);
    expect(formatBundleReportMarkdown(report)).toContain("Archives are those of version 1.2.3; 4 archive(s) of other versions");

    const matches = archiveVersionFilter("0.12.4");
    expect(["Moshi-Hub-0.12.4-arm64.dmg", "Moshi Hub-0.12.4-arm64-mac.zip", "Moshi-Hub-0.12.4.dmg", "Moshi-Hub-v0.12.4.zip"].map(matches))
      .toEqual([true, true, true, true]);
    expect(["Moshi-Hub-0.12.40.dmg", "Moshi-Hub-10.12.4.dmg", "Moshi-Hub-0.12.4.1.dmg", "Moshi-Hub-0.12.3.dmg"].map(matches))
      .toEqual([false, false, false, false]);
    expect(matches("Moshi-Hub-0.12.4-preview.1-arm64.dmg")).toBe(false);
    expect(matches("Moshi-Hub-0.12.4+build.1-arm64.zip")).toBe(false);
    const preview = archiveVersionFilter("0.12.4-preview.1");
    expect(preview("Moshi-Hub-0.12.4-preview.1-arm64.dmg")).toBe(true);
    expect(preview("Moshi-Hub-0.12.4-preview.10-arm64.dmg")).toBe(false);
    expect(archiveVersionFilter(undefined)("anything.dmg")).toBe(true);
  });

  it("counts a hard-linked file once in every total that contains it", () => {
    file("package.json", JSON.stringify({ name: "moshi-hub", version: "1.2.3" }));
    const original = file("out/a/big.bin", 1_000);
    mkdirSync(join(root, "out/b"), { recursive: true });
    linkSync(original, join(root, "out/b/big-link.bin"));
    linkSync(original, join(root, "out/a/big-again.bin"));
    file("out/b/small.bin", 10);
    const archive = file("release/Moshi-Hub-1.2.3-arm64.dmg", 500);
    linkSync(archive, join(root, "release", "Moshi-Hub-1.2.3-x64.dmg"));
    const report = measureWorkspaceBundle(root);
    expect(report.archives.dmg).toHaveLength(2);
    expect(report.workspace.release.bytes).toBe(500);
    expect(report.archiveTotals.dmg.bytes).toBe(500);
    expect(report.workspace.out).toMatchObject({ present: true, bytes: 1_010 });
  });
});

describe("local nightly runner", () => {
  it.each(["all", "full", "code"])("skips empty regressions and activates nested tests in %s", (suite) => {
    const regression = () => buildNightlyPlan(suite, root).find((step: { id: string }) => step.id === "regressions");
    expect(regression()).toMatchObject({ status: "skipped", expectedCount: 0, executedCount: 0,
      skippedReason: expect.stringContaining("No *.test.*") });
    file("tests/nightly/regressions/README.md", "");
    file("tests/nightly/regressions/fixture.test.ts/notes.md", "");
    expect(regression()?.status).toBe("skipped");
    file("tests/nightly/regressions/sub/example.test.ts", "it('runs', () => {})");
    expect(regression()).toMatchObject({ command: "npx", args: expect.arrayContaining(["tests/nightly/regressions/"]),
      vitest: true, expectedCount: 1 });
    expect(regression()?.status).toBeUndefined();
  });

  it("fails empty, skipped, missing and under-minimum tracks while counting failed assertions as executed", () => {
    const results = verifyExecutionCounts([
      { id: "empty", status: "passed", vitest: true, tests: { passed: 0, failed: 0, skipped: 3, todo: 1 } },
      { id: "skip", status: "skipped", reason: "offline" },
      { id: "short", status: "passed", executedCount: 1 },
      { id: "mixed", status: "failed", tests: { passed: 2, failed: 1 } },
      { id: "ok", status: "passed", tests: { passed: 1, failed: 0 } },
      { id: "optional", status: "skipped", reason: "empty" },
      { id: "slow", status: "timeout", vitest: true },
    ], { skip: 1, short: 2, missing: 1, mixed: 3, ok: 1 });
    expect(results).toMatchObject([
      { status: "failed", expectedCount: 1, executedCount: 0 },
      { status: "failed", skippedReason: "offline" },
      { status: "failed", expectedCount: 2, executedCount: 1 },
      { status: "failed", executedCount: 3 },
      { status: "passed", executedCount: 1, skippedReason: null },
      { status: "skipped", expectedCount: 0, executedCount: 0 },
      { status: "timeout", executedCount: 0 },
      { id: "missing", status: "failed", executedCount: 0 },
    ]);
  });

  it("selects the ordered suites without retrying and with exact Vitest reporting", () => {
    const ids = (suite: string) => buildNightlyPlan(suite).map(({ id }: { id: string }) => id);
    expect(ids("all")).toEqual(["typecheck", "L1-specs", "L2-upgrade", "L1-infra", "L4-pipeline", "regressions", "bundle-metrics"]);
    expect(ids("full")).toEqual(["typecheck", "L1-specs", "L2-upgrade", "L1-infra", "L4-pipeline", "regressions", "L3-gui", "bundle-metrics"]);
    expect(ids("code")).toEqual(["typecheck", "L1-specs", "L1-infra", "L4-pipeline", "regressions"]);
    expect(ids("upgrade")).toEqual(["L2-upgrade"]);
    expect(ids("gui")).toEqual(["L3-gui"]);
    expect(ids("quick")).toEqual(["typecheck", "bundle-metrics"]);
    expect(JSON.stringify(buildNightlyPlan("all"))).not.toContain("--retry");
    expect(() => buildNightlyPlan("constructor")).toThrow("Unknown suite");
    expect(buildNightlyPlan("all").filter((step: { vitest?: boolean }) => step.vitest).map(({ id }: { id: string }) => id))
      .toEqual(["L1-specs", "L2-upgrade", "L1-infra", "L4-pipeline", "regressions"]);
    expect(vitestReporterArgs("/r/x.json")).toEqual(["--reporter=default", "--reporter=./scripts/autotest/nightly-json-reporter.mjs", "--outputFile=/r/x.json", "--includeTaskLocation"]);
    expect([DEFAULT_STEP_TIMEOUT_S, DEFAULT_TOTAL_TIMEOUT_S]).toEqual([300, 1_200]);
  });

  it("redacts known token formats and credential values before rendering failure output", () => {
    const output = 'sk-test-longvalue ghp_github123 Bearer private.jwt-token xyz OPENAI_API_KEY="a secret"';
    const redacted = redactLogText(output);
    expect(redacted).toContain("Bearer [REDACTED] xyz");
    expect(redacted).toContain("OPENAI_API_KEY=[REDACTED]");
    for (const secret of ["sk-test-longvalue", "ghp_github123", "private.jwt-token", "a secret"]) {
      expect(redacted).not.toContain(secret);
    }
    const markdown = renderNightlyMarkdown({
      status: "failed", suite: "all", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:02Z",
      git: { branch: "test/branch", sha: "abc123", dirty: true }, node: "v24.0.0", platform: "darwin",
      osRelease: "test", arch: "arm64", bundleMetrics: measureWorkspaceBundle(root),
      steps: [{ id: "L2-upgrade", status: "failed", durationMs: 1234, exitCode: 1, log: output }],
    });
    expect(markdown).toContain("test/branch @ abc123 (dirty: true)");
    expect(markdown).toContain("| L2-upgrade | failed | 1.23 | 1 | — | — | — | — | — |");
    expect(markdown).toContain("⚠️ Warning: Working tree has uncommitted changes");
    expect(markdown).toContain("## Bundle sizes");
    expect(markdown).toContain("## Failure logs");
    expect(markdown).toContain(redacted);
    expect(markdown).not.toContain(output);
  });

  it.each([
    ["camel-case refresh token", '{"refreshToken": "rt-value-123"}', "rt-value-123"],
    ["camel-case auth token", "authToken=at-value-123", "at-value-123"],
    ["camel-case client secret", "clientSecret: cs-value-123", "cs-value-123"],
    ["camel-case database password", "dbPassword='db value 123'", "db value 123"],
    ["AWS access key id", `aws id ${["AKIA", "IOSFODNN7EXAMPLE"].join("")} here`, ["AKIA", "IOSFODNN7EXAMPLE"].join("")],
    ["Slack token", `slack ${["xoxb", "123456789012", "abcdefABCDEF"].join("-")} here`, ["xoxb", "123456789012", "abcdefABCDEF"].join("-")],
    ["JWT", "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl here", "eyJhbGciOiJIUzI1NiJ9"],
    ["PEM private key", `${["-----BEGIN", "RSA PRIVATE KEY-----"].join(" ")}\nMIIEowIBAAKCAQEA\nabc\n${["-----END", "RSA PRIVATE KEY-----"].join(" ")}`, "MIIEowIBAAKCAQEA"],
    ["truncated PEM private key", `${["-----BEGIN", "PRIVATE KEY-----"].join(" ")}\nMIIEvQIBADANBgkq`, "MIIEvQIBADANBgkq"],
    ["URL credentials", "clone https://deploy:s3cr3t-pass@git.example.com/repo.git", "s3cr3t-pass"],
    ["Basic authorization header", "Authorization: Basic dXNlcjpwYXNzd29yZA==", "dXNlcjpwYXNzd29yZA=="],
    ["Digest authorization response", 'Authorization: Digest username="fixture", nonce="nonce", response="digest-value"', "digest-value"],
    ["token flag with a space", "tool --token tok-value-123 --verbose", "tok-value-123"],
    ["api-key flag with equals", "tool --api-key=ak-value-123", "ak-value-123"],
    ["JSON-escaped token", '{\\"token\\":\\"esc-value-123\\"}', "esc-value-123"],
  ])("redacts a %s", (_kind, text, secret) => {
    const redacted = redactLogText(text);
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).not.toContain(secret);
  });

  it("keeps ordinary log text readable", () => {
    for (const text of ["✓ tests/nightly/infra/autotest-scripts.nightly.test.ts (35 tests) 812ms", "git@github.com:org/repo.git", "src/main/token.ts:12:5"]) {
      expect(redactLogText(text)).toBe(text);
    }
    expect(redactLogText("clone https://deploy:pw@host/x")).toBe("clone https://deploy:[REDACTED]@host/x");
  });

  it("redacts text with thousands of word boundaries within 20 ms", () => {
    const input = "word.".repeat(8_000) + " harmless";
    const samples = Array.from({ length: 3 }, () => {
      const started = performance.now();
      const output = redactLogText(input);
      const elapsed = performance.now() - started;
      expect(output).toBe(input);
      return elapsed;
    });
    expect(Math.min(...samples)).toBeLessThan(20);
  });

  it("skips build output and reports only at the top level of the snapshot", () => {
    expect(["out/main/index.js", "release/x.dmg", "reports/nightly/latest.md", "node_modules/a/b.js", "src/.git/x", ".env", "a/.env.local"]
      .map(snapshotSkips)).toEqual([true, true, true, true, true, true, true]);
    expect(["src/out/x.ts", "docs/release/notes.md", "tests/reports/fixture.json", "src/environment.ts"].map(snapshotSkips))
      .toEqual([false, false, false, false]);
  });

  it("reads exact counts and expected failures from a real Vitest JSON report", () => {
    const project = join(root, "vitest-fixture");
    mkdirSync(project);
    symlinkSync(join(repositoryRoot, "node_modules"), join(project, "node_modules"));
    writeFileSync(join(project, "sample.test.mjs"), [
      'import { describe, expect, it, test } from "vitest";',
      'describe("fixture", () => {',
      '  it("passes with api_key=vitest-only-credential", () => expect(1).toBe(1));',
      '  it.skip("is skipped", () => {});',
      '  it.todo("is todo");',
      '  it.fails("is a known bug", () => expect(1).toBe(2));',
      '  test.skipIf(true)("is skipped by platform", () => {});',
      '  it.each([1, 2])("passes %i", (value) => expect(value).toBeGreaterThan(0));',
      "});",
    ].join("\n"));
    const output = join(project, "report.json");
    const vitest = spawnSync(process.execPath, [join(repositoryRoot, "node_modules/vitest/vitest.mjs"), "run", "--root", project,
      "--configLoader", "runner", ...vitestReporterArgs(output, join(scripts, "nightly-json-reporter.mjs"))], { cwd: project, encoding: "utf8", env: { ...process.env, CI: "true" } });
    expect(vitest.status, vitest.stderr + vitest.stdout).toBe(0);
    const json = readFileSync(output, "utf8");
    expect(json).toContain("api_key=[REDACTED]");
    expect(json).not.toContain("vitest-only-credential");
    const summary = summarizeVitestJson(JSON.parse(json));
    expect(summary).toMatchObject({ total: 7, passed: 4, failed: 0, skipped: 2, todo: 1, expectedFail: 1 });
    expect(summary.expectedFailTests).toEqual(["fixture is a known bug"]);
    expect(summary.skippedTests.sort()).toEqual(["fixture is skipped", "fixture is skipped by platform"]);

    const warnings = reportWarnings({ git: { dirty: false }, steps: [
      { id: "L1-specs", status: "passed", tests: summary },
      { id: "bundle-metrics", status: "skipped", reason: "No build artifacts" },
    ] });
    expect(warnings).toEqual([
      expect.stringMatching(/^Step L1-specs skipped 2 test\(s\)/u),
      expect.stringMatching(/^Step L1-specs has 1 expected failure\(s\) \(it\.fails\)/u),
      "Step L1-specs has 1 todo test(s).",
      "Step bundle-metrics was skipped: No build artifacts",
    ]);
  });

  it("kills the whole process group of a step that runs past its timeout", async () => {
    const pidFile = join(root, "grandchild.pid");
    const started = performance.now();
    const result = await runCommand(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log("started");
      setInterval(() => {}, 1000);
    `], { cwd: root, env: process.env, timeoutMs: 1_000, killGraceMs: 500 });
    expect(result.timedOut).toBe(true);
    expect(result.output).toContain("started");
    expect(performance.now() - started).toBeLessThan(8_000);
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(grandchild, 0);
        return true;
      } catch {
        return false;
      }
    };
    await expect.poll(alive, { timeout: 3_000 }).toBe(false);
  });

  it("keeps a live lock regardless of age and only releases its own token", () => {
    const dir = join(root, "reports");
    const first = acquireLock(dir);
    expect(first.held).toBeUndefined();
    const path = join(dir, ".lock");
    const [token] = readdirSync(path);
    const ownerFile = join(path, token);
    const owner = JSON.parse(readFileSync(ownerFile, "utf8"));
    expect(owner).toMatchObject({ pid: process.pid, token });
    writeFileSync(ownerFile, JSON.stringify({ ...owner, startedAt: "2000-01-01T00:00:00Z" }));
    expect(acquireLock(dir).held).toMatchObject({ pid: process.pid, token });
    first.release();
    expect(existsSync(path)).toBe(false);
    const second = acquireLock(dir);
    expect(second.held).toBeUndefined();
    first.release();
    const [next] = readdirSync(path);
    expect(next).not.toBe(token);
    expect(acquireLock(dir).held).toMatchObject({ pid: process.pid, token: next });
    second.release();
  });

  it("lets exactly one contender take a dead owner's directory lock", async () => {
    const dir = join(root, "reports");
    const runner = pathToFileURL(join(scripts, "run-local-nightly.mjs")).href;
    const acquire = `import { acquireLock } from ${JSON.stringify(runner)};`;
    const dead = spawnSync(process.execPath, ["--input-type=module", "-e",
      `${acquire} if (acquireLock(${JSON.stringify(dir)}).held) process.exit(2);`], { encoding: "utf8" });
    expect(dead.status, dead.stderr).toBe(0);
    const go = join(root, "go");
    const release = join(root, "release-lock");
    const count = 6;
    const contenders = Array.from({ length: count }, (_, i) => runCommand(process.execPath, ["--input-type=module", "-e", `
      ${acquire}
      import { existsSync, renameSync, writeFileSync } from "node:fs";
      import { setTimeout } from "node:timers/promises";
      while (!existsSync(${JSON.stringify(go)})) await setTimeout(5);
      const lock = acquireLock(${JSON.stringify(dir)});
      const result = ${JSON.stringify(join(root, `result-${i}`))};
      writeFileSync(result + ".tmp", lock.held ? "held" : "acquired");
      renameSync(result + ".tmp", result);
      if (!lock.held) {
        while (!existsSync(${JSON.stringify(release)})) await setTimeout(5);
        lock.release();
      }
    `], { cwd: root, env: process.env, timeoutMs: 10_000 }));
    try {
      writeFileSync(go, "");
      const results = () => readdirSync(root).filter((name) => /^result-\d+$/u.test(name));
      await expect.poll(() => results().length, { timeout: 5_000 }).toBe(count);
      expect(results().map((name) => readFileSync(join(root, name), "utf8")).filter((result) => result === "acquired")).toHaveLength(1);
      expect(acquireLock(dir).held).toBeDefined();
    } finally {
      writeFileSync(release, "");
      expect((await Promise.all(contenders)).map(({ code }: { code: number | null }) => code)).toEqual(Array(count).fill(0));
    }
    expect(existsSync(join(dir, ".lock"))).toBe(false);
  });

  it("removes only nightly snapshots older than six hours", () => {
    const dir = join(root, "temporaries");
    for (const name of ["moshihub-nightly-old", "moshihub-nightly-new", "other-old"]) mkdirSync(join(dir, name), { recursive: true });
    const old = new Date(Date.now() - 7 * 60 * 60 * 1_000);
    utimesSync(join(dir, "moshihub-nightly-old"), old, old);
    utimesSync(join(dir, "other-old"), old, old);
    expect(cleanStaleTemporaries(dir)).toEqual([join(dir, "moshihub-nightly-old")]);
    expect(readdirSync(dir).sort()).toEqual(["moshihub-nightly-new", "other-old"]);
  });

  it("builds an escaped AppleScript notification naming the failing steps", () => {
    const args = notificationArgs({ status: "failed", steps: [
      { id: "typecheck", status: "failed" }, { id: "L1-specs", status: "timeout" }, { id: "bundle-metrics", status: "passed" },
    ] }, '/tmp/rep"ort.md');
    expect(args[0]).toBe("-e");
    expect(args[1]).toBe('display notification "typecheck failed, L1-specs timeout — /tmp/rep\\"ort.md" with title "Moshi Hub nightly" subtitle "Status: failed"');
  });

  function nightlyFixture(fixtureScript: string) {
    const runner = file("scripts/autotest/run-local-nightly.mjs", "");
    for (const name of ["run-local-nightly.mjs", "measure-bundle.mjs"]) {
      copyFileSync(join(scripts, name), join(dirname(runner), name));
    }
    file("package.json", JSON.stringify({ scripts: { typecheck: "node fixture.mjs" } }));
    file("fixture.mjs", fixtureScript);
    const gitEnv = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (...args: string[]) => {
      const result = spawnSync("git", args, { cwd: root, env: gitEnv, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git("init", "--quiet", "--template=");
    git("add", "package.json");
    const head = git("-c", "user.name=Autotest", "-c", "user.email=autotest@example.test",
      "commit-tree", git("write-tree"), "-m", "fixture");
    git("update-ref", "HEAD", head);
    const isolatedParent = join(root, "tmp");
    mkdirSync(isolatedParent);
    return { runner, gitEnv, isolatedParent, reports: join(root, "results") };
  }

  it("fails the nightly report when Vitest exits zero but every regression was skipped", () => {
    const { runner, gitEnv, isolatedParent, reports } = nightlyFixture("process.exit(0)");
    file("tests/nightly/regressions/example.test.ts", "");
    const npx = file("bin/npx", `#!/usr/bin/env node
      const path = process.argv.find(arg => arg.startsWith("--outputFile=")).slice("--outputFile=".length);
      const status = process.argv.includes("tests/nightly/regressions/") ? "skipped" : "passed";
      const testResults = [{ assertionResults: [{ title: "case", status }] }];
      require("node:fs").writeFileSync(path, JSON.stringify({ testResults }));
    `);
    chmodSync(npx, 0o755);
    // The runner prepends Node's own bin directory to PATH, so bind the fixture explicitly.
    writeFileSync(runner, readFileSync(runner, "utf8").replaceAll('command: "npx"', `command: ${JSON.stringify(npx)}`));
    const result = run(runner, ["--suite", "code", "--out-dir", "results"], {
      ...gitEnv, TMPDIR: isolatedParent,
    });
    expect(result.status, result.stderr).toBe(1);
    const report = JSON.parse(readFileSync(join(reports, "latest.json"), "utf8"));
    expect(report.status).toBe("failed");
    expect(report.steps).toMatchObject([
      { id: "typecheck", status: "passed" },
      { id: "L1-specs", status: "passed", executedCount: 1 },
      { id: "L1-infra", status: "passed", executedCount: 1 },
      { id: "L4-pipeline", status: "passed", executedCount: 1 },
      { id: "regressions", status: "failed", exitCode: 0, expectedCount: 1, executedCount: 0,
        reason: expect.stringContaining("executed 0") },
    ]);
  });

  it("uses a writable snapshot and private host state, writes full logs and both reports and propagates failure", () => {
    const { runner, gitEnv, isolatedParent, reports } = nightlyFixture(`
      import { existsSync, mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      const { HOME, TMPDIR, TMUX_TMPDIR, TMUX, MOSHI_AUTOTEST_ISOLATED, MOSHI_ALLOW_SOCKET_SKIP, CI } = process.env;
      if (TMUX || TMUX_TMPDIR !== TMPDIR || MOSHI_AUTOTEST_ISOLATED !== "1" || MOSHI_ALLOW_SOCKET_SKIP !== "1" || CI !== "true") process.exit(2);
      mkdirSync(join(HOME, ".moshi"));
      writeFileSync(join(HOME, ".moshi", "state"), "isolated");
      writeFileSync("source-marker.txt", "temporary");
      console.log("in-progress marker present: " + existsSync(${JSON.stringify(join(root, "results", "in-progress.json"))}));
      console.log("lock present: " + existsSync(${JSON.stringify(join(root, "results", ".lock"))}));
      // Keep the excerpt on one pipe. The runner can receive stdout and stderr in either order.
      for (let line = 0; line < 400; line++) console.error("filler line " + line);
      console.error("fixture failure ghp_reportSecret refreshToken=rt-hidden");
      process.exitCode = 7;
    `);
    const staleSnapshot = join(isolatedParent, "moshihub-nightly-stale");
    mkdirSync(staleSnapshot);
    const old = new Date(Date.now() - 7 * 60 * 60 * 1_000);
    utimesSync(staleSnapshot, old, old);
    const env = { ...gitEnv, TMPDIR: isolatedParent, TMUX: "/external/socket", MOSHI_ALLOW_SOCKET_SKIP: "1" };
    const args = ["--suite", "quick", "--out-dir", "results"];
    expect(run(runner, [...args, "--dry-run"], env).status).toBe(0);
    expect(existsSync(reports)).toBe(false);
    const result = run(runner, args, env);
    expect(result.status, result.stderr).toBe(1);
    const filenames = readdirSync(reports);
    const json = filenames.find((name) => /^\d{4}-\d{2}-\d{2}-\d{6}\.json$/.test(name));
    expect(json).toBeDefined();
    const stamp = json!.replace(/\.json$/, "");
    const jsonText = readFileSync(join(reports, json!), "utf8");
    const report = JSON.parse(jsonText);
    expect(report).toMatchObject({
      status: "failed",
      git: { dirty: true },
      timeouts: { stepSeconds: 300, totalSeconds: 1_200 },
      bundleMetrics: { schemaVersion: 1 },
      steps: [
        { id: "typecheck", status: "failed", exitCode: 7, logFile: join(reports, stamp, "steps", "typecheck.log") },
        { id: "bundle-metrics", status: "skipped", reason: expect.stringContaining("No build artifacts") },
      ],
    });
    expect(report.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Step bundle-metrics was skipped")]));
    expect(jsonText).toContain("fixture failure [REDACTED]");
    expect(jsonText).not.toContain("ghp_reportSecret");
    expect(jsonText).not.toContain("rt-hidden");
    const fullLog = readFileSync(join(reports, stamp, "steps", "typecheck.log"), "utf8");
    expect(fullLog).toContain("filler line 0\n");
    expect(fullLog).toContain("filler line 399");
    expect(fullLog).toContain("fixture failure [REDACTED]");
    expect(fullLog).toContain("in-progress marker present: true");
    expect(fullLog).toContain("lock present: true");
    expect(fullLog).not.toContain("ghp_reportSecret");
    expect(fullLog).not.toContain("rt-hidden");
    const latest = readFileSync(join(reports, "latest.md"), "utf8");
    expect(latest).toBe(readFileSync(join(reports, `${stamp}.md`), "utf8"));
    expect(latest).toContain("fixture failure [REDACTED]");
    expect(latest).toContain("| bundle-metrics | skipped |");
    expect(latest).toContain("⚠️ Warning: Step bundle-metrics was skipped");
    expect(latest).not.toContain("| bundle-metrics | passed |");
    expect(JSON.parse(readFileSync(join(reports, "latest.json"), "utf8"))).toEqual(report);
    expect(existsSync(join(reports, ".lock"))).toBe(false);
    expect(existsSync(join(reports, "in-progress.json"))).toBe(false);
    expect(existsSync(join(root, "source-marker.txt"))).toBe(false);
    expect(existsSync(join(root, ".moshi"))).toBe(false);
    expect(readdirSync(isolatedParent)).toEqual([]);
  });

  it("times out a hanging step, kills what it started, skips the rest past the run budget and notifies", async () => {
    const pidFile = join(root, "hung.pid");
    const { runner, gitEnv, isolatedParent, reports } = nightlyFixture(`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
      console.log("hanging now");
      setInterval(() => {}, 1000);
    `);
    const fakeBin = join(root, "fake-bin");
    const notified = join(root, "notified.txt");
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, "osascript"), `#!/bin/sh\nprintf '%s\\n' "$@" > ${JSON.stringify(notified)}\n`, { mode: 0o755 });
    const env = { ...gitEnv, PATH: `${fakeBin}:${gitEnv.PATH}`, TMPDIR: isolatedParent, MOSHI_NIGHTLY_NOTIFY: "1" };
    const started = performance.now();
    const result = run(runner, ["--suite", "quick", "--out-dir", "results", "--step-timeout", "1", "--total-timeout", "1"], env);
    expect(result.status, result.stderr).toBe(1);
    expect(performance.now() - started).toBeLessThan(20_000);
    const report = JSON.parse(readFileSync(join(reports, "latest.json"), "utf8"));
    expect(report).toMatchObject({
      status: "timeout",
      timeouts: { stepSeconds: 1, totalSeconds: 1 },
      steps: [
        { id: "typecheck", status: "timeout" },
        { id: "bundle-metrics", status: "timeout", reason: expect.stringContaining("Run timeout of 1 s reached") },
      ],
    });
    expect(readFileSync(report.steps[0].logFile, "utf8")).toContain("Timed out after 1 s; the process group was killed.");
    const hung = Number(readFileSync(pidFile, "utf8"));
    const alive = () => {
      try {
        process.kill(hung, 0);
        return true;
      } catch {
        return false;
      }
    };
    await expect.poll(alive, { timeout: 3_000 }).toBe(false);
    await expect.poll(() => existsSync(notified), { timeout: 5_000 }).toBe(true);
    expect(readFileSync(notified, "utf8")).toContain("typecheck timeout");
    expect(existsSync(join(reports, ".lock"))).toBe(false);
    expect(readdirSync(isolatedParent)).toEqual([]);
  });

  it("refuses to start while a live run holds the lock", () => {
    const { runner, gitEnv, isolatedParent, reports } = nightlyFixture("process.exit(0);");
    const lock = acquireLock(reports);
    try {
      const result = run(runner, ["--suite", "quick", "--out-dir", "results"], { ...gitEnv, TMPDIR: isolatedParent });
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("Another nightly run");
      expect(readdirSync(reports)).toEqual([".lock"]);
    } finally {
      lock.release();
    }
  });
});

describe("LaunchAgent installer", () => {
  it("renders valid plist XML with an escaped checkout path, low-priority IO and leaves the home untouched", () => {
    file("repo & preview/scripts/autotest/run-local-nightly.mjs", "");
    const repo = join(root, "repo & preview");
    const home = join(root, "home");
    mkdirSync(home);
    const script = join(scripts, "install-local-nightly.mjs");
    const env = { ...process.env, HOME: home };
    const args = ["--repo", repo, "--hour", "7", "--minute", "5", "--node", process.execPath];
    const result = run(script, args, env);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("repo &amp; preview");
    const xml = new DOMParser().parseFromString(result.stdout, "application/xml");
    expect(xml.querySelector("parsererror")).toBeNull();
    const values = new Map(Array.from(xml.querySelectorAll("key"), (key) => [
      key.textContent, key.nextElementSibling?.textContent?.trim(),
    ]));
    const tags = new Map(Array.from(xml.querySelectorAll("key"), (key) => [key.textContent, key.nextElementSibling?.tagName]));
    expect(xml.documentElement.tagName).toBe("plist");
    expect(values.get("Label")).toBe("com.moshihub.nightly-autotest");
    expect(values.get("WorkingDirectory")).toBe(repo);
    expect(values.get("Hour")).toBe("7");
    expect(values.get("Minute")).toBe("5");
    expect(values.get("Nice")).toBe("10");
    expect(values.get("ProcessType")).toBe("Background");
    expect(tags.get("LowPriorityIO")).toBe("true");
    expect(values.has("MOSHI_NIGHTLY_NOTIFY")).toBe(false);
    expect(values.get("StandardOutPath")).toBe(join(repo, "reports/nightly/launchd.stdout.log"));
    expect(values.get("StandardErrorPath")).toBe(join(repo, "reports/nightly/launchd.stderr.log"));
    expect(Array.from(xml.querySelectorAll("array > string"), (value) => value.textContent))
      .toEqual([process.execPath, join(repo, "scripts/autotest/run-local-nightly.mjs")]);
    expect(readdirSync(home)).toEqual([]);
    expect(existsSync(join(repo, "reports"))).toBe(false);

    const outFile = join(root, "nightly.plist");
    const output = run(script, [...args, "--out", outFile], env);
    expect(output.status, output.stderr).toBe(0);
    expect(output.stdout).toBe("");
    expect(readFileSync(outFile, "utf8")).toBe(result.stdout);
    expect(readdirSync(home)).toEqual([]);
  });

  it("wraps the run in caffeinate -i and turns on notifications when asked", () => {
    const xmlText = renderLaunchAgentPlist({ repo: "/repo", node: "/opt/homebrew/bin/node", caffeinate: true, notify: true, path: "" });
    const xml = new DOMParser().parseFromString(xmlText, "application/xml");
    expect(xml.querySelector("parsererror")).toBeNull();
    expect(Array.from(xml.querySelectorAll("array > string"), (value) => value.textContent))
      .toEqual(["/usr/bin/caffeinate", "-i", "/opt/homebrew/bin/node", "/repo/scripts/autotest/run-local-nightly.mjs"]);
    expect(xmlText).toMatch(/<key>MOSHI_NIGHTLY_NOTIFY<\/key>\s*<string>1<\/string>/u);
  });

  it("prefers a stable Node link over a versioned Cellar or nvm path", () => {
    const cellar = "/opt/homebrew/Cellar/node/24.1.0/bin/node";
    const links: Record<string, string> = { "/opt/homebrew/bin/node": cellar, "/usr/local/bin/node": "/usr/local/Cellar/node/22.12.0/bin/node" };
    const realpath = (path: string) => links[path] ?? path;
    const everyCandidate = () => true;
    const versionOf = (path: string) => realpath(path).includes("/22.12.0/") ? "v22.12.0\n" : "v24.1.0\n";
    expect(resolveStableNode({ execPath: cellar, isExecutable: everyCandidate, realpath, versionOf })).toBe("/opt/homebrew/bin/node");
    expect(resolveStableNode({ execPath: "/usr/local/Cellar/node/22.12.0/bin/node", isExecutable: everyCandidate, realpath, versionOf }))
      .toBe("/usr/local/bin/node");
    expect(resolveStableNode({ execPath: "/home/u/.nvm/versions/node/v24.1.0/bin/node", isExecutable: (path: string) => path === "/usr/local/bin/node", realpath, versionOf }))
      .toBe("/usr/local/bin/node");
    expect(resolveStableNode({ execPath: "/usr/bin/node", isExecutable: everyCandidate, realpath, versionOf })).toBe("/usr/bin/node");
    expect(resolveStableNode({ execPath: cellar, isExecutable: () => false, realpath })).toBe(cellar);
    for (const version of ["v20.19.0", "v22.11.0", "unavailable"]) {
      expect(resolveStableNode({ execPath: cellar, isExecutable: everyCandidate, realpath, versionOf: () => version })).toBe(cellar);
    }
    expect([cellar, "/home/u/.nvm/versions/node/v24.1.0/bin/node", "/opt/homebrew/opt/node@22/bin/node"].map(isVersionedNodePath))
      .toEqual([true, true, true]);
    expect(["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].map(isVersionedNodePath)).toEqual([false, false, false]);
  });

  it("rejects invalid hour, minute, node and checkout options", () => {
    const script = join(scripts, "install-local-nightly.mjs");
    for (const args of [["--hour", "24"], ["--minute", "-1"], ["--minute", "1.5"], ["--repo", root], ["--node", join(root, "missing-node")]]) {
      expect(run(script, args).status).toBe(1);
    }
  });

  it.skipIf(process.platform !== "darwin")("writes into the selected home only when explicitly installing and prints a bootout-then-bootstrap reload", () => {
    file("repo/scripts/autotest/run-local-nightly.mjs", "");
    const repo = join(root, "repo");
    const home = join(root, "home");
    mkdirSync(home);
    const script = join(scripts, "install-local-nightly.mjs");
    const result = run(script, ["--repo", repo, "--install"], { ...process.env, HOME: home });
    expect(result.status, result.stderr).toBe(0);
    const plist = join(home, "Library/LaunchAgents/com.moshihub.nightly-autotest.plist");
    const bootout = result.stdout.indexOf(`launchctl bootout gui/${process.getuid!()}/com.moshihub.nightly-autotest`);
    const bootstrap = result.stdout.indexOf(`launchctl bootstrap gui/${process.getuid!()} '${plist}'`);
    expect(bootout).toBeGreaterThan(-1);
    expect(bootstrap).toBeGreaterThan(bootout);
    const contents = readFileSync(plist, "utf8");
    expect(contents).toContain("<integer>2</integer>");
    expect(contents).toContain("<integer>30</integer>");
    expect(contents).toContain("<key>LowPriorityIO</key>");
    expect(existsSync(join(repo, "reports/nightly"))).toBe(true);
  });
});
