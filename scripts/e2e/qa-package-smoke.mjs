import { profileProcesses, reapProfileProcesses } from "../../tests/harness/drivers/electron-runtime.mjs";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, lstatSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { appId, buildPlan, productName, verifyPackage } from "./build-qa-mac.mjs";

export function isolation(root) {
  const { username } = userInfo();
  return {
    HOME: join(root, "home"), CFFIXED_USER_HOME: join(root, "home"),
    TMPDIR: join(root, "tmp"), MOSHI_TEST_PROFILE_DIR: root, MOSHI_TEST_MODE: "1",
    ELO_APP_ID: appId, USER: username, LOGNAME: username, SHELL: "/bin/bash",
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin", LANG: "en_US.UTF-8",
  };
}

// Observe metadata only. Do not follow symlinks or read the user's session contents.
export function fingerprint(path) {
  if (!existsSync(path)) return null;
  return ["", ...readdirSync(path, { recursive: true }).sort()].map(name => {
    const stat = lstatSync(join(path, name), { bigint: true, throwIfNoEntry: false });
    return [name, String(stat?.ino), String(stat?.size), String(stat?.ctimeNs)];
  });
}

export function checkHandover({ mode, code, signal, helpers, daemon, resumedDaemon, session, resumedSession }) {
  if (mode === "quit") {
    if (signal || code !== 0) throw new Error("Unclean normal quit");
  } else if (mode !== "kill" || signal !== "SIGKILL") throw new Error("Unexpected crash outcome");
  if (helpers.length) throw new Error("Orphan helpers: " + helpers.join(", "));
  if (!daemon || daemon !== resumedDaemon || !session || session !== resumedSession) throw new Error("Persistent session lost");
  return true;
}

export function resultRow({ runId, commit, artifactId, error, executed = true, artifacts = [] }) {
  return {
    runId, commit, artifactId, env: "mac-" + process.arch + "-elo-qa", track: "package-smoke",
    caseId: "qa-cold-start-session-handover", status: !executed ? "incomplete" : error ? "failed" : "passed",
    expectedCount: 1, executedCount: Number(executed), severity: "P1", hitRate: !executed ? "0/0" : error ? "1/1" : "0/1",
    redline: true, failedAssertion: error?.message ?? null,
    reproCommand: "node scripts/e2e/qa-package-smoke.mjs", artifacts,
  };
}

async function waitFor(label, read, timeout = 30000) {
  const deadline = Date.now() + timeout;
  do {
    const value = await read();
    if (value) return value;
    await sleep(200);
  } while (Date.now() < deadline);
  throw new Error("Timeout waiting for " + label);
}

function processes() {
  const rows = execFileSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 16 << 20 });
  return rows.split("\n").flatMap(line => {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/u);
    return match ? [{ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }] : [];
  });
}

export function descendants(rows, pid, persistent = new Set()) {
  const found = new Set([pid]);
  for (let size = 0; size !== found.size;) {
    size = found.size;
    for (const row of rows) if (found.has(row.parent) && !persistent.has(row.pid)) found.add(row.pid);
  }
  found.delete(pid);
  return rows.filter(row => found.has(row.pid));
}

function ownedProcesses(data) {
  const runtime = join(data, "daemon");
  return processes().filter(row => row.command.split(/\s+/u).some(arg =>
    arg === runtime || arg === "--user-data-dir=" + data));
}

function daemonPid(data) {
  const dir = join(data, "daemon");
  const files = readdirSync(dir).filter(name => name.endsWith(".pid"));
  if (files.length !== 1) throw new Error("Expected one isolated daemon");
  const record = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
  const pid = record.pid ?? record;
  if (!Number.isSafeInteger(pid) || pid <= 1 || !ownedProcesses(data).some(row => row.pid === pid)) {
    throw new Error("Unverified daemon ownership");
  }
  return pid;
}

async function attach(page, sessionId, nonce, challenge) {
  const opened = await page.evaluate(async ({ sessionId, nonce, challenge }) => {
    const { invoke, send } = window.moshi;
    const hostId = "qa-local";
    if (!sessionId) {
      const created = await invoke("tmux:create", { hostId, name: "qa-probe" });
      if (created.backend !== "moshi") throw new Error("Expected daemon keeper");
      const snapshot = await invoke("session:create", {
        hostId, kind: "moshi", name: created.name, tmuxTarget: created.terminalId ?? created.name,
      });
      sessionId = snapshot.createdSessionId;
      if (!sessionId) throw new Error("Daemon session missing");
    }
    const reply = await invoke("terminal:open", { hostId, sessionId, columns: 100, rows: 24 });
    if (reply.transport !== "daemon" || !reply.connectionId) throw new Error("Daemon attach failed");
    const { connectionId } = reply;
    await invoke("terminal:ready", { connectionId });
    // The command echo cannot contain the expanded marker. A new shell loses the variable.
    const initialize = nonce ? "QA_VALUE=" + nonce + "; " : "";
    send("terminal:write", { connectionId, data: initialize + "printf '" + challenge + "=%s:%s:%s\\n' \"$QA_VALUE\" \"$$\" \"$HOME\"\r" });
    return { sessionId, connectionId };
  }, { sessionId, nonce, challenge });
  return opened;
}

async function launch(binary, root, env, state) {
  const data = join(root, "userData");
  const portFile = join(data, "DevToolsActivePort");
  rmSync(portFile, { force: true });
  const child = spawn(binary, ["--user-data-dir=" + data, "--remote-debugging-port=0"], {
    cwd: root, env, stdio: ["ignore", "ignore", "pipe"],
  });
  state.child = child;
  state.errors = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { state.errors = (state.errors + chunk).slice(-65536); });
  child.on("error", error => { state.launchError = error; });
  const endpoint = await waitFor("packaged renderer", () => {
    if (state.launchError) throw state.launchError;
    if (child.exitCode !== null || child.signalCode) throw new Error("Premature QA exit");
    const listening = state.errors.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\/[a-f0-9-]+)/iu);
    if (listening) return listening[1];
    if (!existsSync(portFile)) return;
    const [port, path] = readFileSync(portFile, "utf8").split("\n");
    if (/^\d+$/u.test(port) && path?.startsWith("/devtools/browser/")) return "ws://127.0.0.1:" + port + path;
  });
  const { chromium } = await import("playwright");
  const browser = await chromium.connectOverCDP(endpoint, { timeout: 15000 });
  const page = await waitFor("first window", () => browser.contexts()[0]?.pages().find(p =>
    p.url().includes("app.asar/") && p.url().includes("/renderer/index.html")));
  page.setDefaultTimeout(30000);
  await page.waitForFunction(async () => {
    const snapshot = await window.moshi?.invoke("snapshot:get");
    return document.body?.innerText.trim() && snapshot?.hosts.some(entry => entry.host.id === "qa-local");
  });
  return page;
}

function checkRuntime(root, state, mode) {
  const events = readFileSync(join(root, "test-runtime-state.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  if (mode !== "kill" && !events.some(row => row.pid === state.child.pid && row.event === "quit" && row.detail === "0")) {
    throw new Error("Missing normal Electron quit event");
  }
  const failure = events.find(row => ["main-exception", "startup-error", "renderer-gone"].includes(row.event));
  if (failure) throw new Error(failure.event + " " + failure.detail);
  for (const event of ["snapshot-ready", "window-created"]) {
    if (!events.some(row => row.pid === state.child.pid && row.event === event)) throw new Error("Missing " + event);
  }
  if (/uncaught exception|unhandledpromiserejection|error in the main process/iu.test(state.errors)) throw new Error("Main process error");
}

async function stop(state, mode, daemon) {
  const child = state.child;
  const helpers = descendants(processes(), child.pid, new Set([daemon]));
  state.known = await profileProcesses(state.root, child.pid, state.known);
  if (!helpers.some(row => row.command.includes("--type=renderer"))) throw new Error("No renderer helper observed");
  if (child.exitCode !== null || child.signalCode) throw new Error("QA exited before requested stop");
  if (mode === "kill") child.kill("SIGKILL");
  else execFileSync("/usr/bin/osascript", ["-l", "JavaScript", "-e",
    'ObjC.import("AppKit"); $.NSRunningApplication.runningApplicationWithProcessIdentifier(' + child.pid + ').terminate'], { timeout: 5000 });
  await waitFor("main exit", () => child.exitCode !== null || child.signalCode, 15000);
  const remaining = async () => {
    const rows = processes();
    const keep = new Set([daemon, ...descendants(rows, daemon).map(row => row.pid)]);
    const live = await profileProcesses(state.root, undefined, state.known);
    return live.filter(row => !keep.has(row.pid));
  };
  await waitFor("helper cleanup", async () => !(await remaining()).length, 10000);
  return { mode, code: child.exitCode, signal: child.signalCode, helpers: (await remaining()).map(row => row.pid) };
}

export async function runSmoke({ app = buildPlan().app, runId = process.env.E2E_RUN_ID || new Date().toISOString(),
  commit = process.env.E2E_COMMIT || process.env.GITHUB_SHA || (() => { try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { return "working-tree"; } })(),
  artifactId = process.env.E2E_ARTIFACT_ID || "elo-qa-" + process.arch + "-" + commit.slice(0, 7),
  allowUser = "elo-qa" } = {}) {
  const result = { runId, commit, artifactId, executed: false };
  const state = { known: [] };
  const official = join(userInfo().homedir, ".moshi");
  let before, root, data;
  try {
    if (process.platform !== "darwin") throw new Error("Requires macOS");
    if (userInfo().username !== allowUser || process.getuid() === 0) throw new Error(`Requires dedicated ${allowUser} account`);
    verifyPackage(app);
    before = fingerprint(official);
    root = mkdtempSync("/private/tmp/eqa-");
    state.root = root;
    const env = isolation(root);
    data = join(root, "userData");
    for (const dir of [data, env.HOME, env.TMPDIR]) mkdirSync(dir, { mode: 0o700 });
    const now = new Date().toISOString();
    const host = { id: "qa-local", displayName: "QA Local", address: "127.0.0.1", sshPort: 22, username: env.USER,
      authKind: "ssh-agent", preferredTransport: "ssh", sessionKeeper: "daemon", autoConnect: true, createdAt: now, updatedAt: now };
    writeFileSync(join(data, "hosts.json"), JSON.stringify({ version: 1, hosts: [host] }));
    const nonce = randomBytes(8).toString("hex");
    const binary = join(app, "Contents/MacOS", productName);
    result.executed = true;
    let sessionId, pending;
    for (const mode of ["quit", "kill", "cleanup"]) {
      const page = await launch(binary, root, env, state);
      const challenge = randomBytes(4).toString("hex");
      const opened = await Promise.race([
        attach(page, sessionId, sessionId ? undefined : nonce, challenge),
        sleep(30000, null, { ref: false }).then(() => { throw new Error("Terminal IPC timeout"); }),
      ]);
      sessionId = opened.sessionId;
      const session = await waitFor("live shell marker", async () => {
        const screen = await page.evaluate(id => window.moshi.invoke("terminal:mirror-read", { connectionId: id }), opened.connectionId);
        return screen?.screen?.match(new RegExp(challenge + "=" + nonce + ":(\\d+):" + env.HOME))?.[1];
      });
      const daemon = daemonPid(data);
      if (!descendants(processes(), daemon).some(row => row.pid === Number(session))) throw new Error("PTY outside daemon");
      if (pending) checkHandover({ ...pending, resumedDaemon: daemon, resumedSession: session });
      pending = { daemon, session, ...await stop(state, mode === "cleanup" ? "quit" : mode, daemon) };
      checkRuntime(root, state, mode);
      if (mode === "cleanup" && (pending.code !== 0 || pending.signal)) throw new Error("Final quit failed");
    }
  } catch (error) {
    result.error = error;
  } finally {
    try {
      if (state.child?.exitCode === null && !state.child.signalCode) state.child.kill("SIGKILL");
      if (root) {
        await reapProfileProcesses(root, undefined, state.known);
        await waitFor("fixture teardown", () => !ownedProcesses(data).length, 10000);
        rmSync(root, { recursive: true, force: true });
      }
    } catch (error) { result.error ??= error; }
    try {
      if (before !== undefined && JSON.stringify(before) !== JSON.stringify(fingerprint(official))) {
        result.error = new Error("Official ~/.moshi changed during QA");
      }
    } catch (error) { result.error = error; }
  }
  return resultRow(result);
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { app: { type: "string" }, "allow-user": { type: "string", default: "elo-qa" } } });
  const row = await runSmoke({ app: values.app && resolve(values.app), allowUser: values["allow-user"] });
  console.log(JSON.stringify(row));
  if (row.status !== "passed") process.exitCode = 1;
}
