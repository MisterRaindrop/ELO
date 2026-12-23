#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createReadStream, existsSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { cpus, homedir, release, version } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import {
  buildMemoryLedger, collectMemoryPhase, findMoshiProcesses, readProcesses, summarizeShellMemoryBreakdown,
} from "./memory-ledger.mjs";
import { collectPackageLedger, hashAsar, readAsarAppVersion, resolveAppLayout } from "./package-ledger.mjs";
import { parseTrace120Hz } from "./trace-120hz.mjs";

export { compareBaselines } from "./compare-baselines.mjs";

const exec = promisify(execFile);
const requiredAncestor = "fe6628fc9d4758d8e86aeaf0245c6623933fe7d0";
const repo = fileURLToPath(new URL("../../", import.meta.url));
const modes = new Set(["package", "memory", "trace", "all"]);
const scenarioFields = {
  displayRefreshHz: (x) => Number.isFinite(x) && x > 0,
  displayAdaptiveProMotion: (x) => typeof x === "boolean",
  devicePixelRatio: (x) => Number.isFinite(x) && x > 0,
  windowCount: (x) => Number.isSafeInteger(x) && x >= 0,
  visiblePaneCount: (x) => Number.isSafeInteger(x) && x >= 0,
  hostTopology: (x) => typeof x === "string" && Boolean(x.trim()),
  profileName: (x) => typeof x === "string" && Boolean(x.trim()) && !/[/\\\0]/.test(x) && x !== "." && x !== "..",
};
const workloadFields = {
  track: (x) => Number.isSafeInteger(x) && x >= 1 && x <= 6,
  round: (x) => Number.isSafeInteger(x) && x >= 1 && x <= 3,
  throughputBytesPerSecond: (x) => Number.isFinite(x) && x >= 0,
  backlogDrainMs: (x) => Number.isFinite(x) && x >= 0,
  historyIntegrity: (x) => typeof x === "boolean",
};

const help = `Usage: node scripts/bench/collect-baseline.mjs --mode package|memory|trace|all [options]
  --app <path>              .app or build directory (default /Applications/ELO.app)
  --out <json>              Report file (default stdout)
  --scenario <json>         Measured display and workload metadata. See README.
  --artifact <dmg|zip>      Include an archive in the package ledger (repeatable)
  --trace <chrome.json>     Required for trace and all
  --refresh-hz <Hz>         Nominal display refresh for this capture
  --frame-stream <id>       Choose a PipelineReporter stream listed in the report
  --display-track <id>      Choose a presentation timing track listed in the report
  --trace-start-us <us>     Include trace opportunities from this Chromium timestamp
  --trace-end-us <us>       Exclude trace opportunities at or after this timestamp
  --min-opportunities <n>  Override the trace gate sample floor (default 60 × refresh rate)
  --phase <idle|active>     Required for memory and all
  --samples <n>             Memory snapshots to collect (default 1)
  --interval-ms <ms>        Snapshot cadence (default 1000)
  --previous-memory <json>  Carry over the other phase from a matching report
  --main-pid <pid>           Select a running app instance
  --runtime-dir <path>      Select a nonstandard daemon runtime directory
  --display-id <id>          Select a macOS display when several are attached
  --shell-baseline           Include an Electron shell vs core service memory breakdown
  --skip-ancestor-check    Record Git provenance without verifying the required ancestor
  --help                    Show usage`;

async function run(command, args, options = {}) {
  const { stdout } = await exec(command, args, { timeout: 15_000, maxBuffer: 1024 ** 2, ...options });
  return stdout.trim();
}

function numberOption(values, name, valid) {
  if (values[name] === undefined) return undefined;
  const value = Number(values[name]);
  if (!values[name].trim() || !valid(value)) throw new Error(`Invalid --${name}: ${values[name]}`);
  return value;
}

export function parseCli(args) {
  const string = { type: "string" };
  const { values } = parseArgs({
    args, options: {
      help: { type: "boolean", short: "h" },
      mode: { ...string, default: "package" },
      app: string, out: string, trace: string, phase: string, scenario: string,
      artifact: { ...string, multiple: true },
      samples: string, "interval-ms": string, "previous-memory": string, "main-pid": string,
      "runtime-dir": string, "display-id": string, "refresh-hz": string,
      "frame-stream": string, "display-track": string, "trace-start-us": string, "trace-end-us": string,
      "min-opportunities": string, "shell-baseline": { type: "boolean" }, "skip-ancestor-check": { type: "boolean" },
    },
  });
  if (values.help) return { help: true };
  if (!modes.has(values.mode)) throw new Error(`Unknown --mode ${values.mode}`);
  const memory = values.mode === "memory" || values.mode === "all";
  const trace = values.mode === "trace" || values.mode === "all";
  if (trace && !values.trace) throw new Error("--trace <chrome.json> is required in trace and all modes");
  if (memory && !["idle", "active"].includes(values.phase)) throw new Error("--phase idle|active is required in memory and all modes");
  const positiveInteger = (x) => Number.isSafeInteger(x) && x > 0;
  const startUs = numberOption(values, "trace-start-us", Number.isFinite);
  const endUs = numberOption(values, "trace-end-us", Number.isFinite);
  if (startUs !== undefined && endUs !== undefined && endUs <= startUs) throw new Error("--trace-end-us must exceed --trace-start-us");
  return {
    ...values, memory, includeTrace: trace, startUs, endUs,
    sampleCount: numberOption(values, "samples", positiveInteger),
    intervalMs: numberOption(values, "interval-ms", (x) => positiveInteger(x) && x <= 2 ** 31 - 1),
    mainPid: numberOption(values, "main-pid", positiveInteger),
    displayId: numberOption(values, "display-id", positiveInteger),
    refreshHz: numberOption(values, "refresh-hz", scenarioFields.displayRefreshHz),
    minOpportunities: numberOption(values, "min-opportunities", positiveInteger),
  };
}

async function gitMetadata(skipAncestorCheck) {
  const [gitCommit, shallow] = await Promise.all([
    run("git", ["rev-parse", "HEAD"], { cwd: repo }),
    run("git", ["rev-parse", "--is-shallow-repository"], { cwd: repo }),
  ]);
  const metadata = { gitCommit, requiredAncestor, gitShallow: shallow === "true" };
  if (skipAncestorCheck) return { ...metadata, ancestorVerified: null };
  try {
    await run("git", ["merge-base", "--is-ancestor", requiredAncestor, gitCommit], { cwd: repo });
  } catch (error) {
    throw new Error(`Cannot verify that ${requiredAncestor} is an ancestor of ${gitCommit} (shallow repository: ${shallow})`, { cause: error });
  }
  return { ...metadata, ancestorVerified: true };
}

function validateFields(object, fields, label) {
  if (!object || typeof object !== "object" || Array.isArray(object)) throw new Error(`Expected a JSON object for ${label}`);
  for (const [name, value] of Object.entries(object)) {
    if (!Object.hasOwn(fields, name) || !fields[name](value)) throw new Error(`Invalid ${label} field: ${name}`);
  }
}

async function readScenario(path) {
  if (!path) return { context: {}, workload: {} };
  const json = JSON.parse(await readFile(path, "utf8"));
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("Expected a scenario JSON object");
  const { workload = {}, ...context } = json;
  validateFields(context, scenarioFields, "scenario");
  validateFields(workload, workloadFields, "scenario.workload");
  return { context, workload };
}

async function plistField(path, field) {
  return run("/usr/bin/plutil", ["-extract", field, "raw", "-o", "-", path]).catch(() => null);
}

async function macApp(layout) {
  if (!layout.isMacApp || process.platform !== "darwin") return {};
  const plist = join(layout.bundle, "Contents", "Info.plist");
  const [name, version] = await Promise.all([plistField(plist, "CFBundleExecutable"), plistField(plist, "CFBundleShortVersionString")]);
  const executable = name && basename(name) === name ? join(layout.bundle, "Contents", "MacOS", name) : null;
  return { executable, plistVersion: version };
}

async function allowsRunAsNode(framework) {
  // Read Electron's documented fuse wire. A universal binary may have two copies.
  const sentinel = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX");
  const width = sentinel.length + 3;
  let tail = Buffer.alloc(0);
  let enabled = false;
  for await (const chunk of createReadStream(framework)) {
    const data = Buffer.concat([tail, chunk]);
    let at = data.indexOf(sentinel);
    while (at !== -1 && at + width <= data.length) {
      const fuse = at + sentinel.length;
      if (data[fuse] === 1 && data[fuse + 1] > 0) {
        if (data[fuse + 2] !== 0x31) return false;
        enabled = true;
      }
      at = data.indexOf(sentinel, at + sentinel.length);
    }
    tail = data.subarray(Math.max(0, data.length - width + 1));
  }
  return enabled;
}

async function runtimeVersions(layout, executable) {
  if (!executable) return {};
  const framework = join(layout.bundle, "Contents", "Frameworks", "Electron Framework.framework", "Electron Framework");
  try {
    if (!await allowsRunAsNode(framework)) return {};
    const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
    delete env.NODE_OPTIONS;
    delete env.NODE_V8_COVERAGE;
    const output = await run(executable, ["-p", "JSON.stringify({electronVersion:process.versions.electron,chromiumVersion:process.versions.chrome})"], { env });
    return JSON.parse(output);
  } catch {
    return {};
  }
}

function packagedProfile(version) {
  if (/-preview\.\d+$/.test(version ?? "")) return "moshi-hub-preview";
  if (/-voice-test\.\d+$/.test(version ?? "")) return "moshi-hub-voice-test";
  return "moshi-hub";
}

async function systemVersion() {
  if (process.platform === "darwin") {
    const version = await run("/usr/bin/sw_vers", []).catch(() => "");
    if (version) return version.split("\n").map((row) => row.split(":").at(-1).trim()).join(" ");
  }
  return `${process.platform} ${release()} (${version()})`;
}

async function desktopInfo(options, executable, runtimeDir) {
  if (process.platform !== "darwin") return {};
  const mainPid = options.mainPid ?? (executable ? await readProcesses()
    .then((list) => findMoshiProcesses(list, { executable, runtimeDir }).processes.find(({ role }) => role === "main").pid)
    .catch(() => null) : null);
  try {
    const raw = await run("/usr/bin/osascript", [
      "-l", "JavaScript", fileURLToPath(new URL("macos-display.js", import.meta.url)),
      String(mainPid ?? ""), String(options.displayId ?? ""),
    ]);
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

async function carryMemory(path, meta, phase) {
  if (!path) return null;
  const previous = JSON.parse(await readFile(path, "utf8"));
  const otherPhase = phase === "active" ? "idle" : "active";
  if (previous.schemaVersion !== 1 || !Array.isArray(previous.memory?.[otherPhase]?.samples) ||
      previous.memory[otherPhase].samples.length === 0) throw new Error(`Previous report must contain a ${otherPhase} memory capture`);
  for (const key of ["gitCommit", "asarSha256", "appVersion", "osVersion", "cpuModel", ...Object.keys(scenarioFields)]) {
    const oldValue = previous.meta?.[key];
    if (oldValue !== meta[key]) throw new Error(`Previous memory report differs in ${key}`);
  }
  return previous.memory[otherPhase];
}

export async function collectBaseline(options) {
  const capturedAtIso = new Date().toISOString();
  const git = await gitMetadata(options["skip-ancestor-check"]);
  const layout = resolveAppLayout(options.app);
  const originalAsar = statSync(layout.asarPath);
  const { context, workload } = await readScenario(options.scenario);
  const { executable, plistVersion } = await macApp(layout);
  const appVersion = readAsarAppVersion(layout.asarPath) ?? plistVersion ?? null;
  const profileName = context.profileName ?? packagedProfile(appVersion);
  const runtimeDir = resolve(options["runtime-dir"] ?? join(homedir(), "Library", "Application Support", profileName, "daemon"));
  const desktop = await desktopInfo(options, executable, runtimeDir);
  const display = desktop.selected ?? {};
  const desktopSources = {};
  const meta = { capturedAtIso, ...git, appVersion };
  for (const key of Object.keys(scenarioFields)) {
    const detected = key === "profileName" ? profileName : key === "windowCount" ? desktop.windowCount : display[key];
    const input = key === "displayRefreshHz" ? options.refreshHz ?? context[key] : context[key];
    meta[key] = input ?? (scenarioFields[key](detected) ? detected : null);
    desktopSources[key] = input != null ? (key === "displayRefreshHz" && options.refreshHz != null ? "refresh-hz" : "scenario")
      : meta[key] == null ? null : key === "profileName" ? "bundle-profile-convention" : "macOS";
  }

  // Sample a live workload before disk-intensive package inventory and hashing.
  let memory = null;
  if (options.memory) {
    if (!executable) throw new Error("Live memory requires a macOS bundle with CFBundleExecutable");
    const phase = await collectMemoryPhase({
      executable, runtimeDir, mainPid: options.mainPid, phase: options.phase,
      sampleCount: options.sampleCount, intervalMs: options.intervalMs,
    });
    memory = { [options.phase]: phase };
  }

  const [versions, osVersion, asarSha256] = await Promise.all([
    runtimeVersions(layout, executable), systemVersion(), hashAsar(layout.asarPath),
  ]);
  Object.assign(meta, {
    electronVersion: versions.electronVersion ?? null, chromiumVersion: versions.chromiumVersion ?? null,
    asarSha256, osVersion, cpuModel: cpus()[0]?.model ?? null,
  });

  if (memory) {
    const previous = await carryMemory(options["previous-memory"], meta, options.phase);
    memory = buildMemoryLedger(memory.idle ?? previous, memory.active ?? previous);
  }
  let trace = null;
  if (options.includeTrace) {
    trace = parseTrace120Hz(await readFile(options.trace, "utf8"), {
      refreshHz: meta.displayRefreshHz ?? undefined,
      frameStream: options["frame-stream"], displayTrack: options["display-track"],
      startUs: options.startUs, endUs: options.endUs, minOpportunities: options.minOpportunities,
    });
    trace.refreshSource = desktopSources.displayRefreshHz ?? "nominal-120Hz-assumption";
    trace.windowUs = { start: options.startUs ?? null, end: options.endUs ?? null };
    if (meta.displayRefreshHz === null) {
      trace.missRateGate.passed = null;
      trace.missRateGate.reasons.push("unknown-refresh-rate");
    }
  }
  const packageLedger = options.mode === "package" || options.mode === "all" ? collectPackageLedger(layout, options.artifact) : null;
  const finalAsar = statSync(layout.asarPath);
  if (["dev", "ino", "size", "mtimeMs", "ctimeMs"].some((field) => originalAsar[field] !== finalAsar[field])) {
    throw new Error("The measured app.asar changed during collection. Retry with a finished build.");
  }
  const report = {
    schemaVersion: 1, meta, desktopSources, availableDisplayIds: desktop.availableDisplayIds ?? [], workload,
    package: packageLedger,
    memory, trace,
  };
  if (options["shell-baseline"]) {
    report.shellBaseline = memory ? summarizeShellMemoryBreakdown(memory) : null;
  }
  return report;
}

async function writeReport(report, options) {
  const contents = JSON.stringify(report, null, 2) + "\n";
  if (!options.out || options.out === "-") {
    process.stdout.write(contents);
    return;
  }
  const absolute = resolve(options.out);
  const parent = realpathSync.native(dirname(absolute));
  const target = join(parent, basename(absolute));
  const canonicalTarget = existsSync(target) ? realpathSync.native(target) : target;
  const { bundle } = resolveAppLayout(options.app);
  if ([target, canonicalTarget].some((path) => path === bundle || path.startsWith(bundle + sep))) {
    throw new Error("--out must be outside the measured bundle");
  }
  const inputs = [options.trace, options.scenario, options["previous-memory"], ...(options.artifact ?? [])].filter(Boolean);
  if (inputs.some((path) => realpathSync.native(path) === canonicalTarget)) throw new Error("--out must differ from the input files");
  const staging = await mkdtemp(join(parent, ".moshi-bench-"));
  try {
    const staged = join(staging, "report.json");
    await writeFile(staged, contents, { mode: 0o600 });
    await rename(staged, target);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  try {
    const options = parseCli(process.argv.slice(2));
    if (options.help) process.stdout.write(help + "\n");
    else await writeReport(await collectBaseline(options), options);
  } catch (error) {
    process.stderr.write(`bench: ${error.message}\n`);
    process.exitCode = 1;
  }
}
