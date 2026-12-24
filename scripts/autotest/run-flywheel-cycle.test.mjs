import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { failureFingerprint } from "./triage.mjs";
import { hostRows, dailySeed, runFlywheelCycle, runModel, draftRepairs } from "./run-flywheel-cycle.mjs";

const file = "tests/nightly/regressions/terminal.model.test.ts";
const commit = "a".repeat(40);
const lastGreen = "b".repeat(40);
const passing = { caseId: "smoke", status: "passed", expectedCount: 1, executedCount: 1 };

function report(status, title = "[P1] reconnect", message = "AssertionError: wrong terminal") {
  return { testResults: [{ name: file, assertionResults: [{
    title, fullName: title, status, failureMessages: status === "failed" ? [message] : [],
  }] }] };
}

function cycle(t, defaults = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cycle-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return options => runFlywheelCycle({
    commit, path: join(dir, "index.jsonl"), models: [file], execute: () => report("passed"),
    ...defaults, ...options,
  });
}

test("seed rotates at UTC midnight and overrides are replayed for all three reruns", async () => {
  const today = dailySeed(new Date("2026-12-24T23:59:59Z"));
  assert.equal(dailySeed(new Date("2026-12-25T00:00:00Z")), today + 1);
  const calls = [];
  const { rows, triage } = await runModel(file, {
    seed: 42, runs: 800, commit, lastGreen, lastGreenReport: report("passed"),
    execute: (...args) => { calls.push(args); return report("failed"); },
  });
  assert.deepEqual(calls, Array(4).fill([file, 42, 800]));
  assert.equal(triage.failures[0].autofix, "eligible");
  assert.equal(rows[0].hitRate, "4/4");
  assert.match(rows[0].reproCommand, /FC_SEED=42 FC_NUM_RUNS=800/);
});

test("first redline survives green reruns and cannot enter repair", async t => {
  let attempts = 0;
  const result = await cycle(t)({
    execute: () => report(attempts++ ? "passed" : "failed", "[REDLINE] duplicate approval"),
    pipeline: t.mock.fn(),
  });
  assert.equal(result.records[0].severity, "P0");
  assert.equal(result.records[0].hitRate, "1/4");
  assert.equal(result.changes.redlineFailures.length, 1);
  assert.deepEqual(result.repairs, []);
});

test("tracks start independently and host metadata cannot overwrite commit or track", async t => {
  const started = [];
  const result = await cycle(t)({
    model: async () => { started.push("A"); throw new Error("offline"); },
    mac: async () => { started.push("B"); return [{ ...passing, env: "mac-arm64", track: "other", commit }]; },
    sample: async () => { started.push("C"); return [{ ...passing, status: "failed" }]; },
    publishPr: true,
  });
  assert.deepEqual(started, ["A", "B", "C"]);
  assert.deepEqual(result.records.map(row => row.status), ["incomplete", "passed", "failed"]);
  assert.equal(result.records[1].env, "mac-arm64");
  assert.equal(result.records[1].commit, commit);
  assert.equal(new Set(result.records.map(row => row.track)).size, 3);
  assert.equal(result.changes.anomalies.length, 1);
  assert.equal(result.changes.newFailures.length, 1);
  assert.deepEqual(result.repairs, []);
});

test("empty discovery, invalid counts, skipped cases and infrastructure cannot look green", async t => {
  const run = cycle(t);
  const result = await run({
    models: [], mac: () => [], sample: () => [{ ...passing, executedCount: 0 }],
  });
  assert.equal(result.changes.anomalies.length, 3);
  for (const observed of [report("pending"), report("failed", "[P1] test", "ENOSPC"), { testResults: [] }]) {
    const { records, changes } = await run({ execute: () => observed });
    assert.equal(records[0].status, "incomplete");
    assert.equal(changes.newFailures.length, 0);
  }
});

test("change digest is silent on green, repeat failures and previously recovered cases", async t => {
  const run = cycle(t);
  assert.equal((await run()).summary, "");
  const red = { execute: () => report("failed") };
  assert.match((await run(red)).summary, /reconnect/);
  assert.equal((await run(red)).summary, "");
  assert.equal((await run({ env: "other" })).summary, "");
  assert.equal((await run({ execute: () => report("pending") })).changes.recoveries.length, 0);
  assert.equal((await run()).changes.recoveries.length, 1);
  assert.equal((await run()).summary, "");
  assert.equal((await run(red)).changes.newFailures.length, 1);
});

const patch = `diff --git a/src/main/task.ts b/src/main/task.ts
--- a/src/main/task.ts
+++ b/src/main/task.ts
@@ -1 +1 @@
-return oldValue;
+return newValue;
`;
function approved(_, failure) {
  return { status: "approved", readyToPublish: true, failure, patch };
}

async function evidence() {
  return (await runModel(file, {
    seed: 2, runs: 8, commit, lastGreen, lastGreenReport: report("passed"), execute: () => report("failed"),
  })).triage;
}

test("cycle uses real triage, defaults to dry run and forwards explicit draft opt-in", async t => {
  const calls = [];
  const run = cycle(t, {
    lastGreen, lastGreenReport: report("passed"), execute: () => report("failed"),
    pipeline: approved, open: input => { calls.push(input.publish); return { status: "dry_run" }; },
  });
  const result = await run();
  assert.equal(result.repairs[0]?.status, "dry_run");
  await run({ publishPr: true });
  assert.deepEqual(calls, [false, true]);
});

test("dedup before pipeline, P0 first, at most two draft attempts", async () => {
  const triage = await evidence();
  const [base] = triage.failures;
  const other = testName => ({
    ...base, testName, fingerprint: failureFingerprint(file, testName, base.errorHead),
  });
  const high = { ...other("urgent"), severity: "P0" };
  const extra = other("extra");
  const reports = [{ ...triage, failures: [base, base, extra, high] }];
  const calls = [];
  const options = {
    pipeline: (report, item) => { calls.push(item.fingerprint); return approved(report, item); },
    open: () => ({ status: "dry_run" }),
  };
  await draftRepairs(reports, options);
  assert.deepEqual(calls, [high.fingerprint, base.fingerprint]);
  for (const limit of [0, 1]) {
    assert.equal((await draftRepairs(reports, { ...options, maxPrsPerRun: limit })).length, limit);
  }
  await assert.rejects(draftRepairs(reports, { maxPrsPerRun: 3 }), /maxPrsPerRun/);
});

test("visual, CU, flaky, infra, unverified, preexisting and incomplete evidence never invoke pipeline", async t => {
  const triage = await evidence();
  const [base] = triage.failures;
  const pipeline = t.mock.fn();
  for (const change of [
    { replayable: false }, { fingerprint: "bad" }, { kind: "visual" }, { track: "cu-perf" }, { source: "computer-use" }, { classification: "flaky" },
    { classification: "infra" }, { classification: "unverified" }, { passesOnLastGreen: false },
    { reruns: { attempted: 3, matched: 2 } }, { file: "tests/nightly/L3-gui/view.test.ts" },
  ]) {
    await draftRepairs([{ ...triage, failures: [{ ...base, ...change }] }], { pipeline });
  }
  assert.equal(pipeline.mock.callCount(), 0);
});

test("unapproved, mismatched and assertion-changing bundles fail closed", async t => {
  const triage = await evidence();
  const open = t.mock.fn();
  for (const change of [
    { readyToPublish: false }, { status: "changes_requested" }, { failure: {} },
    { patch: patch.replaceAll("src/main/task.ts", file) },
  ]) {
    const result = await draftRepairs([triage], {
      pipeline: (...args) => ({ ...approved(...args), ...change }), open, publishPr: true,
    });
    assert.equal(result[0].status, "blocked");
  }
  assert.equal(open.mock.callCount(), 0);
});

test("native host reports preserve SSH failures and CU findings without repair", async t => {
  const ssh = { ...passing, status: "failed", failedAssertion: "lost session" };
  const samples = [
    { path: "launch", status: "completed" },
    { path: "resume", status: "findings", summary: "missing terminal" },
    { path: "quit", status: "incomplete", summary: "desktop absent" },
  ];
  const result = await cycle(t)({
    mac: () => hostRows(ssh), sample: () => hostRows({ samples }),
  });
  assert.deepEqual(result.records.map(row => row.status), ["passed", "failed", "passed", "failed", "incomplete"]);
  assert.equal(result.records[3].failedAssertion, "missing terminal");
  assert.equal(result.records[4].executedCount, 0);
  assert.deepEqual(result.repairs, []);
});

test("invalid host payload or wrong revision only marks that track incomplete", async t => {
  const result = await cycle(t)({
    mac: () => [{ ...passing, commit: lastGreen }], sample: () => [{ ...passing, artifacts: [null] }],
  });
  assert.deepEqual(result.records.map(row => row.status), ["passed", "incomplete", "incomplete"]);
});

test("a verifier exception leaves the failure indexed and never calls publication", async t => {
  const open = t.mock.fn();
  const result = await cycle(t)({
    execute: () => report("failed"), lastGreen, lastGreenReport: report("passed"),
    pipeline: () => { throw new Error("verifier unavailable"); }, open, publishPr: true,
  });
  assert.equal(result.changes.newFailures.length, 1);
  assert.equal(result.repairs[0].status, "error");
  assert.equal(open.mock.callCount(), 0);
});

test("deterministic src model-test regressions enter gated autofix and emit vitest.config.ts draft PR", async t => {
  const { runAutofixPipeline } = await import("./autofix-pipeline.mjs");
  const { openPr } = await import("./open-pr.mjs");
  const modelFile = "src/main/executions/approval-terminal-identity.model.test.ts";
  const modelReport = status => ({
    testResults: [{
      name: modelFile, status,
      assertionResults: [{
        title: "[P0] rejects stale approval on new PTY",
        fullName: "[P0] rejects stale approval on new PTY",
        status,
        failureMessages: status === "failed" ? ["stale key reached new PTY"] : [],
      }],
    }],
  });
  const drafts = [];
  const result = await cycle(t)({
    models: [modelFile],
    execute: () => modelReport("failed"),
    lastGreen,
    lastGreenReport: modelReport("passed"),
    pipeline: (triage, failure) => runAutofixPipeline({
      failure, head: triage.head, lastGreen: triage.lastGreen, timezone: "UTC", origin: "rehearsal",
      router: {
        selectProviderPair: () => ({ blocked: false, fixer: { provider: "openai" }, reviewer: { provider: "gemini" } }),
        usage: () => ({ calls: 2, reportedTokens: 1200, chargedTokens: 1200 }),
      },
      generatePatch: async () => ({ provider: "openai", model: "gpt-4o", patch, rootCause: "Reject stale approval generation." }),
      applyAndVerify: async () => ({
        red: { failed: true, fingerprint: failure.fingerprint },
        green: { passed: true },
        typecheck: { passed: true },
        core: { passed: true },
      }),
      reviewPatch: async () => ({
        provider: "gemini", model: "gemini-2.5-pro",
        content: JSON.stringify({
          bugReal: true, rootCauseAddressed: true, testIntegrity: true,
          sideEffects: "None", verdict: "approve", findings: ["Verified generation check."],
        }),
      }),
    }),
    open: async options => {
      const out = await openPr(options);
      drafts.push(out);
      return out;
    },
  });
  assert.equal(result.repairs.length, 1);
  assert.equal(result.repairs[0].status, "dry_run");
  assert.equal(drafts.length, 1);
  assert.match(drafts[0].body, /-c vitest\.config\.ts/u);
  assert.match(drafts[0].body, /approval-terminal-identity\.model\.test\.ts/u);
});
