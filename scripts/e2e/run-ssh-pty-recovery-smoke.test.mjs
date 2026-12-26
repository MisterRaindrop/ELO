import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseArguments, runSmoke } from "./run-ssh-pty-recovery-smoke.mjs";

test("requires one destination or explicit dry run", () => {
  for (const args of [[], ["--ssh", "root@host", "--dry-run"], ["--unknown"], ...["-F", "a b", "x;id", "", "a\nb"].map(host => ["--ssh=" + host])]) {
    assert.throws(() => parseArguments(args));
  }
  assert.equal(parseArguments(["--ssh", "qa@host.example", "--json"]).ssh, "qa@host.example");
  assert.deepEqual(parseArguments(["--ssh", "qa@host.example", "--identity", "/tmp/key", "--port", "2222"]), {
    ssh: "qa@host.example", dryRun: false, identity: "/tmp/key", port: 2222,
  });
  for (const args of [["--ssh", "qa@host", "--identity", "bad\nline"], ["--ssh", "qa@host", "--identity", 'bad"quote'],
    ["--ssh", "qa@host", "--port", "0"], ["--ssh", "qa@host", "--port", "70000"]]) {
    assert.throws(() => parseArguments(args));
  }
  assert.ok(parseArguments(["-h"]).help);
});

const env = { E2E_RUN_ID: "night", E2E_COMMIT: "a".repeat(40), E2E_ENV: "qa", E2E_ARTIFACT_ID: "linux" };

test("dry run cannot count as a recovery", async () => {
  let called = false;
  const report = await runSmoke(parseArguments(["--dry-run"]), { env, run: () => { called = true; } });
  assert.equal(called, false);
  assert.equal(report.executedCount, 0);
  assert.equal(report.status, "skipped");
});

async function fixture(mode, overrides = {}) {
  const calls = [];
  let config, marker;
  async function run(args, options) {
    const command = args.at(-1);
    calls.push({ args, options });
    config = await readFile(args[1], "utf8");
    if (command.includes("new-session")) {
      if (mode === "offline") throw new Error("no connection");
      if (mode === "missing") return "";
      return command.match(/READY-[\w-]+:\$\$:alive-[\w-]+/u)[0].replace("$$", "123");
    }
    if (command.includes("attach-session")) {
      marker = options.input;
      if (mode === "lost") throw new Error("lost session");
      return "";
    }
    if (command.startsWith("cat ")) {
      const effect = marker + ":123";
      return { duplicate: effect + "\n" + effect, stale: "old:123", replaced: marker + ":124", absent: "" }[mode] ?? effect;
    }
    if (mode === "cleanup") throw new Error("offline");
  }
  const report = await runSmoke({ ssh: "qa@linux", ...overrides }, { env, home: "/nonexistent-elo-home", run });
  await assert.rejects(access(dirname(calls[0].args[1])), { code: "ENOENT" });
  assert.match(calls.at(-1).args.at(-1), /kill-server.*rmdir/u);
  return { report, calls, config, marker };
}

test("isolates trust and sockets, disconnects and hands over the same shell", async () => {
  const { report, calls, config, marker } = await fixture();
  assert.equal(report.status, "passed");
  assert.equal(report.runId, "night");
  assert.equal(report.commit, env.E2E_COMMIT);
  assert.equal(report.hitRate, "0/1");
  assert.equal(report.executedCount, 1);
  const dir = dirname(calls[0].args[1]);
  assert.ok(config.includes("UserKnownHostsFile " + dir + "/known_hosts"));
  assert.ok(config.includes("ControlPath " + dir + "/%C"));
  assert.match(config, /StrictHostKeyChecking yes/u);
  assert.match(config, /UpdateHostKeys no/u);
  assert.match(config, /ControlMaster no/u);
  assert.deepEqual(calls.map(call => call.args.slice(0, 5)), ["-tt", "-tt", "-T", "-T"].map(flag =>
    ["-F", dir + "/config", flag, "--", "qa@linux"]));
  assert.equal(calls[0].options.input, undefined);
  assert.match(calls[1].options.ready, /:123:alive/u);
  assert.match(marker, /^effect-[a-f0-9-]{36}$/u);
  assert.ok(!calls[0].args.at(-1).includes(marker));
  assert.notEqual(marker, (await fixture()).marker);
});

for (const mode of ["duplicate", "stale", "replaced", "absent", "missing", "lost", "offline", "cleanup"]) {
  test("rejects " + mode + " and cleans up", async () => {
    const { report } = await fixture(mode);
    assert.equal(report.status, ["offline", "cleanup"].includes(mode) ? "incomplete" : "failed");
    assert.ok(report.failedAssertion);
    assert.equal(report.executedCount, mode === "offline" ? 0 : 1);
  });
}

test("applies explicit identity file and port in isolated config", async () => {
  const { report, config } = await fixture(undefined, { identity: "/Users/qa/.ssh/custom_rsa", port: 2222 });
  assert.equal(report.status, "passed");
  assert.match(config, /IdentityFile "\/Users\/qa\/\.ssh\/custom_rsa"/u);
  assert.match(config, /IdentitiesOnly yes/u);
  assert.match(config, /Port 2222/u);
  assert.match(report.reproCommand, /--identity \/Users\/qa\/\.ssh\/custom_rsa --port 2222/u);
});
