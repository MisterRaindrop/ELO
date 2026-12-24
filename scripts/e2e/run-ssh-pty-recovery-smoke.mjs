#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const usage = "node scripts/e2e/run-ssh-pty-recovery-smoke.mjs (--ssh user@host | --dry-run) [--identity path] [--port num] [--json]\nRequires a trusted host, noninteractive authentication and Linux tmux. SSH aliases are disabled.";

export function parseArguments(args) {
  const { values } = parseArgs({ args, options: {
    ssh: { type: "string" }, "dry-run": { type: "boolean" },
    identity: { type: "string", short: "i" }, port: { type: "string", short: "p" },
    help: { type: "boolean", short: "h" }, json: { type: "boolean" },
  } });
  if (values.help) return { help: true };
  const dryRun = Boolean(values["dry-run"]);
  if (dryRun === (values.ssh !== undefined) || (!dryRun && !/^(?:[\w.][\w.-]*@)?[\w.:][\w.:-]*$/u.test(values.ssh))) {
    throw new Error(usage);
  }
  let identity;
  if (values.identity !== undefined) {
    if (!values.identity.trim() || /[\r\n\0"]/u.test(values.identity)) throw new Error("Invalid identity path");
    identity = values.identity;
  }
  let port;
  if (values.port !== undefined) {
    if (!/^[1-9]\d*$/u.test(values.port) || Number(values.port) > 65535) throw new Error("Invalid SSH port");
    port = Number(values.port);
  }
  return { ssh: values.ssh, dryRun, ...(identity ? { identity } : {}), ...(port ? { port } : {}) };
}

// Wait for actual pane output before cutting the transport. The marker is
// supplied only by the replacement client, after it sees the restored pane.
export function connect(args, { ready, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("ssh", args, { env: { ...process.env, TERM: "xterm-256color" }, timeout: 20000, killSignal: "SIGKILL" });
    let output = "";
    let seen = false;
    child.stderr.resume();
    child.stdin.on("error", () => {});
    child.stdout.on("data", chunk => {
      output += chunk;
      if (output.length > 65536) {
        child.kill("SIGKILL");
      } else if (ready && !seen && output.includes(ready)) {
        seen = true;
        if (input) child.stdin.write(input + "\r");
        else child.kill("SIGKILL");
      }
    });
    child.once("error", reject);
    child.once("close", (code, signal) => {
      if (output.length > 65536 || (ready && !seen) ||
          (ready && !input ? signal !== "SIGKILL" : code !== 0)) {
        reject(new Error("SSH fixture exited unexpectedly or timed out"));
      } else resolve(output.trim());
    });
  });
}

function revision() {
  try { return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return "unknown"; }
}

export async function runSmoke({ ssh, dryRun, identity, port }, { run = connect, home = homedir(), env = process.env } = {}) {
  const id = randomUUID();
  const reproFlags = [
    dryRun ? "--dry-run" : `--ssh ${ssh}`,
    ...(identity ? [`--identity ${identity}`] : []),
    ...(port ? [`--port ${port}`] : []),
  ].join(" ");
  const report = {
    runId: env.E2E_RUN_ID || id, commit: env.E2E_COMMIT || revision(),
    artifactId: env.E2E_ARTIFACT_ID || "openssh-tmux", env: env.E2E_ENV || process.platform + "-" + process.arch + "-to-linux",
    track: "ssh-pty", caseId: "persistent-session-handover", status: "incomplete",
    expectedCount: 1, executedCount: 0, severity: "P1", redline: true, hitRate: "0/0",
    failedAssertion: null, reproCommand: "node scripts/e2e/run-ssh-pty-recovery-smoke.mjs " + reproFlags, artifacts: [],
  };
  if (dryRun) return { ...report, status: "skipped" };

  const dir = await mkdtemp("/tmp/elo-ssh-");
  const config = join(dir, "config");
  const hosts = join(dir, "known_hosts");
  const remote = "/tmp/elo-" + id;
  const tmux = "tmux -S " + remote + "/socket";
  const ready = "READY-" + id.slice(0, 12);
  const marker = "effect-" + id;
  const call = (command, options) => run(["-F", config, options ? "-tt" : "-T", "--", ssh, command], options);
  let started = false;
  try {
    await copyFile(join(home, ".ssh/known_hosts"), hosts).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    const extraLines = [
      ...(identity ? [`  IdentityFile "${identity}"`, "  IdentitiesOnly yes"] : []),
      ...(port ? [`  Port ${port}`] : []),
    ];
    await writeFile(config, `Host *
  UserKnownHostsFile ${hosts}
  StrictHostKeyChecking yes
  UpdateHostKeys no
  ControlMaster no
  ControlPath ${dir}/%C
  BatchMode yes
  ConnectTimeout 5
  ForwardAgent no
${extraLines.length ? extraLines.join("\n") + "\n" : ""}`, { mode: 0o600 });
    started = true;
    const script = `stty -echo; echo ${ready}:$$:alive-${id.slice(-8)}; read -r line; echo "$line:$$" >> ${remote}/effects; sleep 1`;
    const first = await call(`umask 077 && mkdir ${remote} && exec ${tmux} -f /dev/null new-session -s recovery '${script}'`, { ready: ":alive-" + id.slice(-8) });
    report.executedCount = 1;
    const pid = first.match(new RegExp(ready + ":(\\d+)"))?.[1];
    if (!pid) throw new Error("Missing persistent shell identity");
    await call(`exec ${tmux} attach-session -d -t recovery`, { ready: ready + ":" + pid + ":alive", input: marker });
    const effects = await call("cat " + remote + "/effects");
    if (effects !== marker + ":" + pid) throw new Error("Expected exactly one marker from the original shell");
    report.status = "passed";
  } catch (error) {
    report.status = report.executedCount ? "failed" : "incomplete";
    report.failedAssertion = error.message;
  } finally {
    if (started) {
      try {
        await call(`if test -d ${remote}; then ${tmux} kill-server 2>/dev/null || true; rm -f ${remote}/socket ${remote}/effects && rmdir ${remote}; fi`);
      } catch {
        report.failedAssertion ||= "Remote cleanup failed";
        if (report.status === "passed") report.status = "incomplete";
      }
    }
    await rm(dir, { recursive: true, force: true });
  }
  report.hitRate = Number(report.status === "failed") + "/" + report.executedCount;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.help) console.log(usage);
    else {
      const report = await runSmoke(options);
      console.log(JSON.stringify(report));
      if (!options.dryRun && report.status !== "passed") process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
