import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { daemonEndpointPaths } from "../../daemon/daemon-paths";
import { PROTOCOL_VERSION } from "../../daemon/protocol/daemon-protocol";
import { DaemonEndpointOccupiedError, launchDaemon } from "./daemon-launcher";
import type { LaunchTarget } from "./launch-target";

describe.skipIf(process.platform === "win32")("native daemon launch target", () => {
  let root: string;
  let logPath: string;

  function launch(behavior: string, previousLog?: string) {
    root = mkdtempSync(join(tmpdir(), "moshi-native-launch-"));
    const runtimeDir = join(root, "runtime");
    const daemonVersion = "1.2.3+rust";
    const paths = daemonEndpointPaths(runtimeDir, daemonVersion);
    logPath = paths.logPath;
    if (previousLog !== undefined) {
      mkdirSync(runtimeDir);
      writeFileSync(logPath, previousLog, { mode: 0o644 });
    }
    const binaryPath = join(root, "moshi-daemon");
    const entry = join(root, "fake-daemon.cjs");
    writeFileSync(binaryPath, '#!/bin/sh\nexec "$WP14_TEST_NODE" "$WP14_TEST_ENTRY" "$@"\n', { mode: 0o755 });
    writeFileSync(entry, `
      const [command, ...args] = process.argv.slice(2);
      const flag = (name) => args[args.indexOf(name) + 1];
      if (command !== 'daemon' || process.env.ELECTRON_RUN_AS_NODE || flag('--ready') !== 'stdout' ||
          flag('--socket-name') !== ${JSON.stringify(`${paths.name}.sock`)} || flag('--fake') !== 'target-argument') {
        throw new Error('unexpected Rust launch options');
      }
      const ready = {
        pid: process.pid, launchNonce: flag('--launch-nonce'), startedAtMs: Date.now(),
        daemonVersion: flag('--daemon-version'), socketPath: ${JSON.stringify(paths.socketPath)},
        tokenPath: ${JSON.stringify(paths.tokenPath)}, protocolVersion: ${PROTOCOL_VERSION},
      };
      ${behavior}
    `);
    const target: LaunchTarget = {
      kind: "rust", engine: "rust", binaryPath, args: ["--fake", "target-argument"],
      env: { WP14_TEST_NODE: process.execPath, WP14_TEST_ENTRY: entry },
    };
    return launchDaemon({ runtimeDir, daemonVersion, target, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } });
  }

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("validates a split stdout readiness announcement and leaves the child running", async () => {
    const child = await launch(`
      process.stdout.write('MOSHI_DAEMON_');
      setTimeout(() => process.stdout.write('READY ' + JSON.stringify(ready) + '\\n'), 25);
      setInterval(() => {}, 1000);
    `);
    try {
      expect(child.ready.pid).toBe(child.pid);
      expect(child.ready.daemonVersion).toBe("1.2.3+rust");
      expect(() => process.kill(child.pid, 0)).not.toThrow();
    } finally {
      process.kill(child.pid, "SIGKILL");
    }
  });

  it("keeps stderr writable after releasing the parent's readiness pipe", async () => {
    const child = await launch(`
      const fs = require('node:fs');
      console.log('MOSHI_DAEMON_READY ' + JSON.stringify(ready));
      setInterval(() => {
        if (!fs.existsSync('write-stderr')) return;
        fs.unlinkSync('write-stderr');
        fs.writeSync(2, 'diagnostic after readiness\\n');
      }, 10);
    `, "previous diagnostic\n");
    try {
      writeFileSync(join(root, "runtime", "write-stderr"), "");
      await expect.poll(() => readFileSync(logPath, "utf8"))
        .toBe("previous diagnostic\ndiagnostic after readiness\n");
      expect(statSync(logPath).mode & 0o7777).toBe(0o600);
      expect(() => process.kill(child.pid, 0)).not.toThrow();
    } finally {
      if (child.pid) process.kill(child.pid, "SIGKILL");
    }
  });

  it("reports the bounded stderr tail from the failed startup", async () => {
    const error = await launch(`
      require('node:fs').writeSync(2, 'early diagnostic\\n' + 'x'.repeat(9000) + '\\nlast diagnostic\\n');
      process.exitCode = 42;
    `, "previous diagnostic\n").catch((error: Error) => error);
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Expected the daemon launch to fail");
    expect(error.message).toContain("exited during startup with code 42");
    expect(error.message).toContain("last diagnostic");
    expect(error.message).not.toContain("early diagnostic");
    expect(readFileSync(logPath, "utf8")).toContain("early diagnostic");
  });

  it("rejects readiness for the wrong endpoint", async () => {
    await expect(launch(`
      console.log('MOSHI_DAEMON_READY ' + JSON.stringify({ ...ready, tokenPath: '/wrong' }));
      setInterval(() => {}, 1000);
    `)).rejects.toThrow(/does not match the launched child or its endpoint/);
  });

  it("reports an occupied endpoint from a native stdout announcement", async () => {
    await expect(launch(`
      console.log('MOSHI_DAEMON_UNAVAILABLE {"reason":"occupied"}');
      process.exitCode = 20;
    `)).rejects.toBeInstanceOf(DaemonEndpointOccupiedError);
  });
});
