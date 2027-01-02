// Tests next to the code that stay skipped until somebody gives them a real host. Here they get one.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { Lab, type HostKind } from "./lab";

interface Report {
  numPassedTests: number;
  numFailedTests: number;
  testResults: { assertionResults: { status: string; fullName: string; failureMessages: string[] }[] }[];
}

/** Runs one test file in the normal setup and returns the names that passed. */
async function runs(lab: Lab, file: string, env: Record<string, string>): Promise<string[]> {
  const output = join(lab.root, "report.json");
  const args = ["--no-install", "vitest", "run", file, "--reporter=json", `--outputFile=${output}`];
  const failure = await promisify(execFile)("npx", args, {
    env: { ...process.env, ...env },
    maxBuffer: 64 << 20,
  }).then(
    () => undefined,
    (error: Error) => error,
  );
  const report = JSON.parse(readFileSync(output, "utf8")) as Report;
  const all = report.testResults.flatMap((result) => result.assertionResults);
  expect(all.filter(({ status }) => status === "failed").map((t) => [t.fullName, ...t.failureMessages])).toEqual([]);
  if (failure) throw failure;
  return all.filter(({ status }) => status === "passed").map(({ fullName }) => fullName);
}

/** The remote daemon tests demand a throwaway root with this name. */
const root = () => `/tmp/zz-moshi-remote-${Math.random().toString(36).slice(2, 10)}`;

describe("tests that need a real host", { concurrent: true }, () => {
  const withLab = async (forwarding: boolean, body: (lab: Lab) => Promise<void>, kind: HostKind = "ubuntu") => {
    const lab = await Lab.open([kind], { forwarding });
    try {
      await body(lab);
    } finally {
      await lab.close();
    }
  };
  const daemonEnv = (lab: Lab) => ({
    MOSHI_REMOTE_DAEMON_HOST: `${lab.hosts[0].record.username}@127.0.0.1`,
    MOSHI_REMOTE_DAEMON_KEY: lab.key,
    MOSHI_REMOTE_DAEMON_PORT: String(lab.hosts[0].record.sshPort),
    MOSHI_REMOTE_DAEMON_SSH: lab.ssh,
    MOSHI_REMOTE_DAEMON_ROOT: root(),
  });
  const installer = "src/main/remote-daemon/remote-daemon-installer.host.test.ts";

  it("installs, upgrades and serves a session through the app's path", { timeout: 300_000 }, () =>
    withLab(true, async (lab) => {
      expect(await runs(lab, installer, { ...daemonEnv(lab), MOSHI_REMOTE_DAEMON_ENGINE: "node" })).toHaveLength(2);
    }),
  );

  it("switches engines on a hardened sshd without losing a terminal", { timeout: 300_000 }, () =>
    withLab(false, async (lab) => {
      expect(await runs(lab, installer, { ...daemonEnv(lab), MOSHI_REMOTE_DAEMON_WP13_SMOKE: "1" })).toHaveLength(1);
    }),
  );

  const roundTrip = async (lab: Lab, files: string) => {
    const [{ record, run }] = lab.hosts;
    // Agents somebody already uses, with a hook of their own that has to survive.
    const own = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "echo mine" }] }] } });
    await run(`mkdir -p ~/.claude ~/.codex && echo '${own}' | tee ~/.claude/settings.json > ~/.codex/hooks.json`);
    return runs(lab, files, {
      MOSHI_E2E_SSH: `${record.username}@127.0.0.1`,
      MOSHI_E2E_PORT: String(record.sshPort),
      MOSHI_E2E_SSH_BIN: lab.ssh,
      MOSHI_E2E_KEY: lab.key,
      MOSHI_E2E_TERMINAL: "1",
      MOSHI_E2E_HOOKS: "roundtrip",
    });
  };

  it("stops hung checks and round-trips agent hooks", { timeout: 300_000 }, () =>
    withLab(true, async (lab) => {
      expect(await roundTrip(lab, "src/main/e2e")).toHaveLength(3);
    }),
  );

  // ELO needs Python 3.11 to edit Codex's approvals. Alpine has none, and most Macs have an older one.
  it("removes agent hooks from a host without Python", { timeout: 300_000 }, () =>
    withLab(
      true,
      async (lab) => {
        expect(await roundTrip(lab, "src/main/e2e/hooks.e2e.test.ts")).toHaveLength(1);
      },
      "alpine",
    ),
  );
});
