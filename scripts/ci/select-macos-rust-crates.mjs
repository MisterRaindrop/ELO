import { execFileSync } from "node:child_process";
import { dirname, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const macosCrates = [
  "moshi-daemon", "elo-uplink", "elo-cli", "elo-core-infra", "elo-core-net",
  "elo-core-runtime", "elo-mobile", "elo-agent-hub", "elo-voice-control",
];

function cargoMetadata() {
  return JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--no-deps", "--format-version", "1"],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }));
}

export function selectMacosRustCrates(env, metadata = cargoMetadata) {
  if (env.GITHUB_EVENT_NAME !== "pull_request" || env.RELEASE_TESTS_ONLY === "true") return macosCrates;
  try {
    const files = JSON.parse(env.CHANGED_FILES);
    if (!Array.isArray(files) || !files.length || files.some((file) => typeof file !== "string" || !file
      || /^(Cargo\.(toml|lock)$|rust-toolchain\.toml$|scripts\/ci\/|\.github\/workflows\/ci\.yml$)/u.test(file))) {
      return macosCrates;
    }

    const { packages, workspace_root, workspace_members } = metadata();
    if (!Array.isArray(packages) || !workspace_root
      || (workspace_members && workspace_members.length !== packages.length)) return macosCrates;
    const directories = new Map();
    const dependents = new Map();
    for (const pkg of packages) {
      if (typeof pkg.name !== "string" || !pkg.name || !Array.isArray(pkg.dependencies)) return macosCrates;
      directories.set(relative(workspace_root, dirname(pkg.manifest_path)), pkg.name);
      // Cargo's name is the original package name even for renamed dependencies.
      for (const dep of pkg.dependencies) {
        if (typeof dep.name !== "string" || !dep.name) return macosCrates;
        if (!dependents.has(dep.name)) dependents.set(dep.name, new Set());
        dependents.get(dep.name).add(pkg.name);
      }
    }
    const names = new Set(directories.values());
    if (directories.size !== packages.length || names.size !== packages.length || macosCrates.some((name) => !names.has(name))) return macosCrates;

    const affected = new Set();
    for (const file of files) {
      if (!file.startsWith("crates/")) continue;
      const name = directories.get(file.split("/", 2).join("/"));
      if (!name) return macosCrates;
      affected.add(name);
    }
    // Set iteration visits newly added dependents as well, including transitive ones.
    for (const name of affected) {
      for (const dependent of dependents.get(name) ?? []) affected.add(dependent);
    }
    return macosCrates.filter((name) => affected.has(name));
  } catch {
    return macosCrates;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const crates = selectMacosRustCrates(process.env);
  if (crates.length) {
    console.log("Testing macOS crates:", crates.join(", "));
    execFileSync(process.execPath, [
      "scripts/ci/run-rust-tests-parallel.mjs", "--jobs", "3", "--test-threads", "4", "--lib", "--tests", "--bins",
      ...crates.flatMap((name) => ["-p", name]),
    ], { stdio: "inherit" });
  } else {
    console.log("No affected macOS test crates. Full workspace compilation checked.");
  }
}
