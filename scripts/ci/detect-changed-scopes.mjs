import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const all = { rust: true, go: true, python: true, js: true, mac: true, changed_files: [] };
const patterns = {
  rust: /^(Cargo\.(toml|lock)|rust-toolchain\.toml|crates\/|scripts\/(ci\/|uplink\/|remote-daemon\/|build-(local-rust-binaries|artifact-cache)\.mjs)|\.github\/workflows\/ci\.yml)/u,
  go: /^(services\/moshi-relay\/|\.github\/workflows\/ci\.yml)/u,
  python: /^(services\/(qwen-voice|livekit-voice)\/|\.github\/workflows\/ci\.yml)/u,
  js: /^(src\/|scripts\/|tests\/|plugins\/|package(-lock)?\.json|tsconfig.*\.json|.*vite.*\.ts|\.github\/workflows\/ci\.yml)/su,
  mac: /^(scripts\/(mac-|mobile-pairing-qr|build-mobile-pairing-qr|prepare-|build-local-rust-binaries|fix-node-pty|check-node-pty|after-(pack|sign))|package(-lock)?\.json|\.github\/workflows\/(ci|release)\.yml)/u,
};

function releaseOnly(files, base, git) {
  if (!files.includes("package.json") || !files.includes("package-lock.json")
    || !files.every((file) => ["package.json", "package-lock.json", "CHANGELOG.md"].includes(file)
      || file.startsWith("docs/releases/"))) return false;

  function read(ref) {
    const pkg = JSON.parse(git("show", `${ref}:package.json`));
    const lock = JSON.parse(git("show", `${ref}:package-lock.json`));
    const { version } = pkg;
    if (typeof version !== "string" || !version.trim() || lock.version !== version
      || lock.packages[""].version !== version) throw new Error("Inconsistent release versions");
    delete pkg.version;
    delete lock.version;
    delete lock.packages[""].version;
    return { version, rest: [pkg, lock] };
  }
  try {
    const before = read(base);
    const after = read("HEAD");
    return before.version !== after.version && isDeepStrictEqual(before.rest, after.rest);
  } catch {
    return false;
  }
}

export function detectChangedScopes(env, git = (...args) =>
  execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })) {
  const { GITHUB_EVENT_NAME, RELEASE_TESTS_ONLY, PR_BASE, PR_HEAD } = env;
  if (GITHUB_EVENT_NAME !== "pull_request" || RELEASE_TESTS_ONLY === "true" || !PR_BASE || !PR_HEAD) return all;
  try {
    // Keep both sides of moves. JSON keeps even embedded newlines on a single Actions output line.
    const diff = git("diff", "--name-only", "--no-renames", "-z", `${PR_BASE}...${PR_HEAD}`, "--");
    if (!diff.endsWith("\0")) return all;
    const files = diff.slice(0, -1).split("\0");
    // Leave room for the runner's per-environment-variable limit.
    if (Buffer.byteLength(JSON.stringify(files)) > 100_000) return all;
    const scopes = Object.fromEntries(Object.entries(patterns).map(([name, pattern]) =>
      [name, files.some((file) => pattern.test(file))]));
    if (scopes.js && releaseOnly(files, PR_BASE, git)) scopes.js = scopes.mac = false;
    return { ...scopes, changed_files: files };
  } catch {
    return all;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const outputs = Object.entries(detectChangedScopes(process.env))
    .map(([key, value]) => `${key}=${JSON.stringify(value)}\n`).join("");
  appendFileSync(process.env.GITHUB_OUTPUT, outputs);
}
