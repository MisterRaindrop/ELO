import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { redactLogText } from "./run-local-nightly.mjs";

const statuses = new Set(["passed", "failed", "skipped", "incomplete", "timeout"]);
const identifiers = ["runId", "commit", "artifactId", "env", "track", "caseId"];
const details = ["severity", "hitRate", "failedAssertion", "reproCommand"];
const fields = new Set([...identifiers, ...details, "status", "expectedCount", "executedCount", "redline", "artifacts"]);

// Return a copy so callers can retain the runner's original verdict.
export function validateIndexRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("Expected a run index object");
  }
  for (const field of Object.keys(record)) {
    if (!fields.has(field)) throw new TypeError(`Unknown index field: ${field}`);
  }
  for (const field of [...identifiers, ...details]) {
    if (typeof record[field] !== "string" || (identifiers.includes(field) && !record[field].trim())) {
      throw new TypeError(`Invalid ${field}`);
    }
  }
  if (!statuses.has(record.status)) throw new TypeError("Invalid status");
  for (const field of ["expectedCount", "executedCount"]) {
    if (!Number.isSafeInteger(record[field]) || record[field] < 0) throw new TypeError(`Invalid ${field}`);
  }
  if (typeof record.redline !== "boolean") throw new TypeError("Invalid redline");
  if (!Array.isArray(record.artifacts) || !record.artifacts.every(path => typeof path === "string")) {
    throw new TypeError("Invalid artifacts");
  }
  const result = { ...record };
  if (result.status === "passed" && result.expectedCount > 0 && result.executedCount === 0) {
    result.status = "incomplete";
  }
  return result;
}

function serializeRecord(record) {
  return JSON.stringify(record, (_, value) => typeof value === "string" ? redactLogText(value) : value);
}

export function appendIndexRecords(indexPath, records) {
  const lines = records.map(record => serializeRecord(validateIndexRecord(record)));
  if (!lines.length) return;
  mkdirSync(dirname(indexPath), { recursive: true });
  appendFileSync(indexPath, lines.join("\n") + "\n", { mode: 0o600 });
}

function parseRecords(input) {
  const records = [];
  for (const [index, line] of input.split("\n").entries()) {
    if (!line.trim()) continue;
    try {
      records.push(validateIndexRecord(JSON.parse(line)));
    } catch (cause) {
      throw new Error(`Invalid run index at line ${index + 1}`, { cause });
    }
  }
  return records;
}

export function readIndexRecords(indexPath) {
  let input;
  try {
    input = readFileSync(indexPath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  return parseRecords(input);
}

function caseKey({ env, track, caseId }) {
  return JSON.stringify([env, track, caseId]);
}

export function diffRuns(currentRecords, previousRecords = []) {
  const previousFailures = new Set(previousRecords.map(validateIndexRecord)
    .filter(record => record.status === "failed").map(caseKey));
  const current = currentRecords.map(validateIndexRecord);
  // A passing retry cannot erase a failure from the same run.
  const failures = new Set(current.filter(record => record.status === "failed").map(caseKey));
  const newFailures = [];
  const redlineFailures = [];
  const recoveries = [];
  const anomalies = [];
  for (const record of current) {
    const key = caseKey(record);
    if (record.status === "failed") {
      if (!previousFailures.has(key)) newFailures.push(record);
      if (record.redline) redlineFailures.push(record);
    } else if (record.status === "passed") {
      if (record.executedCount > 0 && previousFailures.has(key) && !failures.has(key)) {
        recoveries.push(record);
      }
    } else {
      anomalies.push(record);
    }
  }
  const shouldNotify = [newFailures, redlineFailures, recoveries, anomalies].some(group => group.length > 0);
  return { newFailures, redlineFailures, recoveries, anomalies, shouldNotify };
}

export function renderChangeDigest(diff, meta = {}) {
  const lines = ["# Nightly changes"];
  for (const field of ["runId", "commit", "artifactId", "env", "track"]) {
    if (meta[field]) lines.push(`- ${field}: ${meta[field]}`);
  }
  function section(title, records) {
    if (!records.length) return;
    lines.push("", `## ${title}`);
    for (const row of records) {
      lines.push(`- ${row.caseId} (${row.env}, ${row.track}) — ${row.status} ${row.executedCount}/${row.expectedCount} executed`);
      if (row.status === "failed") lines.push(`  - Severity: ${row.severity}, hit rate: ${row.hitRate}`);
      if (row.failedAssertion) lines.push(`  - Assertion: ${row.failedAssertion}`);
      if (row.reproCommand) lines.push(`  - Reproduce: ${row.reproCommand}`);
      for (const path of row.artifacts) lines.push(`  - Artifact: ${path}`);
    }
  }
  section("Redline failures", diff.redlineFailures);
  section("New failures", diff.newFailures.filter(row => !row.redline));
  section("Recoveries", diff.recoveries);
  section("Execution anomalies", diff.anomalies);
  if (!diff.shouldNotify) lines.push("", "No reportable changes.");
  return lines.map(line => redactLogText(line).replace(/[\r\n]+/g, " ")).join("\n");
}

function main([command, path, runId, previousId, ...extra]) {
  const usage = "Usage: run-index.mjs append INDEX < records.jsonl | read INDEX | diff INDEX RUN_ID [PREVIOUS_ID]";
  if (command === "--help") return console.log(usage);
  if (!path || extra.length || (command !== "diff" && runId)) throw new Error(usage);
  if (command === "append") return appendIndexRecords(path, parseRecords(readFileSync(0, "utf8")));
  if (command === "read") {
    for (const row of readIndexRecords(path)) console.log(serializeRecord(row));
    return;
  }
  if (command !== "diff" || !runId) throw new Error(usage);
  const records = readIndexRecords(path);
  function select(id) {
    const rows = records.filter(row => row.runId === id);
    if (!rows.length) throw new Error(`Unknown run: ${id}`);
    return rows;
  }
  const current = select(runId);
  const diff = diffRuns(current, previousId ? select(previousId) : []);
  if (diff.shouldNotify) console.log(renderChangeDigest(diff, { runId, commit: current[0].commit }));
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(redactLogText(error.message));
    process.exitCode = 1;
  }
}
