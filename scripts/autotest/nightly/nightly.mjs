/**
 * Runs every test of ELO at night on a Mac, and repairs or reports what it finds.
 * See README.md next to this file.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { homedir, platform } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { resolveStableNode } from "../install-local-nightly.mjs";
import { acquireLock, redactLogText } from "../run-local-nightly.mjs";
import { BUILT, isGreen, prepare, runChecks, runSuite, SUITES, testEnvironment } from "./checks.mjs";
import { countNoise, headline, lastRun, pruneRuns, readJson, renderRun } from "./report.mjs";

const HERE = fileURLToPath(import.meta.url);
const ROOT = resolve(dirname(HERE), "../../..");
const REPOSITORY = "MisterRaindrop/ELO";
// Not a hidden folder: ELO refuses pictures below one, so its tests would fail there and nowhere else.
const HOME = process.env.ELO_NIGHTLY_HOME ?? join(homedir(), "Library", "elo-nightly");
const CHECKOUT = join(HOME, "checkout");
const LABELS = { run: "com.misterraindrop.elo.nightly", morning: "com.misterraindrop.elo.nightly-morning" };
const MINUTE = 60_000;

const say = (line) => console.log(`${new Date().toLocaleTimeString("zh-CN", { hour12: false })} ${line}`);
const git = (directory, ...args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();

function onMain(root, sha) {
  try { git(root, "merge-base", "--is-ancestor", sha, "origin/main"); return true; } catch { return false; }
}

function notify(title, message) {
  const quote = (value) => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  try { execFileSync("osascript", ["-e", `display notification ${quote(message)} with title ${quote(title)}`], { stdio: "ignore", timeout: 10_000 }); } catch { /* The report is on disk as well. */ }
}

/** A copy of the tested commit for one fix. Build results are cloned, which takes no space on APFS. */
export async function openBench({ root, sha, suites, logs, failure }) {
  const directory = join(HOME, "fix", failure.fingerprint.slice(0, 10));
  const close = () => {
    try { git(root, "worktree", "remove", "--force", directory); } catch { rmSync(directory, { recursive: true, force: true }); git(root, "worktree", "prune"); }
  };
  if (existsSync(directory)) close();
  mkdirSync(dirname(directory), { recursive: true });
  git(root, "worktree", "add", "--quiet", "--detach", directory, sha);
  for (const name of BUILT) {
    if (existsSync(join(root, name)) && !existsSync(join(directory, name))) execFileSync("cp", ["-cR", join(root, name), join(directory, name)]);
  }
  const suite = suites.find(({ id }) => id === failure.suite);
  const fixLogs = join(logs, `fix-${failure.fingerprint.slice(0, 10)}`);
  return {
    directory, close,
    diff: () => { git(directory, "add", "--all"); return `${git(directory, "diff", "--cached", "--no-ext-diff", "--no-renames", "--no-color", sha)}\n`; },
    read: (path) => {
      const show = (at) => { try { return execFileSync("git", ["-C", directory, "show", `${at}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return ""; } };
      return { before: show(sha), after: show("") };
    },
    async retest() {
      const { [suite.id]: failed } = await prepare([suite], { root: directory, logs: fixLogs, log: say });
      if (failed) return { passed: false, output: `${failed.reason}\n${failed.output}` };
      for (let attempt = 1; attempt <= 3; attempt++) {
        const result = await runSuite(suite, { root: directory, logs: fixLogs, only: [failure.file], name: `fixed-${attempt}` });
        const red = result.report.testResults.flatMap(({ assertionResults }) => assertionResults).filter(({ status }) => status === "failed");
        if (result.status !== "passed") return { passed: false, output: result.reason ?? red.map(({ fullName, failureMessages }) => `${fullName}\n${failureMessages.join("\n")}`).join("\n\n").slice(0, 12_000) };
      }
      return { passed: true };
    },
    async checks() {
      const unbuilt = await prepare(suites, { root: directory, logs: fixLogs, log: say });
      return runChecks(suites, { root: directory, logs: fixLogs, log: say, unbuilt });
    },
    commit: (title) => git(directory, "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--message", title),
  };
}

async function run({ act, only, root }) {
  const suites = only ? SUITES.filter(({ id }) => only.includes(id)) : SUITES;
  if (!suites.length || only?.some((id) => !SUITES.some((suite) => suite.id === id))) throw new Error(`--only 可选：${SUITES.map(({ id }) => id).join("、")}`);
  const sha = git(root, "rev-parse", "HEAD");
  const dirty = git(root, "status", "--porcelain") !== "";
  if (act && (dirty || only)) throw new Error("--act 要求没有未提交的改动，并且跑全部测试");

  const lock = acquireLock(HOME);
  if (lock.held) throw new Error(`已经有一轮在跑（进程 ${lock.held.pid ?? "未知"}）`);
  const startedAt = new Date();
  const directory = join(HOME, "runs", new Date(startedAt - startedAt.getTimezoneOffset() * MINUTE).toISOString().slice(0, 19).replaceAll(":", "-"));
  const logs = join(directory, "logs");
  mkdirSync(logs, { recursive: true, mode: 0o700 });
  const state = readJson(join(HOME, "state.json"), {});
  const record = { state: "running", pid: process.pid, startedAt, sha, dirty, act, all: !only, lastGreen: state.lastGreen, directory, suites: [], failures: [], outcomes: [] };
  const save = (more = {}) => {
    Object.assign(record, more);
    writeFileSync(join(directory, "run.json"), JSON.stringify(record, null, 2), { mode: 0o600 });
    writeFileSync(join(directory, "report.md"), renderRun(record), { mode: 0o600 });
  };
  save();
  try {
    const unbuilt = await prepare(suites, { root, logs, log: say });
    const checks = await runChecks(suites, { root, logs, log: say, unbuilt });
    let changes = "";
    try { if (state.lastGreen) changes = git(root, "log", "--oneline", "--max-count=40", `${state.lastGreen.sha}..${sha}`); } catch { /* The commit is gone, for instance after a test of another branch. */ }
    save({ suites: checks.suites.map((suite) => ({ ...suite, label: SUITES.find(({ id }) => id === suite.id).label })), failures: countNoise(HOME, checks.failures), changes });
    if (isGreen(checks) && !only && !dirty && onMain(root, sha)) writeFileSync(join(HOME, "state.json"), JSON.stringify({ lastGreen: { sha, at: new Date() } }, null, 2));
    if (act) {
      // It needs packages, which a fresh checkout has only since prepare().
      const { commandLineModels, gitHub, repairAll } = await import("./repair.mjs");
      const secret = join(directory, "private");
      save({ outcomes: await repairAll({
        failures: checks.failures, sha, history: changes, directory: root, log: say,
        github: gitHub({ repository: REPOSITORY, env: testEnvironment() }), models: commandLineModels(),
        openBench: (failure) => openBench({ root, sha, suites, logs, failure }),
        keepPrivate: (failure, { why, notes }) => {
          mkdirSync(secret, { recursive: true, mode: 0o700 });
          const file = join(secret, `${failure.fingerprint.slice(0, 10)}.md`);
          writeFileSync(file, [`# ${failure.test}`, failure.reproduce, why, notes, failure.error].filter(Boolean).join("\n\n"), { mode: 0o600 });
          return file;
        },
      }) });
    }
    save({ state: "done", finishedAt: new Date() });
  } catch (error) {
    save({ state: "failed", finishedAt: new Date(), reason: redactLogText(error.message) });
  } finally {
    lock.release();
    pruneRuns(HOME);
  }
  say(headline(record));
  say(`报告：${join(directory, "report.md")}`);
  return record.state === "done" && isGreen(record) ? 0 : 1;
}

const proxies = (env) => Object.fromEntries(Object.entries(env).filter(([name]) => /^(?:https?|all|no)_proxy$/iu.test(name)));

/** The timer keeps the proxy of the shell that installed it. It may be gone at night, for instance on another network. */
export async function withoutDeadProxy(env, log = say) {
  const url = env.https_proxy ?? env.HTTPS_PROXY ?? env.http_proxy ?? env.HTTP_PROXY ?? env.all_proxy ?? env.ALL_PROXY;
  if (!url) return;
  const answers = await new Promise((done) => {
    try {
      const { hostname, port, protocol } = new URL(url);
      const socket = connect({ host: hostname, port: Number(port) || (protocol === "https:" ? 443 : 80), timeout: 5_000 });
      for (const [event, result] of [["connect", true], ["error", false], ["timeout", false]]) socket.once(event, () => { socket.destroy(); done(result); });
    } catch { done(false); }
  });
  if (answers) return;
  for (const name of Object.keys(proxies(env))) delete env[name];
  log("代理连不上，这一轮改为直连");
}

/** Brings the checkout to the newest main and starts the script that came with it. */
function runNewest(args) {
  if (!existsSync(CHECKOUT)) throw new Error("还没安装，先运行 install");
  git(CHECKOUT, "fetch", "--quiet", "origin", "main");
  git(CHECKOUT, "checkout", "--quiet", "--force", "--detach", "origin/main");
  git(CHECKOUT, "clean", "--quiet", "-fd");
  process.exitCode = spawnSync(process.execPath, [join(CHECKOUT, "scripts/autotest/nightly/nightly.mjs"), "run", "--here", ...args], { cwd: CHECKOUT, stdio: "inherit" }).status ?? 1;
}

/** The second job of the day: a night that did not run must not look like a quiet one. */
function morning() {
  const last = lastRun(HOME, { whole: true });
  const recent = last && Date.now() - Date.parse(last.startedAt) < 12 * 60 * MINUTE;
  const line = recent ? headline(last) : "昨晚没跑。电脑可能关着、合着盖，或没登录";
  const done = recent ? last.outcomes ?? [] : [];
  const made = [["pull", "PR"], ["issue", "issue"], ["private", "只告诉你的"]].map(([kind, name]) => [done.filter((item) => item.kind === kind).length, name]).filter(([count]) => count);
  notify("ELO 夜间测试", [line, ...made.map(([count, name]) => `${count} 个${name}`)].join("，"));
  console.log(line);
}

function plist(label, hour, args) {
  const node = resolveStableNode();
  return {
    Label: label, WorkingDirectory: CHECKOUT, ProcessType: "Interactive",
    // Awake until the run ends, with the screen on: a dark screen slows down the windows under test.
    ProgramArguments: [...(label === LABELS.run ? ["/usr/bin/caffeinate", "-disu"] : []), node, join(CHECKOUT, "scripts/autotest/nightly/nightly.mjs"), ...args],
    // Not the PATH of the shell that installs this, which may hold folders that are gone tomorrow.
    EnvironmentVariables: { PATH: testEnvironment({}).PATH, LANG: "zh_CN.UTF-8", ELO_NIGHTLY_HOME: HOME, ...proxies(process.env) },
    StartCalendarInterval: { Hour: hour, Minute: 0 },
    StandardOutPath: join(HOME, `${args[0]}.log`), StandardErrorPath: join(HOME, `${args[0]}.log`),
  };
}

function jobs(hour, act) {
  return [[LABELS.run, hour, act ? ["run", "--act"] : ["run"]], [LABELS.morning, 9, ["morning"]]]
    .map(([label, at, args]) => ({ label, file: join(homedir(), "Library", "LaunchAgents", `${label}.plist`), content: plist(label, at, args) }));
}

function unload(label) {
  try { execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore" }); } catch { /* It was not loaded. */ }
}

function install({ hour, act, dry }) {
  if (platform() !== "darwin") throw new Error("只能装在 Mac 上");
  if (!Number.isInteger(hour) || hour < 0 || hour > 8) throw new Error("--hour 要在 0 到 8 之间，早上 9 点会汇报");
  const wanted = jobs(hour, act);
  if (dry) { for (const { file, content } of wanted) console.log(`${file}\n${JSON.stringify(content, null, 2).replace(/(?<=:\/\/)[^/@\s"]+(?=@)/gu, "***")}`); return; }
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  if (!existsSync(CHECKOUT)) execFileSync("git", ["clone", "--quiet", `https://github.com/${REPOSITORY}.git`, CHECKOUT], { stdio: "inherit" });
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  for (const { label, file, content } of wanted) {
    execFileSync("plutil", ["-convert", "xml1", "-o", file, "-"], { input: JSON.stringify(content) });
    chmodSync(file, 0o600); // The address of a proxy may hold a password.
    unload(label);
    execFileSync("launchctl", ["bootstrap", `gui/${process.getuid()}`, file]);
  }
  console.log(`装好了：每天 ${hour} 点跑，9 点汇报，${act ? "会自动提 PR 和 issue" : "只测试、只汇报"}。电脑要插着电、开着盖、已登录。`);
}

function uninstall() {
  for (const { label, file } of jobs(3, false)) { unload(label); rmSync(file, { force: true }); }
  console.log(`定时任务已删除。代码副本和历史结果还在 ${HOME}。`);
}

const HELP = `node scripts/autotest/nightly/nightly.mjs <命令>
  run [--act]                 拉最新的 main，跑全部测试。--act：提 PR 和 issue
  run --here [--only a,b]     测当前这份代码。可选：${SUITES.map(({ id }) => id).join("、")}
  status                      上一轮的报告
  morning                     通知上一轮的结果，没跑也会说
  install [--hour 3] [--act]  装定时任务。--dry-run 只看不装
  uninstall                   删除定时任务`;

async function main() {
  const { values, positionals: [command] } = parseArgs({ allowPositionals: true, options: {
    act: { type: "boolean", default: false }, here: { type: "boolean", default: false }, only: { type: "string" },
    hour: { type: "string", default: "3" }, "dry-run": { type: "boolean", default: false },
  } });
  if (command === "run") await withoutDeadProxy(process.env);
  if (command === "run" && !values.here) return runNewest([...(values.act ? ["--act"] : []), ...(values.only ? ["--only", values.only] : [])]);
  if (command === "run") { process.exitCode = await run({ act: values.act, only: values.only?.split(","), root: ROOT }); return; }
  if (command === "status") { const last = lastRun(HOME); console.log(last ? renderRun(last) : headline()); return; }
  if (command === "morning") return morning();
  if (command === "install") return install({ hour: Number(values.hour), act: values.act, dry: values["dry-run"] });
  if (command === "uninstall") return uninstall();
  console.log(HELP);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(HERE)) {
  main().catch((error) => { console.error(redactLogText(error.stderr ? `${error.message}` : error.message)); process.exitCode = 1; });
}
