import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const BINARIES = [
  { pkg: "moshi-daemon", bin: "moshi-daemon" },
  { pkg: "elo-core", bin: "elo-core" },
  { pkg: "elo-cli", bin: "elo" },
  { pkg: "elo-uplink", bin: "elo-uplink" },
];

export function resolveCargoExecutable(project, home = homedir(), env = process.env) {
  return [env.CARGO, "cargo", join(home, ".cargo", "bin", "cargo")].find((candidate) =>
    candidate && spawnSync(candidate, ["--version"], {
      cwd: project,
      timeout: 5_000,
      killSignal: "SIGKILL",
      stdio: "ignore",
    }).status === 0,
  );
}

export function hostRustTarget(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") {
    return arch === "arm64" ? "aarch64-apple-darwin" : arch === "x64" ? "x86_64-apple-darwin" : null;
  }
  if (platform === "linux") {
    return arch === "arm64" ? "aarch64-unknown-linux-gnu" : arch === "x64" ? "x86_64-unknown-linux-gnu" : null;
  }
  if (platform === "win32") {
    return arch === "arm64" ? "aarch64-pc-windows-msvc" : arch === "x64" ? "x86_64-pc-windows-msvc" : null;
  }
  return null;
}

export function assertNoDeveloperHomePath(buffer, home = homedir()) {
  if (!home || home === "/") return;
  const escaped = home.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const pattern = new RegExp(escaped, "u");
  if (pattern.test(buffer.toString("latin1"))) {
    throw new Error(`Developer home path leaked into compiled Rust binary`);
  }
}

export function buildLocalRustBinaries(options = {}) {
  const project = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const cargo = options.cargo ?? resolveCargoExecutable(project, home, env);
  if (!cargo) {
    throw new Error("Cargo is unavailable. Set CARGO or install cargo on PATH or in ~/.cargo/bin.");
  }

  const target = hostRustTarget(platform, arch);
  if (!target) {
    throw new Error(`Unsupported host platform/arch for local Rust build: ${platform}/${arch}`);
  }

  const targetDir = resolve(env.CARGO_TARGET_DIR ?? join(home, ".cargo", "elo-release-target"));
  const relativeTarget = relative(project, targetDir);
  if (!relativeTarget.startsWith(`..${sep}`) && relativeTarget !== "..") {
    throw new Error("CARGO_TARGET_DIR must be outside the ELO worktree");
  }

  const outDir = resolve(
    options.outDir ?? (platform === "win32"
      ? join(project, "build", "runtime", "bin", `win-${arch}`)
      : join(project, "build", "runtime", "bin")),
  );
  const ext = platform === "win32" ? ".exe" : "";

  const flags = (env.CARGO_ENCODED_RUSTFLAGS?.split("\x1f") ?? env.RUSTFLAGS?.split(/\s+/u) ?? []).filter(Boolean);
  flags.push(
    `--remap-path-prefix=${home}=/build-home`,
    `--remap-path-prefix=${project}=/elo-source`,
    `--remap-path-prefix=${targetDir}=/elo-target`,
  );
  if (env.CARGO_HOME) {
    flags.push(`--remap-path-prefix=${resolve(env.CARGO_HOME)}=/cargo-home`);
  }

  // Phase 1 Uplink uses Unix sockets. Keep the existing Windows binary set.
  const includeUplink = platform !== "win32" && (env.MOSHI_SIGNED === "1" || env.ELO_SKIP_UPLINK_BUILD !== "1");
  const binaries = BINARIES.filter(({ bin }) => bin !== "elo-uplink" || includeUplink);
  const args = [
    "build",
    "--locked",
    ...(options.offline || env.CARGO_NET_OFFLINE === "1" ? ["--offline"] : []),
    "--release",
    "--target",
    target,
    ...binaries.flatMap(({ pkg, bin }) => ["-p", pkg, "--bin", bin]),
  ];

  execFileSync(cargo, args, {
    cwd: project,
    env: { ...env, CARGO_TARGET_DIR: targetDir, CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f") },
    stdio: "inherit",
  });

  mkdirSync(outDir, { recursive: true });
  const outputs = [];
  for (const { bin } of binaries) {
    const built = join(targetDir, target, "release", `${bin}${ext}`);
    const output = join(outDir, `${bin}${ext}`);
    const stage = `${output}.stage-${randomUUID()}`;
    try {
      copyFileSync(built, stage);
      if (platform !== "win32") chmodSync(stage, 0o755);
      assertNoDeveloperHomePath(readFileSync(stage), home);
      if (platform === "darwin") {
        execFileSync("/usr/bin/codesign", ["--force", "--options", "runtime", "--sign", "-", "--timestamp=none", stage], {
          stdio: "pipe",
        });
      }
      renameSync(stage, output);
    } finally {
      rmSync(stage, { force: true });
    }
    outputs.push(output);
  }
  return outputs;
}

if (import.meta.main) {
  const project = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
  if (process.argv[2] === "--check-cargo") {
    process.exitCode = resolveCargoExecutable(project) ? 0 : 1;
  } else {
    const outDir = process.argv[2];
    const outputs = buildLocalRustBinaries(outDir ? { outDir } : {});
    for (const file of outputs) console.log(file);
  }
}
