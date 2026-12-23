import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "darwin" || process.argv.length > 3) {
  throw new Error("Usage on macOS: node scripts/build-local-rust-daemon.mjs [output-binary | --check-cargo]");
}

const project = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const home = homedir();
const cargo = [process.env.CARGO, "cargo", join(home, ".cargo", "bin", "cargo")].find((candidate) =>
  candidate && spawnSync(candidate, ["--version"], {
    cwd: project, timeout: 5_000, killSignal: "SIGKILL", stdio: "ignore",
  }).status === 0,
);

if (process.argv[2] === "--check-cargo") {
  process.exitCode = cargo ? 0 : 1;
} else {
  if (!cargo) throw new Error("Cargo is unavailable. Set CARGO or install cargo on PATH or in ~/.cargo/bin.");
  buildLocalRustDaemon(cargo);
}

function buildLocalRustDaemon(cargo) {
  const targetDir = resolve(process.env.CARGO_TARGET_DIR ?? join(home, ".cargo", "moshi-wp14-target"));
  const relativeTarget = relative(project, targetDir);
  if (!relativeTarget.startsWith(`..${sep}`) && relativeTarget !== "..") {
    throw new Error("CARGO_TARGET_DIR must be outside the Moshi Hub worktree");
  }
  const output = resolve(process.argv[2] ?? join(project, "build", "runtime", "bin", "moshi-daemon"));
  const target = process.arch === "arm64" ? "aarch64-apple-darwin" : "x86_64-apple-darwin";
  const flags = (process.env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? process.env.RUSTFLAGS?.split(/\s+/u) ?? []).filter(Boolean);
  // Rust embeds source filenames in panic locations, including dependencies under Cargo home.
  flags.push(`--remap-path-prefix=${home}=/build-home`, `--remap-path-prefix=${project}=/moshi-source`);
  if (process.env.CARGO_HOME) flags.push(`--remap-path-prefix=${resolve(process.env.CARGO_HOME)}=/cargo-home`);
  execFileSync(cargo, ["build", "--locked", "--release", "-p", "moshi-daemon", "--target", target], {
    cwd: project,
    env: { ...process.env, CARGO_TARGET_DIR: targetDir, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
    stdio: "inherit",
  });

  mkdirSync(dirname(output), { recursive: true });
  const stage = `${output}.stage-${randomUUID()}`;
  try {
    copyFileSync(join(targetDir, target, "release", "moshi-daemon"), stage);
    chmodSync(stage, 0o755);
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--timestamp=none", stage], { stdio: "pipe" });
    renameSync(stage, output);
  } finally {
    rmSync(stage, { force: true });
  }
  console.log(output);
}
