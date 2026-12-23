import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export function assertNoDeveloperPaths(binary) {
  const homePath = /\/(?:users|home)\/|[a-z]:[\\/](?:users|documents and settings)[\\/]/iu;
  // PE resources and diagnostics can contain wide strings at either byte alignment.
  if (homePath.test(binary.toString("latin1")) ||
      homePath.test(binary.toString("utf16le")) ||
      homePath.test(binary.toString("utf16le", 1))) {
    throw new Error("Developer home path in Windows moshi-daemon executable");
  }
}

function build(args) {
  const arch = args.length === 0 ? process.arch : args[0] === "--arch" && args.length === 2 ? args[1] : "";
  const target = { x64: "x86_64-pc-windows-msvc", arm64: "aarch64-pc-windows-msvc" }[arch];
  if (process.platform !== "win32" || !target) {
    throw new Error("Usage on Windows: node scripts/build-windows-rust-daemon.mjs [--arch x64|arm64]");
  }

  const project = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  const targetDir = resolve(process.env.CARGO_TARGET_DIR ?? join(tmpdir(), "moshi-windows-rust-target"));
  const relativeTarget = relative(project, targetDir);
  if (!isAbsolute(relativeTarget) && relativeTarget !== ".." && !relativeTarget.startsWith(`..${sep}`)) {
    throw new Error("CARGO_TARGET_DIR must be outside the Moshi Hub worktree");
  }

  const flags = (process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? process.env.RUSTFLAGS?.split(/\s+/u) ?? []).filter(Boolean);
  const roots = new Map([
    [homedir(), "/build-home"],
    [project, "/moshi-source"],
    [targetDir, "/moshi-target"],
  ]);
  if (process.env.CARGO_HOME) roots.set(resolve(process.env.CARGO_HOME), "/cargo-home");
  for (const [root, replacement] of roots) {
    flags.push(`--remap-path-prefix=${root}=${replacement}`);
  }
  execFileSync(process.env.CARGO ?? "cargo", ["build", "--locked", "--release", "-p", "moshi-daemon", "--bin", "moshi-daemon", "--target", target], {
    cwd: project,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
    stdio: "inherit",
  });

  const output = join(project, "build", "runtime", "bin", `win-${arch}`, "moshi-daemon.exe");
  mkdirSync(dirname(output), { recursive: true });
  const stage = `${output}.stage-${randomUUID()}`;
  try {
    copyFileSync(join(targetDir, target, "release", "moshi-daemon.exe"), stage);
    assertNoDeveloperPaths(readFileSync(stage));
    renameSync(stage, output);
  } finally {
    rmSync(stage, { force: true });
  }
  console.log(output);
}

if (import.meta.main) build(process.argv.slice(2));
