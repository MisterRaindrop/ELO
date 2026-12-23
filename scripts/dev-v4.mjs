import { cp, mkdir, mkdtemp, readFile, rename, access, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";

// Brand only a generated runtime copy. Never mutate node_modules' Electron
// bundle: another development worktree may be using it.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const electronDirectory = dirname(require.resolve("electron/package.json"));
const { version } = JSON.parse(await readFile(join(electronDirectory, "package.json"), "utf8"));
let executable = process.env.ELECTRON_EXEC_PATH;
if (!executable && process.platform === "darwin") {
  const cached = join(root, ".v4-runtime", `electron-${version}`, "Moshi Hub V4.app", "Contents", "MacOS", "Electron");
  try { await access(cached); executable = cached; } catch { /* Use the installed runtime below. */ }
}
if (!executable) {
  try {
    executable = join(electronDirectory, "dist", (await readFile(join(electronDirectory, "path.txt"), "utf8")).trim());
    await access(executable);
  } catch {
    throw new Error("Electron runtime is missing. Run npm ci, or set ELECTRON_EXEC_PATH to an installed Electron executable.");
  }
}
if (process.platform === "darwin") {
  const directory = join(root, ".v4-runtime", `electron-${version}`);
  const app = join(directory, "Moshi Hub V4.app");
  const binary = join(app, "Contents", "MacOS", "Electron");
  try { await access(binary); }
  catch {
    await mkdir(directory, { recursive: true });
    const temporary = await mkdtemp(join(directory, "runtime-"));
    const staging = join(temporary, "Moshi Hub V4.app");
    try {
      await cp(resolve(executable, "../../.."), staging, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
      const plist = join(staging, "Contents", "Info.plist");
      for (const [key, value] of Object.entries({ CFBundleName: "Moshi Hub V4", CFBundleDisplayName: "Moshi Hub V4", CFBundleIdentifier: "com.moshihub.v4.dev" })) {
        const update = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, plist]);
        if (update.status !== 0) {
          const add = spawnSync("/usr/libexec/PlistBuddy", ["-c", `Add :${key} string ${value}`, plist]);
          if (add.status !== 0) throw new Error(`Cannot brand V4 runtime: ${key}`);
        }
      }
      const sign = spawnSync("/usr/bin/codesign", ["--force", "--deep", "--sign", "-", staging], { stdio: "inherit" });
      if (sign.status !== 0) throw new Error("Cannot sign the isolated V4 development runtime");
      await rename(staging, app);
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  executable = binary;
}
const child = spawn(process.execPath, [join(root, "node_modules/electron-vite/bin/electron-vite.js"), "dev"], {
  cwd: root, stdio: "inherit", env: { ...process.env, ELECTRON_EXEC_PATH: executable, MOSHI_HUB_DEV_SLOT: "4" },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
child.on("exit", (code) => { process.exitCode = code ?? 0; });
child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
