import { execFile } from "node:child_process";
import { accessSync, constants, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const exec = promisify(execFile);

export function requireElectronExecutable() {
  try {
    const directory = dirname(require.resolve("electron/package.json"));
    const override = process.env.ELECTRON_OVERRIDE_DIST_PATH;
    let relativePath = "electron";
    try {
      relativePath = readFileSync(join(directory, "path.txt"), "utf8").trim();
    } catch (error) {
      if (!override || error.code !== "ENOENT") throw error;
    }
    const executable = join(override || join(directory, "dist"), relativePath);
    accessSync(executable, constants.X_OK);
    if (statSync(executable).isFile()) return executable;
  } catch {
    // Importing the electron package here would attempt a download on failure.
  }
  throw new Error("Electron executable is missing. Run from the repository root: ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node node_modules/electron/install.js");
}

export async function profileProcesses(root, mainPid, known = []) {
  // Include the exact test profile marker so detached daemons are tracked too.
  // Process environment values are kept out of logs and artifacts.
  const { stdout } = await exec("/bin/ps", ["axeww", "-o", "pid=,ppid=,pgid=,rss=,lstart=,command="], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 5_000, maxBuffer: 32 * 1024 * 1024,
  });
  const rows = stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/u.exec(line);
    if (!match) return [];
    const [, pid, parent, group, rss, started, command] = match;
    return [{ pid: Number(pid), parent: Number(parent), group: Number(group), rss: Number(rss), started, command }];
  });
  const owned = new Set(rows.filter(({ pid, group, started, command }) =>
    pid === mainPid || group === mainPid || command.split(/\s+/u).includes(`MOSHI_TEST_PROFILE_DIR=${root}`) ||
    command.includes(`--user-data-dir=${root}/`) || known.some((entry) => entry.pid === pid && entry.started === started),
  ).map(({ pid }) => pid));
  for (let size = -1; owned.size !== size;) {
    size = owned.size;
    for (const { pid, parent } of rows) if (owned.has(parent)) owned.add(pid);
  }
  return rows.filter(({ pid, rss }) => rss > 0 && pid !== process.pid && owned.has(pid))
    .map(({ pid, started, rss }) => ({ pid, started, rss }));
}

export async function reapProfileProcesses(root, mainPid, known) {
  let remaining = await profileProcesses(root, mainPid, known);
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!remaining.length) return;
    for (const { pid } of remaining) {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (error.code !== "ESRCH") throw error;
      }
    }
    const deadline = performance.now() + 2_000;
    do {
      await delay(100);
      remaining = await profileProcesses(root, mainPid, known);
    } while (remaining.length && performance.now() < deadline);
  }
  if (remaining.length) throw new Error(`Isolated Electron processes survived cleanup: ${remaining.map(({ pid }) => pid).join(", ")}`);
}
