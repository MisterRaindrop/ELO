import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { arch, hostname, platform, release, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, stripVTControlCharacters } from "node:util";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const vitestArgs = ["vitest", "run", "--configLoader", "runner", "-c", "vitest.nightly.config.ts"];
const vitestGuiArgs = ["vitest", "run", "--configLoader", "runner", "-c", "vitest.gui.config.ts"];
const suites = {
  all: ["typecheck", "L1-specs", "L2-upgrade", "L1-infra", "L4-pipeline", "regressions", "bundle-metrics"],
  full: ["typecheck", "L1-specs", "L2-upgrade", "L1-infra", "L4-pipeline", "regressions", "L3-gui", "bundle-metrics"],
  code: ["typecheck", "L1-specs", "L1-infra", "L4-pipeline", "regressions"],
  upgrade: ["L2-upgrade"],
  gui: ["L3-gui"],
  quick: ["typecheck", "bundle-metrics"],
};

export const DEFAULT_STEP_TIMEOUT_S = 300;
export const DEFAULT_TOTAL_TIMEOUT_S = 1_200;
/** A temporary snapshot older than this is left over from a crashed or killed run. */
export const STALE_TEMP_MS = 6 * 60 * 60 * 1_000;
const KILL_GRACE_MS = 3_000;
const LOG_CAPTURE_LIMIT = 32 * 1024 * 1024;
const TEMP_PREFIX = "moshihub-nightly-";

export function buildNightlyPlan(suite = "all", root = repository) {
  if (!Object.hasOwn(suites, suite)) throw new Error(`Unknown suite: ${suite}`);
  const steps = {
    typecheck: { command: "npm", args: ["run", "typecheck"] },
    "L1-specs": { command: "npx", args: [...vitestArgs, "tests/nightly/L1-specs/"], vitest: true },
    "L2-upgrade": { command: "npx", args: [...vitestArgs, "tests/nightly/upgrade/"], vitest: true },
    "L1-infra": { command: "npx", args: [...vitestArgs, "tests/nightly/infra/"], vitest: true },
    "L4-pipeline": { command: "npx", args: [...vitestArgs, "tests/nightly/L4-pipeline/"], vitest: true },
    regressions: { command: "npx", args: [...vitestArgs, "tests/nightly/regressions/"], vitest: true },
    "L3-gui": { command: "npx", args: [...vitestGuiArgs], vitest: true },
    "bundle-metrics": { command: "node", args: ["scripts/autotest/measure-bundle.mjs", "--json"] },
  };
  return suites[suite].map((id) => {
    const step = { id, ...steps[id] };
    if (!step.vitest) return step;
    if (id === "regressions") {
      const directory = join(root, "tests/nightly/regressions");
      if (!existsSync(directory) || !readdirSync(directory, { recursive: true, withFileTypes: true })
        .some((entry) => entry.isFile() && /\.test\..+$/.test(entry.name))) {
        const reason = "No *.test.* files in tests/nightly/regressions/";
        return { ...step, status: "skipped", reason, skippedReason: reason, expectedCount: 0, executedCount: 0 };
      }
    }
    return { ...step, expectedCount: 1 };
  });
}

/** Return report steps with minimum required counts. Only passed and failed assertions ran. */
export function verifyExecutionCounts(steps, expectedMinimums = {}) {
  const results = steps.map((step) => {
    const minimum = expectedMinimums[step.id] ?? step.expectedCount ?? (step.vitest ? 1 : 0);
    const executedCount = step.tests
      ? step.tests.passed + step.tests.failed
      : step.executedCount ?? 0;
    const result = {
      ...step,
      expectedCount: minimum,
      executedCount,
      skippedReason: step.skippedReason ?? (step.status === "skipped" ? step.reason ?? "No reason given" : null),
    };
    if (minimum > 0 && (!Number.isSafeInteger(executedCount) || executedCount < minimum)
        && step.status !== "timeout" && step.status !== "failed") {
      result.status = "failed";
      result.reason = `Expected at least ${minimum} test(s), executed ${executedCount}`;
    }
    return result;
  });
  for (const [id, minimum] of Object.entries(expectedMinimums)) {
    if (minimum > 0 && !results.some((step) => step.id === id)) {
      results.push({ id, status: "failed", expectedCount: minimum, executedCount: 0,
        skippedReason: "Required step missing", reason: "Required step missing", durationMs: 0, exitCode: null });
    }
  }
  return results;
}

/** Arguments that make a Vitest step write exact counts and test locations to `jsonPath`. */
export function vitestReporterArgs(jsonPath, reporter = "./scripts/autotest/nightly-json-reporter.mjs") {
  return ["--reporter=default", `--reporter=${reporter}`, `--outputFile=${jsonPath}`, "--includeTaskLocation"];
}

// Credential-looking keys: snake, kebab and camel case (`api_key`, `refreshToken`, `dbPassword`).
const secretKey = /(?:api[_-]?key|token|secret|password|passwd|credential|private[_-]?key)s?$/i;
const secretFlag = /^--[\w-]*(?:token|secret|password|passwd|api-?key)/i;

function redactAssignments(text) {
  // Consume each maximal key once. Retrying a leading wildcard at every word boundary is
  // quadratic for long dot- or dash-delimited words that have no credential assignment.
  const keys = /[\w.-]+/g;
  const assignment = /\\?["']?[ \t]*[:=][ \t]*/y;
  const flagSeparator = /=[ \t]*|[ \t]+(?![ \t-])/y;
  const value = /\\"(?:[^"\\\r\n]|\\[^"\r\n])*(?:\\"|(?=[\r\n]|$))|"(?:[^"\\\r\n]|\\[^\r\n])*(?:"|(?=[\r\n]|$))|'[^'\r\n]*(?:'|(?=[\r\n]|$))|[^\s,;}&"'\\]+/y;
  const parts = [];
  let copied = 0;
  for (let key; (key = keys.exec(text));) {
    const separator = secretFlag.test(key[0]) ? flagSeparator : secretKey.test(key[0]) ? assignment : undefined;
    if (!separator) continue;
    separator.lastIndex = keys.lastIndex;
    if (!separator.test(text)) continue;
    const start = separator.lastIndex;
    value.lastIndex = start;
    if (!value.test(text)) continue;
    parts.push(text.slice(copied, start), "[REDACTED]");
    copied = keys.lastIndex = value.lastIndex;
  }
  return copied ? parts.join("") + text.slice(copied) : text;
}

export function redactLogText(input) {
  return redactAssignments(stripVTControlCharacters(String(input))
    // PEM private key blocks, also when the END line was cut off.
    .replace(/-----BEGIN ([A-Z0-9 ]*)PRIVATE KEY-----[\s\S]*?(?:-----END \1PRIVATE KEY-----|$)/g,
      "-----BEGIN $1PRIVATE KEY-----[REDACTED]-----END $1PRIVATE KEY-----")
    // Digest contains multiple comma-separated credentials, including the response hash.
    .replace(/(\bAuthorization\\?["']?[ \t]*[:=][ \t]*\\?["']?Digest)[ \t]+[^\r\n]*/gi, "$1 [REDACTED]")
    .replace(/(\bAuthorization\\?["']?[ \t]*[:=][ \t]*\\?["']?)(?!Digest\b)(?:(Basic|Bearer|Token|Negotiate)[ \t]+)?[^\s"',;\\]+/gi,
      (_, prefix, scheme) => `${prefix}${scheme ? `${scheme} ` : ""}[REDACTED]`)
    .replace(/\bBearer[ \t]+[^\s"'<>;,]+/gi, "Bearer [REDACTED]")
    .replace(/\bBasic[ \t]+[A-Za-z0-9+/]{8,}={0,2}/g, "Basic [REDACTED]")
    // URL credentials: keep the user, hide the password.
    .replace(/(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/[^\s/@:]+):[^\s/@]+@/gi, "$1:[REDACTED]@")
    // JSON Web Tokens.
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]*/g, "[REDACTED]")
    // Known token formats: OpenAI/Anthropic, GitHub, Slack, AWS access key ids.
    .replace(/\b(?:sk-[\w-]+|gh[oprsu]_[\w-]+|github_pat_[\w-]+|xox[abprs]-[\w-]+|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g, "[REDACTED]"));
}

export function redactReportJson(report) {
  return JSON.stringify(JSON.parse(report), (key, value) => {
    if (/^authorization$/i.test(key) || secretKey.test(key)) return "[REDACTED]";
    return typeof value === "string" ? redactLogText(value) : value;
  });
}

function logExcerpt(text) {
  const redacted = redactLogText(text.trim());
  const limit = 2_500;
  return redacted.length <= limit ? redacted : `[Earlier output omitted]\n${redacted.slice(-limit)}`;
}

function tableText(text) {
  return redactLogText(text).replaceAll("|", "\\|").replace(/[\r\n]+/g, " ");
}

const FAILS_CALL = /^\s*(?:it|test)(?:\.(?:concurrent|sequential|skip|only|each|for)\b(?:\([^)]*\))?)*\.fails\b/;

/**
 * Exact counts from a Vitest JSON report. `expectedFail` counts `it.fails` / `test.fails` cases
 * (Vitest reports a passing expected failure as plain "passed"), found from each test's location.
 */
export function summarizeVitestJson(report, readSource = (path) => readFileSync(path, "utf8")) {
  const counts = { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0, expectedFail: 0 };
  const skippedTests = [];
  const expectedFailTests = [];
  const sources = new Map();
  const sourceLines = (path) => {
    if (!sources.has(path)) {
      try {
        sources.set(path, readSource(path).split("\n"));
      } catch {
        sources.set(path, undefined);
      }
    }
    return sources.get(path);
  };
  for (const file of report?.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      counts.total += 1;
      const name = test.fullName || test.title || "(unnamed)";
      if (test.status === "passed") counts.passed += 1;
      else if (test.status === "failed") counts.failed += 1;
      else if (test.status === "todo") counts.todo += 1;
      else {
        counts.skipped += 1;
        skippedTests.push(name);
      }
      const line = test.location?.line ? sourceLines(file.name)?.[test.location.line - 1] : undefined;
      if (line !== undefined && FAILS_CALL.test(line)) {
        counts.expectedFail += 1;
        expectedFailTests.push(name);
      }
    }
  }
  return { ...counts, skippedTests, expectedFailTests };
}

/** The warnings a report must show: anything that could make a green run less than it looks. */
export function reportWarnings(report) {
  const warnings = [];
  if (report.git?.dirty) warnings.push("Working tree has uncommitted changes; results describe the working tree, not the commit.");
  for (const step of report.steps) {
    if (step.status === "skipped") warnings.push(`Step ${step.id} was skipped: ${step.reason ?? "no reason given"}`);
    const tests = step.tests;
    if (!tests) continue;
    if (tests.skipped > 0) {
      const names = tests.skippedTests.slice(0, 10).join("; ");
      warnings.push(`Step ${step.id} skipped ${tests.skipped} test(s): ${names}${tests.skipped > 10 ? "; …" : ""}`);
    }
    if (tests.expectedFail > 0) {
      warnings.push(`Step ${step.id} has ${tests.expectedFail} expected failure(s) (it.fails), known bugs counted as passing: ${tests.expectedFailTests.slice(0, 10).join("; ")}`);
    }
    if (tests.todo > 0) warnings.push(`Step ${step.id} has ${tests.todo} todo test(s).`);
  }
  return warnings;
}

const count = (tests, key) => tests ? String(tests[key]) : "—";

export function renderNightlyMarkdown(report) {
  const warnings = report.warnings ?? reportWarnings(report);
  const lines = [
    "# Moshi Hub local nightly",
    "",
    `- Started: ${report.startedAt}`,
    `- Finished: ${report.finishedAt}`,
    `- Status: **${report.status}**`,
    `- Suite: ${report.suite}`,
    `- Git: ${tableText(report.git.branch)} @ ${report.git.sha}${report.git.dirty === undefined ? "" : ` (dirty: ${report.git.dirty})`}`,
    `- Node: ${report.node}`,
    `- OS: ${report.platform} ${report.osRelease} (${report.arch})`,
    ...(report.timeouts ? [`- Timeouts: ${report.timeouts.stepSeconds}s per step, ${report.timeouts.totalSeconds}s per run`] : []),
    ...(report.logDirectory ? [`- Full logs: ${tableText(report.logDirectory)}`] : []),
    "",
    "## Steps",
    "",
    "| Step | Status | Duration (s) | Exit code | Passed | Failed | Skipped | Todo | Expected fail | Minimum | Executed |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...report.steps.map((step) => `| ${step.id} | ${step.status} | ${(step.durationMs / 1_000).toFixed(2)} | ${step.exitCode ?? "—"} | ${count(step.tests, "passed")} | ${count(step.tests, "failed")} | ${count(step.tests, "skipped")} | ${count(step.tests, "todo")} | ${count(step.tests, "expectedFail")} | ${step.expectedCount ?? "—"} | ${step.executedCount ?? "—"} |`),
  ];

  const totals = report.steps.filter((step) => step.tests).reduce((sum, { tests }) => {
    for (const key of ["total", "passed", "failed", "skipped", "todo", "expectedFail"]) sum[key] += tests[key];
    return sum;
  }, { total: 0, passed: 0, failed: 0, skipped: 0, todo: 0, expectedFail: 0 });
  if (totals.total > 0) {
    lines.push("", `Vitest totals: ${totals.total} tests — ${totals.passed} passed, ${totals.failed} failed, ${totals.skipped} skipped, ${totals.todo} todo, ${totals.expectedFail} expected fail.`);
  }

  const reasons = report.steps.filter((step) => step.reason);
  if (reasons.length) {
    lines.push("", "## Step notes", "", ...reasons.map((step) => `- ${step.id}: ${tableText(step.reason)}`));
  }

  lines.push("", "## Warnings", "");
  if (warnings.length) lines.push(...warnings.map((warning) => `- ⚠️ Warning: ${tableText(warning)}`));
  else lines.push("None.");

  if (report.bundleMetrics) {
    const { workspace, archiveTotals, apps } = report.bundleMetrics;
    const rows = [
      ...Object.values(workspace), ...Object.values(archiveTotals),
      ...apps.flatMap((app) => [
        app, app.frameworks, app.asar, app.asarUnpacked, ...app.resourceGroups, ...app.extraResources,
      ]),
    ];
    lines.push("", "## Bundle sizes", "", "| Path | MB |", "| --- | ---: |",
      ...rows.map((row) => `| ${tableText(row.path)} | ${row.present ? row.mb.toFixed(3) : "Missing"} |`));
  }

  const failures = report.steps.filter((step) => (step.status === "failed" || step.status === "timeout") && step.log);
  if (failures.length) {
    lines.push("", "## Failure logs");
    for (const step of failures) {
      const log = redactLogText(step.log);
      const fence = "~".repeat(Math.max(3, ...(log.match(/~+/g) ?? []).map((run) => run.length + 1)));
      lines.push("", `### ${step.id}`, "", ...(step.logFile ? [`Full log: ${tableText(step.logFile)}`, ""] : []), fence, log, fence);
    }
  }
  return lines.join("\n") + "\n";
}

function isolatedEnvironment(home, temporary) {
  const path = [dirname(process.execPath), process.env.PATH, "/usr/bin:/bin:/usr/sbin:/sbin"]
    .filter(Boolean).join(delimiter);
  return {
    PATH: path,
    HOME: home,
    TMPDIR: temporary,
    TMP: temporary,
    TEMP: temporary,
    TMUX_TMPDIR: temporary,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    npm_config_cache: join(home, ".npm"),
    npm_config_userconfig: join(home, ".npmrc"),
    npm_config_globalconfig: join(home, "npm-globalrc"),
    npm_config_offline: "true",
    ...(process.env.TZ ? { TZ: process.env.TZ } : {}),
    // Replay controls and the explicit opt-in for sandboxes that forbid socket bind.
    ...Object.fromEntries(["FC_SEED", "FC_NUM_RUNS", "NIGHTLY_ROTATE_SEED", "MOSHI_ALLOW_SOCKET_SKIP"]
      .filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]])),
    MOSHI_AUTOTEST_ISOLATED: "1",
    CI: "true",
  };
}

function git(args, cwd, env, optional = false) {
  const result = spawnSync("git", args, { cwd, env, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 60_000 });
  if (result.status === 0) return result.stdout;
  if (optional) return "";
  throw new Error(result.error?.message || result.stderr.trim() || "Git command failed");
}

function pathInside(root, location) {
  const difference = relative(root, location);
  return !isAbsolute(difference) && difference !== ".." && !difference.startsWith(`..${sep}`);
}

function copyEntry(source, target, root) {
  const entry = lstatSync(source, { throwIfNoEntry: false });
  if (!entry) return;
  if (entry.isDirectory()) {
    mkdirSync(target, { recursive: true });
    for (const name of readdirSync(source)) {
      copyEntry(join(source, name), join(target, name), root);
    }
  } else if (entry.isFile()) {
    copyFileSync(source, target, constants.COPYFILE_FICLONE);
  } else if (entry.isSymbolicLink()) {
    const destination = resolve(dirname(source), readlinkSync(source));
    if (!pathInside(root, destination)) throw new Error(`External symlink in snapshot: ${relative(root, source)}`);
    // Rebase even absolute links so writes can only reach the snapshot.
    symlinkSync(relative(dirname(source), destination) || ".", target);
  }
}

/** Build output and reports are skipped only at the top level; `src/**\/out/` is source like any other. */
const SKIPPED_TOP_LEVEL = new Set(["out", "release", "reports"]);
const SKIPPED_ANYWHERE = new Set([".git", ".moshi", "node_modules"]);

export function snapshotSkips(path) {
  const parts = path.split("/");
  return SKIPPED_TOP_LEVEL.has(parts[0])
    || parts.some((part) => SKIPPED_ANYWHERE.has(part) || part === ".env" || part.startsWith(".env."));
}

function copyWorkspace(source, workspace, outDir, env) {
  const paths = git(["ls-files", "--cached", "--others", "--exclude-standard", "-z"], source, env)
    .split("\0").filter(Boolean);
  for (const path of new Set(paths)) {
    if (snapshotSkips(path)) continue;
    const original = join(source, path);
    if (outDir !== source && pathInside(outDir, original)) continue;
    const entry = lstatSync(original, { throwIfNoEntry: false });
    // Gitlinks identify submodule directories. Copy only the files listed by Git.
    if (!entry || entry.isDirectory()) continue;

    // A tracked path may have been replaced in the working tree by a symlink to a directory.
    if (realpathSync(dirname(original)) !== dirname(original)) {
      throw new Error(`Symlinked parent in snapshot: ${path}`);
    }
    const target = join(workspace, path);
    mkdirSync(dirname(target), { recursive: true });
    copyEntry(original, target, source);
  }
  copyEntry(join(source, "node_modules"), join(workspace, "node_modules"), source);
}

function killGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") {
      try {
        child.kill(signal);
      } catch {
        // Already gone.
      }
    }
  }
}

const activeChildren = new Set();

/**
 * Runs one command in its own process group and resolves with its output. After `timeoutMs` the
 * whole group (the command and everything it started) gets SIGTERM, then SIGKILL.
 */
export function runCommand(command, args, { cwd, env, timeoutMs, killGraceMs = KILL_GRACE_MS }) {
  return new Promise((done) => {
    const chunks = [];
    const stdoutChunks = [];
    let captured = 0;
    let truncated = false;
    let timedOut = false;
    let settled = false;
    let exit = { code: null, signal: null };
    let spawnError;
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    activeChildren.add(child);
    const collect = (into) => (chunk) => {
      if (captured + chunk.length > LOG_CAPTURE_LIMIT) {
        truncated = true;
        return;
      }
      captured += chunk.length;
      chunks.push(chunk);
      into?.push(chunk);
    };
    child.stdout.on("data", collect(stdoutChunks));
    child.stderr.on("data", collect());
    let killTimer;
    let drainTimer;
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child, "SIGTERM");
      killTimer = setTimeout(() => killGroup(child, "SIGKILL"), killGraceMs);
    }, Math.max(1, timeoutMs));
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
      activeChildren.delete(child);
      // Whatever the command left running in its group goes with it.
      killGroup(child, "SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      const output = Buffer.concat(chunks).toString("utf8") + (truncated ? "\n[Output beyond 32 MB was not captured]\n" : "");
      done({ ...exit, timedOut, output, stdout: Buffer.concat(stdoutChunks).toString("utf8"), error: spawnError });
    };
    child.on("error", (error) => {
      spawnError = error;
      finish();
    });
    child.on("exit", (code, signal) => {
      exit = { code, signal };
      // A grandchild that left the group can keep the pipes open; do not wait for it forever.
      drainTimer = setTimeout(finish, 2_000);
    });
    child.on("close", (code, signal) => {
      exit = { code: exit.code ?? code, signal: exit.signal ?? signal };
      finish();
    });
  });
}

function vitestJsonPath(logDirectory, step) {
  return join(logDirectory, `${step.id}.vitest.json`);
}

async function runStep(step, { source, workspace, env, timeoutMs, logDirectory }) {
  const bundleStep = step.id === "bundle-metrics";
  const jsonPath = step.vitest ? vitestJsonPath(logDirectory, step) : undefined;
  const args = bundleStep ? [...step.args, "--root", source] : step.vitest ? [...step.args, ...vitestReporterArgs(jsonPath)] : step.args;
  const started = performance.now();
  const result = await runCommand(bundleStep ? process.execPath : step.command, args, { cwd: workspace, env, timeoutMs });
  let status = result.timedOut ? "timeout" : result.code === 0 ? "passed" : "failed";
  let reason;
  let bundleMetrics;
  let tests;
  const notes = [];
  if (result.timedOut) notes.push(`Timed out after ${Math.round(timeoutMs / 1_000)} s; the process group was killed.`);
  if (step.vitest && status !== "timeout") {
    try {
      tests = summarizeVitestJson(JSON.parse(readFileSync(jsonPath, "utf8")));
    } catch (error) {
      notes.push(`Vitest JSON report missing or unreadable (${error.message}).`);
      status = "failed";
      reason = "No Vitest JSON report: test counts cannot be verified";
    }
    if (tests?.failed > 0 && status === "passed") {
      status = "failed";
      reason = `${tests.failed} test(s) failed although Vitest exited 0`;
    }
  }
  if (bundleStep && status === "passed") {
    try {
      bundleMetrics = JSON.parse(result.stdout);
      if (bundleMetrics.schemaVersion !== 1) throw new Error("Unexpected bundle metrics schema");
      if (!bundleMetrics.workspace.release.present && !bundleMetrics.workspace.out.present) {
        status = "skipped";
        reason = "No build artifacts to measure: neither release/ nor out/ exists (run `npm run build:app` or `npm run package:mac` first)";
      }
    } catch {
      status = "failed";
      bundleMetrics = undefined;
      notes.push("Bundle measurement did not return valid metrics.");
    }
  }
  const [verified] = verifyExecutionCounts([{ ...step, tests, status, reason }]);
  status = verified.status;
  if (verified.reason && !reason) notes.push(verified.reason);
  const output = [result.error?.message, result.signal && `Signal: ${result.signal}`,
    bundleStep && status !== "failed" ? "" : result.output, ...notes].filter(Boolean).join("\n");
  const logFile = join(logDirectory, `${step.id}.log`);
  writeFileSync(logFile, redactLogText([
    `$ ${[step.command, ...args].join(" ")}`, result.output, ...notes,
    `[exit code ${result.code ?? "none"}${result.signal ? `, signal ${result.signal}` : ""}; status ${status}]`,
  ].filter(Boolean).join("\n")) + "\n", { mode: 0o600 });
  return {
    step: {
      ...verified,
      durationMs: Math.round(performance.now() - started),
      exitCode: result.code,
      logFile,
      log: logExcerpt(output),
    },
    bundleMetrics,
  };
}

function reportStamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** Claims `<outDir>/<stamp>/` for this run, moving a second on while that stamp is taken. */
function claimRunDirectory(outDir, started) {
  let timestamp = new Date(started);
  while (true) {
    const stamp = reportStamp(timestamp);
    if (!existsSync(join(outDir, `${stamp}.json`))) {
      try {
        mkdirSync(join(outDir, stamp), { mode: 0o700 });
        mkdirSync(join(outDir, stamp, "steps"), { mode: 0o700 });
        return stamp;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
    }
    timestamp = new Date(timestamp.getTime() + 1_000);
  }
}

function writeAtomic(path, contents) {
  const staging = mkdtempSync(join(dirname(path), ".staging-"));
  try {
    writeFileSync(join(staging, "file"), contents, { mode: 0o600 });
    renameSync(join(staging, "file"), path);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function writeReports(outDir, stamp, report) {
  const markdown = renderNightlyMarkdown(report);
  const path = join(outDir, stamp);
  writeFileSync(`${path}.json`, JSON.stringify(report, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  writeFileSync(`${path}.md`, markdown, { flag: "wx", mode: 0o600 });
  writeAtomic(join(outDir, "latest.md"), markdown);
  writeAtomic(join(outDir, "latest.json"), JSON.stringify(report, null, 2) + "\n");
  return `${path}.md`;
}

function processIsGone(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/** Claims an atomic directory lock. Only the owner or a contender that proves it exited can remove it. */
export function acquireLock(outDir) {
  mkdirSync(outDir, { recursive: true });
  const path = join(outDir, ".lock");
  const pid = process.pid;
  const token = `${pid}-${randomUUID()}`;
  const ownerPath = join(path, token);
  const removeOwner = (owner) => {
    try {
      // Only one releaser can unlink this specific token. The directory remains exclusive until
      // that releaser removes it, so a slower contender cannot remove a replacement owner's lock.
      unlinkSync(owner);
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
    rmdirSync(path);
    return true;
  };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let holder = {};
      let owner;
      try {
        const entry = lstatSync(path);
        if (entry.isDirectory()) {
          const tokens = readdirSync(path);
          if (tokens.length !== 1 || !/^\d+-[a-f0-9-]{36}$/.test(tokens[0])) return { held: holder };
          owner = join(path, tokens[0]);
          holder = JSON.parse(readFileSync(owner, "utf8"));
          if (holder?.token !== tokens[0] || holder.pid !== Number(tokens[0].split("-")[0])) return { held: {} };
        } else if (entry.isFile()) {
          // An older runner used a file; keep honoring it while the owner is alive.
          holder = JSON.parse(readFileSync(path, "utf8")) ?? {};
        } else {
          return { held: {} };
        }
      } catch (readError) {
        if (readError.code === "ENOENT") continue;
        return { held: {} };
      }
      if ((holder.host && holder.host !== hostname()) || !processIsGone(holder.pid)) return { held: holder };
      if (owner) removeOwner(owner);
      else {
        try { unlinkSync(path); } catch (unlinkError) {
          // A contender may already have removed the old file and installed a directory lock.
          if (!["ENOENT", "EISDIR", "EPERM"].includes(unlinkError.code)) throw unlinkError;
        }
      }
      continue;
    }
    try {
      writeFileSync(ownerPath, JSON.stringify({ pid, token, host: hostname(), startedAt: new Date().toISOString() }) + "\n", { flag: "wx", mode: 0o600 });
    } catch (error) {
      rmSync(ownerPath, { force: true });
      rmdirSync(path);
      throw error;
    }
    return { path, release: () => removeOwner(ownerPath) };
  }
  return { held: {} };
}

/** Removes `moshihub-nightly-*` snapshots older than `maxAgeMs` that a killed run left behind. */
export function cleanStaleTemporaries(directory = tmpdir(), { maxAgeMs = STALE_TEMP_MS, now = Date.now() } = {}) {
  const removed = [];
  for (const name of readdirSync(directory)) {
    if (!name.startsWith(TEMP_PREFIX)) continue;
    const path = join(directory, name);
    const entry = lstatSync(path, { throwIfNoEntry: false });
    if (!entry?.isDirectory() || now - entry.mtimeMs <= maxAgeMs) continue;
    rmSync(path, { recursive: true, force: true });
    removed.push(path);
  }
  return removed;
}

/** The osascript call for a failed or timed-out run; quotes are escaped for AppleScript. */
export function notificationArgs(report, reportPath) {
  const failing = report.steps.filter((step) => step.status === "failed" || step.status === "timeout")
    .map((step) => `${step.id} ${step.status}`).join(", ");
  const quote = (text) => `"${String(text).replaceAll("\\", "\\\\").replaceAll("\"", "\\\"")}"`;
  const message = `${failing || report.status} — ${reportPath}`;
  return ["-e", `display notification ${quote(message)} with title ${quote("Moshi Hub nightly")} subtitle ${quote(`Status: ${report.status}`)}`];
}

function notify(report, reportPath, enabled) {
  if (!enabled || report.status === "passed") return;
  try {
    const child = spawn("osascript", notificationArgs(report, reportPath), { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    // Notifications are best effort.
  }
}

function positiveSeconds(value, name) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`${name} must be a positive number of seconds`);
  return seconds;
}

async function runNightly(suite, steps, outDir, { stepTimeoutS, totalTimeoutS, notifyEnabled }) {
  const started = new Date();
  mkdirSync(outDir, { recursive: true });
  const lock = acquireLock(outDir);
  if (lock.held) {
    console.error(`Another nightly run (pid ${lock.held.pid ?? "unknown"}, started ${lock.held.startedAt ?? "unknown"}) holds ${join(outDir, ".lock")}`);
    return 2;
  }
  const marker = join(outDir, "in-progress.json");
  const source = realpathSync(repository);
  let isolation;
  const cleanup = () => {
    try {
      for (const child of activeChildren) killGroup(child, "SIGKILL");
      if (isolation) rmSync(isolation, { recursive: true, force: true });
      rmSync(marker, { force: true });
    } finally {
      lock.release();
    }
  };
  const onSignal = (signal) => {
    cleanup();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    for (const removed of cleanStaleTemporaries()) console.log(`Removed stale snapshot ${removed}`);
    const stamp = claimRunDirectory(outDir, started);
    const logDirectory = join(outDir, stamp, "steps");
    writeAtomic(marker, JSON.stringify({ status: "in-progress", pid: process.pid, suite, stamp, startedAt: started.toISOString() }, null, 2) + "\n");
    isolation = mkdtempSync(join(tmpdir(), TEMP_PREFIX));
    const workspace = join(isolation, "workspace");
    const home = join(isolation, "home");
    const temporary = join(isolation, "tmp");
    const env = isolatedEnvironment(home, temporary);
    const report = {
      schemaVersion: 2,
      suite,
      startedAt: started.toISOString(),
      git: { sha: "unknown", branch: "unknown", dirty: undefined },
      node: process.version,
      platform: platform(),
      osRelease: release(),
      arch: arch(),
      timeouts: { stepSeconds: stepTimeoutS, totalSeconds: totalTimeoutS },
      logDirectory,
      steps: [],
      bundleMetrics: null,
    };
    const deadline = performance.now() + totalTimeoutS * 1_000;
    const setupStarted = performance.now();
    try {
      for (const path of [workspace, home, temporary]) mkdirSync(path, { mode: 0o700 });
      report.git.sha = git(["rev-parse", "HEAD"], source, env).trim();
      report.git.branch = redactLogText(git(["symbolic-ref", "--quiet", "--short", "HEAD"], source, env, true).trim())
        || "(detached)";
      report.git.dirty = git(["status", "--porcelain", "--untracked-files=normal"], source, env).trim() !== "";
      copyWorkspace(source, workspace, outDir, env);

      steps = buildNightlyPlan(suite, workspace);
      for (const step of steps) {
        if (step.status === "skipped") {
          report.steps.push({ ...step, durationMs: 0, exitCode: null, log: "" });
          continue;
        }
        const remaining = deadline - performance.now();
        if (remaining <= 0) {
          report.steps.push({ ...step, status: "timeout", skippedReason: "Run timeout before step started", reason: `Run timeout of ${totalTimeoutS} s reached before this step started`, durationMs: 0, exitCode: null, log: "" });
          console.log(`${step.id}: timeout (not started)`);
          continue;
        }
        const timeoutMs = Math.min(stepTimeoutS * 1_000, remaining);
        const result = await runStep(step, { source, workspace, env, timeoutMs, logDirectory });
        report.steps.push(result.step);
        if (result.bundleMetrics) report.bundleMetrics = result.bundleMetrics;
        const tests = result.step.tests;
        console.log(`${step.id}: ${result.step.status} (${result.step.durationMs} ms)${tests ? ` — ${tests.passed} passed, ${tests.failed} failed, ${tests.skipped} skipped, ${tests.todo} todo, ${tests.expectedFail} expected fail` : ""}${result.step.reason ? ` — ${result.step.reason}` : ""}`);
      }
    } catch (error) {
      report.steps.push({
        id: "runner",
        status: "failed",
        durationMs: Math.round(performance.now() - setupStarted),
        exitCode: null,
        log: logExcerpt(error.message),
      });
    }
    const minimums = Object.fromEntries(steps.filter((step) => step.vitest).map((step) => [step.id, step.expectedCount]));
    report.steps = verifyExecutionCounts(report.steps, minimums);
    report.finishedAt = new Date().toISOString();
    report.status = report.steps.some((step) => step.status === "timeout") ? "timeout"
      : report.steps.every((step) => step.status === "passed" || step.status === "skipped") ? "passed" : "failed";
    report.warnings = reportWarnings(report);
    for (const warning of report.warnings) console.log(`Warning: ${redactLogText(warning)}`);
    const reportPath = writeReports(outDir, stamp, report);
    console.log(`Report: ${reportPath}`);
    notify(report, reportPath, notifyEnabled);
    return report.status === "passed" ? 0 : 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    cleanup();
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      suite: { type: "string", default: "all" },
      "out-dir": { type: "string" },
      "step-timeout": { type: "string" },
      "total-timeout": { type: "string" },
      notify: { type: "boolean" },
      "dry-run": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log([
      "Usage: node run-local-nightly.mjs [--suite all|code|upgrade|quick] [--out-dir <dir>]",
      `       [--step-timeout <s> (default ${DEFAULT_STEP_TIMEOUT_S}, env MOSHI_NIGHTLY_STEP_TIMEOUT)]`,
      `       [--total-timeout <s> (default ${DEFAULT_TOTAL_TIMEOUT_S}, env MOSHI_NIGHTLY_TOTAL_TIMEOUT)]`,
      "       [--notify (or MOSHI_NIGHTLY_NOTIFY=1)] [--dry-run]",
    ].join("\n"));
    return;
  }
  const steps = buildNightlyPlan(values.suite);
  const outDir = resolve(repository, values["out-dir"] ?? "reports/nightly");
  const stepTimeoutS = positiveSeconds(values["step-timeout"] ?? process.env.MOSHI_NIGHTLY_STEP_TIMEOUT ?? DEFAULT_STEP_TIMEOUT_S, "--step-timeout");
  const totalTimeoutS = positiveSeconds(values["total-timeout"] ?? process.env.MOSHI_NIGHTLY_TOTAL_TIMEOUT ?? DEFAULT_TOTAL_TIMEOUT_S, "--total-timeout");
  const notifyEnabled = Boolean(values.notify) || process.env.MOSHI_NIGHTLY_NOTIFY === "1";
  if (values["dry-run"]) {
    console.log(`Nightly plan (${values.suite})\nRepository: ${repository}\nReport directory: ${outDir}`);
    console.log("Run tests in a temporary snapshot with private HOME, TMPDIR and tmux sockets.");
    console.log(`Timeouts: ${stepTimeoutS}s per step, ${totalTimeoutS}s per run. Notify on failure: ${notifyEnabled}.`);
    for (const step of steps) console.log(`- ${step.id}: ${step.skippedReason ?? [step.command, ...step.args].join(" ")}`);
    return;
  }
  process.exitCode = await runNightly(values.suite, steps, outDir, { stepTimeoutS, totalTimeoutS, notifyEnabled });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(redactLogText(error.message));
    process.exitCode = 1;
  });
}
