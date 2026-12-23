import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const label = "com.moshihub.nightly-autotest";
const here = dirname(fileURLToPath(import.meta.url));
const defaultRepo = resolve(here, "../..");
const templatePath = join(here, "launchd", `${label}.plist.template`);
const runnerFile = join("scripts", "autotest", "run-local-nightly.mjs");

function calendarValue(value, key, max) {
  if (!/^\d+$/.test(String(value)) || Number(value) > max) {
    throw new Error(`--${key} must be an integer between 0 and ${max}`);
  }
  return Number(value);
}

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&apos;")
    .replaceAll("\r", "&#13;");
}

/** Stable links a package manager keeps pointing at its current Node, unlike a versioned Cellar path. */
export const STABLE_NODE_CANDIDATES = ["/opt/homebrew/bin/node", "/usr/local/bin/node"];

function realOrSelf(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function executable(path) {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function nodeVersion(path) {
  try {
    return execFileSync(path, ["--version"], { encoding: "utf8", timeout: 2_000, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
}

function supportsNightly(version) {
  const match = /^v?(\d+)\.(\d+)\.\d+\s*$/.exec(version);
  // Keep in step with package.json's engines.node.
  return match && (Number(match[1]) > 22 || (Number(match[1]) === 22 && Number(match[2]) >= 12));
}

/** A path that names one Node version (`…/Cellar/node/24.1.0/…`, `…/.nvm/versions/node/v24/…`) breaks on upgrade. */
export function isVersionedNodePath(path) {
  return /\/(?:Cellar|versions|\.nvm|\.volta\/tools|\.fnm|\.asdf\/installs|mise\/installs)\//.test(path)
    || /\/node(?:@|-v?)\d/.test(path);
}

/**
 * The Node the LaunchAgent runs: a stable link (`/opt/homebrew/bin/node`) that resolves to the Node
 * running now if there is one; else the current Node if its path is not tied to one version; else
 * the first stable link with a supported Node; else the current Node as it is.
 */
export function resolveStableNode({ execPath = process.execPath, candidates = STABLE_NODE_CANDIDATES, isExecutable = executable, realpath = realOrSelf, versionOf = nodeVersion } = {}) {
  const current = realpath(execPath);
  const available = candidates.filter((candidate) => isExecutable(candidate) && supportsNightly(versionOf(candidate)));
  const same = available.find((candidate) => realpath(candidate) === current);
  if (same) return same;
  if (!isVersionedNodePath(execPath)) return execPath;
  return available[0] ?? execPath;
}

const plistString = (value, indent = "    ") => `${indent}<string>${escapeXml(value)}</string>`;

export function renderLaunchAgentPlist({
  repo, hour = 2, minute = 30, node = resolveStableNode(), path = process.env.PATH ?? "", caffeinate = false, notify = false,
}) {
  const reports = join(repo, "reports", "nightly");
  const programPath = [...new Set([
    dirname(node),
    ...path.split(delimiter).filter((entry) => isAbsolute(entry)),
    "/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin",
  ])].join(delimiter);
  // `caffeinate -i` keeps the Mac from idle-sleeping until the run ends, then lets it sleep again.
  const programArguments = [...(caffeinate ? ["/usr/bin/caffeinate", "-i"] : []), node, join(repo, runnerFile)];
  const environment = { PATH: programPath, ...(notify ? { MOSHI_NIGHTLY_NOTIFY: "1" } : {}) };
  const values = {
    PROGRAM_ARGUMENTS: programArguments.map((value) => plistString(value)).join("\n"),
    ENVIRONMENT: Object.entries(environment)
      .map(([key, value]) => `    <key>${escapeXml(key)}</key>\n${plistString(value)}`).join("\n"),
    REPO: escapeXml(repo),
    HOUR: calendarValue(hour, "hour", 23),
    MINUTE: calendarValue(minute, "minute", 59),
    STDOUT: escapeXml(join(reports, "launchd.stdout.log")),
    STDERR: escapeXml(join(reports, "launchd.stderr.log")),
  };
  return readFileSync(templatePath, "utf8").replace(/\{\{([A-Z_]+)\}\}/g, (_, key) => String(values[key]));
}

function main() {
  const { values } = parseArgs({
    options: {
      repo: { type: "string", default: defaultRepo },
      hour: { type: "string", default: "2" },
      minute: { type: "string", default: "30" },
      out: { type: "string" },
      node: { type: "string" },
      caffeinate: { type: "boolean" },
      notify: { type: "boolean" },
      install: { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log("Usage: node install-local-nightly.mjs [--repo <dir>] [--hour 0-23] [--minute 0-59] [--node <path>] [--caffeinate] [--notify] [--out <file> | --install]");
    return;
  }
  if (values.install && values.out !== undefined) throw new Error("Choose --out or --install");
  if (!values.repo.trim()) throw new Error("--repo requires a directory");
  const repoPath = resolve(values.repo);
  if (!statSync(repoPath, { throwIfNoEntry: false })?.isDirectory() ||
      !statSync(join(repoPath, runnerFile), { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`--repo must point to a Moshi Hub checkout containing ${runnerFile}: ${repoPath}`);
  }
  const repo = realpathSync(repoPath);
  const node = values.node === undefined ? resolveStableNode() : resolve(values.node);
  if (!executable(node)) throw new Error(`--node is not an executable file: ${node}`);
  const plist = renderLaunchAgentPlist({
    repo, hour: values.hour, minute: values.minute, node, caffeinate: values.caffeinate, notify: values.notify,
  });

  if (values.install) {
    if (platform() !== "darwin") throw new Error("--install requires macOS");
    const agents = join(homedir(), "Library", "LaunchAgents");
    const installed = join(agents, `${label}.plist`);
    mkdirSync(join(repo, "reports", "nightly"), { recursive: true });
    mkdirSync(agents, { recursive: true });
    writeFileSync(installed, plist);
    const quoted = "'" + installed.replaceAll("'", "'\\''") + "'";
    const domain = `gui/${process.getuid()}`;
    console.log([
      `Wrote ${installed}`,
      "To (re)load it, unload any earlier copy first, then load this one:",
      `  launchctl bootout ${domain}/${label} 2>/dev/null || true`,
      `  launchctl bootstrap ${domain} ${quoted}`,
    ].join("\n"));
  } else if (values.out !== undefined) {
    writeFileSync(resolve(values.out), plist);
  } else {
    process.stdout.write(plist);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
