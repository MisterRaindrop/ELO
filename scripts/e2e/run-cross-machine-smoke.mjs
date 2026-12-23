#!/usr/bin/env node
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, promisify } from "node:util";

const exec = promisify(execFile);
const LOOPBACK = "127.0.0.1";
const OWNER_LINKS = "/v1/guest/links";
const ORIGINAL = "original\n";
const CHANGED = "changed\n";
const AGENT_OUTPUT = "agent output\n";
const LOG = "keep this log\n";

const USAGE = `Run with Node 24 or later.

  node scripts/e2e/run-cross-machine-smoke.mjs --base-url http://127.0.0.1:17420 (--pair-code CODE | --token BEARER) [--json]
  node scripts/e2e/run-cross-machine-smoke.mjs --ssh user@host [--ssh-key ~/.ssh/KEY] --remote-dir ~/moshihub-test [--json]

Direct mode requires a running gateway with access to the runner's temporary directory.
SSH mode requires OpenSSH, Git, a built elo-core (in the project or on PATH),
and out/web-remote/index.html on the remote host. Use an SSH host with a trusted key.`;

export function parseArguments(args) {
  // Node interprets a separate dash-prefixed value as an option. ELO issues
  // 43-character base64url credentials that can begin with one or two dashes.
  const normalized = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if ((arg === "--pair-code" || arg === "--token") && /^-[\w-]{42}$/u.test(args[index + 1] ?? "")) {
      normalized.push(arg + "=" + args[++index]);
    } else {
      normalized.push(arg);
    }
  }
  const { values, tokens } = parseArgs({
    args: normalized,
    tokens: true,
    options: {
      "base-url": { type: "string" },
      "pair-code": { type: "string" },
      token: { type: "string" },
      ssh: { type: "string" },
      "ssh-key": { type: "string" },
      "remote-dir": { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const flags = new Set();
  for (const { name } of tokens) {
    if (flags.has(name)) throw new Error("Each option may be specified only once");
    flags.add(name);
  }

  const { "base-url": url, "pair-code": pairCode, token, ssh, "ssh-key": sshKey,
    "remote-dir": remoteDir, json = false, help = false } = values;
  if (help) return { help, json };
  if ([url, pairCode, token, ssh, sshKey, remoteDir].some((value) =>
    value !== undefined && (!value.trim() || /[\x00-\x1f\x7f]/u.test(value)))) {
    throw new Error("Option values must be nonempty and contain no control characters");
  }
  if (Boolean(url) === Boolean(ssh)) {
    throw new Error("Specify exactly one of --base-url and --ssh");
  }
  if (ssh) {
    if (!remoteDir || pairCode || token || ssh.startsWith("-") || /\s/u.test(ssh)) {
      throw new Error("SSH mode needs an SSH destination and --remote-dir. Pairing is automatic");
    }
    return { ssh, sshKey: sshKey?.startsWith("~/") ? join(homedir(), sshKey.slice(2)) : sshKey,
      remoteDir, json };
  }
  if (sshKey || remoteDir || Boolean(pairCode) === Boolean(token)) {
    throw new Error("Direct mode needs exactly one of --pair-code and --token");
  }
  const baseUrl = new URL(url);
  if (!["http:", "https:"].includes(baseUrl.protocol) || baseUrl.username || baseUrl.password
    || baseUrl.pathname !== "/" || baseUrl.search || baseUrl.hash) {
    throw new Error("--base-url must be an HTTP(S) origin");
  }
  return { baseUrl: baseUrl.origin, pairCode, token, json };
}

export function formatSummary(summary, json = false) {
  if (json) return JSON.stringify(summary);
  const rows = summary.checks.map(({ name, ok, detail }) =>
    (ok ? "PASS " : "FAIL ") + name + (detail ? " (" + detail + ")" : ""));
  const passed = summary.checks.filter(({ ok }) => ok).length;
  return [...rows, passed + "/" + summary.checks.length + " checks passed"].join("\n");
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function request(baseUrl, path, { method = "GET", token, body, signal, timeout = 15_000 } = {}) {
  const headers = new Headers();
  if (token) headers.set("Authorization", "Bearer " + token);
  if (body !== undefined) headers.set("Content-Type", "application/json");
  const deadline = AbortSignal.timeout(timeout);
  return fetch(baseUrl + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual",
    signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
  });
}

async function expectStatus(response, status) {
  if (response.status !== status) {
    await response.body?.cancel();
    throw new Error("Expected HTTP " + status + ", received " + response.status);
  }
  return response;
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new Error("Expected a valid JSON response");
  }
}

async function localGit(directory, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")));
  env.GIT_CONFIG_GLOBAL = process.platform === "win32" ? "NUL" : "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  await exec("git", args, {
    cwd: directory,
    env,
    timeout: 10_000,
  });
}

function localFixture(options) {
  let scratch;
  let directory;
  return {
    async start() {
      scratch = await mkdtemp(join(tmpdir(), "elo-smoke-"));
      directory = await realpath(scratch);
      await localGit(directory, ["init", "--quiet", "--template="]);
      await Promise.all([
        writeFile(join(directory, "app.txt"), ORIGINAL),
        writeFile(join(directory, ".gitignore"), "*.log\n"),
      ]);
      await localGit(directory, ["add", "app.txt", ".gitignore"]);
      await localGit(directory, ["-c", "user.name=Smoke Test", "-c", "user.email=smoke@example.test",
        "commit", "-qm", "Initial files"]);
      return { ...options, directory };
    },
    async mutate() {
      await Promise.all([
        writeFile(join(directory, "app.txt"), CHANGED),
        writeFile(join(directory, "agent-temp.txt"), AGENT_OUTPUT),
        writeFile(join(directory, "debug.log"), LOG),
      ]);
    },
    async verify() {
      expect(await readFile(join(directory, "app.txt"), "utf8") === ORIGINAL, "app.txt contents were not restored");
      const temp = await readFile(join(directory, "agent-temp.txt")).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      expect(temp === undefined, "agent-temp.txt survived restore");
      expect(await readFile(join(directory, "debug.log"), "utf8") === LOG, "debug.log contents changed");
    },
    async close() {
      if (scratch) await rm(scratch, { recursive: true, force: true });
    },
  };
}

// The control channel owns the temporary repo and server. Closing SSH stdin
// triggers cleanup even when an HTTP check throws.
const REMOTE_FIXTURE = String.raw`
set -eu
case "$1" in
  home) project="$HOME/$2" ;;
  *) project="$2" ;;
esac
project=$(cd -- "$project" && pwd -P)
static="$project/out/web-remote"
test -r "$static/index.html" || { echo 'Missing out/web-remote/index.html' >&2; exit 1; }
binary=
for candidate in "$project/elo-core" "$project/build/runtime/bin/elo-core" "$project/target/release/elo-core" "$project/target/debug/elo-core"; do
  if [ -x "$candidate" ] && [ -f "$candidate" ]; then binary="$candidate"; break; fi
done
if [ -z "$binary" ]; then
  binary=$(command -v elo-core) || { echo 'Missing built elo-core binary' >&2; exit 1; }
fi

umask 077
scratch=$(mktemp -d /tmp/elo-smoke.XXXXXXXX)
pid=
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || :
    attempt=0
    while kill -0 "$pid" 2>/dev/null && [ "$attempt" -lt 100 ]; do
      attempt=$((attempt + 1))
      sleep 0.1
    done
    kill -KILL "$pid" 2>/dev/null || :
    wait "$pid" || :
  fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
repo=$(cd -- "$scratch" && pwd -P)/repo
mkdir -- "$repo"
unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_NAMESPACE
unset GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG_COUNT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git -C "$repo" init --quiet --template=
printf 'original\n' > "$repo/app.txt"
printf '*.log\n' > "$repo/.gitignore"
git -C "$repo" add app.txt .gitignore
git -C "$repo" -c 'user.name=Smoke Test' -c user.email=smoke@example.test commit -qm 'Initial files'

: >"$scratch/pairing.json"
"$binary" --log-level warn serve --bind 127.0.0.1 --port 0 --runtime-dir "$scratch/runtime" \
  --static-dir "$static" --print-pairing </dev/null >"$scratch/pairing.json" &
pid=$!
attempt=0
while ! IFS= read -r pairing <"$scratch/pairing.json"; do
  kill -0 "$pid" 2>/dev/null || { echo 'elo-core exited during startup' >&2; exit 1; }
  attempt=$((attempt + 1))
  [ "$attempt" -lt 100 ] || { echo 'elo-core pairing timed out' >&2; exit 1; }
  sleep 0.1
done
printf '%s\n%s\n' "$repo" "$pairing"

while IFS= read -r action; do
  case "$action" in
    mutate)
      printf 'changed\n' > "$repo/app.txt"
      printf 'agent output\n' > "$repo/agent-temp.txt"
      printf 'keep this log\n' > "$repo/debug.log"
      ;;
    verify)
      printf 'original\n' | cmp -s - "$repo/app.txt" || { printf '%s\n' 'app.txt contents were not restored'; continue; }
      [ ! -e "$repo/agent-temp.txt" ] || { printf '%s\n' 'agent-temp.txt survived restore'; continue; }
      printf 'keep this log\n' | cmp -s - "$repo/debug.log" || { printf '%s\n' 'debug.log contents changed'; continue; }
      ;;
    *) exit 1 ;;
  esac
  printf 'ok\n'
done
`;

function quoteShell(value) {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}

function openSsh(args, stdio) {
  const child = spawn("ssh", args, { stdio });
  const closed = new Promise((resolve) => {
    child.once("error", (error) => resolve({ error }));
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  // A disconnected SSH peer may close the pipe while a command is being written.
  child.stdin?.on("error", () => {});
  return { child, closed };
}

async function within(promise, ms, message) {
  const timer = new AbortController();
  try {
    return await Promise.race([promise, pause(ms, undefined, { signal: timer.signal }).then(() => {
      throw new Error(message);
    })]);
  } finally {
    timer.abort();
  }
}

async function availablePort() {
  const socket = createServer();
  const port = await new Promise((resolve, reject) => {
    socket.once("error", reject);
    socket.listen(0, LOOPBACK, () => resolve(socket.address().port));
  });
  await new Promise((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

function sshFixture(options, signal) {
  const auth = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ServerAliveInterval=5",
    "-o", "ServerAliveCountMax=2", "-o", "ControlMaster=no", "-o", "ControlPath=none"];
  if (options.sshKey) auth.push("-i", options.sshKey, "-o", "IdentitiesOnly=yes");
  let remote;
  let lines;
  let tunnel;
  async function readLine(output, label) {
    const { value, done } = await within(output.next(), 20_000, "Timed out waiting for " + label);
    expect(!done, label + " closed before sending its response");
    return value;
  }
  async function action(name) {
    remote.child.stdin.write(name + "\n");
    const response = await readLine(lines, "SSH fixture");
    expect(response === "ok", "Remote fixture " + name + " failed" +
      (name === "verify" ? " (" + response + ")" : ""));
  }

  return {
    async start() {
      const inHome = options.remoteDir === "~" || options.remoteDir.startsWith("~/");
      const remotePath = inHome ? options.remoteDir.slice(2) : options.remoteDir;
      const command = ["sh", "-c", quoteShell(REMOTE_FIXTURE), "elo-smoke", inHome ? "home" : "path",
        quoteShell(remotePath)].join(" ");
      remote = openSsh([...auth, "-T", "-o", "ClearAllForwardings=yes", "--", options.ssh, command],
        ["pipe", "pipe", "inherit"]);
      lines = createInterface({ input: remote.child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]();
      const directory = await readLine(lines, "SSH fixture");
      expect(directory.startsWith("/") && directory.endsWith("/repo"), "SSH fixture returned an invalid repo directory");
      const pairingOutput = await readLine(lines, "SSH fixture");
      const pairing = await readJson(new Response(pairingOutput));
      const bound = new URL(pairing.url);
      expect(bound.protocol === "http:" && bound.hostname === LOOPBACK && bound.port
        && typeof pairing.code === "string" && pairing.code, "SSH fixture did not publish a loopback pairing invitation");
      const localPort = await availablePort();
      tunnel = openSsh([...auth, "-nNT", "-o", "ExitOnForwardFailure=yes", "-L",
        LOOPBACK + ":" + localPort + ":" + LOOPBACK + ":" + bound.port,
        "-o", "PermitLocalCommand=yes", "-o", "LocalCommand=echo elo-smoke-tunnel-ready",
        "--", options.ssh], ["ignore", "pipe", "inherit"]);
      const forwardOutput = createInterface({ input: tunnel.child.stdout, crlfDelay: Infinity });
      try {
        expect(await readLine(forwardOutput[Symbol.asyncIterator](), "SSH tunnel") === "elo-smoke-tunnel-ready",
          "SSH tunnel did not confirm its local forward");
      } finally {
        forwardOutput.close();
      }
      const baseUrl = "http://" + LOOPBACK + ":" + localPort;
      const health = await expectStatus(await request(baseUrl, "/v1/health", { signal }), 200);
      expect((await readJson(health)).protocol === 1, "Unexpected protocol over SSH");
      return { baseUrl, pairCode: pairing.code, directory };
    },
    mutate: () => action("mutate"),
    verify: () => action("verify"),
    async close() {
      remote?.child.stdin.end();
      tunnel?.child.kill();
      const results = await Promise.allSettled([
        remote && within(remote.closed, 20_000, "Remote fixture cleanup timed out"),
        tunnel && within(tunnel.closed, 5_000, "SSH tunnel cleanup timed out"),
      ]);
      const [remoteExit, tunnelExit] = results;
      if (remoteExit.status === "rejected") remote.child.kill("SIGKILL");
      if (tunnelExit.status === "rejected") tunnel.child.kill("SIGKILL");
      if (remoteExit.status === "rejected") throw remoteExit.reason;
      if (tunnelExit.status === "rejected") throw tunnelExit.reason;
      expect(!remote || results[0].value.code === 0, "SSH fixture exited before confirming cleanup");
    },
  };
}

async function exercise(target, fixture, signal, check) {
  const { baseUrl, pairCode, directory } = target;
  let { token } = target;
  const send = (path, options) => request(baseUrl, path, { ...options, signal });
  const page = async (path) => {
    const response = await expectStatus(await send(path), 200);
    const html = await response.text();
    expect(/^text\/html\b/iu.test(response.headers.get("content-type") ?? "")
      && /<!doctype html\b|<html\b/iu.test(html), "Expected an HTML app shell");
    return html;
  };
  const index = await check("Web Remote root", () => page("/"));
  await check("Guest SPA fallback", async () => {
    expect(await page("/guest/smoke-fallback") === index, "Guest route returned a different app shell");
  });
  await check("Unauthenticated guest owner API", async () => {
    const response = await expectStatus(await send(OWNER_LINKS), 401);
    await response.body?.cancel();
  });
  await check("Unauthenticated mobile command", async () => {
    const response = await expectStatus(await send("/v1/command", {
      method: "POST", body: { command: "mobile:server-info", input: {}, requestId: randomUUID() },
    }), 401);
    await response.body?.cancel();
  });

  if (pairCode) {
    const pair = () => send("/v1/pair", { method: "POST", body: { code: pairCode, name: "Cross-machine smoke" } });
    token = await check("Pairing", async () => {
      const response = await expectStatus(await pair(), 200);
      const device = await readJson(response);
      expect(typeof device.token === "string" && device.token, "Pairing response did not contain a bearer");
      return device.token;
    });
    await check("Pairing code single use", async () => {
      const response = await expectStatus(await pair(), 401);
      await response.body?.cancel();
    });
  }

  const mobile = async (command, input) => {
    const response = await expectStatus(await send("/v1/command", {
      method: "POST", token, body: { command, input, requestId: randomUUID() },
    }), 200);
    const { result } = await readJson(response);
    expect(result && typeof result === "object", "Mobile command result was missing");
    return result;
  };
  await check("Authenticated mobile session", async () => {
    const result = await mobile("mobile:server-info", {});
    expect(result.mode === "elo-core-serve", "Unexpected gateway mode");
  });
  await check("Authenticated guest owner API", async () => {
    const response = await expectStatus(await send(OWNER_LINKS, { token }), 200);
    expect(Array.isArray(await readJson(response)), "Expected an array of guest links");
  });

  const scope = { hostId: "local", directory, sessionId: "smoke-" + randomUUID() };
  const checkpoint = await check("Checkpoint create", async () => {
    const { checkpoint } = await mobile("mobile:checkpoint-create", scope);
    expect(checkpoint?.id && checkpoint.directory === directory && checkpoint.sessionId === scope.sessionId,
      "Checkpoint did not identify the fixture");
    return checkpoint;
  });
  await check("Fixture mutation", () => fixture.mutate());
  await check("Checkpoint list", async () => {
    const { checkpoints } = await mobile("mobile:checkpoint-list", scope);
    expect(checkpoints?.some(({ id }) => id === checkpoint.id), "Created checkpoint is missing from history");
  });
  const targetId = { checkpointId: checkpoint.id };
  await check("Checkpoint diff", async () => {
    const { diff, filesChanged } = await mobile("mobile:checkpoint-diff", targetId);
    expect(filesChanged === 2 && typeof diff === "string" && diff.includes("-original")
      && diff.includes("+changed") && diff.includes("agent-temp.txt") && diff.includes("+agent output")
      && !diff.includes("debug.log"), "Checkpoint diff did not match fixture changes");
  });
  const backup = await check("Checkpoint restore and safety backup", async () => {
    const { restored, safetyBackup } = await mobile("mobile:checkpoint-restore", targetId);
    expect(restored?.id === checkpoint.id && safetyBackup?.id && safetyBackup.id !== checkpoint.id
      && safetyBackup.sessionId === scope.sessionId && safetyBackup.directory === directory
      && safetyBackup.treeHash && safetyBackup.treeHash !== checkpoint.treeHash,
    "Restore did not return the expected checkpoint and safety backup");
    await fixture.verify();
    return safetyBackup;
  });
  await check("Safety backup in checkpoint history", async () => {
    const { checkpoints } = await mobile("mobile:checkpoint-list", scope);
    expect(checkpoints?.some(({ id }) => id === backup.id), "Safety backup is missing from history");
  });
}

export async function runSmoke(options, { signal } = {}) {
  const checks = [];
  const check = async (name, action) => {
    try {
      const value = await action();
      checks.push({ name, ok: true });
      return value;
    } catch (error) {
      checks.push({ name, ok: false, detail: error.message });
      throw error;
    }
  };
  const fixture = options.ssh ? sshFixture(options, signal) : localFixture(options);
  try {
    const target = await check(options.ssh ? "SSH gateway and tunnel" : "Local Git fixture", () => fixture.start());
    await exercise(target, fixture, signal, check);
  } catch {
    // A failed check is already recorded. Its dependent checks cannot run.
  } finally {
    try {
      await check("Fixture cleanup", () => fixture.close());
    } catch {
      // Cleanup failures are part of the summary and affect the exit code.
    }
  }
  return { ok: checks.every(({ ok }) => ok), checks };
}

async function main(args) {
  let options;
  try {
    options = parseArguments(args);
  } catch (error) {
    const detail = error.code?.startsWith("ERR_PARSE_ARGS") ? "Invalid CLI arguments. See --help" : error.message;
    const summary = { ok: false, checks: [{ name: "CLI arguments", ok: false, detail }] };
    console.log(formatSummary(summary, args.includes("--json")));
    return 1;
  }
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const controller = new AbortController();
  const stop = () => controller.abort(new Error("Smoke run interrupted"));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    const summary = await runSmoke(options, { signal: controller.signal });
    console.log(formatSummary(summary, options.json));
    return summary.ok && !controller.signal.aborted ? 0 : 1;
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
