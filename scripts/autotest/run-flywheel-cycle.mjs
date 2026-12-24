import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { classifySeverity, failureFingerprint, readTestCases, triageReport } from "./triage.mjs";
import { eligibleFailure, isEligibleTestFile } from "./autofix-pipeline.mjs";
import { guardDiff, validRepoPath } from "./guard-diff.mjs";
import { openPr } from "./open-pr.mjs";

const exec = promisify(execFile);
const tracks = ["model-fault", "mac-differential", "cu-perf"];
const indexPath = "reports/nightly/run-index.jsonl";
const limits = { timeout: 900_000, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 };

export function dailySeed(date = new Date()) {
  return Math.floor(date.getTime() / 86_400_000);
}

function incomplete(caseId, expectedCount = 1) {
  return { caseId, status: "incomplete", expectedCount, executedCount: 0 };
}

export function buildRecord(context, row) {
  const { runId, commit, artifactId, env, track } = context;
  const { caseId, expectedCount, executedCount, redline = false, artifacts = [] } = row;
  if (!caseId?.trim() || !Number.isSafeInteger(expectedCount) || expectedCount < 1 ||
      !Number.isSafeInteger(executedCount) || executedCount < 0) throw new Error("Invalid case or counts");
  const status = ["skipped", "timeout"].includes(row.status) ? row.status :
    executedCount < expectedCount || !["passed", "failed"].includes(row.status) ? "incomplete" : row.status;
  return {
    runId, commit, artifactId, env, track, caseId, status, expectedCount, executedCount,
    severity: redline ? "P0" : row.severity ?? "P2",
    hitRate: row.hitRate ?? (executedCount === 0 ? "0/0" : status === "failed" ? "1/1" : "0/1"),
    redline, failedAssertion: row.failedAssertion ?? "", reproCommand: row.reproCommand ?? "", artifacts,
  };
}

const configFor = file => file.startsWith("src/") ? "vitest.config.ts" : "vitest.nightly.config.ts";

async function vitest(file, seed, runs) {
  const dir = mkdtempSync(join(tmpdir(), "flywheel-"));
  const output = join(dir, "result.json");
  try {
    try {
      await exec(process.execPath, ["node_modules/vitest/vitest.mjs", "run", "--configLoader", "runner",
        "-c", configFor(file), "--reporter=json", "--outputFile=" + output, file],
      { ...limits, env: { ...process.env, FC_SEED: String(seed), FC_NUM_RUNS: String(runs) } });
    } catch (error) {
      if (error.code !== 1) throw error;
    }
    return JSON.parse(readFileSync(output, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runModel(file, { seed, runs, commit, lastGreen, lastGreenReport, execute = vitest }) {
  if (!validRepoPath(file) || !/^(?:tests\/nightly|src)\/.+\.test\.tsx?$/.test(file)) throw new Error("Invalid model path");
  const run = () => execute(file, seed, runs);
  const report = await run();
  const tests = [...readTestCases(report).values()].filter(test => test.file === file);
  if (!tests.length) return { rows: [incomplete(file)] };
  const reruns = [];
  if (tests.some(test => test.status === "failed" && !test.suiteFailure)) {
    for (let i = 0; i < 3; i++) {
      try { reruns.push(await run()); } catch { break; }
    }
  }
  const triage = triageReport({ report, reruns, lastGreenReport, head: commit, lastGreen });
  const rows = tests.map(test => {
    const caseId = file + "#" + test.testName;
    const failure = triage.failures.find(item => item.file === file && item.testName === test.testName);
    if (test.suiteFailure || test.ambiguous || ["infra", "timeout", "locator_error"].includes(failure?.classification) ||
        !["passed", "failed"].includes(test.status)) return incomplete(caseId);
    const severity = classifySeverity(test);
    return {
      caseId, expectedCount: 1, executedCount: 1, status: test.status, severity,
      redline: severity === "P0", failedAssertion: failure?.errorHead,
      hitRate: failure ? `${1 + failure.reruns.failed}/${1 + reruns.length}` : "0/1",
      reproCommand: `FC_SEED=${seed} FC_NUM_RUNS=${runs} npx vitest run -c ${configFor(file)} ${file}`,
    };
  });
  return { rows, triage };
}

// Use the pipeline CLI for its trusted ancestry check, live router and offline verifier.
async function candidate(report, failure) {
  const dir = mkdtempSync(join(tmpdir(), "flywheel-fix-"));
  try {
    const input = join(dir, "triage.json");
    const output = join(dir, "bundle.json");
    writeFileSync(input, JSON.stringify(report), { mode: 0o600 });
    await exec(process.execPath, [fileURLToPath(new URL("./autofix-pipeline.mjs", import.meta.url)),
      "--report", input, "--fingerprint", failure.fingerprint, "--output", output], limits);
    return JSON.parse(readFileSync(output, "utf8"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function validateLimit(maxPrsPerRun) {
  if (!Number.isInteger(maxPrsPerRun) || maxPrsPerRun < 0 || maxPrsPerRun > 2) {
    throw new Error("maxPrsPerRun must be 0, 1 or 2");
  }
}

export async function draftRepairs(reports, {
  maxPrsPerRun = 2, publishPr = false, pipeline = candidate, open = openPr,
} = {}) {
  validateLimit(maxPrsPerRun);
  const queue = reports.flatMap(report => report.failures.map(failure => ({ report, failure })));
  queue.sort((a, b) => a.failure.severity.localeCompare(b.failure.severity));
  const seen = new Set();
  const results = [];
  for (const { report, failure } of queue) {
    if (results.length >= maxPrsPerRun) break;
    const { fingerprint, file, testName, kind, failureType, reruns } = failure;
    // Accept deterministic nightly cases and src/**/*.model.test.ts fault-chain suites only.
    if (!eligibleFailure(failure) || !validRepoPath(file) || !failure.errorHead ||
        failureFingerprint(file, testName, failure.errorHead) !== fingerprint ||
        failure.replayable === false || failure.attribution !== "regression" ||
        failure.visual || failure.flaky || failure.infra || failure.cu ||
        !isEligibleTestFile(file) ||
        /(?:^|[^a-z])(?:visual|cu|computer[-_ ]?use|flaky|infra|l3-gui|screenshot|perf)(?:[^a-z]|$)/i
          .test([file, testName, kind, failureType, failure.source, failure.track, failure.type, failure.category].join(" ")) ||
        reruns?.attempted !== 3 || reruns.matched !== 3 || seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    try {
      const bundle = await pipeline(report, failure);
      if (!bundle.readyToPublish || bundle.status !== "approved" ||
          bundle.failure?.fingerprint !== fingerprint || !guardDiff(bundle.patch).passed) {
        results.push({ fingerprint, status: "blocked" });
        continue;
      }
      const { status, url } = await open({ bundle, publish: publishPr === true });
      results.push({ fingerprint, status, url });
    } catch {
      results.push({ fingerprint, status: "error" });
    }
  }
  return results;
}

// Host wrappers may emit case arrays or a native SSH/Computer Use report.
export function hostRows(report) {
  if (Array.isArray(report)) return report;
  if (!Array.isArray(report?.samples)) return [report];
  return report.samples.map(({ path, status, summary }) => ({
    caseId: path, expectedCount: 1, executedCount: status === "incomplete" ? 0 : 1,
    status: status === "completed" ? "passed" : status === "findings" ? "failed" : "incomplete",
    failedAssertion: status === "completed" ? "" : summary,
  }));
}

function hostRunner(program) {
  return async ({ runId, commit }) => {
    const env = { ...process.env, E2E_RUN_ID: runId, E2E_COMMIT: commit };
    try {
      const { stdout } = program.endsWith(".mjs")
        ? await exec(process.execPath, [program], { ...limits, env })
        : await exec(program, [], { ...limits, env });
      return hostRows(JSON.parse(stdout));
    } catch (error) {
      // Host runners also emit their structured verdict on non-green exit.
      if (error.code !== 1) throw error;
      const rows = hostRows(JSON.parse(error.stdout));
      if (rows.every(row => row.status === "passed")) throw error;
      return rows;
    }
  };
}

export async function runFlywheelCycle({
  runId = randomUUID(),
  commit = (() => { try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return "working-tree"; } })(),
  env = process.platform + "-" + process.arch, artifactId = commit,
  seed = dailySeed(), runs = 1000, models = globSync(["tests/nightly/**/*.model*.test.ts", "src/**/*.model.test.ts"]).sort(),
  mac, sample, model = runModel, index, path = indexPath, ...options
} = {}) {
  if (!Number.isSafeInteger(seed) || Math.abs(seed) > 2147483647 || !Number.isSafeInteger(runs) || runs < 1) {
    throw new Error("Invalid seed or iteration count");
  }
  validateLimit(options.maxPrsPerRun ?? 2);
  index ??= await import("./run-index.mjs");
  const context = Object.freeze({ runId, commit, env, artifactId });
  const jobs = models.map(file => ({
    track: tracks[0], file, run: () => model(file, { ...context, seed, runs, ...options }),
  }));
  if (!jobs.length) jobs.push({ track: tracks[0], file: "model-discovery", run: () => ({ rows: [] }) });
  if (mac) jobs.push({ track: tracks[1], run: async () => ({ rows: await mac(context) }) });
  if (sample) jobs.push({ track: tracks[2], run: async () => ({ rows: await sample(context) }) });

  const outcomes = await Promise.all(jobs.map(async ({ track, file, run }) => {
    const info = { ...context, track };
    try {
      const { rows, triage } = await run();
      if (!Array.isArray(rows) || !rows.length) throw new Error("Missing results");
      const records = rows.map(row => {
        if (row.commit && row.commit !== commit) return buildRecord(info, incomplete(row.caseId || track));
        const record = buildRecord({ ...info, env: row.env ?? env, artifactId: row.artifactId ?? artifactId }, row);
        index.validateIndexRecord(record);
        return record;
      });
      return { records, triage };
    } catch {
      const record = buildRecord(info, incomplete(file ?? track));
      index.validateIndexRecord(record);
      return { records: [record] };
    }
  }));
  const records = outcomes.flatMap(result => result.records);
  const history = await index.readIndexRecords(path);
  await index.appendIndexRecords(path, records);
  // A weekly sample may have no observation in yesterday's run. Keep the
  // latest conclusive run per case, including all failures from that run.
  const previous = new Map();
  for (const row of history) {
    if (row.status !== "failed" && !(row.status === "passed" && row.executedCount > 0)) continue;
    const key = JSON.stringify([row.env, row.track, row.caseId]);
    const prior = previous.get(key);
    if (prior?.runId !== row.runId || row.status === "failed") previous.set(key, row);
  }
  const changes = index.diffRuns(records, [...previous.values()]);
  const summary = changes.shouldNotify ? index.renderChangeDigest(changes, context) : "";
  const reports = [];
  for (const { records, triage } of outcomes) {
    if (triage?.head !== commit) continue;
    const failed = new Set(records.filter(row => row.status === "failed" && row.reproCommand).map(row => row.caseId));
    reports.push({ ...triage, failures: triage.failures.filter(item => failed.has(item.file + "#" + item.testName)) });
  }
  const repairs = await draftRepairs(reports, options);
  return { seed, records, changes, summary, repairs };
}

async function cli() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, model: { type: "string", multiple: true },
    seed: { type: "string" }, runs: { type: "string" }, index: { type: "string" },
    mac: { type: "string" }, sample: { type: "string" }, "last-green": { type: "string" },
    "baseline": { type: "string" }, "publish-pr": { type: "boolean" }, "max-prs": { type: "string" },
  } });
  if (values.help) {
    console.log(`node scripts/autotest/run-flywheel-cycle.mjs [--model FILE ...] [--seed INT] [--runs N] [--index FILE]
  [--mac EXECUTABLE] [--sample EXECUTABLE] [--last-green SHA --baseline VITEST_JSON] [--max-prs 0..2] [--publish-pr]
Host executables print JSON case arrays or native SSH/CU reports. Schedule --sample weekly or before release.
Use a trusted last-green Vitest report for repair. Draft publication defaults to dry run.`);
    return;
  }
  const result = await runFlywheelCycle({
    models: values.model, seed: Number(values.seed ?? process.env.FC_SEED ?? dailySeed()),
    runs: Number(values.runs ?? 1000), path: values.index,
    mac: values.mac && hostRunner(values.mac), sample: values.sample && hostRunner(values.sample),
    lastGreen: values["last-green"], lastGreenReport: values.baseline && JSON.parse(readFileSync(values.baseline, "utf8")),
    publishPr: values["publish-pr"], maxPrsPerRun: Number(values["max-prs"] ?? 2),
  });
  if (result.summary) console.log(result.summary);
  for (const repair of result.repairs) {
    if (repair.status === "published" || repair.status === "error") {
      console.log(`- Draft ${repair.fingerprint.slice(0, 12)}: ${repair.status} ${repair.url ?? ""}`.trimEnd());
    }
  }
  if (result.records.some(row => row.status !== "passed") || result.repairs.some(item => item.status === "error")) {
    process.exitCode = 1;
  }
}

if (import.meta.main) cli().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
