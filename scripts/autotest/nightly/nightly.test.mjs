import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { cargoReport, confirmFailures, isGreen, packagesInstalled, prepare, runChecks, runSuite, SUITES, testEnvironment } from "./checks.mjs";
import { attemptFix, changedTests, issueBody, publicText, pullBody, repairAll } from "./repair.mjs";
import { withoutDeadProxy } from "./nightly.mjs";
import { countNoise, headline, lastRun, renderRun } from "./report.mjs";

const scratch = mkdtempSync(join(tmpdir(), "elo-nightly-test-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
const unit = SUITES.find(({ id }) => id === "unit");
const rust = SUITES.find(({ id }) => id === "rust");

test("starts in a fresh checkout, before any package is installed", () => {
  cpSync(new URL("../../", import.meta.url), join(scratch, "fresh", "scripts"), { recursive: true });
  const shown = execFileSync(process.execPath, [join(scratch, "fresh", "scripts/autotest/nightly/nightly.mjs")], { encoding: "utf8" });
  assert.match(shown, /nightly\.mjs/u);
});

test("keeps its folder out of hidden ones, and tells the job where it is", { skip: process.platform !== "darwin" }, () => {
  const script = fileURLToPath(new URL("nightly.mjs", import.meta.url));
  const plan = (env) => execFileSync(process.execPath, [script, "install", "--dry-run"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: "/Users/me", ...env } });
  const places = (text) => [...text.matchAll(/"(?:WorkingDirectory|ELO_NIGHTLY_HOME)": "([^"]+)"/gu)].map(([, path]) => path);
  const usual = places(plan({}));
  assert.equal(usual.length, 4);
  for (const path of usual) assert.match(path, /^\/Users\/me\/(?!.*\/\.)[^.]/u);
  assert.deepEqual(places(plan({ ELO_NIGHTLY_HOME: "/elsewhere" })), ["/elsewhere/checkout", "/elsewhere", "/elsewhere/checkout", "/elsewhere"]);
});

const vitestReport = (...cases) => ({ testResults: Object.entries(Object.groupBy(cases, ([file]) => file)).map(([name, tests]) => ({
  name, status: "passed", assertionResults: tests.map(([, title, status]) => ({ title, fullName: title, status, failureMessages: status === "failed" ? ["AssertionError: no"] : [] })),
})) });

test("reads Cargo's output, and names a failure by the target that reruns it", () => {
  const report = cargoReport(`     Running unittests src/lib.rs (target/debug/build/elo-core/1/out/elo_core-1)
test good ... ok
test bad::one ... FAILED
test later ... ignored

failures:

---- bad::one stdout ----
thread 'bad::one' panicked at src/a.rs:1:2:
left: None


failures:
    bad::one

test result: FAILED. 1 passed; 1 failed; 1 ignored
error: test failed, to rerun pass \`-p elo-core --lib\`
     Running tests/other.rs (target/debug/build/elo-core/2/out/other-2)
test fine ... ok
`);
  assert.deepEqual(report.testResults.map(({ name }) => name), ["-p elo-core --lib", "tests/other.rs (other)"]);
  const [good, bad, later] = report.testResults[0].assertionResults;
  assert.deepEqual([good.status, bad.status, later.status], ["passed", "failed", "skipped"]);
  assert.match(bad.failureMessages[0], /left: None/u);
});

test("does not pass the settings of the program that starts it on to the tests", () => {
  const env = testEnvironment({ PATH: "/x", HOME: "/h", CLAUDE_CODE_ENTRYPOINT: "cli", MOSHI_PANE: "1", CI: "true", ELO_TEST_CLAUDE: "/c" });
  assert.deepEqual(Object.keys(env).sort(), ["ELO_TEST_CLAUDE", "HOME", "PATH"]);
});

test("a suite that runs nothing, hangs, does not compile or lacks Docker is broken, never passed", async () => {
  const at = (execute, suite) => runSuite(suite, { root: scratch, logs: join(scratch, "logs"), env: {}, execute });
  const json = (args) => args.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length);
  const nothing = await at(async (_, args) => { writeFileSync(json(args), JSON.stringify(vitestReport(["a.test.ts", "a", "skipped"]))); return { code: 0, output: "" }; }, unit);
  const hung = await at(async () => ({ code: null, timedOut: true, output: "" }), unit);
  const uncompiled = await at(async () => ({ code: 101, output: "error: could not compile" }), rust);
  const noDocker = await at(async () => ({ code: 1, output: "" }), SUITES.find(({ id }) => id === "hosts"));
  for (const result of [nothing, hung, uncompiled, noDocker]) assert.equal(result.status, "broken", JSON.stringify(result));
  const passed = await at(async (_, args) => { writeFileSync(json(args), JSON.stringify(vitestReport(["a.test.ts", "a", "passed"]))); return { code: 0, output: "" }; }, unit);
  assert.equal(passed.status, "passed");
});

test("a file whose setup fails is a failure, although its tests only say skipped", async () => {
  const skipped = { testResults: [
    { name: "/x/tests/a.test.ts", status: "failed", message: "", assertionResults: [{ title: "one", fullName: "one", status: "skipped", failureMessages: [] }] },
    { name: "/x/tests/b.test.ts", status: "passed", message: "", assertionResults: [{ title: "two", fullName: "two", status: "passed", failureMessages: [] }] }] };
  const at = (report, code, output) => runSuite(unit, { root: scratch, logs: join(scratch, "logs"), env: {}, execute: async (_, args) => {
    writeFileSync(args.find((arg) => arg.startsWith("--outputFile=")).slice("--outputFile=".length), JSON.stringify(report));
    return { code, output };
  } });
  const result = await at(skipped, 1, " FAIL  tests/z.test.ts > z\nError: other\n\n⎯⎯⎯[1/2]⎯\n\n FAIL  tests/a.test.ts:3:1 > a\nError: no daemon\n\n⎯⎯⎯[2/2]⎯\nmore");
  assert.deepEqual([result.status, result.counts], ["failed", { passed: 1, failed: 1, skipped: 1 }]);
  const setup = result.report.testResults[0].assertionResults.at(-1);
  assert.match(setup.failureMessages[0], /no daemon/u);
  assert.doesNotMatch(setup.failureMessages[0], /other|more/u);
  const loose = await at(vitestReport(["b.test.ts", "two", "passed"]), 1, "Unhandled error");
  assert.equal(loose.status, "broken");
});

test("tries each failure alone three times and tells problems from a busy Mac", async () => {
  const first = { id: "unit", status: "failed", seconds: 1, counts: { passed: 1, failed: 4 }, report: vitestReport(
    ["a.test.ts", "always", "failed"], ["a.test.ts", "never", "failed"], ["b.test.ts", "now and then", "failed"], ["b.test.ts", "gone", "failed"], ["c.test.ts", "fine", "passed"]) };
  let attempt = 0;
  const run = async (_, { only }) => {
    attempt++;
    assert.deepEqual(only, ["a.test.ts", "b.test.ts"]);
    return { report: vitestReport(["a.test.ts", "always", "failed"], ["a.test.ts", "never", "passed"], ["b.test.ts", "now and then", attempt === 2 ? "failed" : "passed"]) };
  };
  const failures = await confirmFailures(unit, first, { root: scratch, logs: scratch, run });
  assert.equal(attempt, 3);
  assert.deepEqual(failures.map(({ test: name, verdict, hits }) => [name, verdict, hits]),
    [["always", "real", "3/3"], ["never", "noise", "0/3"], ["now and then", "sometimes", "1/3"], ["gone", "unclear", "0/0"]]);
  assert.match(failures[0].reproduce, /vitest run -c vitest\.config\.ts a\.test\.ts/u);
});

test("does not try a mass failure again", async () => {
  const many = vitestReport(...Array.from({ length: 13 }, (_, index) => [`${index}.test.ts`, "x", "failed"]));
  const failures = await confirmFailures(unit, { report: many }, { root: scratch, logs: scratch, run: () => assert.fail("ran again") });
  assert.ok(failures.every(({ verdict }) => verdict === "unclear"));
});

test("is green only when everything ran and only false alarms failed", async () => {
  const suites = [{ id: "unit", status: "failed" }];
  assert.equal(isGreen({ suites, failures: [{ verdict: "noise" }] }), true);
  for (const verdict of ["real", "sometimes", "unclear"]) assert.equal(isGreen({ suites, failures: [{ verdict }] }), false);
  assert.equal(isGreen({ suites: [{ status: "broken" }], failures: [] }), false);
  assert.equal(isGreen({ suites: [], failures: [] }), false);
  const order = [];
  await runChecks(SUITES, { root: scratch, logs: scratch, run: async ({ id }) => { order.push(id); return { id, status: "passed", counts: {}, seconds: 0 }; } });
  assert.deepEqual(order, SUITES.map(({ id }) => id));
});

test("a step that does not build stops only the suites that use it", async () => {
  const suites = SUITES.filter(({ id }) => ["unit", "phone", "mac"].includes(id));
  const steps = [{ label: "all", command: ["a"] }, { label: "phone", command: ["b"], suites: ["phone"] }, { label: "phone too", command: ["c"], suites: ["phone"] },
    { label: "there already", command: ["d"], unless: () => true }];
  const at = async (broken) => {
    const ran = [];
    const unbuilt = await prepare(suites, { root: scratch, logs: join(scratch, "logs"), env: {}, steps, execute: async (name) => { ran.push(name); return { code: name === broken ? 1 : 0, output: "why" }; } });
    const { suites: results } = await runChecks(suites, { root: scratch, logs: scratch, unbuilt, run: async ({ id }) => ({ id, status: "passed", counts: {}, seconds: 0 }) });
    return [ran.join(""), Object.fromEntries(results.map(({ id, status }) => [id, status]))];
  };
  assert.deepEqual(await at(), ["abc", { unit: "passed", phone: "passed", mac: "passed" }]);
  assert.deepEqual(await at("b"), ["ab", { unit: "passed", phone: "broken", mac: "passed" }]);
  assert.deepEqual(await at("a"), ["a", { unit: "broken", phone: "broken", mac: "broken" }]);
});

test("drops a proxy that does not answer, and keeps one that does", async () => {
  const server = createServer((socket) => socket.end());
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const proxy = `http://127.0.0.1:${server.address().port}`;
  const env = { PATH: "/bin", https_proxy: proxy, HTTP_PROXY: proxy, no_proxy: "localhost" };
  await withoutDeadProxy(env, () => {});
  assert.equal(env.https_proxy, proxy);
  await new Promise((closed) => server.close(closed));
  await withoutDeadProxy(env, () => {});
  assert.deepEqual(env, { PATH: "/bin" });
});

test("installs packages only when they differ from the lock file", () => {
  const root = join(scratch, "packages");
  const write = (file, packages) => { mkdirSync(join(root, "node_modules"), { recursive: true }); writeFileSync(join(root, file), JSON.stringify({ packages })); };
  write("package-lock.json", { "": {}, "node_modules/a": { version: "1.0.0" }, "node_modules/linux-only": { version: "1.0.0", optional: true } });
  assert.equal(packagesInstalled(root), false);
  write("node_modules/.package-lock.json", { "node_modules/a": { version: "1.0.0" } });
  assert.equal(packagesInstalled(root), true);
  write("node_modules/.package-lock.json", { "node_modules/a": { version: "0.9.0" } });
  assert.equal(packagesInstalled(root), false);
});

const patch = (path, ...lines) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,${lines.length + 1} @@\n context\n${lines.map((line) => `+${line}`).join("\n")}\n`;

test("sees every way of changing a test instead of the product", () => {
  const same = () => ({ before: "", after: "" });
  for (const path of ["src/main/a.test.ts", "tests/harness/shop.ts", "crates/elo-core/tests/a.rs", "ios/MoshiTests/ATests.swift", "src/main/__snapshots__/a.snap",
    "services/x/test_a.py", "relay/a_test.go", "crates/x/src/lifecycle/tests.rs", "vitest.gui.config.ts"]) {
    assert.match(changedTests(patch(path, "x"), same) ?? "", /changes a test/u, path);
  }
  assert.match(changedTests(patch("src/main/a.ts", "if (process.env.VITEST) return;"), same), /treats tests differently/u);
  assert.match(changedTests(patch("crates/x/src/a.rs", "x"), () => ({ before: "fn a() {}\n#[cfg(test)]\nmod tests { one }", after: "fn a() {}\n#[cfg(test)]\nmod tests { two }" })), /changes a test/u);
  assert.equal(changedTests(patch("crates/x/src/a.rs", "x"), () => ({ before: "a\n#[cfg(test)]\nmod t {}", after: "b\n#[cfg(test)]\nmod t {}" })), undefined);
  assert.equal(changedTests(patch("src/main/latest.ts", "const limit = 2;"), same), undefined);
});

test("nothing public names the owner, a folder or a secret", () => {
  const who = { home: "/Users/ada", user: "ada", host: "adas-mac.local" };
  const clean = publicText(`at /Users/ada/elo/a.ts by ada on adas-mac.local, mail ada@example.com, key sk-${"x".repeat(24)} /Users/bob/x, canada`, who);
  assert.equal(clean, "at ~/elo/a.ts by user on host, mail [email], key [REDACTED] /Users/user/x, canada");
});

const failure = { suite: "unit", file: "src/a.test.ts", test: "adds", severity: "P1", verdict: "real", hits: "3/3", error: "AssertionError: 1", reproduce: "npx vitest run src/a.test.ts", fingerprint: "f".repeat(64) };
const answer = { fixed: true, title: "fix(a): add correctly", cause: "It subtracted.", change: "It adds.", otherWays: false, security: false };
const approval = { approve: true, fixesCause: true, harmless: true, otherWays: false, security: false, reason: "Right." };
const green = { suites: [{ id: "unit", status: "passed", counts: { passed: 9, skipped: 0 } }], failures: [] };
const benchOf = (more = {}) => ({ directory: scratch, read: () => ({ before: "", after: "" }), diff: async () => patch("src/a.ts", "const sum = a + b;"),
  retest: async () => ({ passed: true }), checks: async () => green, commit: async () => {}, close: async () => {}, ...more });
const modelsOf = (more = {}) => ({ fix: async () => answer, review: async () => approval, describe: async () => ({ security: false, title: "Sums are wrong", summary: "They are." }), ...more });

test("proposes a fix only when all five rules hold", async () => {
  assert.ok((await attemptFix({ failure, bench: benchOf(), models: modelsOf() })).answer);
  const refused = {
    "no answer": [{}, { fix: async () => undefined }],
    "not sure": [{}, { fix: async () => ({ ...answer, fixed: false }) }],
    "nothing changed": [{ diff: async () => "\n" }, {}],
    "several ways": [{}, { fix: async () => ({ ...answer, otherWays: true }) }],
    "a test changed": [{ diff: async () => patch("tests/harness/shop.ts", "x") }, {}],
    "the scripts that judge it changed": [{ diff: async () => patch("scripts/autotest/nightly/repair.mjs", "x") }, {}],
    "still red": [{ retest: async () => ({ passed: false, output: "red" }) }, {}],
    "another test fails": [{ checks: async () => ({ suites: green.suites, failures: [{ verdict: "real", test: "other" }] }) }, {}],
    "a suite did not run": [{ checks: async () => ({ suites: [{ id: "phone", status: "broken" }], failures: [] }) }, {}],
    "no review": [{}, { review: async () => undefined }],
    "the review disagrees": [{}, { review: async () => ({ ...approval, approve: false }) }],
    "the review sees only a symptom fixed": [{}, { review: async () => ({ ...approval, fixesCause: false }) }],
  };
  for (const [name, [bench, models]] of Object.entries(refused)) {
    const result = await attemptFix({ failure, bench: benchOf(bench), models: modelsOf(models) });
    assert.equal(result.answer, undefined, name);
    assert.ok(result.why, name);
  }
});

test("tells the model what its first attempt did, once", async () => {
  const feedback = [];
  let tries = 0;
  const result = await attemptFix({ failure, models: modelsOf({ fix: async (_, __, options) => { feedback.push(options.feedback); return answer; } }),
    bench: benchOf({ retest: async () => (++tries === 1 ? { passed: false, output: "still 1" } : { passed: true }) }) });
  assert.ok(result.answer);
  assert.deepEqual(feedback, [undefined, "still 1"]);
});

function night(failures, more = {}) {
  const made = { pulls: [], issues: [], secrets: [], closed: 0 };
  const github = { known: async () => undefined, pull: async (pull) => { made.pulls.push(pull); return "pull-url"; }, issue: async (issue) => { made.issues.push(issue); return "issue-url"; }, ...more.github };
  return repairAll({ failures, sha: "a".repeat(40), history: "", directory: scratch, github, models: modelsOf(more.models),
    openBench: async () => benchOf({ ...more.bench, close: async () => { made.closed++; } }), keepPrivate: (one) => { made.secrets.push(one); return "private-file"; } })
    .then((outcomes) => ({ outcomes: outcomes.map(({ kind }) => kind), made }));
}
const several = (count, more = {}) => Array.from({ length: count }, (_, index) => ({ ...failure, test: `adds ${index}`, fingerprint: String(index).repeat(64), ...more }));

test("opens at most two pull requests and five issues a night", async () => {
  const { outcomes, made } = await night(several(9));
  assert.deepEqual(outcomes, ["pull", "pull", ...Array(5).fill("issue"), "waiting", "waiting"]);
  assert.equal(made.closed, 2);
  assert.match(made.pulls[0].title, /^fix\(a\): /u);
});

test("leaves room in a title for the number that GitHub adds", async () => {
  const titled = async (title) => (await night([failure], { models: { fix: async () => ({ ...answer, title }) } })).made.pulls[0].title;
  const fits = `fix: ${"x".repeat(86)}`;
  assert.equal(await titled(fits), fits);
  for (const title of [`${fits}x`, "Fix the sum"]) assert.equal(await titled(title), "fix: repair a failure found by the nightly tests");
});

test("reports what comes and goes as an issue, and leaves false alarms and known failures alone", async () => {
  const mixed = await night([...several(1, { verdict: "sometimes" }), { ...failure, verdict: "noise" }, { ...failure, verdict: "unclear" }]);
  assert.deepEqual([mixed.outcomes, mixed.made.closed], [["issue"], 0]);
  const known = await night([failure], { github: { known: async () => "url" } });
  assert.deepEqual([known.outcomes, known.made.issues.length], [["known"], 0]);
});

test("never publishes a security hole, nor what nobody could judge", async () => {
  const cases = {
    "the fixer says so": { models: { fix: async () => ({ ...answer, security: true }) } },
    "the reviewer says so": { models: { review: async () => ({ ...approval, security: true }) } },
    "found while describing it": { models: { fix: async () => undefined, describe: async () => ({ security: true, title: "", summary: "" }) } },
    "nobody could judge": { models: { fix: async () => undefined, describe: async () => undefined } },
  };
  for (const [name, more] of Object.entries(cases)) {
    const { outcomes, made } = await night([failure], more);
    assert.deepEqual([outcomes, made.pulls.length, made.issues.length, made.secrets.length], [["private"], 0, 0, 1], name);
  }
});

test("one failed step on GitHub does not stop the others", async () => {
  let calls = 0;
  const { outcomes } = await night(several(2), { github: { known: async () => { if (++calls === 1) throw new Error("offline"); } } });
  assert.deepEqual(outcomes, ["error", "pull"]);
});

test("marks what it publishes so that it is not reported twice", () => {
  for (const body of [pullBody({ failure, answer, review: approval, sha: "abc", suites: green.suites }), issueBody({ failure, summary: "s", why: "w", sha: "abc" })]) {
    assert.ok(body.trimEnd().endsWith(`<!-- elo-nightly:${failure.fingerprint} -->`));
    assert.ok(body.includes(failure.reproduce));
  }
});

test("says how often a failure came back that passes alone", () => {
  const home = join(scratch, "nights");
  const noise = { ...failure, verdict: "noise" };
  for (const [stamp, failures] of [["2027-01-01T03-00-00", [noise]], ["2027-01-02T03-00-00", []], ["2027-01-03T03-00-00", [noise]], ["2027-01-04T03-00-00", []]]) {
    mkdirSync(join(home, "runs", stamp), { recursive: true });
    writeFileSync(join(home, "runs", stamp, "run.json"), JSON.stringify({ failures }));
  }
  const [counted, real] = countNoise(home, [noise, failure]);
  assert.deepEqual([counted.nights, real.nights], [3, undefined]);
  const run = { state: "done", startedAt: "2027-01-04T03:00:00Z", failures: [counted], suites: [{ id: "unit", label: "单元测试", status: "failed", seconds: 5, counts: { passed: 9, failed: 1, skipped: 0 } }] };
  assert.equal(headline(run), "全部通过（9 项，另有 1 项重跑才过）");
  assert.match(renderRun(run), /adds（src\/a\.test\.ts）：最近 3 次都出现过/u);
});

test("the morning report never calls a night green that did not finish", () => {
  const home = join(scratch, "home");
  const save = (stamp, run) => { mkdirSync(join(home, "runs", stamp), { recursive: true }); writeFileSync(join(home, "runs", stamp, "run.json"), JSON.stringify(run)); };
  assert.equal(headline(lastRun(home)), "还没跑过");
  const base = { startedAt: "2027-01-01T19:00:00Z", failures: [], suites: [{ id: "unit", label: "单元测试", status: "passed", seconds: 5, counts: { passed: 9, failed: 0, skipped: 0 } }] };
  save("2027-01-01T03-00-00", { ...base, state: "done" });
  assert.equal(headline(lastRun(home)), "全部通过（9 项）");
  save("2027-01-02T03-00-00", { ...base, state: "running", pid: 2 ** 30 });
  assert.match(headline(lastRun(home)), /没跑完/u);
  save("2027-01-02T12-00-00", { ...base, state: "done", all: false });
  assert.equal(headline(lastRun(home)), "只跑了单元测试，通过（9 项）");
  assert.match(headline(lastRun(home, { whole: true })), /没跑完/u);
  const broken = { ...base, state: "done", suites: [...base.suites, { id: "phone", label: "手机", status: "broken", reason: "Docker 没开", seconds: 0, counts: {} }] };
  save("2027-01-03T03-00-00", broken);
  assert.equal(headline(lastRun(home)), "手机没跑成");
  assert.match(renderRun(lastRun(home)), /没跑成：Docker 没开/u);
  assert.match(renderRun({ ...base, state: "done", failures: [failure], outcomes: [{ fingerprint: failure.fingerprint, kind: "pull", url: "https:\/\/x" }] }), /每次都失败[\s\S]*adds[\s\S]*已提 PR：https/u);
});
