const { execFileSync } = require("node:child_process");
const { chmodSync, existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

// node-pty 1.1.0's macOS posix_spawn path leaves the temporary PTY master and
// the parent's slave descriptor open for every spawn. A busy Moshi Hub can then
// exhaust kern.tty.ptmx_max and all terminals fail with "posix_spawnp failed".
// Patch the installed source before rebuilding the N-API addon. Keep the
// pattern strict so a node-pty update cannot silently restore the leak.
if (process.platform === "darwin") {
  const moduleDirectory = join(__dirname, "..", "node_modules", "node-pty");
  // The daemon loads node-pty directly from app.asar.unpacked. Upstream's
  // unconditional replacement would append a second .unpacked in that case.
  const terminalPath = join(moduleDirectory, "lib", "unixTerminal.js");
  const oldHelperPath = "helperPath = helperPath.replace('app.asar', 'app.asar.unpacked');\nhelperPath = helperPath.replace('node_modules.asar', 'node_modules.asar.unpacked');";
  const newHelperPath = String.raw`helperPath = helperPath.replace(/(?:app|node_modules)\.asar(?=[\\/])/g, '$&.unpacked');`;
  const terminalSource = readFileSync(terminalPath, "utf8");
  if (!terminalSource.includes(newHelperPath)) {
    if (!terminalSource.includes(oldHelperPath)) throw new Error("node-pty helper path handling changed; review packaged daemon spawning before packaging.");
    writeFileSync(terminalPath, terminalSource.replace(oldHelperPath, () => newHelperPath));
  }
  const sourcePath = join(moduleDirectory, "src", "unix", "pty.cc");
  let source = readFileSync(sourcePath, "utf8");
  const oldLowFds = `  int low_fds[3];
  size_t count = 0;

  for (; count < 3; count++) {
    low_fds[count] = posix_openpt(O_RDWR);
    if (low_fds[count] >= STDERR_FILENO)
      break;
  }`;
  const newLowFds = `  int low_fds[3];
  size_t count = 0;

  while (count < 3) {
    int fd = posix_openpt(O_RDWR);
    if (fd == -1) break;
    low_fds[count++] = fd;
    if (fd >= STDERR_FILENO) break;
  }`;
  const oldClose = `  for (; count > 0; count--) {
    close(low_fds[count]);
  }`;
  const newClose = `  // The spawned child closes its copy of slave; the parent must also close it.
  close(slave);
  if (*err != 0) {
    close(*master);
    *master = -1;
  }
  for (size_t index = 0; index < count; index++) {
    close(low_fds[index]);
  }`;
  let needsRebuild = false;
  if (!(source.includes(newLowFds) && source.includes(newClose))) {
    if (!source.includes(oldLowFds) || !source.includes(oldClose)) {
      throw new Error("node-pty macOS spawn source changed; review its PTY cleanup before packaging.");
    }
    source = source.replace(oldLowFds, newLowFds).replace(oldClose, newClose);
    needsRebuild = true;
  }
  const earlyCleanupMarker = "auto cleanupFailedSpawn = [&]()";
  if (!source.includes(earlyCleanupMarker)) {
    const start = source.lastIndexOf("pty_posix_spawn(char** argv, char** env,");
    const end = source.indexOf("  posix_spawn_file_actions_t acts;", start);
    if (start === -1 || end === -1) throw new Error("node-pty macOS spawn function was not found.");
    let preSpawn = source.slice(start, end);
    if (!preSpawn.includes(newLowFds) || !preSpawn.includes("  int slave;")) {
      throw new Error("node-pty macOS spawn setup changed; review its PTY cleanup before packaging.");
    }
    preSpawn = preSpawn.replace(newLowFds, `${newLowFds}

  int slave = -1;
  *master = -1;
  ${earlyCleanupMarker} {
    if (slave >= 0) close(slave);
    if (*master >= 0) {
      close(*master);
      *master = -1;
    }
    for (size_t index = 0; index < count; index++) close(low_fds[index]);
  };`);
    preSpawn = preSpawn.replace("  int slave;\n", "");
    preSpawn = preSpawn.replace(
      "int res = grantpt(*master) || unlockpt(*master);\n  if (res == -1)",
      "int res = 0;\n  if (grantpt(*master) == -1 || unlockpt(*master) == -1)",
    );
    const returnCount = (preSpawn.match(/\breturn;/gu) ?? []).length;
    if (returnCount !== 6) throw new Error(`Unexpected node-pty early return count: ${returnCount}`);
    preSpawn = preSpawn.replace(/^([ \t]*)return;/gmu, (_match, indent) =>
      `${indent}cleanupFailedSpawn();\n${indent}return;`);
    source = source.slice(0, start) + preSpawn + source.slice(end);
    needsRebuild = true;
  }
  if (needsRebuild) {
    writeFileSync(sourcePath, source);
  }
  const releaseDir = join(moduleDirectory, "build", "Release");
  const releasePty = join(releaseDir, "pty.node");
  const releaseHelper = join(releaseDir, "spawn-helper");
  if (needsRebuild || !existsSync(releasePty) || !existsSync(releaseHelper)) {
    execFileSync(join(__dirname, "..", "node_modules", ".bin", "node-gyp"), ["rebuild"], {
      cwd: moduleDirectory,
      stdio: "inherit",
    });
  }
  // Strip N_OSO Mach-O debug map symbols so local build paths never leak into packaged apps.
  execFileSync("strip", ["-S", releasePty, releaseHelper], { stdio: "inherit" });
  chmodSync(releaseHelper, 0o755);
  for (const architecture of ["darwin-arm64", "darwin-x64"]) {
    const helper = join(moduleDirectory, "prebuilds", architecture, "spawn-helper");
    if (existsSync(helper)) chmodSync(helper, 0o755);
  }
}
