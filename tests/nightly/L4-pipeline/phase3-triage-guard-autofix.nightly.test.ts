import { existsSync, readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { pluginModelProviderInfo } from "../../../src/shared/plugins/plugin-model-settings";
// @ts-expect-error Standalone Node ESM scripts have no type declarations.
import { ProviderRouter, selectProviderPair } from "../../../scripts/autotest/llm/router.mjs";
// @ts-expect-error Standalone Node ESM scripts have no type declarations.
import { guardDiff, parseDiff } from "../../../scripts/autotest/guard-diff.mjs";
// @ts-expect-error Standalone Node ESM scripts have no type declarations.
import { classifySeverity, failureFingerprint, normalizeErrorHead, renderNightlyReport, triageReport } from "../../../scripts/autotest/triage.mjs";
// @ts-expect-error Standalone Node ESM scripts have no type declarations.
import { quoteUntrusted, runAutofixPipeline } from "../../../scripts/autotest/autofix-pipeline.mjs";
// @ts-expect-error Standalone Node ESM scripts have no type declarations.
import { openPr } from "../../../scripts/autotest/open-pr.mjs";

const env = {
  OPENAI_API_KEY: "fake-openai-for-test",
  DEEPSEEK_API_KEY: "fake-deepseek-for-test",
  GEMINI_API_KEY: "fake-gemini-for-test",
};
const preferences = ["openai", "deepseek", "gemini"];
const providerResponse = () => Response.json({
  choices: [{ message: { content: "{}" } }],
  usage: { total_tokens: 20 },
});
const messages = [{ role: "user", content: "Fix application regression" }];

it("limits nightly-test triggers to scheduled Mon/Wed/Fri runs and manual dispatch", () => {
  const url = new URL("../../../.github/workflows/nightly-test.yml", import.meta.url);
  const workflow = readFileSync(url, "utf8");
  const trigger = workflow.split(/^on:\r?$/mu)[1]?.split(/^\S/mu)[0];
  expect(trigger?.split(/\r?\n/u).filter((line) => /^ {2}[^\s#]/u.test(line))).toEqual([
    "  schedule:",
    "  workflow_dispatch:",
  ]);
  expect(trigger).toContain("cron: '0 19 * * 0,2,4'");
});

it("keeps nightly-autofix manual-only when present", () => {
  const url = new URL("../../../.github/workflows/nightly-autofix.yml", import.meta.url);
  if (!existsSync(url)) return;
  const workflow = readFileSync(url, "utf8");
  const trigger = workflow.split(/^on:\r?$/mu)[1]?.split(/^\S/mu)[0];
  expect(trigger?.split(/\r?\n/u).filter((line) => /^ {2}[^\s#]/u.test(line))).toEqual(["  workflow_dispatch:"]);
});

describe("provider routing", () => {
  it("keeps preset API endpoints identical to the application", () => {
    const providers = JSON.parse(readFileSync(new URL("../../../scripts/autotest/llm/providers.json", import.meta.url), "utf8"));
    expect(providers.openai.baseUrl).toBe(pluginModelProviderInfo.openai.baseUrl);
    expect(providers.deepseek.baseUrl).toBe(pluginModelProviderInfo.deepseek.baseUrl);
  });

  it("rotates through the priorities and records 429 and 402 distinctly", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(providerResponse())
      .mockResolvedValueOnce(new Response(null, { status: 402 }));
    const router = new ProviderRouter({ env, preferences, fetchImpl });
    const fixer = await router.complete({ role: "fixer", messages });
    expect(fixer.provider).toBe("deepseek");
    await expect(router.complete({ role: "reviewer", messages, fixer })).rejects.toMatchObject({
      code: "no_distinct_reviewer_provider",
    });
    expect(fetchImpl.mock.calls.map(([url]) => new URL(url).hostname)).toEqual([
      "api.openai.com", "api.deepseek.com", "generativelanguage.googleapis.com",
    ]);
    expect(router.usage().errors.map(({ code }: { code: string }) => code)).toEqual(["rate_limited", "payment_required"]);
    expect(router.selectProviderPair()).toEqual({ blocked: true, reason: "no_distinct_reviewer_provider" });
  });

  it("stops fixer failover once only one vendor remains", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(new Response(null, { status: 429 }));
    const router = new ProviderRouter({ env: { OPENAI_API_KEY: env.OPENAI_API_KEY, GEMINI_API_KEY: env.GEMINI_API_KEY }, fetchImpl });
    await expect(router.complete({ role: "fixer", messages })).rejects.toMatchObject({
      code: "no_distinct_reviewer_provider",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("uses a third provider if the preferred reviewer times out", async () => {
    const fetchImpl = vi.fn().mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"))
      .mockResolvedValueOnce(providerResponse());
    const router = new ProviderRouter({ env, preferences, fetchImpl });
    const reviewer = await router.complete({ role: "reviewer", messages, fixer: { provider: "deepseek", model: "deepseek-v4-pro" } });
    expect(reviewer.provider).toBe("gemini");
    expect(router.usage().errors).toEqual([{ provider: "openai", role: "reviewer", code: "timeout" }]);
  });

  it("filters vision, requires two vendors by default, and needs explicit settings for same-vendor alternate models", () => {
    const vision = selectProviderPair({ env, preferences: ["deepseek", "gemini", "openai"], requireVision: true });
    expect(vision).toMatchObject({ fixer: { provider: "gemini" }, reviewer: { provider: "openai" } });
    const single = { GEMINI_API_KEY: "fake-gemini-for-test", OPENAI_API_KEY: " " };
    expect(selectProviderPair({ env: single })).toEqual({ blocked: true, reason: "no_distinct_reviewer_provider" });
    expect(selectProviderPair({ env: single, allowSameProviderDifferentModel: true })).toMatchObject({ blocked: true });
    const fallback = selectProviderPair({ env: single, requireDistinctProvider: false, allowSameProviderDifferentModel: true });
    expect(fallback).toMatchObject({ blocked: false, fixer: { provider: "gemini" }, reviewer: { provider: "gemini" } });
    expect(fallback.reviewer.model).not.toBe(fallback.fixer.model);
  });

  it("reserves call and token budgets before network access", async () => {
    const fetchImpl = vi.fn().mockResolvedValueOnce(providerResponse());
    const router = new ProviderRouter({ env, fetchImpl, maxCalls: 1 });
    await router.complete({ role: "fixer", messages });
    await expect(router.complete({ role: "fixer", messages })).rejects.toMatchObject({ code: "budget_exhausted" });
    const lowBudget = new ProviderRouter({ env, fetchImpl, maxTokens: 100 });
    await expect(lowBudget.complete({ role: "fixer", messages })).rejects.toMatchObject({ code: "budget_exhausted" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

function patch(path: string, removed: string[], added: string[], create = false) {
  const before = removed.length ? `1,${removed.length}` : "0,0";
  const after = added.length ? `1,${added.length}` : "0,0";
  return [
    `diff --git a/${path} b/${path}`,
    ...(create ? ["new file mode 100644"] : []),
    `--- ${create ? "/dev/null" : `a/${path}`}`,
    `+++ b/${path}`,
    `@@ -${before} +${after} @@`,
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    "",
  ].join("\n");
}

const oldLine = "const retryCount = (value) => value - 1;";
const newLine = "const retryCount = (value) => Math.max(0, value - 1);";
const businessPatch = patch("src/main/executions/ExecutionStore.ts", [oldLine], [newLine]);
const testPath = "tests/nightly/L1-specs/execution.nightly.test.ts";
const regressionPath = "tests/nightly/regressions/retry-count.nightly.test.ts";

describe("diff guard", () => {
  it.each([
    ".github/workflows/ci.yml", "package.json", "package-lock.json", "vitest.nightly.config.ts",
    "tests/nightly/severity.yml", "scripts/autotest/open-pr.mjs", "tests/fixtures/db/a.sql", "src/renderer/__snapshots__/a.snap",
  ])("rejects changes to protected path %s", (file) => {
    expect(guardDiff(patch(file, ["before"], ["after"]))).toMatchObject({
      passed: false, violations: [`Forbidden path: ${file}`],
    });
  });

  it("rejects assertion deletion and any replacement of existing test code", () => {
    expect(guardDiff(patch(testPath, ["expect(value).toBe(1);"], ["expect(value).toBeGreaterThan(0);"])).passed).toBe(false);
    expect(guardDiff(patch(testPath, ["value = run();"], ["value = 1;"])).passed).toBe(false);
  });

  it.each(["it.skip", "it.only", "test.todo", "it.fails", "test.skipIf(true)", "test[\"skip\"]"])("rejects %s", (call) => {
    expect(guardDiff(patch(regressionPath, [], [`${call}("missing", () => {});`], true)).passed).toBe(false);
  });

  it("rejects empty catches, oversized BotSupervisor edits, and non-standalone test additions", () => {
    expect(guardDiff(patch("src/main/executions/ExecutionStore.ts", [], [
      'const url = "https://example.invalid"; try { run(url); } catch { /* ignored */ }',
    ])).passed).toBe(false);
    expect(guardDiff(patch("src/main/executions/BotSupervisor.ts", [], Array.from({ length: 81 }, () => "// change"))).passed).toBe(false);
    expect(guardDiff(patch(testPath, [], ["return;"])).passed).toBe(false);
  });

  it("accepts only standalone tests with literal names and block callbacks in existing files", () => {
    expect(guardDiff(patch(testPath, [], [
      'it("renders", () => { const view: JSX.Element = <Panel />; });',
      "test(`loads`, async function () { await load(); });",
    ])).passed).toBe(true);
    for (const addition of [
      "it(1, () => {});", "it(`case ${id}`, () => {});", 'it("name", () => run());',
      'test("name", {}, () => {});', 'suite.it("name", () => {});', 'it("name", () => {',
      'it("name", () => {}); reset();', "// no test",
    ]) {
      expect(guardDiff(patch(testPath, [], [addition])).passed, addition).toBe(false);
    }
  });

  it("fails closed on diff paths and malformed hunks", () => {
    expect(guardDiff(businessPatch.replace("+++ b/src/", "+++ b/.github/")).passed).toBe(false);
    expect(guardDiff(businessPatch.replace("+1,1", "+1,2")).passed).toBe(false);
    expect(guardDiff(patch("src/../.github/workflows/ci.yml", ["before"], ["after"])).passed).toBe(false);
  });

  it("flags rule deletion and permits a small patch and pure regression-test additions", () => {
    expect(guardDiff(patch("src/main/executions/risk.ts", ["denyDangerousCommand();"], ["checkRisk();"]))).toMatchObject({
      passed: true, securitySensitive: true, warnings: [expect.stringContaining("separate security review")],
    });
    const added = ['it("maintains a minimum retry count", () => { expect(0).toBe(0); });'];
    expect(guardDiff(businessPatch + patch(regressionPath, [], added, true))).toMatchObject({
      passed: true, stats: { files: 2, changedLines: 3 },
    });
    expect(guardDiff(patch(testPath, [], added)).passed).toBe(true);
    expect(guardDiff(patch("tests/nightly/elsewhere.test.ts", [], added, true)).passed).toBe(false);
  });
});

const title = "[P0] preserves the minimum retry count";
const testName = `Execution store ${title}`;
const error = "AssertionError: expected -1 to be 0";
const head = "1".repeat(40);
const lastGreen = "2".repeat(40);

function vitestReport(status = "failed", errorText = error, file = testPath) {
  return {
    testResults: [{
      name: file, status,
      assertionResults: [{
        title, fullName: testName, status,
        failureMessages: status === "failed" ? [errorText] : [],
      }],
    }],
  };
}

const triage = (reruns = [vitestReport(), vitestReport(), vitestReport()], lastGreenReport = vitestReport("passed"), report = vitestReport()) =>
  triageReport({ report, reruns, lastGreenReport, head, lastGreen, timezone: "Asia/Shanghai" });

describe("rule-based triage", () => {
  it.each([
    ["src/renderer/a.ts", "[P0] priority overrides path", "P0"],
    ["src/main/executions/risk.ts", "[P2] explicit P2", "P2"],
    ["src/main/executions/Worktrees.ts", "without prefix", "P0"],
    ["src/main/connectors/provider/store.ts", "without prefix", "P1"],
    ["src/main/executions/CrossReviewer.ts", "without prefix", "P1"],
    ["src/main/voice/transcribe.ts", "without prefix", "report_only"],
    ["src/renderer/src/terminal.ts", "without prefix", "report_only"],
  ])("grades %s with title %s as %s", (file, testTitle, severity) => {
    expect(classifySeverity({ file, title: testTitle })).toBe(severity);
  });

  it.each(["[REDLINE] concurrent writes", "duplicate approval", "stale approval", "silent resend", "data loss"])(
    "retains P0 at 1/3 for %s", (marker) => {
      const run = (status: string) => {
        const report = vitestReport(status, marker.startsWith("[") ? error : marker);
        const assertion = report.testResults[0].assertionResults[0];
        assertion.title = marker.startsWith("[") ? marker : "[P2] concurrent writes";
        assertion.fullName = `Store ${assertion.title}`;
        return report;
      };
      const failed = run("failed");
      const passed = run("passed");
      const report = triage([failed, passed, passed], passed, failed);
      expect(report.failures[0]).toMatchObject({
        severity: "P0", redline: true, hitRate: "1/3", attribution: "regression",
        classification: "intermittent_redline", autofix: "skipped:intermittent_redline",
      });
      expect(renderNightlyReport(report)).toContain("P0 REDLINE | 1/3 | regression");
      expect(triage([passed, passed, passed], passed, failed).failures[0]).toMatchObject({
        severity: "P0", redline: true, hitRate: "0/3", autofix: "skipped:intermittent_redline",
      });
    },
  );

  it("tracks matching hits independently of baseline attribution and repair eligibility", () => {
    expect(triageReport({ report: vitestReport() }).failures[0]).toMatchObject({
      hitRate: "1/1", attribution: "unknown", redline: false, autofix: "skipped:unverified",
    });
    expect(triage(undefined, { testResults: [] }).failures[0]).toMatchObject({
      hitRate: "3/3", attribution: "unknown", autofix: "skipped:last_green_unverified",
    });
  });

  it("requires matching 3/3 results and a passing previous revision", () => {
    expect(triage().failures[0]).toMatchObject({
      classification: "deterministic", passesOnLastGreen: true, autofix: "eligible", hitRate: "3/3", attribution: "regression",
      fingerprint: failureFingerprint(testPath, testName, normalizeErrorHead(error)),
    });
    expect(triage([vitestReport(), vitestReport("passed"), vitestReport("passed")]).failures[0]).toMatchObject({
      classification: "flaky", autofix: "skipped:flaky", hitRate: "1/3", attribution: "regression",
    });
    expect(triage([vitestReport(), vitestReport(), vitestReport("failed", "AssertionError: other")]).failures[0])
      .toMatchObject({ classification: "unstable_fingerprint", autofix: "skipped:unstable_fingerprint", hitRate: "2/3" });
    expect(triage(undefined, vitestReport()).failures[0]).toMatchObject({
      passesOnLastGreen: false, autofix: "skipped:preexisting", hitRate: "3/3", attribution: "preexisting",
    });
  });

  it("reports duplicate Vitest titles without making them eligible for repair", () => {
    const report = vitestReport();
    report.testResults[0].assertionResults.push(vitestReport("passed").testResults[0].assertionResults[0]);
    expect(triage(undefined, undefined, report).failures).toMatchObject([
      { testName, classification: "ambiguous_test", autofix: "skipped:ambiguous_test" },
    ]);
  });

  it("classifies ENOSPC/ECONNRESET as infrastructure and redacts secrets from messages and stacks", () => {
    const secret = "ghp_fakecredential_never_publish";
    const raw = vitestReport("failed", `ENOSPC: token=${secret}\n  at write (secret.ts:3:1)`);
    const report = triage([raw, raw, vitestReport("failed", "ECONNRESET")], undefined, raw);
    expect(report.failures[0]).toMatchObject({ classification: "infra", autofix: "skipped:infra" });
    expect(JSON.stringify(report)).not.toContain(secret);
    expect(renderNightlyReport(report)).not.toContain(secret);
    const listener = vitestReport("failed", "Error: listen EPERM: operation not permitted /tmp/probe.sock");
    expect(triage([listener, listener, listener], undefined, listener).failures[0]).toMatchObject({
      classification: "infra", autofix: "skipped:infra",
    });
    expect(normalizeErrorHead(error + ` token=${secret}`)).toContain("[REDACTED]");
  });
});

const approval = {
  bugReal: true, rootCauseAddressed: true, testIntegrity: true,
  sideEffects: "No additional effects", verdict: "approve", findings: ["The retry count remains bounded."],
};
const origin = "https://github.com/example/moshi/actions/runs/123";
const modelReview = (content: unknown = approval, provider = "gemini") => ({ content, provider, model: "gemini-2.5-flash" });

function pipelineFixture() {
  const failure = triage().failures[0];
  const router = new ProviderRouter({ env });
  const generatePatch = vi.fn(async () => ({
    provider: "openai", model: "gpt-4o-mini", rootCause: "Decrement bypasses the zero boundary.", patch: businessPatch,
  }));
  const applyAndVerify = vi.fn(async ({ patch: candidate }: { patch: string }) => {
    const [file] = parseDiff(candidate);
    const patched = file.hunks.flat().find((line: string) => line.startsWith("+")).slice(1);
    const run = (implementation: string) => runInNewContext(`${implementation}\nretryCount(0)`);
    const actual = run(oldLine);
    return {
      red: {
        failed: actual !== 0,
        fingerprint: failureFingerprint(testPath, testName, normalizeErrorHead(`AssertionError: expected ${actual} to be 0`)),
      },
      green: { passed: run(patched) === 0 && runInNewContext(`${patched}\nretryCount(3)`) === 2 },
      typecheck: { passed: true }, core: { passed: true },
      artifacts: { before: "trace/run-123/before.zip", after: "trace/run-123/after.zip" },
    };
  });
  const reviewPatch = vi.fn(async () => modelReview());
  return { failure, router, generatePatch, applyAndVerify, reviewPatch, head, lastGreen, origin, timezone: "Asia/Shanghai" };
}

describe("guarded repair", () => {
  it("runs the preset business bug red and green and accepts a different provider's approval", async () => {
    const fixture = pipelineFixture();
    const bundle = await runAutofixPipeline(fixture);
    expect(bundle).toMatchObject({
      readyToPublish: true, status: "approved", guard: { passed: true },
      verification: { red: { fingerprint: fixture.failure.fingerprint }, green: { passed: true } },
      fixer: { provider: "openai" }, reviewer: { provider: "gemini" },
    });
    expect(fixture.generatePatch).toHaveBeenCalledWith(expect.objectContaining({
      quotedLog: expect.stringContaining("<<<\nAssertionError: expected -1 to be 0\n>>>"),
    }));
  });

  it.each(["locator_error", "timeout", "infra", "expected_business_rejection"])("filters %s before generation", async (classification) => {
    const fixture = pipelineFixture();
    const bundle = await runAutofixPipeline({ ...fixture, failure: { ...fixture.failure, classification } });
    expect(bundle.readyToPublish).toBe(false);
    expect(fixture.generatePatch).not.toHaveBeenCalled();
  });

  it("returns unsure on malformed reviewer JSON and omits the patch", async () => {
    const fixture = pipelineFixture();
    fixture.reviewPatch.mockResolvedValueOnce(modelReview('{"verdict":"approve"'));
    const bundle = await runAutofixPipeline(fixture);
    expect(bundle).toMatchObject({ readyToPublish: false, status: "unsure", review: { verdict: "unsure" } });
    expect(bundle).not.toHaveProperty("patch");
  });

  it("blocks a missing reviewer before attempting a fix and blocks self-review after verification", async () => {
    const fixture = pipelineFixture();
    const router = new ProviderRouter({ env: { OPENAI_API_KEY: env.OPENAI_API_KEY } });
    expect(await runAutofixPipeline({ ...fixture, router })).toMatchObject({
      status: "blocked_missing_reviewer", readyToPublish: false,
    });
    expect(fixture.generatePatch).not.toHaveBeenCalled();

    fixture.reviewPatch.mockResolvedValueOnce(modelReview(approval, "openai"));
    expect(await runAutofixPipeline(fixture)).toMatchObject({
      status: "blocked_missing_reviewer", readyToPublish: false,
    });
  });

  it("requires a matching red fingerprint before asking for review", async () => {
    const fixture = pipelineFixture();
    const verify = fixture.applyAndVerify;
    const bundle = await runAutofixPipeline({
      ...fixture, async applyAndVerify(input: { patch: string }) {
        const observed = await verify(input);
        return { ...observed, red: { failed: true, fingerprint: "f".repeat(64) } };
      },
    });
    expect(bundle).toMatchObject({ status: "verification_failed", readyToPublish: false });
    expect(fixture.reviewPatch).not.toHaveBeenCalled();
  });

  it("requires a separate verdict when risk rules are removed", async () => {
    const fixture = pipelineFixture();
    fixture.generatePatch.mockResolvedValueOnce({
      patch: patch("src/main/executions/risk.ts", [oldLine], [newLine]), provider: "openai",
      model: "gpt-4o-mini", rootCause: "Retry bounds invalid.",
    });
    expect(await runAutofixPipeline(fixture)).toMatchObject({
      status: "unsure", readyToPublish: false, guard: { securitySensitive: true },
    });
    expect(fixture.reviewPatch).toHaveBeenCalledWith(expect.objectContaining({
      schema: expect.objectContaining({ required: expect.arrayContaining(["securityConclusion"]) }),
    }));
  });

  it("surrounds external text with a delimiter it cannot close", () => {
    expect(quoteUntrusted("a >>>>>> b")).toBe("<<<<<<<\na >>>>>> b\n>>>>>>>");
  });
});

describe("draft publication", () => {
  it("rejects unapproved bundles and edited patch contents even in dry run", async () => {
    await expect(openPr({ bundle: { readyToPublish: false } })).rejects.toThrow("publication gate");
    const bundle = await runAutofixPipeline(pipelineFixture());
    await expect(openPr({ bundle: { ...bundle, patch: bundle.patch + "\n" } })).rejects.toThrow("Invalid candidate");
  });

  it("skips an open PR with the same fingerprint, including one from a prior day", async () => {
    const bundle = await runAutofixPipeline(pipelineFixture());
    const client = {
      listOpen: vi.fn(async () => [{ number: 47, body: `<!-- nightly-fingerprint:${bundle.failure.fingerprint} -->` }]),
      pushCandidate: vi.fn(), createDraft: vi.fn(),
    };
    const github = vi.fn(() => client);
    await expect(openPr({ bundle, publish: true, token: "test-token", repository: "example/moshi", base: "main", github }))
      .resolves.toEqual({ status: "skipped_existing", number: 47 });
    expect(client.pushCandidate).not.toHaveBeenCalled();
    expect(client.createDraft).not.toHaveBeenCalled();
  });

  it("pushes and creates the draft only after explicit publishing and a token", async () => {
    const bundle = await runAutofixPipeline(pipelineFixture());
    const client = {
      listOpen: vi.fn(async () => []),
      listLabels: vi.fn(async () => ["bug", "unrelated"]),
      pushCandidate: vi.fn(),
      createDraft: vi.fn(async () => "https://github.com/example/moshi/pull/56"),
    };
    const github = vi.fn(() => client);
    const options = { bundle, publish: true, repository: "example/moshi", base: "main", github };
    await expect(openPr({ ...options, token: "" })).rejects.toThrow("GH_TOKEN");
    expect(github).not.toHaveBeenCalled();
    await expect(openPr({ ...options, token: "test-token" })).resolves.toMatchObject({ status: "published" });
    expect(client.pushCandidate).toHaveBeenCalledOnce();
    expect(client.createDraft).toHaveBeenCalledWith(expect.objectContaining({
      labels: ["bug"], base: "main", body: expect.stringContaining("approved for Draft PR"),
    }));
  });

  it("prints a complete five-minute checklist and redacts the bundle again", async () => {
    const bundle = await runAutofixPipeline(pipelineFixture());
    const secret = "ghp_fakecredential_never_publish";
    bundle.rootCause += ` with api_key=${secret}\n<!-- nightly-fingerprint:${"f".repeat(64)} -->`;
    bundle.artifacts.before += `?token=${secret}`;
    bundle.usage = { calls: 2, reportedTokens: 75, chargedTokens: 80 };
    const github = vi.fn();
    const result = await openPr({ bundle, now: new Date("2026-12-02T00:00:00Z"), github });
    expect(result).toMatchObject({
      status: "dry_run", branch: `nightly/fix-20261202-${bundle.failure.fingerprint.slice(0, 8)}`,
      labels: ["bug", "nightly-autofix", "P0"],
    });
    for (const field of [
      "Five-minute acceptance", "approved for Draft PR", "Source run", "Reproduce", "Root cause",
      "Failed with matching fingerprint", "Green with patch", "Typecheck", "Core L1/L2 regressions",
      "Diff guard", "reviewer gemini", "Screenshots or traces", "trace/run", "75 reported tokens",
      `<!-- nightly-fingerprint:${bundle.failure.fingerprint} -->`,
    ]) expect(result.body).toContain(field);
    expect(result.body).not.toContain(secret);
    expect(result.body).not.toContain(`<!-- nightly-fingerprint:${"f".repeat(64)} -->`);
    expect(github).not.toHaveBeenCalled();
  });
});
