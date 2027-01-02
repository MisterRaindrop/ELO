/** What a night runs, and how a broken product is told from a busy Mac. */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { redactLogText, runCommand, vitestReporterArgs } from "../run-local-nightly.mjs";
import { failureFingerprint, readTestCases, triageReport } from "../triage.mjs";

const MINUTE = 60_000;
const docker = { command: ["docker", "info"], missing: "Docker 没开" };

/** Suites of one stage run side by side. The GUI suite is timed by people's patience, so it runs alone. */
export const SUITES = [
  { id: "static", label: "代码检查", stage: 1, minutes: 10, commands: ["lint", "typecheck", "check:docs", "check:i18n"] },
  { id: "unit", label: "单元测试", stage: 1, minutes: 20, config: "vitest.config.ts", paths: [] },
  { id: "rust", label: "Rust 测试", stage: 2, minutes: 40, cargo: true },
  { id: "flows", label: "流程测试", stage: 2, minutes: 15, config: "vitest.nightly.config.ts",
    paths: ["tests/nightly/L1-specs", "tests/nightly/infra", "tests/nightly/L4-pipeline"] },
  { id: "parts", label: "中继、语音、脚本和 iPhone 核心库", stage: 2, minutes: 20,
    commands: ["test:relay", "test:voice", "test:e2e-scripts", "test:uplink-scripts", "test:ios-core"] },
  { id: "hosts", label: "真 Linux 主机", stage: 3, minutes: 15, needs: docker, config: "vitest.lab.config.ts",
    paths: ["tests/lab/node-daemon", "tests/lab/rust-daemon", "tests/lab/host-tests"] },
  { id: "phone", label: "手机", stage: 3, minutes: 20, needs: docker, config: "vitest.lab.config.ts", paths: ["tests/lab/journey"] },
  { id: "gui", label: "桌面界面", stage: 4, minutes: 20, config: "vitest.gui.config.ts", paths: [] },
  { id: "mac", label: "虚拟 Mac", stage: 5, minutes: 20, config: "vitest.lab.config.ts",
    paths: ["tests/lab/rust-daemon", "tests/lab/mac-app"], env: { ELO_LAB_HOSTS: "mac" },
    needs: { command: ["limactl", "list", "elo-lab-mac"], missing: "虚拟 Mac 还没装（npm run lab:mac）" } },
];

/** Everything the suites need from a fresh checkout. */
/** Installing again empties node_modules, also under an ELO that runs from this checkout. */
export function packagesInstalled(root) {
  const packages = (file) => JSON.parse(readFileSync(join(root, file), "utf8")).packages;
  try {
    const installed = packages("node_modules/.package-lock.json");
    return Object.entries(packages("package-lock.json")).every(([path, { version, optional }]) =>
      path === "" || (installed[path] ? installed[path].version === version : optional === true));
  } catch { return false; }
}

/** What is built or downloaded and not in git. A copy of the checkout needs it too. */
export const BUILT = ["node_modules", "target", "build", "out", ".lab", "ios/Packages/Ghostty/BinaryTarget"];

/** Steps without `suites` serve all of them. */
export const PREPARE = [
  { label: "装依赖", command: ["npm", "ci", "--no-audit", "--no-fund"], minutes: 15, unless: packagesInstalled },
  { label: "编译 Rust 程序", command: ["node", "scripts/build-local-rust-binaries.mjs"], minutes: 40, suites: ["unit", "hosts", "phone", "gui", "mac"] },
  { label: "构建实验室和桌面端", command: ["npm", "run", "lab:build"], minutes: 30, suites: ["hosts", "phone", "gui", "mac"] },
  { label: "取手机终端组件", command: ["python3", "ios/scripts/prepare-ghostty.py"], minutes: 15, suites: ["phone"] },
  { label: "构建手机应用", command: ["npm", "run", "lab:build-phone"], minutes: 40, suites: ["phone"] },
  { label: "打包桌面端", command: ["npm", "run", "lab:build-mac-app"], minutes: 30, suites: ["mac"] },
];

/** The environment of a login shell: an app or an Agent that starts the run must not leak its own settings into it. */
export function testEnvironment(env = process.env) {
  const kept = Object.entries(env).filter(([name]) => !/^(?:CLAUDE|MOSHI|ELO|CODEX|ANTHROPIC|npm_|VITEST|NODE_ENV$|CI$)/u.test(name)
    || /^ELO_(?:TEST|LAB)_/u.test(name));
  const first = [join(homedir(), ".cargo", "bin"), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
  return { ...Object.fromEntries(kept), PATH: [...new Set([...first, ...(env.PATH ?? "").split(":"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"])].filter(Boolean).join(":") };
}

const tail = (text, length = 6_000) => redactLogText(text).trim().slice(-length);
const oneCase = (name, passed, output) => ({
  name, status: passed ? "passed" : "failed",
  assertionResults: [{ title: name, fullName: name, status: passed ? "passed" : "failed", failureMessages: passed ? [] : [tail(output)] }],
});

/** Turns what Cargo prints into the shape of a Vitest report. Cargo names a failed target only after its tests. */
export function cargoReport(output, target) {
  const testResults = [];
  let section;
  for (const line of output.split("\n")) {
    const started = /^\s*(?:Running|Doc-tests) (.+?)(?: \((?:.*\/)?(.+?)(?:-[^-)]*)?\))?$/u.exec(line);
    if (started) {
      // Every crate has a "src/lib.rs", so add the name of its test program.
      section = { name: target ?? (started[2] ? `${started[1]} (${started[2]})` : started[1]), assertionResults: [] };
      testResults.push(section);
      continue;
    }
    if (!section) continue;
    const test = /^test (.+?) \.\.\. (ok|FAILED|ignored)/u.exec(line);
    if (test) {
      section.assertionResults.push({ title: test[1], fullName: test[1], failureMessages: [],
        status: { ok: "passed", FAILED: "failed", ignored: "skipped" }[test[2]] });
    }
    const named = /to rerun pass `(.+?)`/u.exec(line);
    if (named) section.name = named[1];
  }
  for (const block of output.split(/^---- /mu).slice(1)) {
    const [, name, text] = /^(.+?) stdout ----\n([\s\S]*?)(?:\n\n\n|\nfailures:|$)/u.exec(block) ?? [];
    for (const { assertionResults } of testResults) {
      const failed = assertionResults.find((test) => test.fullName === name && test.status === "failed" && !test.failureMessages.length);
      if (failed) { failed.failureMessages.push(tail(text)); break; }
    }
  }
  return { testResults };
}

/** A file whose setup fails has tests that were "skipped" and none that failed. Report the setup itself. */
function withFailedSetup(result, output) {
  const tests = result.assertionResults ?? [];
  if (result.status !== "failed" || tests.some(({ status }) => status === "failed")) return result;
  const shown = output.split(/^(?=\s*FAIL )/mu).find((block) => result.name.endsWith(/^\s*FAIL +([^\s:]+)/u.exec(block)?.[1] ?? "\0"));
  const message = result.message || tail(shown?.split("\n\u23af")[0] ?? output);
  return { ...result, assertionResults: [...tests, { title: "(suite setup)", fullName: "(suite setup)", status: "failed", failureMessages: [message] }] };
}

/** Runs a suite, or only the files in `only` one after another, which is how a failure is tried again. */
export async function runSuite(suite, { root, logs, only, name = suite.id, execute = runCommand, env = testEnvironment() }) {
  const started = Date.now();
  const options = { cwd: root, env: { ...env, ...suite.env }, timeoutMs: suite.minutes * MINUTE };
  const broken = (reason) => ({ id: suite.id, status: "broken", reason, seconds: Math.round((Date.now() - started) / 1_000), counts: {}, report: { testResults: [] } });
  mkdirSync(logs, { recursive: true });
  if (suite.needs && (await execute(suite.needs.command[0], suite.needs.command.slice(1), { ...options, timeoutMs: 30_000 })).code !== 0) return broken(suite.needs.missing);

  const testResults = [];
  for (const [index, target] of (suite.commands ? only ?? suite.commands : only ?? [undefined]).entries()) {
    const id = `${name}${target === undefined || index === 0 && !only ? "" : `-${index + 1}`}`;
    const json = join(logs, `${id}.json`);
    const [command, args] = suite.commands ? ["npm", ["run", target]]
      // One pipe keeps Cargo's own lines in order with those of the tests.
      : suite.cargo ? ["/bin/sh", ["-c", 'cargo test "$@" --locked --no-fail-fast 2>&1', "sh", ...(target?.split(" ") ?? ["--workspace"])]]
      : [process.execPath, ["node_modules/vitest/vitest.mjs", "run", "-c", suite.config, ...(target ? [target] : suite.paths), ...vitestReporterArgs(json)]];
    const result = await execute(command, args, options);
    writeFileSync(join(logs, `${id}.log`), `${redactLogText(result.output)}\n`, { mode: 0o600 });
    if (result.timedOut) return broken(`超过 ${suite.minutes} 分钟没跑完`);
    if (suite.commands) testResults.push(oneCase(target, result.code === 0, result.output));
    else if (suite.cargo) {
      const report = cargoReport(result.output, target);
      const failed = report.testResults.some(({ assertionResults }) => assertionResults.some(({ status }) => status === "failed"));
      if (result.code !== 0 && !failed) return broken("没编译过或中途退出，见日志");
      testResults.push(...report.testResults);
    } else {
      let files;
      try { files = JSON.parse(readFileSync(json, "utf8")).testResults.map((file) => withFailedSetup(file, result.output)); } catch { return broken("中途退出，没有留下结果，见日志"); }
      const failed = files.some(({ assertionResults }) => assertionResults.some(({ status }) => status === "failed"));
      if (result.code !== 0 && !failed) return broken("每项都过了，但测试程序报了错，见日志");
      testResults.push(...files);
    }
  }
  const report = { testResults };
  const cases = testResults.flatMap(({ assertionResults }) => assertionResults);
  const count = (status) => cases.filter((test) => test.status === status).length;
  const counts = { passed: count("passed"), failed: count("failed"), skipped: cases.length - count("passed") - count("failed") };
  if (counts.passed + counts.failed === 0) return broken("一项测试都没执行");
  return { id: suite.id, status: counts.failed ? "failed" : "passed", seconds: Math.round((Date.now() - started) / 1_000), counts, report };
}

/** How to see the failure by hand. */
export function reproduce(suite, file) {
  if (suite.commands) return `npm run ${file}`;
  if (suite.cargo) return `cargo test ${file} --locked`;
  return `${Object.entries(suite.env ?? {}).map(([key, value]) => `${key}=${value} `).join("")}npx vitest run -c ${suite.config} ${file}`;
}

const ATTEMPTS = 3;
/** More files than this fail together for one reason, such as a broken build. Trying each again tells nothing. */
const MOST_FILES = 12;

/**
 * Runs each failed file alone three times, when nothing else is running.
 * - `real`: failed every time. `sometimes`: failed again, but not always.
 * - `noise`: passed every time, so the Mac was busy. `unclear`: it could not be tried.
 */
export async function confirmFailures(suite, result, { root, logs, run = runSuite, attempts = ATTEMPTS }) {
  const files = [...new Set([...readTestCases(result.report, root).values()].filter(({ status }) => status === "failed").map(({ file }) => file))];
  const reruns = [];
  if (files.length <= MOST_FILES) {
    for (let attempt = 1; attempt <= attempts; attempt++) {
      reruns.push((await run(suite, { root, logs, only: files, name: `${suite.id}-again-${attempt}` })).report);
    }
  }
  const attemptsByCase = reruns.map((report) => readTestCases(report, root));
  return triageReport({ report: result.report, reruns, root }).failures.map((failure) => {
    const seen = attemptsByCase.map((cases) => cases.get(JSON.stringify([failure.file, failure.testName]))?.status).filter((status) => ["passed", "failed"].includes(status));
    const failed = seen.filter((status) => status === "failed").length;
    const verdict = failure.classification === "infra" || seen.length < attempts ? "unclear" : failed === attempts ? "real" : failed ? "sometimes" : "noise";
    return {
      suite: suite.id, file: failure.file, test: failure.testName, severity: failure.severity, verdict, hits: `${failed}/${seen.length}`,
      error: failure.error, reproduce: reproduce(suite, failure.file),
      // The same test is the same problem, whatever its message says tonight.
      fingerprint: failureFingerprint(failure.file, failure.testName, ""),
    };
  });
}

/** Runs the suites stage by stage, then tries every failure again on the quiet Mac. */
/** Builds what the suites use. Returns the suites that cannot run, with the reason and the end of the output. */
export async function prepare(suites, { root, logs, log = () => {}, execute = runCommand, steps = PREPARE, env = testEnvironment() }) {
  const unbuilt = {};
  mkdirSync(logs, { recursive: true });
  for (const [index, step] of steps.entries()) {
    const users = suites.map(({ id }) => id).filter((id) => !unbuilt[id] && (!step.suites || step.suites.includes(id)));
    if (!users.length || step.unless?.(root)) continue;
    const started = Date.now();
    const result = await execute(step.command[0], step.command.slice(1), { cwd: root, env, timeoutMs: step.minutes * 60_000 });
    const output = redactLogText(result.output);
    writeFileSync(join(logs, `prepare-${index + 1}.log`), output, { mode: 0o600 });
    log(`${step.label}：${result.code === 0 ? "好了" : "失败"}（${Math.round((Date.now() - started) / 1_000)} 秒）`);
    if (result.code !== 0) for (const id of users) unbuilt[id] = { reason: `${step.label}失败，见日志 prepare-${index + 1}.log`, output: output.slice(-4_000) };
  }
  return unbuilt;
}

export async function runChecks(suites, { root, logs, log = () => {}, run = runSuite, attempts, unbuilt = {} }) {
  const results = [];
  for (const stage of [...new Set(suites.map((suite) => suite.stage))].sort()) {
    results.push(...await Promise.all(suites.filter((suite) => suite.stage === stage).map(async (suite) => {
      const result = unbuilt[suite.id]
        ? { id: suite.id, status: "broken", reason: unbuilt[suite.id].reason, seconds: 0, counts: {} } : await run(suite, { root, logs });
      log(`${suite.label}: ${result.status} ${result.reason ?? JSON.stringify(result.counts)} (${result.seconds} s)`);
      return result;
    })));
  }
  const failures = [];
  for (const result of results.filter(({ status }) => status === "failed")) {
    const suite = suites.find(({ id }) => id === result.id);
    failures.push(...await confirmFailures(suite, result, { root, logs, run, attempts }));
  }
  for (const { verdict, hits, test } of failures) log(`${verdict} ${hits}: ${test}`);
  return { suites: results.map(({ report: _, ...rest }) => rest), failures };
}

/** Green means that every suite ran and whatever failed passed each time it was tried again. */
export const isGreen = ({ suites, failures }) =>
  suites.length > 0 && suites.every(({ status }) => status !== "broken") && failures.every(({ verdict }) => verdict === "noise");
