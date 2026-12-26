import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { redactLogText } from "./run-local-nightly.mjs";

const severityFile = new URL("../../tests/nightly/severity.yml", import.meta.url);

export function redactText(input, env = process.env) {
  let text = String(input ?? "");
  for (const [name, value] of Object.entries(env)) {
    if (/(?:_KEY|_TOKEN|_SECRET|_PASSWORD|_CREDENTIALS|^GH_ENTERPRISE_TOKEN)$/i.test(name) && value?.length >= 8) {
      text = text.replaceAll(value, "[REDACTED]");
    }
  }
  return redactLogText(text)
    .replace(/\b(?:AIza[\w-]{30,}|glpat-[\w-]{16,})\b/g, "[REDACTED]")
    .replace(/(?:密码|口令|密钥|令牌|passphrase)\s*(?:是|为|[:：=])\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/giu, "[REDACTED]");
}

// The rules use mappings, string scalars, indented lists and inline lists of scalars.
export function parseSeverityYaml(content) {
  const rules = Object.create(null);
  const stack = [{ indent: -2, node: rules }];
  const lines = content.replaceAll("\r", "").split("\n")
    .filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  for (const [index, line] of lines.entries()) {
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    const entry = /^(?:"([^"]+)"|([A-Za-z_][\w]*)):(?: +(.*))?$/.exec(body);
    while (stack.at(-1).indent >= indent) stack.pop();
    const parent = stack.at(-1);
    if (indent !== parent.indent + 2) throw new Error("Invalid severity indentation");
    if (body.startsWith("- ") && Array.isArray(parent.node)) {
      parent.node.push(body.slice(2));
      continue;
    }
    if (!entry || Array.isArray(parent.node)) throw new Error("Unsupported severity YAML entry");
    const key = entry[1] ?? entry[2];
    if (Object.hasOwn(parent.node, key)) throw new Error("Duplicate severity rule");
    const value = entry[3];
    if (value !== undefined) {
      parent.node[key] = value.startsWith("[") && value.endsWith("]")
        ? value.slice(1, -1).split(",").map((item) => item.trim())
        : value;
    } else {
      const node = lines[index + 1]?.startsWith(`${" ".repeat(indent + 2)}- `) ? [] : Object.create(null);
      parent.node[key] = node;
      stack.push({ indent, node });
    }
  }
  if (rules.priority?.join(",") !== "title,path,failure_type" ||
      !rules.titles || !rules.paths || !Array.isArray(rules.failure_types?.infra) || !rules.default) {
    throw new Error("Incomplete severity rules");
  }
  return rules;
}

export function loadSeverityRules(path = severityFile) {
  return parseSeverityYaml(readFileSync(path, "utf8"));
}

function globMatches(file, pattern) {
  const braces = /\{([^{}]+)\}/.exec(pattern);
  if (braces) return braces[1].split(",").some((part) => globMatches(file, pattern.replace(braces[0], part)));
  if (pattern.endsWith("/**")) return file.startsWith(pattern.slice(0, -2));
  return file === pattern;
}

function isRedline({ title, testName, error }) {
  const marker = /\b(?:duplicate[ _-]+approvals?|stale[ _-]+approvals?|silent[ _-]+resend|data[ _-]+loss)\b|重复审批|旧审批错发新终端|静默重发|数据丢失/i;
  return /^\[REDLINE\]/i.test(title) || [title, testName, error].some((text) => text && marker.test(text));
}

export function classifySeverity(test, rules = loadSeverityRules()) {
  if (isRedline(test)) return "P0";
  const { file, title, sourceFile } = test;
  for (const [prefix, severity] of Object.entries(rules.titles)) {
    if (title?.startsWith(prefix)) return severity;
  }
  for (const candidate of [file, sourceFile]) {
    if (!candidate) continue;
    for (const [severity, patterns] of Object.entries(rules.paths)) {
      if (patterns.some((pattern) => globMatches(candidate, pattern))) return severity;
    }
  }
  return rules.default;
}

export function normalizeErrorHead(message) {
  const text = redactText(message).trim();
  return (text.split("\n").map((line) => line.trim()).find(Boolean) ?? "")
    .toLowerCase()
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, "<uuid>")
    .replace(/(?:[a-z]:)?[\\/](?:private[\\/])?(?:tmp|var[\\/]folders|__w|work|home[\\/]runner[\\/]work)[\\/][^\s'")]+/gi, "<path>")
    .replace(/\b\d{4}-\d\d-\d\dt\d\d:\d\d:\d\d(?:\.\d+)?z\b/g, "<time>")
    .replace(/:\d+:\d+\b/g, ":<location>")
    .replace(/\s+/g, " ")
    .replace(/\[redacted\]/g, "[REDACTED]")
    .slice(0, 500);
}

export function failureFingerprint(file, testName, normalizedErrorHead) {
  return createHash("sha256").update([file, testName, normalizedErrorHead].join("\0")).digest("hex");
}

function repositoryPath(file, root) {
  const path = file.replaceAll("\\", "/");
  if (!isAbsolute(path)) return path.replace(/^\.\//, "");
  const fromRoot = relative(root, path);
  if (!fromRoot.startsWith("../") && fromRoot !== "..") return fromRoot;
  // Vitest may report a different absolute path for an isolated checkout.
  return /(?:^|\/)((?:tests|src)\/.+)$/.exec(path)?.[1] ?? "(external suite)";
}

export function readTestCases(report, root = process.cwd()) {
  if (!Array.isArray(report?.testResults)) throw new Error("Invalid Vitest JSON report");
  const cases = new Map();
  for (const result of report.testResults) {
    if (typeof result.name !== "string") throw new Error("Invalid Vitest file result");
    const file = repositoryPath(result.name, root);
    const assertions = result.assertionResults ?? [];
    const tests = assertions.length || result.status !== "failed" ? assertions :
      [{ fullName: "(suite setup)", status: "failed", failureMessages: [result.message], suiteFailure: true }];
    for (const test of tests) {
      const testName = redactText(test.fullName || test.title || "(unnamed)");
      const error = (test.failureMessages ?? []).filter(Boolean).join("\n\n");
      const sourceFile = /\bat [^\n]*?(?:\/|\s)(src\/[\w./-]+\.[cm]?[jt]sx?):\d+/m.exec(error)?.[1];
      const record = {
        file: redactText(file), testName, title: redactText(test.title ?? testName),
        status: test.status, error: redactText(error).slice(0, 16_000), errorHead: normalizeErrorHead(error),
        sourceFile, suiteFailure: Boolean(test.suiteFailure),
      };
      const key = JSON.stringify([record.file, testName]);
      const previous = cases.get(key);
      if (previous) {
        // Keep a failure visible while withholding repair for a title that cannot be targeted uniquely.
        cases.set(key, { ...(previous.status === "failed" ? previous : record), ambiguous: true });
      } else {
        cases.set(key, record);
      }
    }
  }
  return cases;
}

function failureType(error, rules) {
  const terms = rules.failure_types.infra;
  const infra = terms.some((term) => new RegExp(`\\b${term.replace(/[^a-z0-9 ]/gi, "")}\\b`, "i").test(error));
  if (infra) return "infra";
  if (/\blocator_error\b|strict mode violation|(?:locator|locator\()[^\r\n]*(?:not found|resolved to|waiting for)/i.test(error)) return "locator_error";
  if (/\btimeout\b|timed out/i.test(error)) return "timeout";
  if (/\bexpected_(?:business_)?rejection\b|\bbusiness_rejection\b/i.test(error)) return "expected_business_rejection";
}

export function triageReport({
  report, reruns = [], lastGreenReport, rules = loadSeverityRules(), root = process.cwd(),
  head = null, lastGreen = null, timezone = process.env.TZ ?? null,
}) {
  const attempts = reruns.map((run) => readTestCases(run, root));
  const baseline = lastGreenReport ? readTestCases(lastGreenReport, root) : new Map();
  const failures = [];
  for (const [key, test] of readTestCases(report, root)) {
    if (test.status !== "failed") continue;
    const redline = isRedline(test);
    const severity = classifySeverity(test, rules);
    const evidence = attempts.map((run) => run.get(key));
    const observed = evidence.filter((run) => ["passed", "failed"].includes(run?.status)).length;
    const matched = evidence.filter((run) => run?.status === "failed" && run.errorHead === test.errorHead).length;
    const failed = evidence.filter((run) => run?.status === "failed").length;
    const hitRate = observed ? `${matched}/${observed}` : "1/1";
    const complete = evidence.length === 3 && observed === 3;
    const baselineCase = baseline.get(key);
    const previous = baselineCase?.ambiguous ? undefined : baselineCase?.status;
    const passesOnLastGreen = previous === "passed" ? true : previous === "failed" ? false : null;
    const attribution = previous === "passed" ? "regression" : previous === "failed" ? "preexisting" : "unknown";
    const records = [test, ...evidence, baselineCase];
    const types = records.map((record) => failureType(record?.error ?? "", rules));
    let classification = types.includes("infra") ? "infra" : types.find(Boolean);
    if (!classification) {
      if (records.some((record) => record?.ambiguous)) classification = "ambiguous_test";
      else if (test.suiteFailure) classification = "suite_error";
      else if (!complete) classification = "unverified";
      else if (matched === 3) classification = "deterministic";
      else if (failed === 3) classification = "unstable_fingerprint";
      else if (redline) classification = "intermittent_redline";
      else if (failed === 0) classification = "not_reproduced";
      else classification = "flaky";
    }
    const reason =
      classification !== "deterministic" ? classification :
        attribution === "preexisting" ? "preexisting" :
          !["P0", "P1"].includes(severity) ? severity :
            attribution !== "regression" ? "last_green_unverified" :
              !test.errorHead ? "missing_error_head" : null;
    const { file, testName, error, errorHead, sourceFile } = test;
    failures.push({
      file, testName, severity, redline, hitRate, attribution, classification, passesOnLastGreen,
      fingerprint: failureFingerprint(file, testName, errorHead), error, errorHead, sourceFile,
      reruns: { attempted: attempts.length, failed, matched },
      autofix: reason ? `skipped:${reason}` : "eligible",
    });
  }
  return { version: 1, head, lastGreen, timezone: timezone && redactText(timezone), failures };
}

export const markdownText = (value) => redactText(value)
  .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
  .replace(/[\\`*_{}[\]<>|!~#@()&]/g, "\\$&");

export function renderNightlyReport(report) {
  return [
    "# Nightly triage",
    "",
    `- Tested commit ${markdownText(report.head ?? "unknown")}`,
    `- Last green ${markdownText(report.lastGreen ?? "unavailable")}`,
    `- Time zone ${markdownText(report.timezone ?? "default")}`,
    "",
    "| Severity | Hit rate | Attribution | Test | Classification | Last green passes | Autofix | Fingerprint |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...report.failures.map((failure) => [
      failure.redline ? `${failure.severity} REDLINE` : failure.severity,
      failure.hitRate ?? "unknown", failure.attribution ?? "unknown", `${failure.file} / ${failure.testName}`,
      failure.classification, failure.passesOnLastGreen ?? "unknown", failure.autofix, failure.fingerprint,
    ]).map((row) => `| ${row.map(markdownText).join(" | ")} |`),
    ...report.failures.flatMap((failure) => ["", `### ${markdownText(failure.fingerprint)}`, "", markdownText(failure.errorHead)]),
    "",
  ].join("\n");
}

function cli() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean" }, report: { type: "string" }, rerun: { type: "string", multiple: true },
    "last-green-report": { type: "string" }, "last-green": { type: "string" },
    head: { type: "string" }, severity: { type: "string" }, "output-dir": { type: "string", default: "." },
  } });
  if (values.help) {
    console.log("Usage: node scripts/autotest/triage.mjs --report FILE [--rerun FILE (repeat x3)] [--last-green-report FILE --last-green SHA] [--head SHA] [--severity FILE] [--output-dir DIR]");
    return;
  }
  if (!values.report) throw new Error("--report is required");
  for (const sha of [values.head, values["last-green"]]) {
    if (sha !== undefined && !/^[0-9a-f]{40}$/.test(sha)) throw new Error("Expected full commit SHA");
  }
  const json = (path) => JSON.parse(readFileSync(path, "utf8"));
  const report = triageReport({
    report: json(values.report), reruns: (values.rerun ?? []).map(json),
    lastGreenReport: values["last-green-report"] && json(values["last-green-report"]),
    rules: loadSeverityRules(values.severity), head: values.head, lastGreen: values["last-green"],
    root: resolve("."),
  });
  mkdirSync(values["output-dir"], { recursive: true });
  writeFileSync(join(values["output-dir"], "nightly-report.json"), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(values["output-dir"], "nightly-report.md"), renderNightlyReport(report), { mode: 0o600 });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    cli();
  } catch {
    console.error("Triage failed. Check the report format, rules and CLI inputs.");
    process.exitCode = 1;
  }
}
