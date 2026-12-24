#!/usr/bin/env node
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const usage = `Weekly or pre-release only. Start tmux session e2e from the unlocked elo-qa Aqua desktop with Computer Use enabled.
node scripts/e2e/run-computer-use-sample.mjs [--path file-dialog] [--path first-launch] [--allow-user elo-qa] [--timeout-ms 180000] [--max-steps 20] [--max-tokens 50000]
Budgets apply per path. Token usage is checked when Codex emits usage events.`;
const paths = new Map([
  ["file-dialog", "Open the native folder picker, cancel it and verify keyboard focus returns to the original window."],
  ["first-launch", "Launch the packaged app, inspect first-run onboarding and check focus across any macOS permission prompt. Do not grant permissions."],
]);
const statuses = ["completed", "findings", "incomplete"];
const schema = { type: "object", additionalProperties: false, required: ["status", "summary"],
  properties: { status: { type: "string", enum: statuses }, summary: { type: "string" } } };

function limit(value, maximum) {
  if (value === undefined) return maximum;
  if (!/^[1-9]\d*$/u.test(value) || Number(value) > maximum) throw new Error("Invalid budget, maximum " + maximum);
  return Number(value);
}

export function parseArguments(args) {
  const { values } = parseArgs({ args, options: {
    path: { type: "string", multiple: true }, "timeout-ms": { type: "string" },
    "max-steps": { type: "string" }, "max-tokens": { type: "string" },
    "allow-user": { type: "string", default: "elo-qa" },
    help: { type: "boolean", short: "h" }, json: { type: "boolean" },
  } });
  if (values.help) return { help: true };
  const selected = values.path ?? ["file-dialog"];
  if (selected.length > 2 || new Set(selected).size !== selected.length || selected.some(path => !paths.has(path))) {
    throw new Error(usage);
  }
  const allowUser = values["allow-user"] ?? "elo-qa";
  if (!/^[a-zA-Z0-9._-]+$/u.test(allowUser)) throw new Error("Invalid allow-user");
  return { selected, allowUser, timeout: limit(values["timeout-ms"], 180000),
    steps: limit(values["max-steps"], 20), tokens: limit(values["max-tokens"], 50000) };
}

export function measure(events, { steps, tokens }) {
  const usage = { steps: 0, tokens: 0, turns: 0 };
  const actions = new Set();
  for (const line of events.split("\n").slice(0, -1)) {
    const event = JSON.parse(line);
    if (["turn.failed", "error"].includes(event.type)) throw new Error("Codex execution failed");
    if (event.type === "turn.completed") {
      const { input_tokens: input, output_tokens: output } = event.usage;
      if (![input, output].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid token usage");
      usage.tokens += input + output;
      usage.turns++;
    }
    if (["item.started", "item.completed"].includes(event.type) &&
        !["agent_message", "reasoning"].includes(event.item.type)) {
      const { type, server, tool, status } = event.item;
      if (type !== "computer_use" && type !== "computer_call" &&
          !(type === "mcp_tool_call" && /computer[-_ ]?use/iu.test([server, tool].join(" ")))) {
        throw new Error("Unexpected tool outside Computer Use");
      }
      if (status === "failed") throw new Error("Computer Use tool failed");
      actions.add(event.item.id ?? line);
      usage.steps = actions.size;
    }
    if (usage.steps > steps || usage.tokens > tokens) throw new Error("Computer Use budget exceeded");
  }
  return usage;
}

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
async function optionalFile(path) {
  try { return await readFile(path, "utf8"); }
  catch (error) {
    if (error.code !== "ENOENT") throw error;
    return "";
  }
}

async function sample(path, options, { run, now, wait }) {
  const dir = await mkdtemp(join(tmpdir(), "elo-cu-"));
  const deadline = now() + options.timeout;
  const events = join(dir, "events");
  const result = join(dir, "result");
  const done = join(dir, "done");
  const format = join(dir, "schema.json");
  let pane;
  try {
    await writeFile(format, JSON.stringify(schema));
    const prompt = `Use only Computer Use on the native macOS ELO QA.app. ${paths.get(path)}
Stop if unavailable or blocked and report incomplete. Describe observed evidence, flag suspected defects as findings.
No shell, code generation, UI automation scripts or changes to files. Limit yourself to ${options.steps} tool calls and ${options.tokens} total tokens.`;
    const command = ["codex", "exec", "--ephemeral", "--json", "--sandbox", "read-only",
      "--skip-git-repo-check", "--output-schema", format, "--output-last-message", result, prompt];
    // Keep a deadline inside tmux even if the invoking process loses its connection.
    const watchdog = ["perl", "-e", "alarm shift; exec @ARGV or die $!", String(Math.ceil(options.timeout / 1000))];
    const shell = 'PATH="/opt/homebrew/bin:$HOME/.local/bin:$PATH" ' + [...watchdog, ...command].map(quote).join(" ") + " </dev/null >" + quote(events) + " 2>/dev/null; echo $? >" + quote(done);
    const { stdout } = await run("tmux", ["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", "=e2e:", "-c", dir, shell],
      { timeout: Math.min(options.timeout, 5000), killSignal: "SIGKILL" });
    pane = stdout.trim();
    if (!/^%\d+$/u.test(pane)) throw new Error("Invalid tmux pane");
    while (now() < deadline) {
      const exit = await optionalFile(done);
      const log = await optionalFile(events);
      if (log.length > 4000000) throw new Error("Event log too large");
      const usage = measure(log, options);
      if (exit) {
        if (exit.trim() !== "0" || !usage.turns || !usage.tokens || !usage.steps) throw new Error("Missing successful Computer Use execution evidence");
        const answer = JSON.parse(await optionalFile(result));
        if (!statuses.includes(answer.status) || typeof answer.summary !== "string" || !answer.summary.trim()) {
          throw new Error("Invalid sample report");
        }
        if (now() >= deadline) break;
        return { path, status: answer.status, summary: answer.summary, ...usage };
      }
      await wait(Math.min(100, Math.max(0, deadline - now())));
    }
    throw new Error("Watchdog timeout");
  } finally {
    if (/^%\d+$/u.test(pane)) {
      await run("tmux", ["kill-pane", "-t", pane], { timeout: 3000, killSignal: "SIGKILL" }).catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function defaultScreenUnlocked() {
  const { stdout } = await exec("/usr/sbin/ioreg", ["-n", "Root", "-d1", "-a"], { timeout: 3000, killSignal: "SIGKILL" });
  return !/<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/u.test(stdout);
}

export async function runSample(options, { run = exec, now = () => performance.now(), wait = pause,
  desktopActive = async () => (await stat("/dev/console")).uid === process.getuid(),
  screenUnlocked = defaultScreenUnlocked,
  platform = process.platform, username = userInfo().username } = {}) {
  const allowUser = options.allowUser ?? "elo-qa";
  const samples = [];
  for (const path of options.selected) {
    try {
      if (platform !== "darwin" || username !== allowUser || !await desktopActive()) {
        throw new Error(`Requires the ${allowUser} macOS desktop`);
      }
      if (!await screenUnlocked()) throw new Error("macOS screen is locked");
      samples.push(await sample(path, options, { run, now, wait }));
    } catch (error) {
      samples.push({ path, status: "incomplete", summary: error.message });
    }
  }
  const status = samples.some(row => row.status === "incomplete") ? "incomplete" :
    samples.some(row => row.status === "findings") ? "findings" : "completed";
  return { status, samples };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) console.log(usage);
    else {
      const report = await runSample(options);
      console.log(JSON.stringify(report));
      if (report.status === "incomplete") process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
