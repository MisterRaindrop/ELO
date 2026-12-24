import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  appendIndexRecords, diffRuns, readIndexRecords, renderChangeDigest, validateIndexRecord,
} from "./run-index.mjs";

const failed = {
  runId: "first", commit: "abc", artifactId: "qa", env: "mac-arm64", track: "model-fault",
  caseId: "stale-approval", status: "failed", expectedCount: 1, executedCount: 1,
  severity: "P0", hitRate: "1/3", redline: true, failedAssertion: "stale input",
  reproCommand: "FC_SEED=42 npx vitest run", artifacts: ["logs/result.log"],
};
const passed = {
  ...failed, runId: "second", commit: "def", artifactId: "qa2", status: "passed",
  failedAssertion: "", reproCommand: "", artifacts: [], hitRate: "0/1",
};

function tempIndex(t) {
  const dir = mkdtempSync(join(tmpdir(), "run-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "nightly", "run-index.jsonl");
}

test("requires the flat schema and validates field types", () => {
  assert.deepEqual(validateIndexRecord(failed), failed);
  for (const field of Object.keys(failed)) {
    const partial = { ...failed };
    delete partial[field];
    assert.throws(() => validateIndexRecord(partial), TypeError, field);
  }
  for (const invalid of [
    { env: " " }, { status: "green" }, { expectedCount: -1 }, { executedCount: 0.5 },
    { executedCount: "1" }, { expectedCount: Infinity }, { redline: 1 }, { artifacts: [{}] },
    { hitRate: 0.3 }, { extra: {} },
  ]) assert.throws(() => validateIndexRecord({ ...failed, ...invalid }), TypeError);
  for (const invalid of [null, [], ""]) assert.throws(() => validateIndexRecord(invalid), TypeError);
});

test("appends JSONL in order, validating a whole batch before writing", t => {
  const path = tempIndex(t);
  assert.deepEqual(readIndexRecords(path), []);
  appendIndexRecords(path, [failed]);
  assert.throws(() => appendIndexRecords(path, [passed, {}]));
  appendIndexRecords(path, [passed, passed]);
  assert.deepEqual(readIndexRecords(path), [failed, passed, passed]);
  assert.equal(readFileSync(path, "utf8").split("\n").length, 4);
  writeFileSync(path, '\n{"bad":\n');
  assert.throws(() => readIndexRecords(path), /line 2/);
});

test("zero execution with expected work is incomplete on disk and in direct comparisons", t => {
  const row = Object.freeze({ ...passed, executedCount: 0 });
  const path = tempIndex(t);
  appendIndexRecords(path, [row]);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).status, "incomplete");
  const diff = diffRuns([row], [failed]);
  assert.deepEqual(diff.anomalies, [{ ...row, status: "incomplete" }]);
  assert.equal(diff.shouldNotify, true);
  assert.deepEqual(diff.recoveries, []);
  assert.equal(diffRuns([{ ...row, expectedCount: 0 }], [failed]).recoveries.length, 0);
});

test("recovery requires actual passing execution of the same case, environment and track", () => {
  assert.deepEqual(diffRuns([passed], [failed]).recoveries, [passed]);
  assert.equal(diffRuns([passed], [failed]).shouldNotify, true);
  for (const change of [{ env: "linux" }, { track: "smoke" }, { caseId: "other" }]) {
    assert.deepEqual(diffRuns([{ ...passed, ...change }], [failed]).recoveries, []);
  }
  assert.deepEqual(diffRuns([], [failed]).recoveries, []);
  assert.deepEqual(diffRuns([passed], [{ ...failed, status: "timeout" }]).recoveries, []);
});

for (const status of ["skipped", "timeout", "incomplete"]) {
  test(`${status} is an execution anomaly, never a product failure or recovery`, () => {
    const row = { ...passed, status, executedCount: 0 };
    const diff = diffRuns([row], [failed]);
    assert.deepEqual(diff, {
      newFailures: [], redlineFailures: [], recoveries: [], anomalies: [row], shouldNotify: true,
    });
    assert.match(renderChangeDigest(diff), new RegExp(status));
  });
}

test("unchanged green, first green and repeated ordinary failures stay quiet", () => {
  const ordinary = { ...failed, redline: false };
  assert.equal(diffRuns([passed]).shouldNotify, false);
  assert.equal(diffRuns([passed], [passed]).shouldNotify, false);
  assert.equal(diffRuns([ordinary], [ordinary]).shouldNotify, false);
  const diff = diffRuns([ordinary], [passed]);
  assert.deepEqual(diff.newFailures, [ordinary]);
  assert.equal(diff.shouldNotify, true);
  assert.match(renderChangeDigest(diff), /New failures/);
});

test("a 1/3 redline always alerts, even after a passing retry", () => {
  const first = diffRuns([failed]);
  assert.deepEqual(first.newFailures, [failed]);
  assert.deepEqual(first.redlineFailures, [failed]);
  assert.equal(renderChangeDigest(first).split(failed.caseId).length, 2);
  const diff = diffRuns([failed, passed], [failed]);
  assert.deepEqual(diff.newFailures, []);
  assert.deepEqual(diff.redlineFailures, [failed]);
  assert.deepEqual(diff.recoveries, []);
  assert.equal(diff.shouldNotify, true);
  const digest = renderChangeDigest(diff);
  for (const text of ["Redline failures", "P0", "1/3", failed.failedAssertion, failed.reproCommand, ...failed.artifacts]) {
    assert.ok(digest.includes(text));
  }
});

test("redacts raw fields independently on append and render, including metadata", t => {
  const row = {
    ...failed, failedAssertion: "Authorization: Bearer privateValue\nnext",
    reproCommand: "run --token privateToken", artifacts: ["https://user:privatePass@host/log"],
  };
  const path = tempIndex(t);
  appendIndexRecords(path, [row]);
  const digest = renderChangeDigest(diffRuns([row]), { runId: "ghp_privateMeta" });
  for (const text of [readFileSync(path, "utf8"), digest]) {
    assert.doesNotMatch(text, /private/);
    assert.match(text, /\[REDACTED\]/);
  }
  assert.equal(readIndexRecords(path)[0].failedAssertion.split("\n").length, 2);
  assert.match(row.reproCommand, /privateToken/);
});

test("CLI appends stdin, reads JSONL, and prints only reportable changes", t => {
  const path = tempIndex(t);
  const script = fileURLToPath(new URL("./run-index.mjs", import.meta.url));
  const cli = (args, input) => spawnSync(process.execPath, [script, ...args], { input, encoding: "utf8" });
  const input = [failed, passed].map(row => JSON.stringify(row)).join("\n");
  assert.equal(cli(["append", path], input).status, 0);
  assert.equal(cli(["read", path]).stdout.trim(), input);
  assert.equal(cli(["diff", path, "second"]).stdout, "");
  assert.match(cli(["diff", path, "second", "first"]).stdout, /Recoveries/);
  assert.equal(cli(["diff", path, "missing"]).status, 1);
  assert.equal(cli(["append", path], "invalid").status, 1);
});
