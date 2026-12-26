import test from "node:test";
import assert from "node:assert/strict";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { measure, parseArguments, runSample } from "./run-computer-use-sample.mjs";

const options = parseArguments([]);
test("limits selection and rejects invalid or excessive budgets", () => {
  assert.deepEqual(options.selected, ["file-dialog"]);
  assert.equal(options.allowUser, "elo-qa");
  assert.equal(parseArguments(["--allow-user", "qa_runner"]).allowUser, "qa_runner");
  for (const args of [["--path", "unknown"], ["--path", "first-launch", "--path", "first-launch"],
    ["--allow-user", "bad user"], ["--allow-user", "../root"],
    ["--max-steps", "21"], ["--max-tokens", "50001"], ["--timeout-ms", "180001"],
    ["--max-steps", "1.5"], ["--timeout-ms", "0"], ["--max-tokens=NaN"]]) {
    assert.throws(() => parseArguments(args));
  }
});

const action = { type: "mcp_tool_call", server: "computer-use", id: "one" };
const log = (...events) => events.map(event => JSON.stringify(event) + "\n").join("");
const started = { type: "item.started", item: action };
const turn = { type: "turn.completed", usage: { input_tokens: 11, output_tokens: 4 } };
const events = log(started, { type: "item.completed", item: action }, turn);

test("counts each action once and sums usage across turns, ignoring a partial line", () => {
  assert.deepEqual(measure(events + log(turn) + "{", options), { steps: 1, tokens: 30, turns: 2 });
  assert.throws(() => measure(log({ type: "turn.completed", usage: {} }), options));
  assert.throws(() => measure(log({ type: "turn.failed" }), options));
  assert.throws(() => measure(log({ ...started, item: { type: "command_execution" } }), options));
  assert.throws(() => measure(log({ ...started, item: { ...action, status: "failed" } }), options));
});

async function fixture(rows, overrides = {}) {
  const calls = [];
  let time = 0;
  const dirs = [];
  async function run(file, args, settings) {
    calls.push({ file, args, settings });
    if (args[0] === "kill-pane") return;
    const dir = args[args.indexOf("-c") + 1];
    const row = rows[dirs.length];
    dirs.push(dir);
    if (row.error) throw new Error(row.error);
    await writeFile(join(dir, "events"), row.events ?? events);
    if (!row.hang) {
      await writeFile(join(dir, "result"), row.result ?? JSON.stringify({ status: row.status ?? "completed", summary: "observed" }));
      await writeFile(join(dir, "done"), row.exit ?? "0\n");
    }
    return { stdout: "%42\n" };
  }
  const report = await runSample({ ...options, selected: ["file-dialog", "first-launch"].slice(0, rows.length), ...overrides },
    { run, desktopActive: async () => true, screenUnlocked: async () => true, platform: "darwin", username: overrides.allowUser ?? "elo-qa", now: () => time, wait: async ms => { time += ms; } });
  for (const dir of dirs) await assert.rejects(access(dir), { code: "ENOENT" });
  return { report, calls, time };
}

test("runs detached in the desktop session, returns findings as data only", async () => {
  const { report, calls } = await fixture([{}, { status: "findings" }]);
  assert.equal(report.status, "findings");
  assert.deepEqual(report.samples.map(row => row.path), ["file-dialog", "first-launch"]);
  assert.equal(report.samples[0].tokens, 15);
  assert.equal(calls.length, 4);
  assert.equal(calls[0].file, "tmux");
  assert.ok(calls[0].args.includes("=e2e:"));
  assert.match(calls[0].args.at(-1), /alarm shift/u);
  assert.match(calls[0].args.at(-1), /'codex' 'exec'.*'--json'.*'read-only'/u);
  assert.deepEqual(calls[1].args, ["kill-pane", "-t", "%42"]);
});

test("watchdog closes just the sample pane and retains earlier findings", async () => {
  const { report, calls, time } = await fixture([{ status: "findings" }, { hang: true }], { timeout: 125 });
  assert.equal(report.status, "incomplete");
  assert.equal(report.samples[0].status, "findings");
  assert.match(report.samples[1].summary, /Watchdog/u);
  assert.equal(time, 125);
  assert.equal(calls.at(-1).args[0], "kill-pane");
});

test("stops on live step overflow and rejects excess tokens", async () => {
  const overflow = log(started, { ...started, item: { ...action, id: "two" } });
  for (const row of [{ events: overflow, hang: true }, { events }]) {
    const { report, time } = await fixture([row], { steps: 1, tokens: 14 });
    assert.equal(time, 0);
    assert.match(report.samples[0].summary, /budget/u);
  }
});

test("missing tool activity, malformed responses and command failures stay incomplete", async () => {
  for (const row of [{ events: log(turn) }, { events: log(started) }, { exit: "1" }, { result: "bad" },
    { result: '{"status":"passed","summary":"ok"}' }, { error: "missing session" }, { status: "incomplete" }]) {
    assert.equal((await fixture([row])).report.status, "incomplete");
  }
});

test("requires the dedicated Mac account before touching tmux", async () => {
  for (const [platform, username] of [["linux", "elo-qa"], ["darwin", "personal"]]) {
    let ran = false;
    const report = await runSample(options, { platform, username, screenUnlocked: async () => true, run: () => { ran = true; } });
    assert.equal(ran, false);
    assert.equal(report.status, "incomplete");
  }
});

test("fails closed when macOS screen is locked and supports --allow-user override", async () => {
  let ran = false;
  const locked = await runSample({ ...options, allowUser: "liuxiaoyu" }, {
    platform: "darwin", username: "liuxiaoyu", desktopActive: async () => true,
    screenUnlocked: async () => false, run: () => { ran = true; },
  });
  assert.equal(ran, false);
  assert.equal(locked.status, "incomplete");
  assert.match(locked.samples[0].summary, /locked/u);
  const allowed = await fixture([{}], { allowUser: "liuxiaoyu" });
  assert.equal(allowed.report.status, "completed");
});
