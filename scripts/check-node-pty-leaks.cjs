if (process.platform !== "darwin") process.exit(0);

const { execFileSync } = require("node:child_process");
const { realpathSync } = require("node:fs");
const { join } = require("node:path");

function openPtyMasters() {
  const output = execFileSync("/usr/sbin/lsof", ["-nP", "-p", String(process.pid), "-F", "n"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return output.split("\n").filter((line) => line === "n/dev/ptmx").length;
}

function spawnProbe(pty) {
  const cwd = process.cwd();
  const terminal = pty.spawn("/bin/sh", ["-c", "printf MOSHI_PACKAGED_PTY_OK"], {
    cwd,
    cols: 80,
    rows: 24,
    env: { PATH: "/usr/bin:/bin", HOME: cwd, TERM: "xterm-256color" },
  });
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      terminal.kill();
      reject(new Error("node-pty spawn timed out"));
    }, 5_000);
    terminal.onData((data) => { output += data; });
    terminal.onExit(({ exitCode }) => {
      clearTimeout(timer);
      if (exitCode !== 0 || !output.includes("MOSHI_PACKAGED_PTY_OK")) {
        reject(new Error(`node-pty spawn did not produce the expected output (exit code ${exitCode})`));
        return;
      }
      resolve();
    });
  });
}

async function check() {
  const packagedModulePath = process.argv[2];
  const pty = require(packagedModulePath || process.env.MOSHI_PTY_MODULE_PATH || "node-pty");
  const baseline = openPtyMasters();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await spawnProbe(pty);
  }
  const remaining = openPtyMasters();
  if (remaining !== baseline) {
    throw new Error(`node-pty leaked ${remaining - baseline} PTY master handles in five spawns (before: ${baseline}, after: ${remaining})`);
  }
  // node-pty catches native load errors and tries Debug and the platform prebuild.
  // A successful spawn must also prove that the patched Release addon was loaded.
  if (packagedModulePath) {
    const releaseAddon = join(packagedModulePath, "build", "Release", "pty.node");
    if (!require.cache[realpathSync(releaseAddon)]) {
      throw new Error(`node-pty did not load the packaged Release addon: ${releaseAddon}`);
    }
  }
  console.log("node-pty did not leak PTY master handles in five spawns");
}

check().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
